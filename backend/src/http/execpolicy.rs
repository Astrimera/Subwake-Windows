use super::Body;
use crate::engine::Service;
use crate::error::Result;
use crate::store::execpolicy::ExecPolicySettings;
use axum::{Json, Router, extract::State, routing::get};
use serde_json::{Value, json};
use std::sync::Arc;

pub fn routes() -> Router<Arc<Service>> {
    Router::new().route("/execpolicy", get(read).put(update))
}

async fn read(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.execpolicy().await?)))
}

async fn update(
    State(s): State<Arc<Service>>,
    Body(body): Body<ExecPolicySettings>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.save_execpolicy(body).await?)))
}
