use super::Body;
use crate::engine::Service;
use crate::error::Result;
use crate::extensions::Skill;
use crate::store::{
    responsibilities::{
        NewResponsibility, Responsibility, ResponsibilityView, UpdateResponsibility, WorkRun,
    },
    work_memory::{MemoryEdit, NewMemory, WorkMemory, WorkNote, WorkSkill},
};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{get, post, put},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;

pub fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/responsibilities", get(list).post(create))
        .route("/responsibilities/keep-alive", get(keep_alive))
        .route("/responsibilities/{id}", put(update).delete(remove))
        .route("/responsibilities/{id}/probe-decision", post(decide_probe))
        .route("/responsibilities/{id}/runs", post(run_now))
        .route("/responsibilities/{id}/trial", post(run_trial))
        .route("/responsibilities/{id}/runs/{seq}/replay", post(replay_run))
        .route(
            "/responsibilities/{id}/webhook-secret",
            post(rotate_webhook_secret),
        )
        .route("/responsibilities/{id}/notes", post(note))
        .route("/responsibilities/{id}/skill", post(skill))
        .route("/work-memories", get(memories).post(remember))
        .route("/work-memories/{id}", put(edit_memory).delete(forget))
}

#[derive(Serialize)]
struct Entries<T> {
    items: Vec<T>,
}

async fn list(State(s): State<Arc<Service>>) -> Result<Json<Entries<ResponsibilityView>>> {
    Ok(Json(Entries {
        items: s.store.responsibilities().await?,
    }))
}

async fn create(
    State(s): State<Arc<Service>>,
    agent: Option<axum::Extension<super::agent_app::AgentRequest>>,
    Body(input): Body<NewResponsibility>,
) -> Result<Json<Responsibility>> {
    if agent.is_some() {
        return Err(crate::error::Fault::invalid(
            "use propose_responsibility for user-requested schedules; custom delivery requires desktop confirmation",
        ));
    }
    Ok(Json(s.store.create_responsibility(input).await?))
}

async fn update(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    agent: Option<axum::Extension<super::agent_app::AgentRequest>>,
    Body(input): Body<UpdateResponsibility>,
) -> Result<Json<Responsibility>> {
    if agent.is_some() && (input.paused != Some(true)
        || input.plan.is_some() || input.local_delivery.is_some()) {
        return Err(crate::error::Fault::invalid(
            "changing a plan, resuming it or changing its delivery route requires desktop confirmation",
        ));
    }
    Ok(Json(s.store.update_responsibility(&id, input).await?))
}

#[derive(Deserialize)]
struct ResponsibilityVersion {
    expected_updated_at: Option<i64>,
}

async fn remove(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(version): Query<ResponsibilityVersion>,
) -> Result<Json<Value>> {
    for run_id in s.store.delete_responsibility(&id, version.expected_updated_at).await? {
        s.interrupt_cancelled_run(&run_id).await;
    }
    Ok(Json(json!({"ok": true})))
}

async fn keep_alive(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(
        json!({"needed":s.store.background_service_needed().await?}),
    ))
}

async fn decide_probe(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(input): Body<crate::store::probe_approval::ProbeDecision>,
) -> Result<Json<Value>> {
    s.store.decide_probe_slot(&id, input).await?;
    Ok(Json(json!({"ok": true})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RequestId {
    request_id: String,
}

async fn run_now(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(input): Body<RequestId>,
) -> Result<Json<WorkRun>> {
    Ok(Json(
        s.store.run_responsibility(&id, &input.request_id).await?,
    ))
}

async fn run_trial(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(input): Body<RequestId>,
) -> Result<Json<WorkRun>> {
    Ok(Json(
        s.store
            .run_responsibility_with_cause(&id, &input.request_id, "trial")
            .await?,
    ))
}

async fn replay_run(
    State(s): State<Arc<Service>>,
    Path((id, seq)): Path<(String, i64)>,
    Body(input): Body<RequestId>,
) -> Result<Json<WorkRun>> {
    Ok(Json(
        s.store
            .replay_responsibility_run(&id, seq, &input.request_id)
            .await?,
    ))
}

async fn rotate_webhook_secret(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(version): Query<ResponsibilityVersion>,
) -> Result<Json<Value>> {
    let secret = s.store.rotate_webhook_if_unchanged(&id, version.expected_updated_at).await?;
    Ok(Json(json!({
        "ok": true,
        "responsibility_id": id,
        "secret": secret,
        "webhook_path": format!("/webhooks/responsibilities/{id}")
    })))
}

async fn note(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(input): Body<WorkNote>,
) -> Result<Json<WorkMemory>> {
    Ok(Json(s.store.adjust_responsibility(id, input).await?))
}

async fn skill(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(input): Body<WorkSkill>,
) -> Result<Json<Skill>> {
    Ok(Json(s.store.save_responsibility_skill(&id, input).await?))
}

#[derive(serde::Deserialize)]
struct MemoryQuery {
    chat_id: Option<String>,
}

async fn memories(
    State(s): State<Arc<Service>>,
    axum::extract::Query(query): axum::extract::Query<MemoryQuery>,
) -> Result<Json<Entries<WorkMemory>>> {
    Ok(Json(Entries {
        items: match query.chat_id {
            Some(id) => s.store.memory_for_chat(&id).await?,
            None => s.store.work_memories().await?,
        },
    }))
}

async fn remember(
    State(s): State<Arc<Service>>,
    agent: Option<axum::Extension<super::agent_app::AgentRequest>>,
    Body(mut input): Body<NewMemory>,
) -> Result<Json<WorkMemory>> {
    input.from_agent = agent.is_some();
    Ok(Json(s.store.remember(input).await?))
}

async fn edit_memory(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    agent: Option<axum::Extension<super::agent_app::AgentRequest>>,
    Body(mut input): Body<MemoryEdit>,
) -> Result<Json<WorkMemory>> {
    input.from_agent = agent.is_some();
    Ok(Json(s.store.edit_work_memory(&id, input).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ForgetQuery {
    expected_revision: Option<i64>,
}

async fn forget(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    agent: Option<axum::Extension<super::agent_app::AgentRequest>>,
    axum::extract::Query(q): axum::extract::Query<ForgetQuery>,
) -> Result<Json<Value>> {
    s.store.forget_work_memory(&id, q.expected_revision, agent.is_some()).await?;
    Ok(Json(json!({"ok":true})))
}
