use crate::engine::Service;
use crate::error::{Fault, Result};
use crate::provider::chatgpt::LoginOptions;
use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, State},
    routing::{delete, get, post},
};
use serde_json::{Value, json};
use std::sync::Arc;

pub fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/auth/chatgpt", get(status).delete(disconnect))
        .route("/auth/chatgpt/login/start", post(start_login))
        .route("/auth/chatgpt/login/cancel", post(cancel_login))
        .route("/auth/chatgpt/models/sync", post(sync_models))
        .route(
            "/auth/chatgpt/accounts/{id}/activate",
            post(activate_account),
        )
        .route("/auth/chatgpt/accounts/{id}/resume", post(resume_account))
        .route("/auth/chatgpt/accounts/{id}", delete(remove_account))
}

async fn status(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(service.store.chatgpt_status(&service.chatgpt).await?))
}

async fn start_login(State(service): State<Arc<Service>>, bytes: Bytes) -> Result<Json<Value>> {
    let options = if bytes.iter().all(u8::is_ascii_whitespace) {
        LoginOptions::default()
    } else {
        serde_json::from_slice(&bytes).map_err(|_| Fault::invalid("Invalid sign-in options"))?
    };
    let started = service
        .chatgpt
        .start_login(service.store.clone(), service.client.clone(), options)
        .await?;
    Ok(Json(json!(started)))
}

async fn cancel_login(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(service.chatgpt.cancel_login(&service.store).await?))
}

async fn sync_models(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(
        service.store.sync_chatgpt_models(&service.client).await?,
    ))
}

async fn disconnect(State(service): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(
        service
            .store
            .sign_out_chatgpt(&service.client, &service.chatgpt, None)
            .await?,
    ))
}

async fn activate_account(
    State(service): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(
        service
            .store
            .activate_chatgpt_account(&service.client, &service.chatgpt, &id)
            .await?,
    ))
}

async fn resume_account(
    State(service): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(
        service
            .store
            .resume_chatgpt_account(&service.client, &id)
            .await?,
    ))
}

async fn remove_account(
    State(service): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(
        service
            .store
            .sign_out_chatgpt(&service.client, &service.chatgpt, Some(&id))
            .await?,
    ))
}
