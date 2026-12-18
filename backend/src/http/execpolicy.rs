use super::Body;
use crate::engine::Service;
use crate::error::Result;
use crate::store::execpolicy::ExecPolicySettings;
use axum::{
    Json, Router,
    extract::{Query, State},
    routing::get,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;

pub fn routes() -> Router<Arc<Service>> {
    Router::new().route("/execpolicy", get(read).put(update))
}

#[derive(Deserialize)]
pub(super) struct RuleQuery {
    #[serde(default)]
    with_revision: bool,
    pub expected_revision: Option<String>,
}

impl RuleQuery {
    pub(super) fn response(&self, settings: impl Serialize) -> Result<Json<Value>> {
        if self.with_revision {
            let revision = crate::types::digest(&serde_json::to_vec(&settings)?);
            return Ok(Json(json!({"settings":settings,"revision":revision})));
        }
        Ok(Json(json!(settings)))
    }
}

async fn read(
    State(s): State<Arc<Service>>,
    Query(query): Query<RuleQuery>,
) -> Result<Json<Value>> {
    query.response(s.store.execpolicy().await?)
}

async fn update(
    State(s): State<Arc<Service>>,
    Query(query): Query<RuleQuery>,
    Body(body): Body<ExecPolicySettings>,
) -> Result<Json<Value>> {
    query.response(
        s.store
            .save_execpolicy(body, query.expected_revision.as_deref())
            .await?,
    )
}
