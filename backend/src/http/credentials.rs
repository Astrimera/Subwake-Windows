use super::Body;
use crate::engine::Service;
use crate::error::Result;
use crate::store::credentials::{CredentialPatch, CredentialSummary, CredentialUpsert};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{get, put},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;

pub fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/credentials", get(list).post(upsert))
        .route("/credentials/{id}", put(update).delete(remove))
}

#[derive(Deserialize)]
struct CredentialQuery {
    chat_id: Option<String>,
}

#[derive(Serialize)]
struct Entries<T> {
    items: Vec<T>,
}

async fn list(
    State(s): State<Arc<Service>>,
    Query(query): Query<CredentialQuery>,
) -> Result<Json<Entries<CredentialSummary>>> {
    Ok(Json(Entries {
        items: s.store.credentials(query.chat_id.as_deref()).await?,
    }))
}

async fn upsert(
    State(s): State<Arc<Service>>,
    Body(input): Body<CredentialUpsert>,
) -> Result<Json<CredentialSummary>> {
    Ok(Json(s.store.upsert_credential(input).await?))
}

async fn update(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(input): Body<CredentialPatch>,
) -> Result<Json<CredentialSummary>> {
    Ok(Json(s.store.update_credential(&id, input).await?))
}

#[derive(Deserialize)]
struct DeleteQuery {
    expected_updated_at: Option<i64>,
}

async fn remove(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(query): Query<DeleteQuery>,
) -> Result<Json<Value>> {
    s.store
        .delete_credential(&id, query.expected_updated_at)
        .await?;
    Ok(Json(json!({"ok": true})))
}
