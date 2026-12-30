pub(crate) mod agent_app;
mod agent_architecture;
mod autoloop;
mod catalog;
mod chatgpt_auth;
mod chats;
mod commitments;
mod compat_models;
mod compat_projects;
mod credentials;
mod execpolicy;
mod files;
mod hooks;
mod oauth;
mod prompt_injection;
mod responsibilities;
mod work;

use crate::engine::Service;
use crate::error::{Fault, Result};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, FromRequest, Path, Query, Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::{Next, from_fn_with_state},
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
    routing::{get, patch, post},
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use subtle::ConstantTimeEq;

pub struct Body<T>(T);

impl<S, T> FromRequest<S> for Body<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = Fault;
    async fn from_request(request: Request, state: &S) -> Result<Self> {
        let Json(value) = Json::<T>::from_request(request, state)
            .await
            .map_err(|e| Fault::new(e.status(), "invalid_json", e.body_text()))?;
        Ok(Self(value))
    }
}

pub fn router(service: Arc<Service>, token: String) -> Router {
    let api = api_routes().layer(from_fn_with_state(Arc::new(token), authenticate));
    let bridge = Router::new()
        .route("/desktop-mcp/{kind}", post(crate::acp::desktop::rpc))
        .layer(from_fn_with_state(Arc::new(crate::acp::desktop::bridge_token()), authenticate));
    Router::new()
        .nest("/api/v1", api)
        .merge(bridge)
        .merge(autoloop::webhook_routes())
        .route("/oauth/mcp/callback", get(oauth::callback))
        .with_state(service)
}

fn api_routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/health", get(health))
        .route("/capabilities", get(capabilities))
        .route("/state", get(snapshot))
        .route(
            "/permissions",
            get(global_permissions).patch(update_permissions),
        )
        .route(
            "/cache-guard-settings",
            get(cache_guard_settings).put(update_cache_guard_settings),
        )
        .route(
            "/intensity-settings",
            get(intensity_settings).put(update_intensity_settings).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/orchestration-settings",
            get(orchestration_settings).put(update_orchestration_settings).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/coordinator-profile",
            get(coordinator_profile).put(update_coordinator_profile),
        )
        .route("/memory/episodes", get(personal_episodes))
        .route(
            "/memory/episodes/{id}",
            patch(update_personal_episode).delete(delete_personal_episode),
        )
        .route(
            "/memory/dream-settings",
            get(dream_settings).put(update_dream_settings),
        )
        .route("/memory/consolidate", post(consolidate_memory))
        .route("/memory/reconcile", post(reconcile_memory))
        .route("/permissions/reviews", get(command_reviews))
        .route("/events", get(events))
        .route("/codex/inspect", get(codex_inspect))
        .route("/admin/shutdown", post(shutdown))
        .route("/admin/shutdown-for-update", post(shutdown_for_update))
        .route("/admin/quit", post(quit))
        .merge(chats::routes())
        .merge(commitments::routes())
        .merge(work::routes())
        .merge(responsibilities::routes())
        .merge(agent_architecture::routes())
        .merge(prompt_injection::routes())
        .merge(execpolicy::routes())
        .merge(hooks::routes())
        .merge(autoloop::routes())
        .merge(credentials::routes())
        .merge(files::routes())
        .merge(catalog::routes())
        .merge(chatgpt_auth::routes())
        .merge(oauth::routes())
        .merge(compat_models::routes())
        .merge(compat_projects::routes())
        .fallback(|| async { Fault::missing("API route") })
}

async fn authenticate(State(token): State<Arc<String>>, request: Request, next: Next) -> Response {
    let headers = request.headers();
    let supplied = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.as_bytes().strip_prefix(b"Bearer "));
    let expected = token.as_bytes();
    if headers.contains_key(header::ORIGIN)
        || !supplied.is_some_and(|v| bool::from(v.ct_eq(expected)))
    {
        return Fault::new(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "use the local Subwake backend credential",
        )
        .into_response();
    }
    let mut response = next.run(request).await;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    response
}

async fn health(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    sqlx::query("SELECT 1").execute(&service.store.pool).await?;
    Ok(Json(
        json!({"status":"ready","backend":"subwake","api_version":1,"version":env!("CARGO_PKG_VERSION")}),
    ))
}

async fn capabilities() -> Json<Value> {
    let mut features = vec![
        "model_services",
        "model_preferences",
        "default_chat_model",
        "responsibilities",
        "agent_long_term_memory",
        "agent_credentials",
        "coordinator_app_control",
        "responsibility_proposals",
        "coordinator_scheduling",
        "model_capabilities",
        "plugin_import",
        "project_instructions",
        "project_search",
        "coordinator_project_registration",
        "project_manager_chat",
        "project_goals",
        "project_removal",
        "project_folder_picker",
        "project_restore",
        "quick_chat_branch",
        "model_step_retry",
        "project_file_mentions",
        "unlimited_run_steps",
        "project_skills",
        "agent_roles",
        "global_permissions",
        "command_supervision",
        "global_full_access",
        "prompt_driven_intensity",
        "multi_model_orchestration",
        "settings_revision_guard",
        "coordinator_profile",
        "three_tier_delegation",
        "delegation_wakeups",
        "progress_wakeups",
        "run_usage",
        "legacy_import",
        "mcp_config_import",
        "quick_chat",
        "harness_chat_import",
        "skill_package_import",
        "skill_document",
        "mcp_streamable_http",
        "events_replay",
        "task_reports",
        "qq_bridge",
        "silent_responsibilities",
        "structured_ask_user",
        "im_channels",
        "followup_later",
        "commitments",
        "work_commitments",
        "recurring_commitments",
        "memory_revisions",
        "lane_coalescing",
        "hop_ttl_audit",
        "untrusted_data_fence",
        "review_finding_ledger",
        "acp_workers",
        "acp_orchestration",
        "execpolicy",
        "lifecycle_hooks",
        "isolated_responsibilities",
        "personal_context_pipeline",
        "sleep_time_memory_consolidation",
        "project_hook_permissions",
        "workspace_sandbox",
        "persistent_terminals",
        "file_snapshots_rewind",
        "chat_message_deletion",
        "turn_diff_tracker",
        "chat_fork",
        "plan_mode",
        "git_worktree_isolation",
        "fts5_memory",
        "mcp_session_pool",
        "steer_preempt",
        "codex_agent_mode",
        "manual_prompt_injection",
        "subwake_browser",
        "cache_guard_settings",
    ];
    if !crate::store::commitments::accepting_new() {
        features.push("followups_readonly");
    }
    if cfg!(windows) {
        features.push("computer_use_ultra");
        #[cfg(windows)]
        if crate::process::ripgrep::bundled().is_some() {
            features.push("bundled_ripgrep");
        }
        features.push("mcp_oauth");
        features.push("chatgpt_auth");
        features.push("chatgpt_plan_usage");
        features.push("chatgpt_multi_account");
        features.push("chatgpt_service_tier");
    }
    Json(json!({
        "api_version":1,"backend_version":env!("CARGO_PKG_VERSION"),"schema_version":crate::store::SCHEMA_VERSION,
        "features":features,
        "import_formats":{"chats":crate::imports::chats::FORMATS,"mcp":crate::extensions::MCP_IMPORT_FORMATS},
        "mcp_versions":["2026-07-28","2025-11-25","2025-06-18","2025-03-26","2024-11-05"]
    }))
}

async fn shutdown(State(service): State<Arc<Service>>) -> Json<Value> {
    service.shutdown.cancel();
    Json(json!({"ok":true}))
}

#[derive(Deserialize)]
struct CodexInspectQuery {
    chat_id: Option<String>,
}

async fn codex_inspect(
    State(service): State<Arc<Service>>,
    Query(query): Query<CodexInspectQuery>,
) -> Result<Json<Value>> {
    Ok(Json(
        crate::codex_mode::turn::inspect_codex_state(&service, query.chat_id.as_deref()).await?,
    ))
}

async fn shutdown_for_update(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    // Holding the write transaction prevents the scheduler from claiming work
    // between checking for an active model/tool step and requesting shutdown.
    let mut tx = service.store.write().await?;
    let running: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM runs WHERE state='running')")
        .fetch_one(&mut *tx)
        .await?;
    if running {
        return Err(Fault::new(
            StatusCode::CONFLICT,
            "update_busy",
            "Wait for the running agents to finish before updating.",
        ));
    }
    service.shutdown.cancel();
    tx.rollback().await?;
    Ok(Json(json!({"ok":true})))
}

async fn quit(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    service.store.request_agent_quit().await?;
    Ok(shutdown(State(service)).await)
}

async fn global_permissions(
    State(service): State<Arc<Service>>,
) -> Result<Json<crate::store::GlobalPermissions>> {
    Ok(Json(service.store.global_permissions().await?))
}

async fn command_reviews(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(json!({"reviews":service.store.command_reviews().await?})))
}

async fn update_permissions(
    State(service): State<Arc<Service>>,
    agent: Option<axum::Extension<agent_app::AgentRequest>>,
    Body(patch): Body<crate::store::PermissionPatch>,
) -> Result<Json<crate::store::GlobalPermissions>> {
    let updated = match agent {
        Some(request) => {
            if patch.supervisor_model_id.is_some() {
                return Err(Fault::invalid("choose the supervisor in the desktop permissions panel"));
            }
            service
                .store
                .apply_permission_change(patch, request.approved)
                .await?
        }
        None => service.store.change_global_permissions(patch).await?,
    };
    if let Err(error) = service.reconcile_tool_sessions().await {
        tracing::warn!(%error, "Could not refresh suspended tool sessions after a permission change");
    }
    Ok(Json(updated))
}

async fn cache_guard_settings(
    State(service): State<Arc<Service>>,
) -> Result<Json<crate::store::CacheGuardSettings>> {
    Ok(Json(service.store.cache_guard_settings().await?))
}

async fn update_cache_guard_settings(
    State(service): State<Arc<Service>>,
    Body(settings): Body<crate::store::CacheGuardSettings>,
) -> Result<Json<crate::store::CacheGuardSettings>> {
    Ok(Json(service.store.set_cache_guard_settings(settings).await?))
}

async fn intensity_settings(
    State(service): State<Arc<Service>>,
) -> Result<Json<crate::intensity::IntensitySettingsResponse>> {
    Ok(Json(service.store.intensity_settings_view().await?))
}

async fn update_intensity_settings(
    State(service): State<Arc<Service>>,
    Body(update): Body<crate::intensity::IntensitySettingsUpdate>,
) -> Result<Json<crate::intensity::IntensitySettingsResponse>> {
    Ok(Json(
        service.store.update_intensity_settings(update).await?,
    ))
}

async fn orchestration_settings(
    State(service): State<Arc<Service>>,
) -> Result<Json<crate::orchestration::OrchestrationSettings>> {
    Ok(Json(service.store.orchestration_settings().await?))
}

async fn update_orchestration_settings(
    State(service): State<Arc<Service>>,
    Body(update): Body<crate::orchestration::OrchestrationSettingsUpdate>,
) -> Result<Json<crate::orchestration::OrchestrationSettings>> {
    Ok(Json(
        service.store.update_orchestration_settings(update).await?,
    ))
}

async fn coordinator_profile(
    State(service): State<Arc<Service>>,
) -> Result<Json<crate::coordinator_profile::CoordinatorProfile>> {
    Ok(Json(service.store.coordinator_profile().await?))
}

async fn update_coordinator_profile(
    State(service): State<Arc<Service>>,
    Body(update): Body<crate::coordinator_profile::CoordinatorProfileUpdate>,
) -> Result<Json<crate::coordinator_profile::CoordinatorProfile>> {
    Ok(Json(
        service.store.update_coordinator_profile(update).await?,
    ))
}

async fn snapshot(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    let store = &service.store;
    // Read the watermark first. Changes during this snapshot are replayed by SSE.
    let cursor: i64 = sqlx::query_scalar("SELECT COALESCE(MAX(seq),0) FROM events")
        .fetch_one(&store.pool)
        .await?;
    let chats = store
        .find_chats(crate::store::ChatFilter {
            limit: Some(200),
            ..Default::default()
        })
        .await?;
    let tasks = store.monitor_tasks(200).await?;
    let profile = store.coordinator_profile().await?;
    let coordinator_name = (!profile.name.trim().is_empty()).then(|| profile.name.clone());
    Ok(Json(
        json!({"cursor":cursor,"top_chat_id":"top","coordinator_name":coordinator_name,"coordinator_profile":profile,"projects":store.projects().await?,
        "chats":chats.rows,"chats_next_cursor":chats.next_cursor,"tasks":tasks.rows,"tasks_next_cursor":tasks.next_cursor,
        "runs":store.snapshot_runs(200).await?,"approvals":store.approvals(true).await?,
        "models":store.models_with_probes().await?,"model_preferences":store.model_preferences().await?.preferences,
        "default_model_id":store.default_model_id().await?,
        "global_permissions":store.global_permissions().await?,
        "intensity_settings":store.intensity_settings().await?,
        "orchestration_settings":store.orchestration_settings().await?,
        "prompt_injection_settings":store.prompt_injection_settings().await?,
        "summary_settings":store.summary_settings().await?}),
    ))
}

#[derive(Deserialize)]
struct EventQuery {
    after: Option<i64>,
}

async fn events(
    State(service): State<Arc<Service>>,
    Query(query): Query<EventQuery>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let last = headers
        .get("last-event-id")
        .and_then(|h| h.to_str().ok())
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let mut cursor = query.after.unwrap_or(0).max(last).max(0);
    let mut live_rx = service.store.live_events.subscribe();
    let stream = async_stream::stream! {
        loop {
            if service.shutdown.is_cancelled() { break; }
            // Register for store notifications before querying so commits during the
            // query never fall back to the 350ms safety poll.
            let notified = service.store.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            match service.store.events(cursor,128).await {
                Ok(events) if !events.is_empty() => {
                    for event in events {
                        cursor = event.seq;
                        let encoded = Event::default().event("subwake").id(cursor.to_string()).json_data(&event);
                        yield encoded;
                    }
                    // Also drain any already-buffered ephemeral live events immediately.
                    while let Ok(live) = live_rx.try_recv() {
                        yield Event::default().event("subwake").json_data(&live);
                    }
                }
                Ok(_) => {
                    while let Ok(live) = live_rx.try_recv() {
                        yield Event::default().event("subwake").json_data(&live);
                    }
                    tokio::select! {
                        biased;
                        _ = service.shutdown.cancelled() => break,
                        live = live_rx.recv() => {
                            if let Ok(live) = live {
                                yield Event::default().event("subwake").json_data(&live);
                            }
                        }
                        _ = notified => {},
                        _ = tokio::time::sleep(Duration::from_millis(350)) => {},
                    }
                }
                Err(_) => {
                    yield Event::default().event("subwake_error").json_data(json!({"error":"event stream unavailable"}));
                    break;
                }
            }
        }
    };
    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keepalive"),
    )
}

#[derive(Deserialize)]
struct EpisodesQuery {
    chat_id: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

async fn personal_episodes(
    State(service): State<Arc<Service>>,
    Query(query): Query<EpisodesQuery>,
) -> Result<Json<Value>> {
    let chat_id = query.chat_id.as_deref().unwrap_or("top");
    let episodes = service
        .store
        .personal_episodes_page(chat_id, query.limit.unwrap_or(60), query.offset.unwrap_or(0))
        .await?;
    let dream = service.store.dream_settings().await?;
    let health = service.store.memory_health_counts(chat_id).await?;
    Ok(Json(json!({
        "episodes": episodes,
        "dream_settings": dream,
        "health": health,
    })))
}

async fn update_personal_episode(
    State(service): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(patch): Body<crate::store::episodes::PersonalEpisodePatch>,
) -> Result<Json<Value>> {
    let episode = service.store.update_personal_episode(&id, patch).await?;
    Ok(Json(serde_json::to_value(episode)?))
}

#[derive(Deserialize)]
struct EpisodeDelete {
    expected_updated_at: Option<i64>,
}

async fn delete_personal_episode(
    State(service): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(query): Query<EpisodeDelete>,
) -> Result<Json<Value>> {
    service.store.delete_personal_episode(&id, query.expected_updated_at).await?;
    Ok(Json(json!({ "ok": true, "id": id })))
}

async fn dream_settings(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    let settings = service.store.dream_settings().await?;
    Ok(Json(serde_json::to_value(settings)?))
}

async fn update_dream_settings(
    State(service): State<Arc<Service>>,
    Body(update): Body<crate::store::episodes::DreamSettingsUpdate>,
) -> Result<Json<Value>> {
    let settings = service.store.update_dream_settings(update).await?;
    Ok(Json(serde_json::to_value(settings)?))
}

async fn consolidate_memory(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    let outcome = tokio::spawn(async move { service.consolidate_personal_memory(true).await })
        .await
        .map_err(Fault::internal)??;
    Ok(Json(serde_json::to_value(outcome)?))
}

async fn reconcile_memory(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    let outcome = tokio::spawn(async move { service.reconcile_personal_memory().await })
        .await
        .map_err(Fault::internal)??;
    Ok(Json(serde_json::to_value(outcome)?))
}
