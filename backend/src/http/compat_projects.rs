use super::Body;
use crate::engine::Service;
use crate::error::{Fault, Result};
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
        .route("/projects/{id}/file-matches", get(file_matches))
        .route("/roles", get(roles))
        .route("/roles/validate", post(validate_role))
        .route("/roles/import", post(import_role))
        .route("/roles/{id}", delete(remove_role))
        .route("/imports/legacy", post(import_legacy))
        .route("/imports/chats", post(import_chats))
}

#[derive(Deserialize)]
struct FileQuery {
    #[serde(default)]
    q: String,
    chat_id: Option<String>,
}

async fn file_matches(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(query): Query<FileQuery>,
) -> Result<Json<Value>> {
    // The renderer supplies identifiers only. Resolve the registered directory
    // (or an agent's own worktree) and hold its lease until enumeration ends.
    static SCANS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    if query.q.len() > 512 || query.q.chars().any(char::is_control) {
        return Err(Fault::invalid("invalid file query"));
    }
    let permit = SCANS.acquire().await.map_err(Fault::internal)?;
    let (root, lease) = if let Some(chat_id) = &query.chat_id {
        let chat = s.store.chat(chat_id).await?;
        if chat.project_id.as_deref() != Some(id.as_str()) {
            return Err(Fault::invalid("chat belongs to a different project"));
        }
        s.store.workspace_with_lease(&chat).await?
    } else {
        (s.store.project_root(&id).await?, None)
    };
    let result = tokio::task::spawn_blocking(move || {
        let _guards = (permit, lease);
        crate::files::search::mention_candidates(&root, &query.q)
    })
    .await
    .map_err(Fault::internal)??;
    Ok(Json(result))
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

#[derive(Deserialize)]
struct RoleQuery {
    #[serde(default)]
    with_revision: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RoleDraft {
    content: String,
}

async fn validate_role(Body(body): Body<RoleDraft>) -> Result<Json<Value>> {
    let result = tokio::task::spawn_blocking(move || {
        crate::extensions::roles::validate_draft(&body.content)
    })
    .await
    .map_err(Fault::internal)?;
    Ok(Json(result))
}

async fn import_role(
    State(s): State<Arc<Service>>,
    Query(query): Query<RoleQuery>,
    Body(body): Body<RoleImport>,
) -> Result<Json<Value>> {
    if body.preview && query.with_revision {
        let (role, digest, replaces) = s.store.import_reviewed_role(body).await?;
        let mut view = json!(role);
        view["preview_digest"] = json!(digest);
        view["replaces_existing"] = json!(replaces);
        return Ok(Json(view));
    }
    let preview = body.preview;
    let role = s.store.import_role(body).await?;
    if !preview {
        s.reconcile_tool_sessions().await?;
    }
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
