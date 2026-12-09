use crate::engine::Service;
use crate::error::Result;
use crate::extensions::oauth::Callback;
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use serde_json::{Value, json};
use std::sync::Arc;

pub fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route(
            "/extensions/mcp_servers/{id}/oauth",
            get(status).delete(disconnect),
        )
        .route("/extensions/mcp_servers/{id}/oauth/start", post(start))
        .route("/extensions/mcp_servers/{id}/probe", post(probe))
}

async fn status(
    State(service): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(service.store.oauth_status(&id).await?))
}

async fn start(State(service): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(json!(
        service
            .oauth
            .start(&service.store, &service.client, &id)
            .await?
    )))
}

async fn disconnect(
    State(service): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    let status = service.oauth.disconnect(&service.store, &id).await?;
    service.reconcile_tool_sessions().await?;
    Ok(Json(status))
}

async fn probe(State(service): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(service.store.probe_mcp(&id, &service.client).await?))
}

pub async fn callback(
    State(service): State<Arc<Service>>,
    Query(params): Query<Callback>,
) -> impl IntoResponse {
    let result = service
        .oauth
        .finish(&service.store, &service.client, params)
        .await;
    let (status, text) = match result {
        Ok(()) => (
            StatusCode::OK,
            "Subwake connected the MCP server. You can close this tab.",
        ),
        Err(error) => {
            tracing::info!(code = error.code, "MCP OAuth callback did not complete");
            (
                StatusCode::BAD_REQUEST,
                "Subwake could not complete MCP authorization. Return to Subwake and try again.",
            )
        }
    };
    (
        status,
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
        ],
        text,
    )
}
