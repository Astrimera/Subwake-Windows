//! User-initiated retry of a failed provider step. Keep the original run, input
//! receipts and completed tool results. The durable event sequence is a single-use
//! ticket for this exact failure; pruning events simply expires old tickets.
use super::{Store, events::run_event, requests, require_chat, runs};
use crate::error::{Fault, Result};
use crate::types::{Run, digest};
use serde::Deserialize;
use serde_json::json;
use sqlx::SqliteConnection;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ModelRetry {
    pub failure_seq: i64,
    pub model_id: String,
    pub effort: Option<String>,
}

/// Require the latest direct turn and the same visible history and workspace.
/// Never replay an interrupted tool or a background delivery as a user turn.
async fn source(db: &mut SqliteConnection, run: &Run) -> Result<Option<String>> {
    if run.task_id.is_some()
        || run.wakeup_cause.is_some()
        || run.answer_ready
        || run.cancel_requested
        || run.awaiting_reports
        || run.silent
        || (run.max_steps > 0 && run.steps >= run.max_steps)
    {
        return Ok(None);
    }
    let chat = require_chat(db, &run.chat_id).await?;
    if chat.archived
        || chat.is_responsibility
        || chat.kind == "agent"
        || chat.settings.acp_worker_id.is_some()
    {
        return Ok(None);
    }
    let allowed: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM inputs WHERE run_id=?1 AND user_authored=1 AND message_seq IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM inputs WHERE run_id=?1 AND
            (user_authored=0 OR rewound=1 OR deleted_item_hash IS NOT NULL OR commitment_ref IS NOT NULL OR message_seq IS NULL))
        AND NOT EXISTS(SELECT 1 FROM calls WHERE run_id=?1 AND state<>'done')
        AND NOT EXISTS(SELECT 1 FROM approvals WHERE run_id=?1 AND state='pending')
        AND NOT EXISTS(SELECT 1 FROM tasks WHERE supervisor_run_id=?1)
        AND NOT EXISTS(SELECT 1 FROM responsibility_run_context WHERE run_id=?1)
        AND NOT EXISTS(SELECT 1 FROM qq_bridge_incoming WHERE run_id=?1)
        AND NOT EXISTS(SELECT 1 FROM runs WHERE chat_id=?2 AND id<>?1 AND
            (seq>?3 OR state NOT IN ('failed','cancelled','succeeded')))",
    )
    .bind(&run.id)
    .bind(&run.chat_id)
    .bind(run.seq)
    .fetch_one(&mut *db)
    .await?;
    if !allowed {
        return Ok(None);
    }
    let root = if let Some(id) = chat.project_id.as_deref() {
        let path: Option<String> = sqlx::query_scalar(
            "SELECT root FROM projects WHERE id=? AND workspace_trusted=1 AND NOT EXISTS
             (SELECT 1 FROM preferences WHERE key='project_removed:'||projects.id)",
        )
        .bind(id)
        .fetch_optional(&mut *db)
        .await?;
        let Some(path) = path else { return Ok(None) };
        Some(path)
    } else {
        None
    };
    let through: i64 =
        sqlx::query_scalar("SELECT COALESCE(MAX(seq),0) FROM messages WHERE chat_id=?")
            .bind(&run.chat_id)
            .fetch_one(db)
            .await?;
    Ok(Some(digest(&serde_json::to_vec(&(
        chat.history_revision,
        through,
        root,
        run.steps,
        &run.model_id,
        &run.effort,
    ))?)))
}

pub(super) async fn mark_failure(db: &mut SqliteConnection, run: &Run) -> Result<()> {
    let Some(stamp) = source(db, run).await? else {
        return Ok(());
    };
    let started: Option<i64> = sqlx::query_scalar(
        "SELECT json_extract(data,'$.step') FROM events
         WHERE chat_id=? AND kind='model.started' AND run_id=? ORDER BY seq DESC LIMIT 1",
    )
    .bind(&run.chat_id)
    .bind(&run.id)
    .fetch_optional(&mut *db)
    .await?;
    if started == Some(run.steps + 1) {
        run_event(
            db,
            run,
            "run.model_retry_available",
            json!({"source":stamp}),
        )
        .await?;
    }
    Ok(())
}

async fn ticket(db: &mut SqliteConnection, run: &Run) -> Result<Option<i64>> {
    if run.state != "failed" {
        return Ok(None);
    }
    let event: Option<(i64, Option<String>)> = sqlx::query_as(
        "SELECT seq,json_extract(data,'$.source') FROM events WHERE chat_id=?
         AND kind IN ('run.model_retry_available','run.state') AND run_id=? ORDER BY seq DESC LIMIT 1",
    )
    .bind(&run.chat_id)
    .bind(&run.id)
    .fetch_optional(&mut *db)
    .await?;
    let Some((seq, Some(expected))) = event else {
        return Ok(None);
    };
    Ok((source(db, run).await?.as_ref() == Some(&expected)).then_some(seq))
}

impl Store {
    pub(crate) async fn model_retry_ticket(&self, id: &str) -> Result<Option<i64>> {
        let mut tx = self.pool.begin().await?;
        let run = runs::require_run(&mut tx, id).await?;
        ticket(&mut tx, &run).await
    }

    pub(crate) async fn retry_model_step(&self, id: &str, request: ModelRetry) -> Result<Run> {
        let mut tx = self.write().await?;
        let run = runs::require_run(&mut tx, id).await?;
        if ticket(&mut tx, &run).await? != Some(request.failure_seq) {
            return Err(Fault::conflict("model retry is no longer available"));
        }
        let chat = require_chat(&mut tx, &run.chat_id).await?;
        let (model, effort) = requests::choose_run_model(
            &mut tx,
            &chat,
            None,
            Some(&request.model_id),
            request.effort.as_deref(),
        )
        .await?;
        if model.id != request.model_id {
            return Err(Fault::conflict("selected model is no longer available"));
        }
        let queued = runs::change_state(&mut tx, &run, "queued", None).await?;
        let active = runs::require_run(&mut tx, id).await?;
        requests::set_model(&mut tx, &active, &model.id, effort.as_deref()).await?;
        run_event(
            &mut tx,
            &run,
            "run.model_retried",
            json!({"failure_seq":request.failure_seq,"queued_seq":queued,"step":run.steps+1}),
        )
        .await?;
        let resumed = runs::require_run(&mut tx, id).await?;
        self.commit(tx).await?;
        Ok(resumed)
    }
}
