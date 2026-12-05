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
         awaiting_reports=CASE WHEN ? IN ('succeeded','failed','cancelled') THEN 0 ELSE awaiting_reports END
         WHERE id=? RETURNING awaiting_reports",
    )
        .bind(state)
        .bind(error)
        .bind(now())
        .bind(state)
        .bind(&run.id)
        .fetch_one(&mut *db)
        .await?;
    if matches!(state, "succeeded" | "failed" | "cancelled") {
        sqlx::query("UPDATE calls SET protected_arguments=NULL WHERE run_id=? AND protected_arguments IS NOT NULL")
            .bind(&run.id)
            .execute(&mut *db)
            .await?;
    }
    run_event(
        db,
        run,
        "run.state",
        json!({"state":state,"error":error,"awaiting_reports":awaiting}),
    )
    .await
}

impl Store {
    pub async fn run(&self, id: &str) -> Result<Run> {
        require_run(&mut *self.pool.acquire().await?, id).await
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
                  WHEN c.kind='agent' OR c.mode='quick' THEN 'execution' ELSE 'manager' END AS lane
                FROM runs r JOIN chats c ON c.id=r.chat_id
             )
             SELECT r.* FROM candidates r WHERE r.state='queued' AND r.cancel_requested=0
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
             ORDER BY r.seq LIMIT 1",
        )
        .bind(serde_json::to_string(lanes)?)
        .bind(serde_json::to_string(&busy)?)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(ClaimedRun { mut run, lane }) = selected else {
            return Ok(None);
        };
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

    pub async fn apply_inputs(&self, run: &Run) -> Result<()> {
        let mut tx = self.write().await?;
        apply_inputs(&mut tx, run).await?;
        self.commit(tx).await
    }

    pub async fn begin_model(&self, run: &Run) -> Result<bool> {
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
        run_event(
            &mut tx,
            run,
            "model.started",
            json!({"step":run.steps+1,"model_id":run.model_id,"effort":run.effort}),
        )
        .await?;
        self.commit(tx).await?;
        Ok(true)
    }

    pub async fn record_reply(
        &self,
        run: &Run,
        item: &Item,
        calls: &[Call],
        usage: Value,
    ) -> Result<()> {
        let mut tx = self.write().await?;
        let current = require_run(&mut tx, &run.id).await?;
        if current.state != "running" || current.cancel_requested {
            return Err(Fault::conflict(
                "run stopped while the model was responding",
            ));
        }
        let silent_note = if calls.is_empty()
            && super::responsibilities::is_scheduled_wakeup_cause(current.wakeup_cause.as_deref())
            && let Item::Assistant { text, .. } = item
            && super::responsibilities::is_silent_reply(text)
        {
            Some(super::responsibilities::silent_summary_note(text))
        } else {
            None
        };
        let stored_usage = compact_usage_for_storage(&usage);
        if let Some(summary) = silent_note {
            sqlx::query(
                "UPDATE runs SET steps=steps+1,answer_ready=1,silent=1,updated_at=? WHERE id=?",
            )
            .bind(now())
            .bind(&run.id)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "UPDATE responsibility_runs SET silent=1,payload_summary=COALESCE(NULLIF(?,''),payload_summary) WHERE run_id=?",
            )
            .bind(&summary)
            .bind(&run.id)
            .execute(&mut *tx)
            .await?;
            run_event(
                &mut tx,
                run,
                "run.silent",
                json!({"step": run.steps + 1, "summary": summary}),
            )
            .await?;
            run_event(
                &mut tx,
                run,
                "model.completed",
                json!({"message_seq": Value::Null, "silent": true, "step": run.steps + 1,
                "model_id": run.model_id, "effort": run.effort, "usage": stored_usage}),
            )
            .await?;
            return self.commit(tx).await;
        }
        let seq = append(&mut tx, &run.chat_id, Some(run), item).await?;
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
        sqlx::query("UPDATE runs SET steps=steps+1,answer_ready=?,updated_at=? WHERE id=?")
            .bind(calls.is_empty())
            .bind(now())
            .bind(&run.id)
            .execute(&mut *tx)
            .await?;
        run_event(
            &mut tx,
            run,
            "model.completed",
            json!({"message_seq":seq,"step":run.steps+1,
            "model_id":run.model_id,"effort":run.effort,"usage":stored_usage}),
        )
        .await?;
        if !calls.is_empty() && current.task_id.is_some() {
            maybe_report_midrun_progress(&mut tx, &current).await?;
        }
        self.commit(tx).await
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
        self.commit(tx).await?;
        Ok(true)
    }

    pub async fn fail_run(&self, id: &str, message: &str) -> Result<()> {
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
            super::task_review::settle_task(&mut tx, &run, "failed").await?;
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
}
