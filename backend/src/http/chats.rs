use super::Body;
use crate::engine::Service;
use crate::error::Result;
use crate::store::{
    ChatChange, ChatFilter, ChatMode, CommitmentRef, ForkRequest, NewChat, RewindRequest, Submission,
};
use crate::types::Input;
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

pub fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route("/projects", get(projects).post(create_project))
        .route("/project-goals", get(project_goals).post(change_goal))
        .route("/project-goals/{id}", get(project_goal))
        .route("/projects/{id}", axum::routing::delete(remove_project))
        .route("/projects/{id}/root", axum::routing::put(relocate_project))
        // Chat settings and one-shot prefixes may contain a full prompt.
        // Ordinary message text and attachments remain subject to Input::validate.
        .route("/chats", get(chats).post(create_chat).layer(DefaultBodyLimit::disable()))
        .route("/chats/{id}", get(chat).patch(change_chat).layer(DefaultBodyLimit::disable()))
        .route("/chats/{id}/messages", get(messages))
        .route("/chats/{id}/messages/delete", post(delete_messages))
        .route("/chats/{id}/messages/undo", get(undo_status).post(undo_delete))
        .route("/chats/{id}/inputs", get(inputs))
        .route("/chats/{id}/runs", get(runs).post(submit).layer(DefaultBodyLimit::disable()))
        .route("/chats/{id}/summary", get(summary).post(refresh_summary))
        .route("/chats/{id}/checkpoints", get(checkpoints))
        .route("/chats/{id}/rewind", post(rewind))
        .route("/chats/{id}/fork", post(fork))
        .route("/chats/{id}/plan", get(chat_plan))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewProject {
    title: Option<String>,
    root: String,
    restore_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RelocateProject {
    previous_root: String,
    root: String,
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
    // Older clients sent an empty DELETE. A nonempty body must still include
    // the exact folder selected by the user, even when retrying.
    let previous_root = if body.is_empty() {
        None
    } else {
        let request: RemoveProject = serde_json::from_slice(&body)
            .map_err(|_| crate::error::Fault::invalid("expected previous_root"))?;
        Some(request.previous_root)
    };
    s.store.remove_project(&id, previous_root.as_deref()).await?;
    Ok(Json(json!({"ok":true})))
}

async fn relocate_project(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<RelocateProject>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.relocate_project(&id, &body.previous_root, body.root).await?)))
}

#[derive(Deserialize)]
struct Filter {
    chat_id: Option<String>,
    mode: Option<ChatMode>,
    project: Option<String>,
    unassigned: Option<bool>,
    search: Option<String>,
    #[serde(default)]
    include_matches: bool,
    archived: Option<bool>,
    cursor: Option<String>,
    limit: Option<i64>,
}

#[derive(Deserialize)]
struct Page {
    #[serde(default)]
    include_detail: bool,
    after: Option<i64>,
    before: Option<i64>,
    limit: Option<i64>,
}

async fn project_goals(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(s.store.project_goals(None).await?))
}

async fn project_goal(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(s.store.goal_detail(&id).await?))
}

async fn change_goal(State(s): State<Arc<Service>>, Json(input): Json<Value>) -> Result<Json<Value>> {
    let result = s.store.change_goal(None, None, input).await?;
    if let Some(key) = result["goal"]["id"].as_str() {
        for run in s.store.cancelled_goal_runs(key).await? {
            s.interrupt_cancelled_run(&run.id).await;
        }
    }
    Ok(Json(result))
}

async fn projects(State(s): State<Arc<Service>>) -> Result<Json<Value>> {
    Ok(Json(json!({"projects":s.store.projects().await?})))
}

async fn create_project(
    State(s): State<Arc<Service>>,
    Body(body): Body<NewProject>,
) -> Result<Json<Value>> {
    let project = match (body.title, body.restore_id.as_deref()) {
        (Some(_), Some(_)) => {
            return Err(crate::error::Fault::invalid("cannot rename while restoring a project"));
        }
        (Some(title), None) => s.store.create_project(title, body.root).await?,
        (None, id) => s.store.open_project_folder(body.root, id).await?,
    };
    Ok(Json(json!(project)))
}

async fn chats(State(s): State<Arc<Service>>, Query(filter): Query<Filter>) -> Result<Json<Value>> {
    let mut page = s
        .store
        .find_chats(ChatFilter {
            chat_id: filter.chat_id.as_deref(),
            project: filter.project.as_deref(),
            unassigned: filter.unassigned.unwrap_or(false),
            search: filter.search.as_deref().unwrap_or(""),
            archived: filter.archived.unwrap_or(false),
            limit: filter.limit,
            cursor: filter.cursor.as_deref(),
            mode: filter.mode,
            ..Default::default()
        })
        .await?;
    if filter.include_matches && let Some(query) = filter.search.as_deref() {
        s.store.add_chat_search_matches(&mut page.rows, query).await?;
    }
    Ok(Json(
        json!({"chats":page.rows,"next_cursor":page.next_cursor}),
    ))
}

#[derive(Deserialize)]
struct ChatCreation {
    request_id: Option<String>,
}

async fn create_chat(
    State(s): State<Arc<Service>>,
    Query(params): Query<ChatCreation>,
    Body(body): Body<NewChat>,
) -> Result<Json<Value>> {
    let chat = match params.request_id {
        Some(key) => s.store.create_chat_once(body, Some(&key)).await?,
        None => s.store.create_chat(body).await?,
    };
    Ok(Json(json!(chat)))
}

#[derive(Deserialize)]
struct ChatDetail {
    #[serde(default)]
    include_context: bool,
    #[serde(default)]
    include_usage: bool,
    #[serde(default)]
    include_workspace: bool,
    context_model: Option<String>,
}

async fn chat(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(query): Query<ChatDetail>,
) -> Result<Json<Value>> {
    let stored = s.store.chat(&id).await?;
    let mut chat = json!(stored);
    if query.include_usage {
        chat["run_usage"] = s.store.latest_run_usage(&id).await?;
    }
    if query.include_workspace && stored.kind == "agent" && stored.project_id.is_some() {
        chat["workspace"] = s.store.agent_workspace(&id).await?;
    }
    if query.include_context {
        let mut usage = s.store.latest_context_usage(&id).await?;
        if usage["history_only"] == true && let Some(model) = &query.context_model {
            usage["model_id"] = json!(model);
        }
        if let Some(last_model) = usage["model_id"].as_str()
            && let Some(model) = s.store.models().await?.into_iter().find(|m| {
                m.id == query.context_model.as_deref().unwrap_or(last_model)
            })
        {
            // Keep the source of the last measurement separate from the selected window.
            usage["window_model_id"] = json!(model.id);
            usage["window"] = json!(model.spec.context_tokens);
            if s.is_codex_mode(&stored).await? {
                // The estimate event is ephemeral. Re-read the same per-workspace
                // configuration as the next turn, without starting a model session.
                let (cwd, trusted) = if let Some(pid) = &stored.project_id {
                    let project = s.store.projects().await?.into_iter().find(|p| &p.id == pid);
                    (s.store.workspace(&stored).await.ok(), project.is_some_and(|p| p.workspace_trusted))
                } else {
                    (None, false)
                };
                let root = s.store.root.clone();
                let limit = tokio::task::spawn_blocking(move || {
                    crate::codex_mode::config::load_codex_config(cwd.as_deref(), trusted, Some(&root), None)
                        .model_auto_compact_token_limit
                })
                .await
                .map_err(crate::error::Fault::internal)?;
                let (trigger, _) = crate::codex_mode::compact::compaction_limits(&model.spec, limit);
                usage["trigger"] = json!(trigger);
            } else {
                use crate::store::agent_architecture::AgentArchitecture;
                let settings = s.store.agent_architecture().await?;
                // Native history can compact earlier as instructions and tools grow.
                if settings.architecture != AgentArchitecture::RollingHistory
                    && !(stored.kind == "top" && settings.architecture == AgentArchitecture::Codex)
                {
                    usage["trigger_ceiling"] = json!(settings.compact_after_tokens
                        .min(model.spec.auto_compact_tokens.unwrap_or(usize::MAX))
                        .min(model.spec.context_tokens));
                }
            }
        }
        chat["context_usage"] = usage;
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
    let limit = page.limit.unwrap_or(100).clamp(1, 1000);
    let mut messages = if let Some(after) = page.after {
        s.store.chat(&id).await?;
        s.store.message_range_asc(&id, after.max(0), page.before.unwrap_or(i64::MAX), limit).await?
    } else {
        s.store.messages(&id, page.before, limit).await?
    };
    for message in &mut messages {
        if let crate::types::Item::Assistant { provider_items, .. } = &mut message.item {
            provider_items.clear();
        }
        crate::store::credentials::redact_item_secrets(&mut message.item);
    }
    let response = if page.include_detail {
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
        json!({"messages":messages,"run_state":run_state,"files":files})
    } else {
        json!({"messages":messages})
    };
    with_card_refs(&s, &id, response, "messages").await
}

// Restore the address for the desktop after reload. Keep the actual reminder
// text and status out of the stored transcript and other history consumers.
async fn with_card_refs(
    s: &Service,
    chat_id: &str,
    mut response: Value,
    page: &str,
) -> Result<Json<Value>> {
    if chat_id != "top" {
        return Ok(Json(response));
    }
    let Some(rows) = response[page].as_array_mut() else {
        return Ok(Json(response));
    };
    let seqs: Vec<_> = rows.iter()
        .filter(|row| row["item"]["type"] == "user")
        .filter_map(|row| row["seq"].as_i64())
        .collect();
    if seqs.is_empty() {
        return Ok(Json(response));
    }
    // Both branches use static indexed predicates. The page name never
    // becomes part of a SQL statement.
    let query = if page == "messages" {
        "SELECT i.message_seq,i.commitment_ref FROM inputs i
         JOIN commitments c ON c.id=json_extract(i.commitment_ref,'$.cid')
         WHERE i.message_seq IN (SELECT value FROM json_each(?))
           AND i.user_authored=1 AND i.rewound=0 AND i.deleted_item_hash IS NULL
           AND i.commitment_ref IS NOT NULL AND c.source_removed=0"
    } else {
        "SELECT i.seq,i.commitment_ref FROM inputs i
         JOIN commitments c ON c.id=json_extract(i.commitment_ref,'$.cid')
         WHERE i.seq IN (SELECT value FROM json_each(?))
           AND i.user_authored=1 AND i.rewound=0 AND i.deleted_item_hash IS NULL
           AND i.commitment_ref IS NOT NULL AND c.source_removed=0"
    };
    let refs: Vec<(i64, String)> = sqlx::query_as(query)
        .bind(serde_json::to_string(&seqs)?)
        .fetch_all(&s.store.pool)
        .await?;
    let mut by_seq: std::collections::HashMap<_, _> = refs.into_iter().collect();
    for row in rows {
        if let Some(seq) = row["seq"].as_i64()
            && let Some(raw) = by_seq.remove(&seq)
        {
            row["item"]["commitment_ref"] = serde_json::from_str(&raw)?;
        }
    }
    Ok(Json(response))
}

async fn delete_messages(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<crate::store::history::DeleteMessages>,
) -> Result<Json<Value>> {
    change_history(s, id, crate::store::history::Action::Delete(body)).await
}

async fn undo_status(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    let mut tx = s.store.pool.begin().await?;
    Ok(Json(crate::store::history::status(&mut tx, &id).await?))
}

async fn undo_delete(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<crate::store::history::Undo>,
) -> Result<Json<Value>> {
    change_history(s, id, crate::store::history::Action::Undo(body)).await
}

async fn change_history(
    s: Arc<Service>,
    id: String,
    action: crate::store::history::Action,
) -> Result<Json<Value>> {
    // History revisions are checked in the consolidation write transaction.
    // Deletion and undo do not wait for a model request to return.
    let mut tx = s.store.write().await?;
    let result = crate::store::history::change(&mut tx, &id, action).await?;
    if result["preview"] == true {
        return Ok(Json(result));
    }
    s.codex.invalidate_history(&id).await?;
    s.world_state.reset_chat(&id).await;
    s.store.commit(tx).await?;
    Ok(Json(result))
}

async fn inputs(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(page): Query<Page>,
) -> Result<Json<Value>> {
    let limit = page.limit.unwrap_or(100);
    let inputs = if page.after.is_some() {
        s.store.input_range(&id, page.after, page.before, limit).await?
    } else {
        s.store.inputs(&id, page.before, limit).await?
    };
    with_card_refs(&s, &id, json!({"inputs":inputs}), "inputs").await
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

/// Only direct HTTP submissions and steers accept a card reference. Internal
/// delegations keep using Input, so quotes cannot follow a forwarded request.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ChatInput {
    text: String,
    #[serde(default)]
    files: Vec<String>,
    injected_prefix: Option<String>,
    commitment_ref: Option<CommitmentRef>,
}

impl ChatInput {
    pub(super) fn split(self) -> (Input, Option<CommitmentRef>) {
        (
            Input {
                text: self.text,
                files: self.files,
                injected_prefix: self.injected_prefix,
            },
            self.commitment_ref,
        )
    }
}

async fn submit(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<Submission<ChatInput>>,
) -> Result<Json<Value>> {
    let (input, reference) = body.input.split();
    let submission = Submission {
        request_id: body.request_id,
        input,
        model_id: body.model_id,
        effort: body.effort,
        max_steps: body.max_steps,
        step_budget: body.step_budget,
    };
    Ok(Json(json!(
        s.store.submit_with_reference(&id, submission, reference).await?
    )))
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

#[cfg(test)]
#[tokio::test]
async fn coordinator_rewind_invalidates_pending_dream_without_waiting_for_it() -> anyhow::Result<()> {
    use crate::store::episodes::DreamEpoch;
    use crate::store::snapshots::RewindMode;

    let dir = tempfile::tempdir()?;
    let store = crate::store::Store::open(dunce::canonicalize(dir.path())?).await?;
    let service = Arc::new(Service::new(
        store,
        1,
        tokio_util::sync::CancellationToken::new(),
        "http://127.0.0.1:9",
    )?);
    let request = |mode| {
        rewind(
            State(service.clone()),
            Path("top".to_owned()),
            Body(RewindRequest {
                target_message_seq: 0,
                mode,
                expected_snapshot_seqs: None,
            }),
        )
    };
    let _guard = service.dream_lock.lock().await;
    let snapshot = DreamEpoch::read(&mut *service.store.pool.acquire().await?).await?;
    let _ = request(RewindMode::Files).await?;
    assert_eq!(service.store.chat("top").await?.history_revision, 0);
    snapshot.verify(&mut *service.store.pool.acquire().await?).await?;
    let _ = request(RewindMode::Conversation).await?;
    assert_eq!(service.store.chat("top").await?.history_revision, 1);
    let mut tx = service.store.write().await?;
    assert_eq!(snapshot.verify(&mut tx).await.unwrap_err().code, "conflict");
    Ok(())
}
