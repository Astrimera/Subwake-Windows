use super::Body;
use crate::engine::{Service, SummarySettings};
use crate::error::Result;
use crate::extensions::{McpImport, McpSpec, PluginInstall, SkillInstall, SkillsImport};
use crate::provider::{self, Prompt, preferences::ModelPreferences, registry::ModelInput};
use crate::types::Item;
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{delete, get, post, put},
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

pub fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/models", get(models).post(create_model))
        .route("/models/{id}", put(update_model).delete(remove_model))
        .route("/models/{id}/paused", put(set_model_paused))
        .route("/models/{id}/probe", post(probe))
        .route("/model-preferences/default", put(set_default_model))
        .route(
            "/model-preferences",
            get(model_preferences).put(set_model_preferences),
        )
        .route(
            "/summary-settings",
            get(summary_settings).put(set_summary_settings),
        )
        .route("/extensions", get(extensions))
        .route("/extensions/skills", post(add_skill))
        .route("/extensions/skills/import", post(import_skills))
        .route("/extensions/skills/{id}/document", get(skill_document))
        .route("/extensions/mcp_servers", post(add_mcp))
        .route("/extensions/mcp_servers/import", post(import_mcp))
        .route("/extensions/plugins", post(add_plugin))
        .route(
            "/extensions/computer-use-ultra/session",
            get(computer_status).post(computer_session),
        )
        .route(
            "/extensions/computer-use-ultra/windows",
            get(computer_windows),
        )
        .route(
            "/extensions/computer-use-ultra/preview",
            post(computer_preview),
        )
        .route(
            "/extensions/qq-bridge/groups",
            get(qq_groups).put(qq_group_upsert),
        )
        .route(
            "/extensions/qq-bridge/groups/{id}",
            get(qq_group_detail).delete(qq_group_delete),
        )
        .route("/extensions/qq-bridge/status", get(qq_bridge_status))
        .route("/extensions/qq-bridge/config", put(qq_bridge_config))
        .route("/extensions/qq-bridge/control", post(qq_bridge_control))
        .route("/extensions/qq-bridge/import", post(qq_bridge_import))
        .route(
            "/extensions/qq-bridge/bindings",
            get(qq_bridge_bindings).put(qq_bridge_upsert_binding),
        )
        .route(
            "/extensions/qq-bridge/bindings/{qq_user}",
            delete(qq_bridge_delete_binding),
        )
        .route("/extensions/{kind}/{id}/usage", get(extension_usage))
        .route("/extensions/{kind}/{id}", delete(remove_extension))
}

async fn models(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(json!({"models":s.store.models_with_probes().await?})))
}
async fn model_preferences(State(s): State<Arc<Service>>) -> Result<Json<ModelPreferences>> {
    Ok(Json(s.store.model_preferences().await?))
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DefaultModelInput {
    // Require an explicit null to restore automatic selection.
    model_id: Value,
}
async fn set_default_model(
    State(s): State<Arc<Service>>,
    Body(input): Body<DefaultModelInput>,
) -> Result<Json<Value>> {
    let id = match &input.model_id {
        Value::String(id) if !id.is_empty() => Some(id.as_str()),
        Value::Null => None,
        _ => return Err(crate::error::Fault::invalid("expected a model ID or null")),
    };
    s.store.set_default_model(id).await?;
    Ok(Json(json!({"model_id": id})))
}
async fn set_model_preferences(
    State(s): State<Arc<Service>>,
    Body(input): Body<ModelPreferences>,
) -> Result<Json<ModelPreferences>> {
    Ok(Json(s.store.set_model_preferences(input).await?))
}
async fn create_model(
    State(s): State<Arc<Service>>,
    Body(body): Body<ModelInput>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.save_model(None, body).await?)))
}
async fn update_model(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    agent: Option<axum::Extension<super::agent_app::AgentRequest>>,
    Body(body): Body<ModelInput>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.save_model_with_policy(Some(&id), body, agent.is_some()).await?)))
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelPausedInput {
    paused: bool,
}
async fn set_model_paused(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<ModelPausedInput>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.set_model_paused(&id, body.paused).await?)))
}
async fn remove_model(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(s.store.remove_model(&id).await?))
}
async fn probe(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    let ticket = s.store.begin_connection_probe(&id).await?;
    let outcome = tokio::time::timeout(Duration::from_secs(25), async {
        let selected = s.store.resolve_model_for_probe(&s.client, &id).await?;
        ticket.check_model(&selected.model)?;
        test_connection(&s, &selected).await
    })
    .await
    .unwrap_or_else(|_| Err(crate::error::Fault::upstream("model probe timed out")));
    s.store.finish_connection_probe(ticket, outcome.is_ok()).await?;
    Ok(Json(json!({"ok":true,"model_id":id,"usage":outcome?.usage})))
}

pub(super) async fn test_connection(s: &Service, selected: &provider::RegistryReply) -> Result<provider::Reply> {
    let history = [Item::User {
        text: "Reply with OK.".into(),
        files: vec![],
        injected_prefix: None,
    }];
    provider::generate_with_store(
            &s.client,
            Some(&s.store),
            selected,
            Prompt {
                effort: None,
                service_tier: None,
                cache_key: None,
                turn_id: None,
                instructions: "Subwake connection test. Respond briefly.",
                history: &history,
                files: &HashMap::new(),
                tools: &[],
            },
            |_| async { Ok(()) },
    )
    .await
}
async fn summary_settings(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.summary_settings().await?)))
}
async fn set_summary_settings(
    State(s): State<Arc<Service>>,
    Body(body): Body<SummarySettings>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.set_summary_settings(body).await?)))
}
async fn extensions(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(s.store.extensions().await?))
}

async fn computer_status(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(
        s.computer
            .perform(json!({"session":"background","action":"status"}))
            .await?,
    ))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DesktopSession {
    action: String,
    allow_foreground_fallback: Option<bool>,
    allowed_window_ids: Option<Vec<String>>,
}

async fn computer_session(
    State(s): State<Arc<Service>>,
    Body(input): Body<DesktopSession>,
) -> Result<Json<Value>> {
    match input.action.as_str() {
        "start" | "stop" => Ok(Json(
            s.computer
                .perform(json!({"session": "background", "action": input.action}))
                .await?,
        )),
        "pause" => {
            s.computer.set_paused(true).await?;
            Ok(Json(
                s.computer
                    .perform(json!({"session": "background", "action": "status"}))
                    .await?,
            ))
        }
        "resume" => {
            s.computer.set_paused(false).await?;
            Ok(Json(
                s.computer
                    .perform(json!({"session": "background", "action": "status"}))
                    .await?,
            ))
        }
        "update_policy" => {
            s.computer
                .update_policy(input.allow_foreground_fallback, input.allowed_window_ids)
                .await?;
            Ok(Json(
                s.computer
                    .perform(json!({"session": "background", "action": "status"}))
                    .await?,
            ))
        }
        _ => Err(crate::error::Fault::invalid(
            "use start, stop, pause, resume, or update_policy",
        )),
    }
}

async fn computer_windows(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(s.computer.list_host_windows().await?))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DesktopPreview {
    window_id: String,
}

async fn computer_preview(
    State(s): State<Arc<Service>>,
    Body(input): Body<DesktopPreview>,
) -> Result<Json<Value>> {
    Ok(Json(s.computer.preview_host_window(input.window_id).await?))
}

async fn qq_groups(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(crate::qq_bridge::groups::list(&s.store).await?))
}

async fn qq_group_upsert(
    State(s): State<Arc<Service>>,
    Body(input): Body<crate::qq_bridge::groups::Edit>,
) -> Result<Json<Value>> {
    Ok(Json(crate::qq_bridge::groups::upsert(&s.store, input).await?))
}

async fn qq_group_detail(
    State(s): State<Arc<Service>>,
    Path(key): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(crate::qq_bridge::groups::detail(&s.store, &key).await?))
}

async fn qq_group_delete(
    State(s): State<Arc<Service>>,
    Path(key): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(crate::qq_bridge::groups::remove(&s.store, &key).await?))
}

async fn qq_bridge_status(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(s.qq_bridge.status(&s.store).await?))
}

async fn qq_bridge_config(
    State(s): State<Arc<Service>>,
    Body(input): Body<crate::qq_bridge::QqBridgeConfigPatch>,
) -> Result<Json<Value>> {
    Ok(Json(s.qq_bridge.update_config(s.clone(), input).await?))
}

async fn qq_bridge_control(
    State(s): State<Arc<Service>>,
    Body(input): Body<crate::qq_bridge::ControlRequest>,
) -> Result<Json<Value>> {
    Ok(Json(s.qq_bridge.control(s.clone(), input).await?))
}

async fn qq_bridge_import(
    State(s): State<Arc<Service>>,
    Body(input): Body<crate::qq_bridge::ImportRequest>,
) -> Result<Json<Value>> {
    Ok(Json(s.qq_bridge.import_config(s.clone(), input).await?))
}

#[derive(serde::Deserialize)]
struct QqBindingQuery {
    chat_id: Option<String>,
}

async fn qq_bridge_bindings(
    State(s): State<Arc<Service>>,
    Query(query): Query<QqBindingQuery>,
) -> Result<Json<Value>> {
    Ok(Json(
        s.qq_bridge
            .list_bindings(&s.store, query.chat_id.as_deref())
            .await?,
    ))
}

async fn qq_bridge_upsert_binding(
    State(s): State<Arc<Service>>,
    Body(input): Body<crate::qq_bridge::ChatBindingUpsert>,
) -> Result<Json<Value>> {
    Ok(Json(s.qq_bridge.upsert_binding(s.clone(), input).await?))
}

async fn qq_bridge_delete_binding(
    State(s): State<Arc<Service>>,
    Path(qq_user): Path<String>,
    Query(query): Query<QqBindingQuery>,
) -> Result<Json<Value>> {
    Ok(Json(s.qq_bridge.remove_binding(s.clone(), &qq_user, query.chat_id.as_deref()).await?))
}
#[derive(serde::Deserialize)]
struct SkillQuery {
    project: Option<String>,
}

async fn skill_document(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(query): Query<SkillQuery>,
) -> Result<Json<Value>> {
    Ok(Json(
        json!({"body": s.store.skill_document(id, query.project.as_deref()).await?}),
    ))
}

async fn add_skill(
    State(s): State<Arc<Service>>,
    Body(body): Body<SkillInstall>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.add_skill(body).await?)))
}
async fn add_mcp(State(s): State<Arc<Service>>, Body(body): Body<McpSpec>) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.add_mcp(body).await?)))
}
async fn import_skills(
    State(s): State<Arc<Service>>,
    Body(body): Body<SkillsImport>,
) -> Result<Json<Value>> {
    Ok(Json(s.store.import_skills(body).await?))
}
async fn import_mcp(
    State(s): State<Arc<Service>>,
    Body(body): Body<McpImport>,
) -> Result<Json<Value>> {
    Ok(Json(s.store.import_mcp_servers(body).await?))
}
async fn add_plugin(
    State(s): State<Arc<Service>>,
    Body(body): Body<PluginInstall>,
) -> Result<Json<Value>> {
    Ok(Json(s.store.import_plugin(body).await?))
}
async fn extension_usage(
    State(s): State<Arc<Service>>,
    Path((kind, id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    Ok(Json(s.store.extension_usage(&kind, &id).await?))
}
async fn remove_extension(
    State(s): State<Arc<Service>>,
    Path((kind, id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    s.store.remove_extension(&kind, &id).await?;
    if matches!(kind.as_str(), "mcp_servers" | "plugins") {
        s.reconcile_tool_sessions().await?;
    }
    Ok(Json(json!({"ok":true})))
}
