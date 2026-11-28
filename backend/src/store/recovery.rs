use super::{
    Store,
    effects::{close_calls, skip_unknown},
    events::run_event,
    inputs::preserve_notices,
    runs::{change_state, require_run},
    supervision::{Report, ReportKind, report},
    task_review::settle_task,
};
use crate::error::{Fault, Result};
use crate::types::{Run, now};
use serde_json::{Value, json};
use sqlx::{Sqlite, Transaction};

impl Store {
    pub async fn recover(&self) -> Result<()> {
        let mut tx = self.write().await?;
        let runs: Vec<Run> = sqlx::query_as(
            "SELECT * FROM runs WHERE state='running' OR
            (cancel_requested=1 AND state NOT IN ('succeeded','failed','cancelled'))",
        )
        .fetch_all(&mut *tx)
        .await?;
        for run in runs {
            if run.cancel_requested {
                cancel_records(&mut tx, &run).await?;
                continue;
            }
            // These operations are safe to retry after an interruption.
            sqlx::query(
                "UPDATE calls SET state='pending' WHERE run_id=? AND state='running'
                 AND json_extract(call,'$.name') IN
                   ('delegate_task','spawn_agent','start_manager','follow_up_task','report_to_parent','review_task',
                    'find_project_folders','create_project')",
            )
            .bind(&run.id)
            .execute(&mut *tx)
            .await?;
            let unclear = sqlx::query(
                "UPDATE calls SET state='uncertain' WHERE run_id=? AND state='running'",
            )
            .bind(&run.id)
            .execute(&mut *tx)
            .await?
            .rows_affected()
                > 0;
            let state = if unclear { "needs_recovery" } else { "queued" };
            let reason = unclear.then_some(
                "backend stopped during a tool call; confirm its effects before retrying",
            );
            let transition = change_state(&mut tx, &run, state, reason).await?;
            if unclear {
                report(
                    &mut tx,
                    &run,
                    Report {
                        key: &format!("recovery:{transition}"),
                        kind: ReportKind::Blocked,
                        text: "重启时发现工具结果未确认，需要核对后继续。",
                        message_seq: None,
                        approval_id: None,
                    },
                )
                .await?;
            }
            run_event(&mut tx, &run, "run.recovered", json!({"state":state})).await?;
        }
        self.commit(tx).await
    }

    pub async fn request_cancel(&self, id: &str) -> Result<Run> {
        let mut tx = self.write().await?;
        let run = require_run(&mut tx, id).await?;
        if run.terminal() || run.cancel_requested {
            return Ok(run);
        }
        sqlx::query("UPDATE runs SET cancel_requested=1,updated_at=? WHERE id=?")
            .bind(now())
            .bind(id)
            .execute(&mut *tx)
            .await?;
        run_event(&mut tx, &run, "run.cancel_requested", json!({})).await?;
        if run.state != "running" {
            cancel_records(&mut tx, &run).await?;
        }
        self.commit(tx).await?;
        self.run(id).await
    }

    pub async fn cancel_live(&self, id: &str) -> Result<()> {
        let mut tx = self.write().await?;
        let run = require_run(&mut tx, id).await?;
        if run.terminal() {
            return Ok(());
        }
        finalize_cancel(self, tx, &run).await
    }

    pub async fn uncertain_calls(&self, id: &str) -> Result<Vec<Value>> {
        self.run(id).await?;
        let rows: Vec<(String, String)> =
            sqlx::query_as("SELECT id,call FROM calls WHERE run_id=? AND state='uncertain'")
                .bind(id)
                .fetch_all(&self.pool)
                .await?;
        rows.into_iter()
            .map(|(id, call)| Ok(json!({"id":id,"call":serde_json::from_str::<Value>(&call)?})))
            .collect()
    }

    pub async fn resolve_recovery(&self, id: &str, call_id: &str, action: &str) -> Result<Run> {
        let mut tx = self.write().await?;
        let run = require_run(&mut tx, id).await?;
        if run.state != "needs_recovery" || run.cancel_requested {
            return Err(Fault::conflict("run has no unresolved recovery"));
        }
        let call: String = sqlx::query_scalar(
            "SELECT call FROM calls WHERE run_id=? AND id=? AND state='uncertain'",
        )
        .bind(id)
        .bind(call_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Fault::missing("uncertain call"))?;
        match action {
            "retry" => {
                sqlx::query("UPDATE calls SET state='pending',approved=0 WHERE id=?")
                    .bind(call_id)
                    .execute(&mut *tx)
                    .await?;
            }
            "skip" => skip_unknown(&mut tx, &run, call_id, &serde_json::from_str(&call)?).await?,
            _ => return Err(Fault::invalid("use retry or skip for recovery")),
        }
        run_event(
            &mut tx,
            &run,
            "run.recovery_resolved",
            json!({"call_id":call_id,"action":action}),
        )
        .await?;
        change_state(&mut tx, &run, "queued", None).await?;
        self.commit(tx).await?;
        self.run(id).await
    }
}

pub(super) async fn finalize_cancel(
    store: &Store,
    mut tx: Transaction<'_, Sqlite>,
    run: &Run,
) -> Result<()> {
    cancel_records(&mut tx, run).await?;
    store.commit(tx).await
}

pub(super) async fn cancel_records(db: &mut sqlx::SqliteConnection, run: &Run) -> Result<()> {
    close_calls(db, run, "run cancelled").await?;
    preserve_notices(db, run).await?;
    sqlx::query(
        "UPDATE approvals SET state='cancelled',resolved_at=? WHERE run_id=? AND state='pending'",
    )
    .bind(now())
    .bind(&run.id)
    .execute(&mut *db)
    .await?;
    change_state(db, run, "cancelled", None).await?;
    settle_task(db, run, "cancelled").await
}
