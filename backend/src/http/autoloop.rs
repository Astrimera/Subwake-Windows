use super::Body;
use crate::acp::{AcpWorker, AcpWorkerInput, detect_local_cli_agents};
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
    routing::{delete, get, post, put},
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
        .route("/acp-workers/{id}", delete(delete_acp_worker))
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
    Ok(Json(json!({
        "items": items,
        "detected": detected
    })))
}

async fn create_acp_worker(
    State(s): State<Arc<Service>>,
    Body(input): Body<AcpWorkerInput>,
) -> Result<Json<AcpWorker>> {
    Ok(Json(s.store.save_acp_worker(input).await?))
}

async fn delete_acp_worker(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    s.store.delete_acp_worker(&id).await?;
    Ok(Json(json!({"ok": true})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AcpRunRequest {
    project_id: String,
    task_id: Option<String>,
    prompt: String,
    timeout_seconds: Option<u64>,
}

async fn run_acp_worker(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(input): Body<AcpRunRequest>,
) -> Result<Json<Value>> {
    crate::types::nonempty(&input.prompt, 64 * 1024, "prompt")?;
    let workers = s.store.acp_workers().await?;
    let worker = workers
        .into_iter()
        .find(|w| w.id == id && w.enabled)
        .ok_or_else(|| Fault::missing("enabled acp worker"))?;
    let projects = s.store.projects().await?;
    let project = projects
        .into_iter()
        .find(|p| p.id == input.project_id)
        .ok_or_else(|| Fault::missing("project"))?;
    let args: Vec<String> = serde_json::from_str(&worker.args_json).unwrap_or_default();
    let existing = if let Some(tid) = input.task_id.as_deref() {
        s.store
            .acp_session(tid)
            .await?
            .map(|rec| rec.external_session_id)
    } else {
        None
    };
    let timeout = Duration::from_secs(input.timeout_seconds.unwrap_or(120).clamp(5, 600));
    let outcome = crate::acp::run_acp_turn(
        &worker.command,
        &args,
        std::path::Path::new(&project.root),
        &input.prompt,
        existing.as_deref(),
        timeout,
    )
    .await?;
    if let Some(tid) = input.task_id.as_deref() {
        let preview: String = outcome.output_text.chars().take(240).collect();
        s.store
            .upsert_acp_session(tid, &worker.id, &outcome.external_session_id, Some(&preview))
            .await?;
    }
    Ok(Json(json!({
        "ok": true,
        "worker_id": worker.id,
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
