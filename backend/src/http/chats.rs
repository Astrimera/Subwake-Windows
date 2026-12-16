use super::Body;
use crate::engine::Service;
use crate::error::Result;
use crate::store::{
    ChatChange, ChatFilter, ChatMode, ForkRequest, NewChat, RewindRequest, Submission,
};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{delete, get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

pub fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/projects", get(projects).post(create_project))
        .route("/projects/{id}", delete(remove_project))
        .route("/chats", get(chats).post(create_chat))
        .route("/chats/{id}", get(chat).patch(change_chat))
        .route("/chats/{id}/messages", get(messages))
        .route("/chats/{id}/inputs", get(inputs))
        .route("/chats/{id}/runs", get(runs).post(submit))
        .route("/chats/{id}/summary", get(summary).post(refresh_summary))
        .route("/chats/{id}/checkpoints", get(checkpoints))
        .route("/chats/{id}/rewind", post(rewind))
        .route("/chats/{id}/fork", post(fork))
        .route("/chats/{id}/plan", get(chat_plan))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewProject {
    title: String,
    root: String,
}

#[derive(Deserialize)]
struct Filter {
    mode: Option<ChatMode>,
    project: Option<String>,
    search: Option<String>,
    archived: Option<bool>,
    cursor: Option<String>,
    limit: Option<i64>,
}

#[derive(Deserialize)]
struct Page {
    #[serde(default)]
    include_detail: bool,
    before: Option<i64>,
    limit: Option<i64>,
}

async fn projects(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(json!({"projects":s.store.projects().await?})))
}

async fn create_project(
    State(s): State<Arc<Service>>,
    Body(body): Body<NewProject>,
) -> Result<Json<Value>> {
    Ok(Json(json!(
        s.store.create_project(body.title, body.root).await?
    )))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RemoveProject {
    previous_root: String,
}

async fn remove_project(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    body: axum::body::Bytes,
) -> Result<Json<Value>> {
    if body.is_empty() {
        s.store.remove_project(&id).await?;
    } else {
        let request: RemoveProject = serde_json::from_slice(&body)
            .map_err(|_| crate::error::Fault::invalid("expected previous_root"))?;
        s.store.remove_project_if_current(&id, Some(&request.previous_root)).await?;
    }
    Ok(Json(json!({"ok":true})))
}

async fn chats(State(s): State<Arc<Service>>, Query(filter): Query<Filter>) -> Result<Json<Value>> {
    let page = s
        .store
        .find_chats(ChatFilter {
            project: filter.project.as_deref(),
            search: filter.search.as_deref().unwrap_or(""),
            archived: filter.archived.unwrap_or(false),
            limit: filter.limit,
            cursor: filter.cursor.as_deref(),
            mode: filter.mode,
            ..Default::default()
        })
        .await?;
    Ok(Json(
        json!({"chats":page.rows,"next_cursor":page.next_cursor}),
    ))
}

async fn create_chat(
    State(s): State<Arc<Service>>,
    Body(body): Body<NewChat>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.create_chat(body).await?)))
}

#[derive(Deserialize)]
struct ChatDetail {
    #[serde(default)]
    include_context: bool,
}

async fn chat(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(query): Query<ChatDetail>,
) -> Result<Json<Value>> {
    let mut chat = json!(s.store.chat(&id).await?);
    if query.include_context {
        chat["context_usage"] = s.store.latest_context_usage(&id).await?;
    }
    Ok(Json(chat))
}

async fn change_chat(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<ChatChange>,
) -> Result<Json<Value>> {
    let settings_changed = body.settings.is_some();
    let chat = s.store.change_chat(&id, body).await?;
    if settings_changed {
        s.reconcile_tool_sessions().await?;
    }
    Ok(Json(json!(chat)))
}

async fn messages(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(page): Query<Page>,
) -> Result<Json<Value>> {
    let mut messages = s
        .store
        .messages(&id, page.before, page.limit.unwrap_or(100))
        .await?;
    for message in &mut messages {
        if let crate::types::Item::Assistant { provider_items, .. } = &mut message.item {
            provider_items.clear();
        }
        crate::store::credentials::redact_item_secrets(&mut message.item);
    }
    if page.include_detail {
        let file_ids: Vec<_> = messages
            .iter()
            .filter_map(|message| match &message.item {
                crate::types::Item::User { files, .. } => Some(files),
                _ => None,
            })
            .flatten()
            .map(String::as_str)
            .collect();
        let (run_state, files) = tokio::try_join!(
            s.store.chat_run_state(&id),
            s.store.message_files(&id, &file_ids),
        )?;
        return Ok(Json(json!({"messages":messages,"run_state":run_state,"files":files})));
    }
    Ok(Json(json!({"messages":messages})))
}

async fn inputs(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(page): Query<Page>,
) -> Result<Json<Value>> {
    Ok(Json(
        json!({"inputs":s.store.inputs(&id,page.before,page.limit.unwrap_or(100)).await?}),
    ))
}

async fn runs(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(page): Query<Page>,
) -> Result<Json<Value>> {
    s.store.chat(&id).await?;
    Ok(Json(
        json!({"runs":s.store.runs(Some(&id),page.before,page.limit.unwrap_or(50)).await?}),
    ))
}

async fn submit(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<Submission>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.submit(&id, body).await?)))
}

async fn summary(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(json!(s.prompt_summary(&id).await?)))
}

async fn checkpoints(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(json!({"checkpoints": s.store.chat_checkpoints(&id).await?})))
}

async fn rewind(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<RewindRequest>,
) -> Result<Json<Value>> {
    let result = {
        let _guard = s.writes.lock().await;
        s.store.rewind_chat(&id, body).await?
    };
    s.world_state.reset_chat(&id).await;
    s.codex.reset_chat(&id).await;
    Ok(Json(result))
}

async fn fork(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<ForkRequest>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.fork_chat(&id, body).await?)))
}

async fn chat_plan(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    s.store.chat(&id).await?;
    Ok(Json(json!({"plan": s.store.chat_plan(&id).await?})))
}

async fn refresh_summary(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.refresh_prompt_summary(&id).await?)))
}
