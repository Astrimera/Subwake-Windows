//! Point-in-time observations only. Never resume the CLI, send it input, or
//! refresh its idle timer just because a supervisor checked on a task.
use super::chat::ChatAccess;
use crate::acp::CliActiveTurn;
use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::{Chat, now};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};
use std::time::Duration;

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct Filter {
    task_id: Option<String>,
    chat_id: Option<String>,
    worker_id: Option<String>,
}

impl Filter {
    fn matches(&self, turn: &CliActiveTurn) -> bool {
        self.task_id.as_ref().is_none_or(|id| *id == turn.task_id)
            && self
                .chat_id
                .as_ref()
                .is_none_or(|id| Some(id) == turn.chat_id.as_ref())
            && self
                .worker_id
                .as_ref()
                .is_none_or(|id| *id == turn.worker_id)
    }
}

// Re-check ownership on each read. A project manager stays project-scoped
// even in full-access mode. Standalone /cli/run calls have no owning chat.
async fn visible(
    store: &Store,
    chat: &Chat,
    access: ChatAccess,
    task: &str,
    target: Option<&str>,
    project: Option<&str>,
) -> Result<bool> {
    if chat.id == "top" && chat.kind == "top" {
        return Ok(true);
    }
    let Some(target) = target else {
        return Ok(false);
    };
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM chats c LEFT JOIN projects p ON p.id=c.project_id
          WHERE c.id=?1 AND COALESCE(c.project_id,'__global__')=COALESCE(?2,'__global__')
          AND CASE WHEN ?3 THEN p.manager_chat_id=?4
                   ELSE c.id=?4 OR c.parent_id=?4 OR EXISTS(
                       SELECT 1 FROM tasks t WHERE t.id=?5 AND t.source_chat_id=?4 AND t.target_chat_id=c.id)
              END)"
    ).bind(target).bind(project).bind(access == ChatAccess::ManagedProject)
     .bind(&chat.id).bind(task).fetch_one(&store.pool).await?)
}

fn live(turn: &CliActiveTurn, at: i64, detail: bool) -> Value {
    let seconds = |since: i64| (at.saturating_sub(since).max(0) / 1000) as u64;
    let elapsed = seconds(turn.started_at);
    let idle = seconds(turn.last_activity_at);
    let idle_left =
        (turn.idle_timeout_secs > 0).then(|| turn.idle_timeout_secs.saturating_sub(idle));
    let state = if turn.background_tasks.is_some() {
        "waiting_background"
    } else if idle_left.is_some_and(|left| left <= turn.idle_timeout_secs / 4) {
        "approaching_idle_timeout"
    } else {
        "running"
    };
    let mut row = json!({
        "active":true,"state":state,"task_id":turn.task_id,"chat_id":turn.chat_id,
        "project_id":turn.project_id,"run_id":turn.run_id,"worker_id":turn.worker_id,
        "worker_name":turn.worker_name,"protocol":turn.protocol,
        "activity":turn.activity,"step_count":turn.step_count,"output_chars":turn.output_chars,
        "elapsed_secs":elapsed,"idle_secs":idle,"last_activity_at":turn.last_activity_at,
        "idle_remaining_secs":idle_left,"background_tasks":turn.background_tasks,
        "total_remaining_secs":turn.max_timeout_secs.saturating_sub(elapsed)
    });
    if detail {
        row["recent_steps"] = json!(turn.recent_steps);
        if !turn.reply_tail.is_empty() {
            row["partial_reply_tail"] = json!(turn.reply_tail);
        }
    }
    row
}

#[derive(sqlx::FromRow)]
struct LastSession {
    task_id: String,
    worker_id: String,
    worker_name: String,
    protocol: String,
    chat_id: Option<String>,
    project_id: Option<String>,
    pending: bool,
    updated_at: i64,
    last_checkpoint: Option<String>,
    run_id: Option<String>,
    run_state: Option<String>,
    error: Option<String>,
}

async fn last_session(store: &Store, filter: &Filter) -> Result<Option<LastSession>> {
    // Match the exact task (or direct chat) at the time of the checkpoint.
    // A later unrelated run in the same chat cannot describe this turn.
    Ok(sqlx::query_as(
        "SELECT s.task_id,s.worker_id,w.name AS worker_name,w.protocol,
          COALESCE(t.target_chat_id,CASE WHEN s.task_id LIKE 'chat:%' THEN substr(s.task_id,6) END) AS chat_id,
          NULLIF(s.project_id,'__global__') AS project_id,s.pending_prompt_hash IS NOT NULL AS pending,
          s.updated_at,s.last_checkpoint,r.id AS run_id,r.state AS run_state,substr(r.error,1,400) AS error
         FROM acp_sessions s JOIN acp_workers w ON w.id=s.worker_id LEFT JOIN tasks t ON t.id=s.task_id
         LEFT JOIN runs r ON r.id=(
            SELECT rr.id FROM runs rr WHERE rr.created_at<=s.updated_at AND
              ((rr.task_id=t.id AND rr.chat_id=t.target_chat_id)
               OR (rr.task_id IS NULL AND s.task_id='chat:'||rr.chat_id))
            ORDER BY rr.seq DESC LIMIT 1)
         WHERE (?1 IS NULL OR s.task_id=?1)
           AND (?2 IS NULL OR s.task_id='chat:'||?2 OR t.target_chat_id=?2)
           AND (?3 IS NULL OR s.worker_id=?3)
         ORDER BY s.updated_at DESC LIMIT 1")
        .bind(filter.task_id.as_deref()).bind(filter.chat_id.as_deref())
        .bind(filter.worker_id.as_deref()).fetch_optional(&store.pool).await?)
}

// agy writes a local summary even while its root process is quiet. Do not
// read prompts, previews or transcripts. The index is optional and may lag.
#[derive(sqlx::FromRow, serde::Serialize)]
struct AgyStatus {
    is_root: bool,
    status: Option<String>,
    step_count: Option<i64>,
    last_modified_time: Option<String>,
    not_fully_idle: Option<bool>,
    killed: Option<bool>,
}

async fn agy_status(path: &std::path::Path, sid: &str) -> sqlx::Result<Vec<AgyStatus>> {
    let opts = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .create_if_missing(false)
        .busy_timeout(Duration::from_millis(75));
    let mut db = SqliteConnection::connect_with(&opts).await?;
    sqlx::query_as(
        "SELECT conversation_id=?1 AS is_root,substr(status,1,80) AS status,
        step_count,substr(last_modified_time,1,48) AS last_modified_time,not_fully_idle,killed
        FROM conversation_summaries WHERE conversation_id=?1 OR parent_conversation_id=?1
        ORDER BY is_root DESC,last_modified_time DESC LIMIT 17",
    )
    .bind(sid)
    .fetch_all(&mut db)
    .await
}

async fn native_status(turn: &CliActiveTurn) -> Option<Value> {
    if turn.worker_kind != "antigravity" || turn.protocol != "cli" {
        return None;
    }
    let sid = turn.external_session_id.as_deref()?;
    if uuid::Uuid::parse_str(sid).ok()?.to_string() != sid {
        return None;
    }
    let path = std::env::home_dir()?.join(".gemini/antigravity-cli/conversation_summaries.db");
    let rows = tokio::time::timeout(Duration::from_millis(350), agy_status(&path, sid))
        .await
        .ok()?
        .ok()?;
    let (root, children) = rows.split_first()?;
    root.is_root
        .then(|| json!({"root":root,"indexed_children":children}))
}

pub(crate) async fn query(
    store: &Store,
    chat: &Chat,
    access: ChatAccess,
    args: &Value,
) -> Result<Value> {
    let filter: Filter = serde_json::from_value(args.clone())
        .map_err(|_| Fault::invalid("expected optional task_id, chat_id or worker_id"))?;
    for id in [&filter.task_id, &filter.chat_id, &filter.worker_id]
        .into_iter()
        .flatten()
    {
        crate::types::nonempty(id, 512, "CLI identifier")?;
    }
    let detail = filter.task_id.is_some() || filter.chat_id.is_some();
    let mut turns = if let Some(task) = filter.task_id.as_deref() {
        store.cli_runtime.snapshot_turn(task).into_iter().collect()
    } else {
        store.cli_active_turns()
    };
    turns.sort_by_key(|turn| std::cmp::Reverse(turn.last_activity_at));
    let at = now();
    let mut rows = Vec::new();
    let mut more = false;
    for turn in turns.iter().filter(|t| filter.matches(t)) {
        if !visible(
            store,
            chat,
            access,
            &turn.task_id,
            turn.chat_id.as_deref(),
            turn.project_id.as_deref(),
        )
        .await?
        {
            continue;
        }
        if rows.len() == 16 {
            more = true;
            break;
        }
        let mut row = live(turn, at, detail);
        if detail && let Some(status) = native_status(turn).await {
            row["antigravity_index"] = status;
        }
        rows.push(row);
    }
    if rows.is_empty()
        && detail
        && let Some(s) = last_session(store, &filter).await?
        && visible(
            store,
            chat,
            access,
            &s.task_id,
            s.chat_id.as_deref(),
            s.project_id.as_deref(),
        )
        .await?
        && !store.cli_runtime.is_active(&s.task_id)
    {
        rows.push(json!({
            "task_id":s.task_id,"chat_id":s.chat_id,"project_id":s.project_id,
            "worker_id":s.worker_id,"worker_name":s.worker_name,"protocol":s.protocol,
            "active":false,"state":if s.pending {"interrupted"} else {"inactive"},
            "updated_at":s.updated_at,"last_checkpoint":s.last_checkpoint,
            "run_id":s.run_id,"run_state":s.run_state,"run_error":s.error
        }));
    }
    let mut result = json!({"ok":true,"as_of":at,"turns":rows,"has_more":more});
    crate::store::secret_history::redact_output("cli_progress", &mut result);
    Ok(result)
}

#[cfg(test)]
mod tests;
