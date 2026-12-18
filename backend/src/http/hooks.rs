use super::{Body, execpolicy::RuleQuery};
use crate::engine::Service;
use crate::error::Result;
use crate::extensions::hooks::{HookSettings, ProjectHooks};
use axum::extract::{Path, Query};
use axum::{Json, Router, extract::State, routing::get};
use serde::Deserialize;
use std::sync::Arc;

pub fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/hooks", get(get_hooks).put(put_hooks))
        .route(
            "/projects/{id}/hooks",
            get(project_hooks).put(grant).delete(revoke),
        )
}

async fn get_hooks(
    State(service): State<Arc<Service>>,
    Query(query): Query<RuleQuery>,
) -> Result<Json<serde_json::Value>> {
    query.response(service.store.hook_settings().await?)
}

async fn put_hooks(
    State(service): State<Arc<Service>>,
    Query(query): Query<RuleQuery>,
    Body(settings): Body<HookSettings>,
) -> Result<Json<serde_json::Value>> {
    query.response(
        service
            .store
            .save_hook_settings(settings, query.expected_revision.as_deref())
            .await?,
    )
}

#[derive(Deserialize)]
struct Grant {
    revision: String,
}

async fn project_hooks(
    State(service): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<ProjectHooks>> {
    Ok(Json(service.store.project_hook_status(&id).await?))
}
async fn grant(
    State(service): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(grant): Body<Grant>,
) -> Result<Json<serde_json::Value>> {
    service
        .store
        .set_project_hooks(&id, Some(&grant.revision))
        .await?;
    Ok(Json(serde_json::json!({"ok":true})))
}
async fn revoke(
    State(service): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    service.store.set_project_hooks(&id, None).await?;
    Ok(Json(serde_json::json!({"ok":true})))
}
