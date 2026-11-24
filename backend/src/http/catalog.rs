use super::Body;
use crate::engine::{Service, SummarySettings};
use crate::error::Result;
use crate::extensions::{McpImport, McpSpec, PluginInstall, SkillInstall};
use crate::provider::{self, Prompt, RegistryReply, registry::ModelInput};
use crate::types::Item;
use axum::{
    Json, Router,
    extract::{Path, State},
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
        .route("/models/{id}/probe", post(probe))
        .route(
            "/summary-settings",
            get(summary_settings).put(set_summary_settings),
        )
        .route("/extensions", get(extensions))
        .route("/extensions/skills", post(add_skill))
        .route("/extensions/mcp_servers", post(add_mcp))
        .route("/extensions/mcp_servers/import", post(import_mcp))
        .route("/extensions/plugins", post(add_plugin))
        .route("/extensions/{kind}/{id}", delete(remove_extension))
}

async fn models(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(json!({"models":s.store.models().await?})))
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
    Body(body): Body<ModelInput>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.save_model(Some(&id), body).await?)))
}
async fn remove_model(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(s.store.remove_model(&id).await?))
}
async fn probe(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    let (model, secret) = s.store.model_credentials(&id).await?;
    let selected = RegistryReply { model, secret };
    let history = [Item::User {
        text: "Reply with OK.".into(),
        files: vec![],
    }];
    let result = tokio::time::timeout(
        Duration::from_secs(25),
        provider::generate(
            &s.client,
            &selected,
            Prompt {
                effort: None,
                instructions: "CodeY connection test. Respond briefly.",
                history: &history,
                files: &HashMap::new(),
                tools: &[],
            },
            |_| async { Ok(()) },
        ),
    )
    .await
    .map_err(|_| crate::error::Fault::upstream("model probe timed out"))??;
    Ok(Json(json!({"ok":true,"model_id":id,"usage":result.usage})))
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
async fn add_skill(
    State(s): State<Arc<Service>>,
    Body(body): Body<SkillInstall>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.add_skill(body).await?)))
}
async fn add_mcp(State(s): State<Arc<Service>>, Body(body): Body<McpSpec>) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.add_mcp(body).await?)))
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
async fn remove_extension(
    State(s): State<Arc<Service>>,
    Path((kind, id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    s.store.remove_extension(&kind, &id).await?;
    Ok(Json(json!({"ok":true})))
}
