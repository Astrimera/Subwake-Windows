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
        .route("/models/{id}/probe", post(probe))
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
        .route("/extensions/{kind}/{id}", delete(remove_extension))
}

async fn models(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(json!({"models":s.store.models().await?})))
}
async fn model_preferences(State(s): State<Arc<Service>>) -> Result<Json<ModelPreferences>> {
    Ok(Json(s.store.model_preferences().await?))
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
    let selected = s.store.resolve_model(&s.client, &id).await?;
    let history = [Item::User {
        text: "Reply with OK.".into(),
        files: vec![],
    }];
    let result = tokio::time::timeout(
        Duration::from_secs(25),
        provider::generate_with_store(
            &s.client,
            Some(&s.store),
            &selected,
            Prompt {
                effort: None,
                service_tier: None,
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
async fn remove_extension(
    State(s): State<Arc<Service>>,
    Path((kind, id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    s.store.remove_extension(&kind, &id).await?;
    Ok(Json(json!({"ok":true})))
}
