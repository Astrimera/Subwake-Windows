use super::Body;
use crate::acp::{
    AcpWorker, AcpWorkerInput, AcpWorkerUpdate, CliTurnOptions, detect_local_cli_agents,
};
use crate::engine::Service;
use crate::error::{Fault, Result};
use crate::im_channels::{AgentNotice, ImChannelSummary, ImChannelUpsert};
use crate::store::findings::ReviewFinding;
use crate::types::now;
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, header},
    routing::{get, post, put},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

const WEBHOOK_BODY_LIMIT: usize = 1024 * 1024;

pub fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/wakeups", get(wakeups))
        .route("/notices", get(notices))
        .route("/notices/{id}/ack", post(ack_notice))
        .route("/im-channels", get(list_im_channels).post(create_im_channel))
        .route(
            "/im-channels/{id}",
            put(update_im_channel).delete(delete_im_channel),
        )
        .route("/im-channels/{id}/test", post(test_im_channel))
        .route("/acp-workers", get(list_acp_workers).post(create_acp_worker))
        .route("/acp-workers/sync-detected", post(sync_detected_acp_workers))
        .route("/acp-workers/probe-all", post(probe_all_acp_workers))
        .route(
            "/acp-workers/sessions/{task_id}",
            axum::routing::delete(reset_acp_session),
        )
        .route(
            "/acp-workers/{id}",
            put(update_acp_worker).delete(delete_acp_worker),
        )
        .route("/acp-workers/{id}/probe", post(probe_acp_worker))
        .route("/acp-workers/{id}/run", post(run_acp_worker))
        .route("/tasks/{id}/findings", get(task_findings))
}

/// Public loopback webhook endpoint authenticated per-responsibility via HMAC-SHA256
/// (`X-Subwake-Signature: sha256=<hex>`) or `Authorization: Bearer <webhook_secret>`.
pub fn webhook_routes() -> Router<Arc<Service>> {
    Router::new().route(
        "/webhooks/responsibilities/{id}",
        post(responsibility_webhook).layer(DefaultBodyLimit::max(WEBHOOK_BODY_LIMIT)),
    )
}

#[derive(Deserialize)]
struct WakeupQuery {
    limit: Option<i64>,
}

async fn wakeups(
    State(s): State<Arc<Service>>,
    Query(query): Query<WakeupQuery>,
) -> Result<Json<Value>> {
    Ok(Json(
        s.store.wakeup_audit(query.limit.unwrap_or(120)).await?,
    ))
}

#[derive(Deserialize)]
struct NoticeQuery {
    unread_only: Option<bool>,
    limit: Option<i64>,
}

#[derive(Serialize)]
struct Items<T> {
    items: Vec<T>,
}

async fn notices(
    State(s): State<Arc<Service>>,
    Query(query): Query<NoticeQuery>,
) -> Result<Json<Items<AgentNotice>>> {
    Ok(Json(Items {
        items: s
            .store
            .notices(query.unread_only.unwrap_or(false), query.limit.unwrap_or(60))
            .await?,
    }))
}

async fn ack_notice(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<AgentNotice>> {
    Ok(Json(s.store.acknowledge_notice(&id).await?))
}

async fn list_im_channels(
    State(s): State<Arc<Service>>,
) -> Result<Json<Items<ImChannelSummary>>> {
    Ok(Json(Items {
        items: s.store.im_channels().await?,
    }))
}

async fn create_im_channel(
    State(s): State<Arc<Service>>,
    Body(input): Body<ImChannelUpsert>,
) -> Result<Json<ImChannelSummary>> {
    Ok(Json(s.store.save_im_channel(None, input).await?))
}

async fn update_im_channel(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(input): Body<ImChannelUpsert>,
) -> Result<Json<ImChannelSummary>> {
    Ok(Json(s.store.save_im_channel(Some(&id), input).await?))
}

async fn delete_im_channel(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    s.store.delete_im_channel(&id).await?;
    Ok(Json(json!({"ok": true})))
}

async fn test_im_channel(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(s.store.test_im_channel(&id).await?))
}

async fn list_acp_workers(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    let items = s.store.acp_workers().await?;
    let detected = tokio::task::spawn_blocking(detect_local_cli_agents)
        .await
        .map_err(Fault::internal)?;
    let active_turns = s.store.cli_active_turns();
    let probes = s.store.cli_cached_probes();
    let recent_sessions = s.store.recent_cli_sessions(40).await.unwrap_or_default();
    Ok(Json(json!({
        "items": items,
        "detected": detected,
        "active_turns": active_turns,
        "probes": probes,
        "recent_sessions": recent_sessions,
    })))
}

async fn create_acp_worker(
    State(s): State<Arc<Service>>,
    Body(input): Body<AcpWorkerInput>,
) -> Result<Json<AcpWorker>> {
    Ok(Json(s.store.save_acp_worker(input).await?))
}

async fn update_acp_worker(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(input): Body<AcpWorkerUpdate>,
) -> Result<Json<AcpWorker>> {
    Ok(Json(s.store.update_acp_worker(&id, input).await?))
}

async fn delete_acp_worker(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    s.store.delete_acp_worker(&id).await?;
    Ok(Json(json!({"ok": true})))
}

async fn probe_acp_worker(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    let result = s.store.probe_acp_worker(&id).await?;
    Ok(Json(json!({
        "worker_id": id,
        "probe": result
    })))
}

async fn probe_all_acp_workers(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    let probes = s.store.probe_all_acp_workers().await?;
    Ok(Json(json!({
        "ok": true,
        "probes": probes
    })))
}

async fn reset_acp_session(
    State(s): State<Arc<Service>>,
    Path(task_id): Path<String>,
) -> Result<Json<Value>> {
    let deleted = s.store.reset_acp_session(&task_id).await?;
    Ok(Json(json!({
        "ok": true,
        "deleted": deleted,
        "task_id": task_id
    })))
}

async fn sync_detected_acp_workers(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    let created = s.store.sync_detected_cli_workers().await?;
    let items = s.store.acp_workers().await?;
    let detected = tokio::task::spawn_blocking(detect_local_cli_agents)
        .await
        .map_err(Fault::internal)?;
    let active_turns = s.store.cli_active_turns();
    let probes = s.store.cli_cached_probes();
    let recent_sessions = s.store.recent_cli_sessions(40).await.unwrap_or_default();
    Ok(Json(json!({
        "ok": true,
        "added_count": created.len(),
        "added": created,
        "items": items,
        "detected": detected,
        "active_turns": active_turns,
        "probes": probes,
        "recent_sessions": recent_sessions,
    })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AcpRunRequest {
    project_id: String,
    task_id: Option<String>,
    prompt: String,
    timeout_seconds: Option<u64>,
    idle_timeout_seconds: Option<u64>,
    #[serde(default)]
    resume_after_interruption: bool,
    #[serde(default)]
    read_only: bool,
    model_override: Option<String>,
}

async fn run_acp_worker(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(input): Body<AcpRunRequest>,
) -> Result<Json<Value>> {
    crate::types::nonempty(&input.prompt, 64 * 1024, "prompt")?;
    let root = s.store.project_root(&input.project_id).await?;
    let task_id = input.task_id.unwrap_or_else(crate::types::id);
    let max_secs = input.timeout_seconds.unwrap_or(1800).clamp(5, 3600);
    let idle_secs = input
        .idle_timeout_seconds
        .unwrap_or_else(|| input.timeout_seconds.unwrap_or(600).min(max_secs))
        .clamp(5, 3600);
    let outcome = s
        .store
        .run_acp_turn_with_options(
            None,
            &id,
            &input.project_id,
            &root,
            &task_id,
            &input.prompt,
            CliTurnOptions {
                read_only: input.read_only,
                model_override: input.model_override,
                resume_after_interruption: input.resume_after_interruption,
                idle_timeout: Some(Duration::from_secs(idle_secs)),
                max_total_timeout: Some(Duration::from_secs(max_secs)),
            },
            Duration::from_secs(idle_secs),
        )
        .await?;
    Ok(Json(json!({
        "ok": true,
        "worker_id": id,
        "task_id": task_id,
        "outcome": outcome
    })))
}

async fn task_findings(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Items<ReviewFinding>>> {
    let _ = s.store.task(&id).await?;
    Ok(Json(Items {
        items: s.store.review_findings(&id).await?,
    }))
}

async fn responsibility_webhook(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>> {
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    let sig = headers
        .get("x-subwake-signature")
        .or_else(|| headers.get("x-hub-signature-256"))
        .and_then(|v| v.to_str().ok());
    Ok(Json(
        s.store
            .trigger_responsibility_webhook(&id, auth, sig, &body, now())
            .await?,
    ))
}
