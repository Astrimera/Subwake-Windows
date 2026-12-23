//! Persistent is an execution mode, stored as the catalog effort on a run.
//! Sleeping is a durable queue condition. No worker, timer future, model
//! connection or extra run is needed to keep a sleeping turn alive.
use super::{
    PendingCall, Store,
    effects::record_output,
    events::run_event,
    runs::{change_state, require_run},
};
use crate::error::{Fault, Result};
use crate::provider::{Definition, registry::ModelSpec};
use crate::types::{Call, Run, now};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

pub(crate) const MODE: &str = "persistent";
const MAX_SLEEP_MS: i64 = 12 * 60 * 60 * 1000;

pub(crate) fn active(run: &Run) -> bool {
    run.effort.as_deref() == Some(MODE) && !run.model_id.starts_with("cli:")
}

// The native Codex app-server and CLI consume the public name. Responses
// inference and its capability probes use the wire value instead.
pub(crate) fn responses_effort(level: &str) -> &str {
    if level == MODE { "disabled" } else { level }
}

pub(crate) fn instructions(model: &ModelSpec, can_sleep: bool) -> String {
    let instructions = model
        .persistent_instructions
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(crate::codex_mode::prompts::DEFAULT_PERSISTENT_INSTRUCTIONS);
    let waiting = if can_sleep {
        "When only an external event or explicitly requested monitoring remains, give the user any usable result in a progress message. Call update_up_next with what you will check next and result_ready if applicable, then call sleep with duration_ms. Sleep ends early on new input. On waking check the actual condition and respect the user's stop condition and deadline. Avoid busy polling, shell timers and creating recurring jobs to emulate a wait. Never sleep after the task is complete."
    } else {
        "Use only tools available in this turn. Do not promise monitoring or schedule a background task when waiting is unavailable."
    };
    format!(
        "<persistent_mode>\n{instructions}\nContinue working toward the user's current objective through intermediate steps. Incorporate corrections, report progress, verify the outcome, and stop on completion, cancellation or a real blocker. Honor all explicit limits, permissions and usage pauses.\n{waiting}\n</persistent_mode>"
    )
}

pub(crate) fn is_control(name: &str) -> bool {
    matches!(name, "sleep" | "update_up_next" | "current_time")
}

pub(crate) fn controls() -> [Definition; 3] {
    [
        Definition { name:"current_time".into(),description:"Read current UTC time in Unix milliseconds to check a deadline.".into(),
            parameters:json!({"type":"object","properties":{},"additionalProperties":false}) },
        Definition { name:"update_up_next".into(),description:"Tell the user what you will check after waking. Keep status concise. Use result_ready once a usable result has been shared. Empty status clears the note.".into(),
            parameters:json!({"type":"object","properties":{
                "status":{"type":"string","maxLength":240},
                "history_summary":{"type":"string","maxLength":2000},
                "result_ready":{"type":"boolean"}
            },"required":["status"],"additionalProperties":false}) },
        Definition { name:"sleep".into(),description:"Pause this turn until the duration elapses or new input arrives. No model requests are made while resting. Use for external events, only after other useful work is complete. Call last in a batch.".into(),
            parameters:json!({"type":"object","properties":{"duration_ms":{"type":"integer","minimum":1,"maximum":MAX_SLEEP_MS}},"required":["duration_ms"],"additionalProperties":false}) },
    ]
}

// Added inside the existing migration transaction. Some databases already
// use schema 26, so apply the additive change independently of user_version.
pub(super) async fn ensure(db: &mut SqliteConnection) -> Result<()> {
    for (name, spec) in [
        (
            "rest_until",
            "ALTER TABLE runs ADD COLUMN rest_until INTEGER",
        ),
        (
            "rest_started_at",
            "ALTER TABLE runs ADD COLUMN rest_started_at INTEGER",
        ),
        ("up_next", "ALTER TABLE runs ADD COLUMN up_next TEXT"),
        (
            "result_ready",
            "ALTER TABLE runs ADD COLUMN result_ready INTEGER NOT NULL DEFAULT 0",
        ),
    ] {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('runs') WHERE name=?)",
        )
        .bind(name)
        .fetch_one(&mut *db)
        .await?;
        if !exists {
            sqlx::query(spec).execute(&mut *db).await?;
        }
    }
    Ok(())
}

fn checked_text(value: &Value, limit: usize) -> Result<Option<&str>> {
    if value.is_null() {
        return Ok(None);
    }
    let s = value
        .as_str()
        .ok_or_else(|| Fault::invalid("expected text"))?
        .trim();
    if s.contains('\0') || s.chars().count() > limit {
        return Err(Fault::invalid(
            "persistent status is too long or contains NUL",
        ));
    }
    Ok((!s.is_empty()).then_some(s))
}

impl Store {
    /// Called only after the same hooks, role and authorization checks as other tools.
    /// None means the worker should exit now, leaving a single open tool call.
    pub(crate) async fn persistent_control(
        &self,
        run: &Run,
        call: &PendingCall,
        args: &Value,
    ) -> Result<Option<Value>> {
        if !active(run) || !is_control(&call.call.name) || !args.is_object() {
            return Err(Fault::invalid("Persistent control unavailable"));
        }
        let mut tx = self.write().await?;
        let current = require_run(&mut tx, &run.id).await?;
        if current.state != "running" || current.cancel_requested || !active(&current) {
            return Err(Fault::invalid("Persistent mode is no longer active"));
        }
        let clock = now();
        match call.call.name.as_str() {
            "current_time" => Ok(Some(json!({"ok":true,"unix_ms":clock}))),
            "update_up_next" => {
                if !args["status"].is_string()
                    || (!args["result_ready"].is_null() && !args["result_ready"].is_boolean())
                {
                    return Err(Fault::invalid(
                        "expected status text and optional result_ready flag",
                    ));
                }
                let note = checked_text(&args["status"], 240)?;
                let summary = checked_text(&args["history_summary"], 2000)?;
                let ready = current.result_ready || args["result_ready"] == true;
                sqlx::query("UPDATE runs SET up_next=?,result_ready=?,updated_at=? WHERE id=?")
                    .bind(note)
                    .bind(ready)
                    .bind(clock)
                    .bind(&run.id)
                    .execute(&mut *tx)
                    .await?;
                run_event(
                    &mut tx,
                    run,
                    "run.up_next",
                    json!({"status":note,"result_ready":ready,"history_summary":summary}),
                )
                .await?;
                self.commit(tx).await?;
                Ok(Some(json!({"ok":true,"result_ready":ready})))
            }
            "sleep" => {
                let ms = args["duration_ms"]
                    .as_i64()
                    .filter(|n| (1..=MAX_SLEEP_MS).contains(n))
                    .ok_or_else(|| {
                        Fault::invalid("duration_ms must be an integer from 1 to 43200000")
                    })?;
                let pending: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM inputs WHERE run_id=?1 AND rewound=0 AND message_seq IS NULL)
                    OR EXISTS(SELECT 1 FROM calls WHERE run_id=?1 AND id<>?2 AND state<>'done')")
                    .bind(&run.id).bind(&call.id).fetch_one(&mut *tx).await?;
                if pending {
                    return Ok(Some(
                        json!({"ok":true,"elapsed_ms":0,"interrupted":true,"reason":"pending_input_or_tools"}),
                    ));
                }
                let until = clock.saturating_add(ms);
                let changed = sqlx::query(
                    "UPDATE calls SET state='waiting' WHERE id=? AND run_id=? AND state='running'",
                )
                .bind(&call.id)
                .bind(&run.id)
                .execute(&mut *tx)
                .await?
                .rows_affected();
                if changed != 1 {
                    return Err(Fault::conflict("sleep call is no longer running"));
                }
                sqlx::query("UPDATE runs SET rest_until=?,rest_started_at=? WHERE id=?")
                    .bind(until)
                    .bind(clock)
                    .bind(&run.id)
                    .execute(&mut *tx)
                    .await?;
                change_state(&mut tx, &current, "queued", None).await?;
                run_event(
                    &mut tx,
                    &current,
                    "run.resting",
                    json!({"until":until,"status":current.up_next,"result_ready":current.result_ready}),
                ).await?;
                self.commit(tx).await?;
                Ok(None)
            }
            _ => unreachable!(),
        }
    }

    pub(crate) async fn wake_persistent(&self, id: &str, expected: Option<i64>) -> Result<Run> {
        let mut tx = self.write().await?;
        let current = require_run(&mut tx, id).await?;
        if current.rest_until.is_some()
            && current.state == "queued"
            && !current.cancel_requested
            && expected.is_none_or(|value| current.rest_until == Some(value))
        {
            wake(&mut tx, &current, "manual").await?;
            self.commit(tx).await?;
        } else {
            return Ok(current);
        }
        self.run(id).await
    }
}

/// Record the elapsed duration exactly once, in the same transaction as
/// claiming the run, applying a steer, or changing the selected model.
pub(super) async fn wake(db: &mut SqliteConnection, run: &Run, reason: &str) -> Result<()> {
    let Some((id, raw, start)) = sqlx::query_as::<_, (String, String, i64)>(
        "SELECT c.id,c.call,r.rest_started_at FROM calls c JOIN runs r ON r.id=c.run_id
         WHERE r.id=? AND r.state='queued' AND r.rest_until IS NOT NULL AND c.state='waiting'
         AND json_extract(c.call,'$.name')='sleep'",
    )
    .bind(&run.id)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(());
    };
    let call: Call = serde_json::from_str(&raw)?;
    let clock = now();
    let result = json!({
        "ok": true,
        "elapsed_ms": clock.saturating_sub(start).max(0),
        "unix_ms": clock,
        "interrupted": reason != "timer",
        "reason": reason,
    });
    record_output(db, run, &id, &call, &result).await?;
    sqlx::query(
        "UPDATE runs SET rest_until=NULL,rest_started_at=NULL,up_next=NULL,updated_at=? WHERE id=?",
    )
    .bind(clock)
    .bind(&run.id)
    .execute(&mut *db)
    .await?;
    run_event(db, run, "run.woke", result).await?;
    Ok(())
}
