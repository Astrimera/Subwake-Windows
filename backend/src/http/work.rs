use super::Body;
use crate::engine::Service;
use crate::error::Result;
use crate::store::{Submission, TaskSpec};
use super::chats::ChatInput;
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    routing::{get, patch, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

pub fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/runs/{id}", get(run))
        .route("/runs/{id}/steer", post(steer).layer(DefaultBodyLimit::disable()))
        .route("/runs/{id}/model", patch(set_model))
        .route("/runs/{id}/cancel", post(cancel))
        .route("/runs/{id}/wake", post(wake))
        .route("/runs/{id}/recovery", get(recovery).post(resolve))
        .route("/runs/{id}/retry", get(retry_ticket).post(retry_model))
        .route("/runs/{id}/diff", get(run_diff))
        .route("/tasks", get(tasks))
        .route("/chats/{id}/tasks", post(delegate))
        .route("/tasks/{id}", get(task))
        .route("/tasks/{id}/reports", get(task_reports))
        .route("/tasks/{id}/continue", post(continue_task))
        .route("/tasks/{id}/follow-up", post(follow_up))
        .route("/tasks/{id}/review", post(review))
        .route("/tasks/{id}/worktree", get(task_worktree))
        .route("/tasks/{id}/worktree/cleanup", post(cleanup_worktree))
        .route("/approvals", get(approvals))
        .route("/approvals/{id}/resolve", post(resolve_approval))
        .route("/terminals", get(list_terminals))
        .route("/terminals/{id}/kill", post(kill_terminal))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Steer {
    request_id: String,
    input: ChatInput,
    #[serde(default)]
    interrupt: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Model {
    model_id: String,
    effort: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Resolve {
    call_id: String,
    action: String,
}

#[derive(Deserialize)]
struct TaskQuery {
    chat_id: Option<String>,
    state: Option<String>,
    cursor: Option<String>,
    limit: Option<i64>,
    include_active: Option<bool>,
}

#[derive(Deserialize)]
struct TaskHistory {
    before: Option<i64>,
    limit: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Review {
    expected_run_id: String,
    note: String,
}

#[derive(Deserialize)]
struct ApprovalQuery {
    pending_only: Option<bool>,
}

#[derive(Deserialize)]
#[serde(tag = "decision", rename_all = "snake_case", deny_unknown_fields)]
enum Approval {
    Approve {
        #[serde(default)]
        remember_prefix: bool,
    },
    Deny,
    Answer { answer: String },
}

async fn run(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.run(&id).await?)))
}
async fn steer(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<Steer>,
) -> Result<Json<Value>> {
    let (input, reference) = body.input.split();
    let run = s.store.steer_with_reference(&id, &body.request_id, input, reference).await?;
    if body.interrupt {
        s.notify_steer_preempt(&id).await;
    }
    Ok(Json(json!(run)))
}
async fn set_model(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<Model>,
) -> Result<Json<Value>> {
    Ok(Json(json!(
        s.store
            .set_model(&id, &body.model_id, body.effort.as_deref())
            .await?
    )))
}
#[derive(Deserialize)]
struct Wake {
    rest_until: Option<i64>,
}
async fn wake(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<Wake>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.wake_persistent(&id, body.rest_until).await?)))
}
async fn cancel(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(json!(s.cancel(&id).await?)))
}
async fn retry_ticket(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(json!({"failure_seq":s.store.model_retry_ticket(&id).await?})))
}
async fn retry_model(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<crate::store::model_retry::ModelRetry>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.retry_model_step(&id, body).await?)))
}
async fn recovery(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(json!({"calls":s.store.uncertain_calls(&id).await?})))
}
async fn run_diff(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    s.store.run(&id).await?;
    Ok(Json(json!(s.store.run_diff(&id).await?)))
}
async fn resolve(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<Resolve>,
) -> Result<Json<Value>> {
    Ok(Json(json!(
        s.store
            .resolve_recovery(&id, &body.call_id, &body.action)
            .await?
    )))
}
async fn tasks(
    State(s): State<Arc<Service>>,
    Query(query): Query<TaskQuery>,
) -> Result<Json<Value>> {
    let limit = query.limit.unwrap_or(100);
    let page = if query.include_active == Some(true)
        && query.chat_id.is_none()
        && query.state.is_none()
        && query.cursor.is_none()
    {
        s.store.monitor_tasks(limit).await?
    } else {
        s.store
            .tasks(
                query.chat_id.as_deref(),
                query.state.as_deref(),
                query.cursor.as_deref(),
                limit,
            )
            .await?
    };
    Ok(Json(
        json!({"tasks":page.rows,"next_cursor":page.next_cursor}),
    ))
}
async fn delegate(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<TaskSpec>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.delegate(&id, None, body).await?)))
}
async fn task(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(query): Query<TaskHistory>,
) -> Result<Json<Value>> {
    Ok(Json(json!({"task":s.store.task(&id).await?,
        "runs":s.store.task_runs(&id,query.before,query.limit.unwrap_or(50)).await?,"evidence":s.store.task_evidence(&id).await?})))
}
async fn task_reports(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(query): Query<TaskHistory>,
) -> Result<Json<Value>> {
    let (reports, next_before) = s
        .store
        .task_reports(&id, query.before, query.limit.unwrap_or(50))
        .await?;
    Ok(Json(json!({"reports":reports,"next_before":next_before})))
}
async fn follow_up(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<Submission>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.follow_up_task(None, &id, body).await?)))
}

async fn continue_task(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<Submission>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.continue_task(&id, body).await?)))
}
async fn review(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<Review>,
) -> Result<Json<Value>> {
    Ok(Json(json!(
        s.store
            .review_task(&id, &body.expected_run_id, None, &body.note)
            .await?
    )))
}
async fn approvals(
    State(s): State<Arc<Service>>,
    Query(query): Query<ApprovalQuery>,
) -> Result<Json<Value>> {
    Ok(Json(
        json!({"approvals":s.store.approvals(query.pending_only.unwrap_or(true)).await?}),
    ))
}
async fn resolve_approval(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<Approval>,
) -> Result<Json<Value>> {
    let run = match body {
        Approval::Approve { remember_prefix } => {
            s.store
                .decide_with_options(&id, true, remember_prefix)
                .await?
        }
        Approval::Deny => s.store.decide(&id, false).await?,
        Approval::Answer { answer } => s.store.answer(&id, &answer).await?,
    };
    Ok(Json(json!(run)))
}

#[derive(Deserialize)]
struct TerminalQuery {
    chat_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KillTerminalBody {
    chat_id: String,
}

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct WorktreeCleanupBody {
    delete_branch: bool,
}

async fn task_worktree(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(json!({"worktree": s.store.task_worktree(&id).await?})))
}

async fn cleanup_worktree(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<WorktreeCleanupBody>,
) -> Result<Json<Value>> {
    Ok(Json(
        s.store
            .cleanup_task_worktree(&id, body.delete_branch)
            .await?,
    ))
}

async fn list_terminals(
    State(s): State<Arc<Service>>,
    Query(query): Query<TerminalQuery>,
) -> Result<Json<Value>> {
    let sessions = s.terminals.list_sessions(query.chat_id.as_deref()).await;
    Ok(Json(json!({"sessions": sessions})))
}

async fn kill_terminal(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<KillTerminalBody>,
) -> Result<Json<Value>> {
    Ok(Json(s.terminals.kill_process(&body.chat_id, &id).await?))
}
