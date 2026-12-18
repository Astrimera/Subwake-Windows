use crate::engine::Service;
use crate::error::{Fault, Result};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, State},
    routing::{delete, get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct ImportCodexBody {
    path: Option<PathBuf>,
    sync_models: Option<bool>,
    keep_active: bool,
}

pub fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/auth/chatgpt", get(status).delete(disconnect))
        .route("/auth/chatgpt/login/start", post(start_login))
        .route("/auth/chatgpt/login/cancel", post(cancel_login))
        .route("/auth/chatgpt/import-codex", post(import_codex))
        .route("/auth/chatgpt/models/sync", post(sync_models))
        .route(
            "/auth/chatgpt/quota",
            get(refresh_quota).post(refresh_quota),
        )
        .route("/auth/chatgpt/accounts/{id}/activate", post(activate_account))
        .route("/auth/chatgpt/accounts/{id}/quota", post(refresh_account_quota))
        .route("/auth/chatgpt/accounts/{id}", delete(remove_account))
}

async fn status(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(service.store.chatgpt_status(&service.chatgpt).await?))
}

async fn start_login(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    let started = service
        .chatgpt
        .start_login(service.store.clone(), service.client.clone())
        .await?;
    Ok(Json(json!(started)))
}

async fn cancel_login(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(service.chatgpt.cancel_login(&service.store).await?))
}

async fn import_codex(State(service): State<Arc<Service>>, bytes: Bytes) -> Result<Json<Value>> {
    let input: ImportCodexBody = if bytes.iter().all(u8::is_ascii_whitespace) {
        ImportCodexBody::default()
    } else {
        serde_json::from_slice(&bytes)
            .map_err(|err| Fault::invalid(format!("invalid import-codex body: {err}")))?
    };
    let sync_models = input.sync_models.unwrap_or(true);
    let result = service
        .store
        .import_codex_chatgpt_auth(
            &service.client,
            &service.chatgpt,
            input.path,
            sync_models,
            input.keep_active,
        )
        .await?;
    Ok(Json(result))
}

async fn sync_models(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(
        service.store.sync_chatgpt_models(&service.client).await?,
    ))
}

async fn refresh_quota(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    let quota = service.store.refresh_chatgpt_quota(&service.client).await?;
    Ok(Json(json!({"quota": quota})))
}

async fn disconnect(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(
        service.store.disconnect_chatgpt(&service.chatgpt).await?,
    ))
}

async fn activate_account(
    State(service): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(
        service
            .store
            .activate_chatgpt_account(&service.client, &id)
            .await?,
    ))
}

async fn refresh_account_quota(
    State(service): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    let quota = service
        .store
        .refresh_chatgpt_quota_for(&service.client, Some(&id))
        .await?;
    Ok(Json(json!({"quota": quota})))
}

async fn remove_account(
    State(service): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(service.store.remove_chatgpt_account(&id).await?))
}
