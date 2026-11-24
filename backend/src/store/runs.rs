use super::{
    Store,
    events::{append, run_event},
    inputs::apply_inputs,
};
use crate::error::{Fault, Result};
use crate::types::{Call, Item, Run, id, now};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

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
) -> Result<()> {
    sqlx::query("UPDATE runs SET state=?,error=?,updated_at=? WHERE id=?")
        .bind(state)
        .bind(error)
        .bind(now())
        .bind(&run.id)
        .execute(&mut *db)
        .await?;
    run_event(db, run, "run.state", json!({"state":state,"error":error})).await?;
    Ok(())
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

    pub async fn claim<'a>(&self, busy: impl Iterator<Item = &'a str>) -> Result<Option<Run>> {
        let busy: Vec<_> = busy.collect();
        let mut tx = self.write().await?;
        let selected: Option<Run> = sqlx::query_as(
            "SELECT r.* FROM runs r WHERE r.state='queued' AND r.cancel_requested=0
             AND r.id NOT IN (SELECT value FROM json_each(?))
             AND NOT EXISTS(SELECT 1 FROM runs a WHERE a.chat_id=r.chat_id AND a.id<>r.id
                 AND ((a.started_at IS NOT NULL AND a.state NOT IN ('succeeded','failed','cancelled'))
                    OR (r.started_at IS NULL AND a.seq<r.seq AND a.state='queued' AND (
                        a.task_id IS NULL OR NOT EXISTS (
                            SELECT 1 FROM task_dependencies d JOIN tasks t ON t.id=d.prerequisite
                            WHERE d.task_id=a.task_id AND t.state<>'completed'
                        )
                    ))))
             AND NOT EXISTS(SELECT 1 FROM task_dependencies d JOIN tasks t ON t.id=d.prerequisite
                 WHERE d.task_id=r.task_id AND t.state<>'completed')
             ORDER BY r.seq LIMIT 1",
        )
        .bind(serde_json::to_string(&busy)?)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(mut run) = selected else {
            return Ok(None);
        };
        if run.started_at.is_none() {
            let started_at = now();
            sqlx::query("UPDATE runs SET started_at=? WHERE id=?")
                .bind(started_at)
                .bind(&run.id)
                .execute(&mut *tx)
                .await?;
            run.started_at = Some(started_at);
        }
        change_state(&mut tx, &run, "running", None).await?;
        self.commit(tx).await?;
        run.state = "running".into();
        Ok(Some(run))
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
        let seq = append(&mut tx, &run.chat_id, Some(run), item).await?;
        for call in calls {
            sqlx::query("INSERT INTO calls(id,run_id,call,state) VALUES(?,?,?,'pending')")
                .bind(id())
                .bind(&run.id)
                .bind(serde_json::to_string(call)?)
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
            "model_id":run.model_id,"effort":run.effort,"usage":usage}),
        )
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
        change_state(&mut tx, run, "succeeded", None).await?;
        super::task_review::settle_task(&mut tx, run, "review").await?;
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
            change_state(&mut tx, &run, "needs_recovery", Some(message)).await?;
        } else {
            super::effects::close_calls(&mut tx, &run, "run ended before this tool could run")
                .await?;
            change_state(&mut tx, &run, "failed", Some(message)).await?;
            super::task_review::settle_task(&mut tx, &run, "failed").await?;
        }
        self.commit(tx).await
    }
}
