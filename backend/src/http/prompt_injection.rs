use super::Body;
use crate::engine::Service;
use crate::error::Result;
use crate::store::prompt_injection::{
    CodexAgentsMdImport, PromptInjectionSettings, PromptInjectionView,
};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State},
    routing::{get, post},
};
use serde::Deserialize;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeveloperModeUpdate {
    enabled: bool,
}

pub(super) fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/prompt-injection", get(read).put(update).layer(DefaultBodyLimit::disable()))
        .route("/prompt-injection/import-codex-agents", post(import_codex))
        .route("/developer-mode", get(read_developer_mode).put(update_developer_mode))
}

async fn read(State(service): State<Arc<Service>>) -> Result<Json<PromptInjectionView>> {
    Ok(Json(service.store.prompt_injection_view().await?))
}

async fn update(
    State(service): State<Arc<Service>>,
    Body(settings): Body<PromptInjectionSettings>,
) -> Result<Json<PromptInjectionView>> {
    Ok(Json(
        service.store.set_prompt_injection_settings(settings).await?,
    ))
}

async fn import_codex(State(service): State<Arc<Service>>) -> Result<Json<CodexAgentsMdImport>> {
    Ok(Json(service.store.import_codex_agents_md().await?))
}

async fn read_developer_mode(
    State(service): State<Arc<Service>>,
) -> Result<Json<PromptInjectionView>> {
    Ok(Json(service.store.prompt_injection_view().await?))
}

async fn update_developer_mode(
    State(service): State<Arc<Service>>,
    Body(update): Body<DeveloperModeUpdate>,
) -> Result<Json<PromptInjectionView>> {
    Ok(Json(
        service.store.set_developer_mode(update.enabled).await?,
    ))
}
