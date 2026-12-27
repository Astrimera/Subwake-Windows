use super::Body;
use crate::engine::Service;
use crate::error::Result;
use crate::provider::{
    capabilities::{OverrideInput, probe::ProbeInput},
    registry::{ModelInput, Wire},
    services::ServiceInput,
};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{get, post, put},
};
use serde_json::{Value, json};
use std::sync::Arc;

pub fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/model-services", get(list).post(save))
        .route("/model-services/{id}", put(update).delete(remove))
        .route("/model-services/{id}/discover", get(discover))
        .route("/model-services/{id}/models", post(register))
        .route(
            "/models/{id}/capabilities",
            get(capabilities).put(overrides),
        )
        .route("/models/{id}/capabilities/probe", post(probe))
}
async fn list(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(json!({"services":s.store.model_services().await?})))
}
async fn save(
    State(s): State<Arc<Service>>,
    agent: Option<axum::Extension<super::agent_app::AgentRequest>>,
    Body(input): Body<ServiceInput>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.save_model_service(None, input, agent.is_some()).await?)))
}
async fn update(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    agent: Option<axum::Extension<super::agent_app::AgentRequest>>,
    Body(input): Body<ServiceInput>,
) -> Result<Json<Value>> {
    Ok(Json(json!(
        s.store.save_model_service(Some(&id), input, agent.is_some()).await?
    )))
}
async fn remove(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(s.store.remove_model_service(&id).await?))
}
#[derive(serde::Deserialize)]
struct DirectoryQuery {
    wire: Option<Wire>,
}
async fn discover(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(query): Query<DirectoryQuery>,
) -> Result<Json<Value>> {
    let result = match query.wire {
        Some(wire) => s.store.discover_models_for(&s.client, &id, wire).await?,
        None => s.store.discover_models(&s.client, &id).await?,
    };
    Ok(Json(result))
}
async fn register(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(input): Body<ModelInput>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.link_model(&id, input).await?)))
}
async fn capabilities(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.capabilities(&id).await?)))
}
async fn overrides(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(input): Body<OverrideInput>,
) -> Result<Json<Value>> {
    Ok(Json(json!(
        s.store.set_capability_overrides(&id, input).await?
    )))
}
async fn probe(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(input): Body<ProbeInput>,
) -> Result<Json<Value>> {
    Ok(Json(json!(
        s.store
            .probe_model_capabilities(&s.client, &id, input)
            .await?
    )))
}
