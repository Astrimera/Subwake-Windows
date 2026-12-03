use super::Body;
use crate::engine::Service;
use crate::error::Result;
use crate::store::agent_architecture::AgentArchitectureSettings;
use axum::{Json, Router, extract::State, routing::get};
use std::sync::Arc;

pub(super) fn routes() -> Router<Arc<Service>> {
    Router::new().route("/agent-architecture", get(read).put(update))
}

async fn read(State(service): State<Arc<Service>>) -> Result<Json<AgentArchitectureSettings>> {
    Ok(Json(service.store.agent_architecture().await?))
}

async fn update(
    State(service): State<Arc<Service>>,
    Body(settings): Body<AgentArchitectureSettings>,
) -> Result<Json<AgentArchitectureSettings>> {
    Ok(Json(service.store.set_agent_architecture(settings).await?))
}
