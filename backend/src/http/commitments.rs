//! Authenticated local follow-up cards. Agent tools use the same store
//! transactions with an explicit run and cannot acknowledge or claim cards.
use super::Body;
use crate::engine::Service;
use crate::error::{Fault, Result};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

pub(super) fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/commitments", get(list).post(create))
        .route("/commitments/{id}", get(detail))
        .route("/commitments/{id}/actions", post(act))
        .route("/commitment-deliveries", get(deliveries))
        .route("/commitment-deliveries/{id}/{change_seq}/ack", post(ack))
        .route(
            "/commitment-deliveries/{id}/{change_seq}/claim-popup",
            post(claim_popup),
        )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListQuery {
    kind: Option<String>,
    scope_id: Option<String>,
    q: Option<String>,
    filter: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeliveryQuery {
    after: Option<i64>,
    limit: Option<i64>,
    #[serde(default)]
    unread_only: bool,
}

async fn list(State(s): State<Arc<Service>>, Query(q): Query<ListQuery>) -> Result<Json<Value>> {
    let filter = q.filter.as_deref().unwrap_or("all");
    let offset = q.offset.unwrap_or(0);
    let limit = q.limit.unwrap_or(50);
    if !matches!(filter, "all" | "active" | "history") || offset < 0 || !(1..=100).contains(&limit)
    {
        return Err(Fault::invalid(
            "use filter=all|active|history, offset>=0 and limit=1..100",
        ));
    }
    Ok(Json(
        s.store
            .search_commitments(
                filter,
                limit,
                offset,
                q.kind.as_deref(),
                q.scope_id.as_deref(),
                q.q.as_deref(),
            )
            .await?,
    ))
}

async fn detail(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(s.store.commitment(&id).await?))
}

async fn create(State(s): State<Arc<Service>>, Body(input): Body<Value>) -> Result<Json<Value>> {
    Ok(Json(s.store.create_commitment(input, None).await?))
}

async fn act(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(input): Body<Value>,
) -> Result<Json<Value>> {
    let result = s.store.act_on_commitment(&id, input, None).await?;
    if let Some(requested) = result["execution"]["requested"].as_array() {
        for id in requested.iter().filter_map(Value::as_str) {
            s.interrupt_cancelled_run(id).await;
        }
    }
    Ok(Json(result))
}

async fn deliveries(
    State(s): State<Arc<Service>>,
    Query(q): Query<DeliveryQuery>,
) -> Result<Json<Value>> {
    let after = q.after.unwrap_or(0);
    let limit = q.limit.unwrap_or(100);
    if after < 0 || !(1..=100).contains(&limit) {
        return Err(Fault::invalid("use after>=0 and limit=1..100"));
    }
    let rows = if q.unread_only {
        s.store.unread_commitment_deliveries(after, limit).await?
    } else {
        s.store.commitment_deliveries(after, limit).await?
    };
    Ok(Json(rows))
}

async fn ack(
    State(s): State<Arc<Service>>,
    Path((id, change_seq)): Path<(String, i64)>,
) -> Result<Json<Value>> {
    Ok(Json(s.store.ack_commitment(&id, change_seq).await?))
}

async fn claim_popup(
    State(s): State<Arc<Service>>,
    Path((id, change_seq)): Path<(String, i64)>,
) -> Result<Json<Value>> {
    Ok(Json(s.store.claim_commitment_popup(&id, change_seq).await?))
}
