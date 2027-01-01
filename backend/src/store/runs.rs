use super::{
    Store,
    events::{append, run_event},
    inputs::{apply_inputs, preserve_notices},
    supervision::{
        Report, ReportKind, SuspendDecision, maybe_report_midrun_progress, report,
        suspend_if_pending,
    },
};
use crate::error::{Fault, Result};
use crate::types::{Call, Item, Run, id, now};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::SqliteConnection;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(rename_all = "snake_case")]
pub(crate) enum RunLane {
    Coordinator,
    Manager,
    Execution,
}

#[derive(sqlx::FromRow)]
pub(crate) struct ClaimedRun {
    #[sqlx(flatten)]
    pub run: Run,
    pub lane: RunLane,
}

pub(crate) async fn require_run(db: &mut SqliteConnection, id: &str) -> Result<Run> {
    sqlx::query_as("SELECT * FROM runs WHERE id=?")
        .bind(id)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| Fault::missing("run"))
}

pub(crate) async fn change_state(
    db: &mut SqliteConnection,
    run: &Run,
    state: &str,
    error: Option<&str>,
) -> Result<i64> {
    let awaiting: bool = sqlx::query_scalar(
        "UPDATE runs SET state=?,error=?,updated_at=?,
         awaiting_reports=CASE WHEN ? IN ('succeeded','failed','cancelled') THEN 0 ELSE awaiting_reports END,
         silent=CASE WHEN ? IN ('failed','needs_recovery','cancelled') THEN 0 ELSE silent END
         WHERE id=? RETURNING awaiting_reports",
    )
        .bind(state)
        .bind(error)
        .bind(now())
        .bind(state)
        .bind(state)
        .bind(&run.id)
        .fetch_one(&mut *db)
        .await?;
    if matches!(state, "failed" | "needs_recovery") {
        sqlx::query(
            "UPDATE responsibility_runs SET silent=0, error=COALESCE(?, error) WHERE run_id=?",
        )
        .bind(error)
        .bind(&run.id)
        .execute(&mut *db)
        .await?;
    } else if state == "cancelled" {
        sqlx::query("UPDATE responsibility_runs SET silent=0 WHERE run_id=?")
            .bind(&run.id)
            .execute(&mut *db)
            .await?;
    }
    if matches!(state, "succeeded" | "failed" | "cancelled") {
        sqlx::query("UPDATE runs SET rest_until=NULL, rest_started_at=NULL, up_next=NULL, result_ready=0
                     WHERE id=? AND (rest_until IS NOT NULL OR up_next IS NOT NULL OR result_ready<>0)")
            .bind(&run.id).execute(&mut *db).await?;
        sqlx::query("UPDATE calls SET protected_arguments=NULL WHERE run_id=? AND protected_arguments IS NOT NULL")
            .bind(&run.id)
            .execute(&mut *db)
            .await?;
    }
    if state == "cancelled" {
        let chat_key = format!("chat:{}", run.chat_id);
        let task_key = run.task_id.as_deref().unwrap_or(&chat_key);
        sqlx::query(
            "UPDATE acp_sessions SET pending_prompt_hash=NULL, updated_at=?
             WHERE (task_id=? OR task_id=?) AND pending_prompt_hash IS NOT NULL",
        )
        .bind(now())
        .bind(task_key)
        .bind(&chat_key)
        .execute(&mut *db)
        .await?;
    }
    super::commitments::recurring::on_state(db, run, state, error).await?;
    run_event(
        db,
        run,
        "run.state",
        json!({"state":state,"error":error,"awaiting_reports":awaiting}),
    )
    .await
}

async fn has_active_children(db: &mut SqliteConnection, run_id: &str) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM tasks t
            JOIN runs child ON child.id = t.active_run_id
            WHERE t.supervisor_run_id = ?
              AND child.state NOT IN ('succeeded','failed','cancelled')
        )",
    )
    .bind(run_id)
    .fetch_one(db)
    .await?)
}

/// Bridge a completed or failed run inside an isolated `kind = 'responsibility'`
/// chat back to `top` as a concise notification card (1-4 sentences / links),
/// leaving all patrol prompts, DOM snapshots, and tool logs isolated inside the
/// responsibility chat. Silent runs (`silent = 1` or `[SILENT]`) write zero
/// messages to `top`.
async fn bridge_responsibility_outcome_to_top(
    db: &mut SqliteConnection,
    run: &Run,
    failed_error: Option<&str>,
) -> Result<()> {
    let chat: Option<(bool, String)> =
        sqlx::query_as("SELECT is_responsibility <> 0, title FROM chats WHERE id=?")
            .bind(&run.chat_id)
            .fetch_optional(&mut *db)
            .await?;
    let Some((is_responsibility, chat_title)) = chat else {
        return Ok(());
    };
    if !is_responsibility || crate::im_channels::local_delivery_in(db, &run.id).await? {
        return Ok(());
    }

    let title = run
        .wakeup_cause
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|v| v["title"].as_str().map(str::to_owned))
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(chat_title);

    if let Some(error) = failed_error {
        let clipped_err: String = error.trim().chars().take(400).collect();
        let bridge_text = format!("**[{title} · 执行受阻]**\n{clipped_err}");
        let bridge_item = Item::Assistant {
            text: bridge_text,
            calls: Vec::new(),
            provider_items: Vec::new(),
        };
        let _ = append(db, "top", None, &bridge_item).await?;
        super::events::event(db, "chat.updated", Some("top"), None, None, json!({})).await?;
        return Ok(());
    }

    let is_silent: bool = sqlx::query_scalar("SELECT silent <> 0 FROM runs WHERE id=?")
        .bind(&run.id)
        .fetch_optional(&mut *db)
        .await?
        .unwrap_or(false);
    if is_silent {
        return Ok(());
    }

    let rows: Vec<String> = sqlx::query_scalar(
        "SELECT item FROM messages WHERE chat_id=? AND run_id=? ORDER BY seq DESC LIMIT 12",
    )
    .bind(&run.chat_id)
    .bind(&run.id)
    .fetch_all(&mut *db)
    .await?;

    let mut latest_text: Option<String> = None;
    for raw in rows {
        if let Ok(Item::Assistant { text, .. }) = serde_json::from_str::<Item>(&raw) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                if super::responsibilities::is_silent_reply(trimmed) {
                    return Ok(());
                }
                latest_text = Some(trimmed.to_owned());
                break;
            }
        }
    }
    let Some(body) = latest_text else {
        return Ok(());
    };

    let summary_one_line: String = body
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(260)
        .collect();
    let _ = sqlx::query(
        "UPDATE responsibility_runs
         SET payload_summary = ?
         WHERE run_id=?",
    )
    .bind(&summary_one_line)
    .bind(&run.id)
    .execute(&mut *db)
    .await;

    let clipped_body: String = if body.chars().count() > 1600 {
        let mut s: String = body.chars().take(1600).collect();
        s.push('…');
        s
    } else {
        body
    };
    let bridge_text = format!("**[{title}]**\n{clipped_body}");
    let bridge_item = Item::Assistant {
        text: bridge_text,
        calls: Vec::new(),
        provider_items: Vec::new(),
    };
    let _ = append(db, "top", None, &bridge_item).await?;
    super::events::event(db, "chat.updated", Some("top"), None, None, json!({})).await?;
    Ok(())
}

impl Store {
    pub async fn run(&self, id: &str) -> Result<Run> {
        require_run(&mut *self.pool.acquire().await?, id).await
    }

    // The global snapshot also drives stop, approval and recovery controls.
    // A long-running agent must survive the recent-history cutoff.
    pub(crate) async fn snapshot_runs(&self, recent: i64) -> Result<Vec<Run>> {
        Ok(sqlx::query_as(
            "SELECT * FROM runs WHERE seq IN (
                 SELECT seq FROM (SELECT seq FROM runs ORDER BY seq DESC LIMIT ?)
                 UNION SELECT seq FROM runs WHERE state NOT IN ('succeeded','failed','cancelled')
             ) ORDER BY seq DESC",
        )
        .bind(recent.clamp(1, 300))
        .fetch_all(&self.pool)
        .await?)
    }

    pub async fn runs(
        &self,
        chat_id: Option<&str>,
        before: Option<i64>,
        limit: i64,
    ) -> Result<Vec<Run>> {
        Ok(sqlx::query_as(
            "SELECT * FROM runs WHERE (? IS NULL OR chat_id=?) AND seq<? ORDER BY seq DESC LIMIT ?",
        )
        .bind(chat_id)
        .bind(chat_id)
        .bind(before.unwrap_or(i64::MAX))
        .bind(limit.clamp(1, 300))
        .fetch_all(&self.pool)
        .await?)
    }

    pub(crate) async fn claim<'a>(
        &self,
        busy: impl Iterator<Item = &'a str>,
        lanes: &[RunLane],
    ) -> Result<Option<ClaimedRun>> {
        let busy: Vec<_> = busy.collect();
        let mut tx = self.write().await?;
        let selected: Option<ClaimedRun> = sqlx::query_as(
            "WITH candidates AS (
                SELECT r.*, CASE WHEN c.kind='top' THEN 'coordinator'
                  WHEN c.is_responsibility<>0 THEN 'manager'
                  WHEN c.kind='agent' OR c.mode='quick' THEN 'execution' ELSE 'manager' END AS lane
                FROM runs r JOIN chats c ON c.id=r.chat_id
             )
             SELECT r.* FROM candidates r WHERE r.state='queued' AND r.cancel_requested=0
             AND (r.rest_until IS NULL OR r.rest_until<=?)
             AND r.lane IN (SELECT value FROM json_each(?))
             AND r.id NOT IN (SELECT value FROM json_each(?))
             AND NOT EXISTS(SELECT 1 FROM runs a WHERE a.chat_id=r.chat_id AND a.id<>r.id
                 AND ((a.started_at IS NOT NULL AND a.awaiting_reports=0 AND a.state NOT IN ('succeeded','failed','cancelled'))
                    OR (a.state='queued' AND a.awaiting_reports=0
                        AND (r.awaiting_reports<>0 OR (r.started_at IS NULL AND a.seq<r.seq)) AND (
                        a.task_id IS NULL OR NOT EXISTS (
                            SELECT 1 FROM task_dependencies d JOIN tasks t ON t.id=d.prerequisite
                            WHERE d.task_id=a.task_id AND t.state<>'completed'
                        )
                    ))))
             AND NOT EXISTS(SELECT 1 FROM task_dependencies d JOIN tasks t ON t.id=d.prerequisite
                 WHERE d.task_id=r.task_id AND t.state<>'completed')
             ORDER BY EXISTS(SELECT 1 FROM project_goal_turns d WHERE d.run_id=r.id AND r.started_at IS NULL),r.seq LIMIT 1",
        )
        .bind(now())
        .bind(serde_json::to_string(lanes)?)
        .bind(serde_json::to_string(&busy)?)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(ClaimedRun { mut run, lane }) = selected else {
            return Ok(None);
        };
        if run.rest_until.is_some() {
            super::persistent::wake(&mut tx, &run, "timer").await?;
            run.rest_until = None;
            run.up_next = None;
        }
        if run.started_at.is_none() || run.awaiting_reports {
            let started_at = run.started_at.unwrap_or_else(now);
            if run.awaiting_reports {
                run.turn_start_step = run.steps;
            }
            sqlx::query(
                "UPDATE runs SET started_at=?,awaiting_reports=0,turn_start_step=? WHERE id=?",
            )
            .bind(started_at)
            .bind(run.turn_start_step)
            .bind(&run.id)
            .execute(&mut *tx)
            .await?;
            run.started_at = Some(started_at);
            run.awaiting_reports = false;
        }
        change_state(&mut tx, &run, "running", None).await?;
        self.commit(tx).await?;
        run.state = "running".into();
        Ok(Some(ClaimedRun { run, lane }))
    }

    pub async fn apply_inputs(&self, run: &Run) -> Result<bool> {
        let mut tx = self.write().await?;
        let appended = apply_inputs(&mut tx, run).await?;
        self.commit(tx).await?;
        Ok(appended)
    }

    pub async fn begin_model(&self, run: &Run) -> Result<bool> {
        self.begin_model_for_worker(run, None).await
    }

    pub(crate) async fn begin_model_for_worker(&self, run: &Run, worker: Option<&str>) -> Result<bool> {
        let mut tx = self.write().await?;
        let current = require_run(&mut tx, &run.id).await?;
        if current.state != "running" || current.cancel_requested {
            return Err(Fault::conflict("run stopped before the model request"));
        }
        if current.model_id != run.model_id
            || current.effort != run.effort
            || current.steps != run.steps
        {
            return Ok(false);
        }
        let mut data = json!({"step":run.steps+1,"model_id":run.model_id,"effort":run.effort});
        if let Some(id) = worker {
            data["acp_worker_id"] = json!(id);
            if let Some(service) = sqlx::query_scalar::<_, String>(
                "SELECT service_id FROM cli_provider_profiles WHERE worker_id=? AND active=1"
            ).bind(id).fetch_optional(&mut *tx).await? {
                // Event pruning must not make a managed run look like a legacy login.
                sqlx::query("INSERT OR IGNORE INTO cli_run_scopes(run_id,service_id) VALUES(?,?)")
                    .bind(&run.id).bind(&service).execute(&mut *tx).await?;
                data["acp_service_id"] = json!(service);
            }
        }
        run_event(&mut tx, run, "model.started", data).await?;
        self.commit(tx).await?;
        Ok(true)
    }

    // A CLI progress message belongs to this turn, but must not advance
    // steps, charge usage or mark the final answer ready.
    pub(crate) async fn append_cli_progress(&self, run: &Run, text: String, at: i64) -> Result<()> {
        let mut tx = self.write().await?;
        let current = require_run(&mut tx, &run.id).await?;
        if current.state != "running" || current.cancel_requested || current.steps != run.steps {
            return Ok(());
        }
        let item = Item::Assistant {
            text,
            calls: Vec::new(),
            provider_items: Vec::new(),
        };
        super::events::append_at(&mut tx, &run.chat_id, Some(run), &item, at).await?;
        self.commit(tx).await
    }

    pub async fn record_reply(
        &self,
        run: &Run,
        item: &Item,
        calls: &[Call],
        usage: Value,
    ) -> Result<()> {
        self.record_reply_with_continuation(run, item, calls, usage, false)
            .await.map(|_| ())
    }

    pub async fn record_reply_with_continuation(
        &self,
        run: &Run,
        item: &Item,
        calls: &[Call],
        usage: Value,
        needs_follow_up: bool,
    ) -> Result<Option<i64>> {
        self.record_classified_reply(run, item, calls, usage, needs_follow_up, None).await
    }

    pub(crate) async fn record_classified_reply(
        &self,
        run: &Run,
        item: &Item,
        calls: &[Call],
        usage: Value,
        needs_follow_up: bool,
        notice: Option<&'static str>,
    ) -> Result<Option<i64>> {
        let mut tx = self.write().await?;
        let current = require_run(&mut tx, &run.id).await?;
        if current.state != "running" || current.cancel_requested {
            return Err(Fault::conflict(
                "run stopped while the model was responding",
            ));
        }
        let silent_note = if !needs_follow_up && calls.is_empty()
            && super::responsibilities::is_scheduled_wakeup_cause(current.wakeup_cause.as_deref())
            && let Item::Assistant { text, .. } = item
            && super::responsibilities::is_silent_reply(text)
        {
            Some(super::responsibilities::silent_summary_note(text))
        } else {
            None
        };
        let stored_usage = compact_usage_for_storage(&usage);
        super::project_goals::account_worker_reply(
            &mut tx, run, &stored_usage, !calls.is_empty() || needs_follow_up,
        ).await?;
        if let Some(summary) = silent_note {
            let waiting_children = has_active_children(&mut tx, &run.id).await?;
            let final_silent = !waiting_children;
            sqlx::query(
                "UPDATE runs SET steps=steps+1,answer_ready=1,silent=?,updated_at=? WHERE id=?",
            )
            .bind(final_silent)
            .bind(now())
            .bind(&run.id)
            .execute(&mut *tx)
            .await?;
            if final_silent {
                sqlx::query(
                    "UPDATE responsibility_runs SET silent=1,error=NULL,payload_summary=COALESCE(NULLIF(?,''),payload_summary) WHERE run_id=?",
                )
                .bind(&summary)
                .bind(&run.id)
                .execute(&mut *tx)
                .await?;
            } else {
                sqlx::query(
                    "UPDATE responsibility_runs SET silent=0,payload_summary=COALESCE(NULLIF(?,''),payload_summary) WHERE run_id=?",
                )
                .bind(&summary)
                .bind(&run.id)
                .execute(&mut *tx)
                .await?;
            }
            run_event(
                &mut tx,
                run,
                "run.silent",
                json!({"step": run.steps + 1, "summary": summary}),
            )
            .await?;
            super::run_usage::record(&mut tx, &current, &stored_usage, calls, None).await?;
            self.commit(tx).await?;
            return Ok(None);
        }
        let seq = append(&mut tx, &run.chat_id, Some(run), item).await?;
        // Store the private hint atomically with its source. Item ignores the
        // extra JSON property, so no new public message field or schema migration.
        if run.chat_id == "top" && let Some(kind) = notice {
            sqlx::query("UPDATE messages SET item=json_set(item,'$.qq_notice',?) WHERE seq=?")
                .bind(kind)
                .bind(seq)
                .execute(&mut *tx)
                .await?;
        }
        for call in calls {
            let (public, protected) = super::secret_history::pending_call(call)?;
            sqlx::query("INSERT INTO calls(id,run_id,call,protected_arguments,state) VALUES(?,?,?,?,'pending')")
                .bind(id())
                .bind(&run.id)
                .bind(serde_json::to_string(&public)?)
                .bind(protected)
                .execute(&mut *tx)
                .await?;
        }
        let answer_ready = calls.is_empty() && !needs_follow_up;
        sqlx::query("UPDATE runs SET steps=steps+1,answer_ready=?,silent=0,updated_at=? WHERE id=?")
            .bind(answer_ready)
            .bind(now())
            .bind(&run.id)
            .execute(&mut *tx)
            .await?;
        if answer_ready {
            sqlx::query("UPDATE responsibility_runs SET silent=0,error=NULL WHERE run_id=?")
                .bind(&run.id)
                .execute(&mut *tx)
                .await?;
        }
        let paused = super::run_usage::record(&mut tx, &current, &stored_usage, calls, Some(seq)).await?;
        if !paused && !calls.is_empty() && current.task_id.is_some() {
            maybe_report_midrun_progress(&mut tx, &current).await?;
        }
        self.commit(tx).await?;
        Ok(Some(seq))
    }

    pub async fn reopen_answer_for_hook(&self, run: &Run) -> Result<()> {
        let mut tx = self.write().await?;
        sqlx::query("UPDATE runs SET answer_ready=0,updated_at=? WHERE id=?")
            .bind(now())
            .bind(&run.id)
            .execute(&mut *tx)
            .await?;
        self.commit(tx).await
    }

    pub async fn finish_answer(&self, run: &Run) -> Result<bool> {
        let mut tx = self.write().await?;
        let current = require_run(&mut tx, &run.id).await?;
        if current.cancel_requested {
            return Err(Fault::conflict("run cancelled"));
        }
        if apply_inputs(&mut tx, run).await? {
            sqlx::query("UPDATE runs SET answer_ready=0 WHERE id=?")
                .bind(&run.id)
                .execute(&mut *tx)
                .await?;
            self.commit(tx).await?;
            return Ok(false);
        }
        match suspend_if_pending(&mut tx, &current).await? {
            SuspendDecision::Suspended => {
                self.commit(tx).await?;
                return Ok(true);
            }
            SuspendDecision::WokeForStall => {
                self.commit(tx).await?;
                return Ok(false);
            }
            SuspendDecision::Finish => {}
        }
        change_state(&mut tx, &current, "succeeded", None).await?;
        super::task_review::settle_task(&mut tx, &current, "review").await?;
        bridge_responsibility_outcome_to_top(&mut tx, &current, None).await?;
        self.commit(tx).await?;
        Ok(true)
    }

    #[cfg(test)]
    pub async fn fail_run(&self, id: &str, message: &str) -> Result<()> {
        self.fail_run_inner(id, message, None).await
    }

    pub(crate) async fn fail_run_from_error(&self, id: &str, error: &Fault) -> Result<()> {
        self.fail_run_inner(id, &error.message, Some(error)).await
    }

    async fn fail_run_inner(&self, id: &str, message: &str, failure: Option<&Fault>) -> Result<()> {
        let mut tx = self.write().await?;
        let run = require_run(&mut tx, id).await?;
        if run.state != "running" {
            return Ok(());
        }
        if run.cancel_requested {
            return super::recovery::finalize_cancel(self, tx, &run).await;
        }
        let has_uncertain: i64 = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM calls WHERE run_id=? AND state='running')",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        if has_uncertain == 1 {
            sqlx::query("UPDATE calls SET state='uncertain' WHERE run_id=? AND state='running'")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            let transition = change_state(&mut tx, &run, "needs_recovery", Some(message)).await?;
            super::commitments::guard::interrupted(&mut tx, &run).await?;
            report(
                &mut tx,
                &run,
                Report {
                    key: &format!("recovery:{transition}"),
                    kind: ReportKind::Blocked,
                    text: "一次工具调用的结果未确认，需要核对后继续。",
                    message_seq: None,
                    approval_id: None,
                },
            )
            .await?;
        } else {
            super::effects::close_calls(&mut tx, &run, "run ended before this tool could run")
                .await?;
            preserve_notices(&mut tx, &run).await?;
            change_state(&mut tx, &run, "failed", Some(message)).await?;
            // An optional retry receipt must never keep the failed run active.
            if let Some(failure) = failure
                && let Err(error) = super::model_retry::mark_failure(&mut tx, &run, failure).await
            {
                tracing::warn!(%error, "could not record model retry eligibility");
            }
            super::task_review::settle_task(&mut tx, &run, "failed").await?;
            bridge_responsibility_outcome_to_top(&mut tx, &run, Some(message)).await?;
        }
        self.commit(tx).await
    }
}

/// Strip oversized vendor metadata (such as ChatGPT backend's 40+ KiB `usage.attribution`)
/// before persisting `model.completed` events to SQLite, preserving all token counters.
pub(crate) fn compact_usage_for_storage(usage: &Value) -> Value {
    const CORE_KEYS: &[&str] = &[
        "input_tokens",
        "output_tokens",
        "total_tokens",
        "prompt_tokens",
        "completion_tokens",
        "input_tokens_details",
        "output_tokens_details",
        "prompt_tokens_details",
        "completion_tokens_details",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
        "cached_tokens",
        "reasoning_tokens",
    ];
    let Some(map) = usage.as_object() else {
        return usage.clone();
    };
    let mut out = serde_json::Map::new();
    for (k, v) in map {
        if k == "attribution" {
            continue;
        }
        let cleaned = if let Some(sub) = v.as_object() {
            if sub.contains_key("attribution") {
                compact_usage_for_storage(v)
            } else {
                v.clone()
            }
        } else {
            v.clone()
        };
        if !CORE_KEYS.contains(&k.as_str())
            && matches!(cleaned, Value::Object(_) | Value::Array(_))
            && serde_json::to_string(&cleaned).map_or(0, |s| s.len()) > 4096
        {
            continue;
        }
        out.insert(k.clone(), cleaned);
    }
    Value::Object(out)
}

#[cfg(test)]
mod usage_tests {
    use super::compact_usage_for_storage;
    use serde_json::json;

    #[test]
    fn strips_usage_attribution_and_oversized_blobs_while_preserving_token_counts() {
        let huge_attr = "x".repeat(50_000);
        let huge_vendor = json!({"blob": "y".repeat(6_000)});
        let usage = json!({
            "input_tokens": 120_000,
            "output_tokens": 1_500,
            "total_tokens": 121_500,
            "input_tokens_details": {"cached_tokens": 115_000},
            "output_tokens_details": {"reasoning_tokens": 900},
            "attribution": {"ranges": huge_attr},
            "vendor_debug_dump": huge_vendor,
            "small_extra": {"ok": true}
        });
        let compacted = compact_usage_for_storage(&usage);
        assert!(compacted.get("attribution").is_none());
        assert!(compacted.get("vendor_debug_dump").is_none());
        assert_eq!(compacted["input_tokens"], 120_000);
        assert_eq!(compacted["output_tokens"], 1_500);
        assert_eq!(compacted["input_tokens_details"]["cached_tokens"], 115_000);
        assert_eq!(compacted["output_tokens_details"]["reasoning_tokens"], 900);
        assert_eq!(compacted["small_extra"]["ok"], true);
        assert!(serde_json::to_string(&compacted).unwrap().len() < 512);
    }

    #[tokio::test]
    async fn fail_run_clears_silent_and_syncs_responsibility_error() -> anyhow::Result<()> {
        let (_dir, store) = crate::store::regressions::fresh().await?;
        let _ = store
            .submit("top", crate::store::regressions::prompt("sched-1", "check canvas"))
            .await?;
        let run = crate::store::regressions::claim(&store).await?;
        let wakeup = json!({"trigger_rule": "responsibility", "cause": "schedule"}).to_string();
        sqlx::query("UPDATE runs SET wakeup_cause=? WHERE id=?")
            .bind(&wakeup)
            .bind(&run.id)
            .execute(&store.pool)
            .await?;
        sqlx::query(
            "INSERT INTO responsibilities(id,project_id,chat_id,create_key,create_hash,plan,paused,revision,created_at,updated_at)
             VALUES('resp-1',NULL,'top','k1','h1','{}',0,1,1,1)",
        )
        .execute(&store.pool)
        .await?;
        sqlx::query(
            "INSERT INTO responsibility_runs(responsibility_id,trigger_key,cause,run_id,silent,created_at)
             VALUES('resp-1','schedule:1','schedule',?,0,1)",
        )
        .bind(&run.id)
        .execute(&store.pool)
        .await?;

        // First mark a silent reply, then fail the run on a subsequent step.
        store
            .record_reply(
                &run,
                &crate::types::Item::Assistant {
                    text: "[SILENT] 巡检中".into(),
                    calls: vec![],
                    provider_items: vec![],
                },
                &[],
                json!({}),
            )
            .await?;
        store
            .fail_run(&run.id, "model returned no text or tool calls")
            .await?;

        let (run_silent, run_error): (i64, Option<String>) =
            sqlx::query_as("SELECT silent, error FROM runs WHERE id=?")
                .bind(&run.id)
                .fetch_one(&store.pool)
                .await?;
        assert_eq!(run_silent, 0);
        assert_eq!(
            run_error.as_deref(),
            Some("model returned no text or tool calls")
        );

        let (rr_silent, rr_error): (i64, Option<String>) =
            sqlx::query_as("SELECT silent, error FROM responsibility_runs WHERE run_id=?")
                .bind(&run.id)
                .fetch_one(&store.pool)
                .await?;
        assert_eq!(rr_silent, 0);
        assert_eq!(
            rr_error.as_deref(),
            Some("model returned no text or tool calls")
        );
        Ok(())
    }

    #[tokio::test]
    async fn silent_yield_with_active_child_does_not_mark_final_silent_early() -> anyhow::Result<()> {
        let (_dir, store) = crate::store::regressions::fresh().await?;
        let _ = store
            .submit("top", crate::store::regressions::prompt("sched-2", "check canvas"))
            .await?;
        let run = crate::store::regressions::claim(&store).await?;
        let wakeup = json!({"trigger_rule": "responsibility", "cause": "schedule"}).to_string();
        sqlx::query("UPDATE runs SET wakeup_cause=? WHERE id=?")
            .bind(&wakeup)
            .bind(&run.id)
            .execute(&store.pool)
            .await?;
        sqlx::query(
            "INSERT INTO responsibilities(id,project_id,chat_id,create_key,create_hash,plan,paused,revision,created_at,updated_at)
             VALUES('resp-2',NULL,'top','k2','h2','{}',0,1,1,1)",
        )
        .execute(&store.pool)
        .await?;
        sqlx::query(
            "INSERT INTO responsibility_runs(responsibility_id,trigger_key,cause,run_id,silent,created_at)
             VALUES('resp-2','schedule:2','schedule',?,0,1)",
        )
        .bind(&run.id)
        .execute(&store.pool)
        .await?;

        // Delegate an active child worker from this scheduled run.
        let mut spec = crate::store::regressions::task_spec("canvas-worker", "unused");
        spec.target_chat_id = None;
        spec.task_kind = Some(crate::orchestration::TaskKind::BrowserResearch);
        let task = store.delegate("top", Some(&run), spec).await?;
        let worker_chat = store.chat(&task.target_chat_id).await?;
        assert_eq!(worker_chat.settings.agent_mode.as_deref(), Some("subwake"));

        // Yield silently while child is active: must NOT mark final silent=1 prematurely.
        store
            .record_reply(
                &run,
                &crate::types::Item::Assistant {
                    text: "[SILENT] 巡检中".into(),
                    calls: vec![],
                    provider_items: vec![],
                },
                &[],
                json!({}),
            )
            .await?;
        let (run_silent, rr_silent): (i64, i64) = sqlx::query_as(
            "SELECT r.silent, rr.silent FROM runs r JOIN responsibility_runs rr ON rr.run_id=r.id WHERE r.id=?",
        )
        .bind(&run.id)
        .fetch_one(&store.pool)
        .await?;
        assert_eq!(run_silent, 0);
        assert_eq!(rr_silent, 0);
        Ok(())
    }
}
