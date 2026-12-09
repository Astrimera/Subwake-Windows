use super::Body;
use crate::engine::Service;
use crate::error::Result;
use crate::extensions::roles::RoleImport;
use crate::imports::chats::ChatImport;
use crate::legacy::ImportRequest;
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{delete, get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

pub fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/projects/{id}/context", get(context))
        .route("/roles", get(roles))
        .route("/roles/import", post(import_role))
        .route("/roles/{id}", delete(remove_role))
        .route("/imports/legacy", post(import_legacy))
        .route("/imports/chats", post(import_chats))
}

#[derive(Deserialize)]
struct ContextQuery {
    directory: Option<String>,
}

async fn context(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(query): Query<ContextQuery>,
) -> Result<Json<Value>> {
    Ok(Json(json!(
        s.store.project_context(&id, query.directory).await?
    )))
}

async fn roles(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(json!({"roles":s.store.roles().await?})))
}

async fn import_role(
    State(s): State<Arc<Service>>,
    Body(body): Body<RoleImport>,
) -> Result<Json<Value>> {
    let role = s.store.import_role(body).await?;
    s.reconcile_tool_sessions().await?;
    Ok(Json(json!(role)))
}

async fn remove_role(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    let result = s.store.remove_role(&id).await?;
    s.reconcile_tool_sessions().await?;
    Ok(Json(result))
}

async fn import_legacy(
    State(s): State<Arc<Service>>,
    Body(body): Body<ImportRequest>,
) -> Result<Json<Value>> {
    Ok(Json(s.store.import_legacy(body).await?))
}
async fn import_chats(
    State(s): State<Arc<Service>>,
    Body(body): Body<ChatImport>,
) -> Result<Json<Value>> {
    Ok(Json(s.store.import_chats(body).await?))
}
