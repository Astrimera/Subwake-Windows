use super::{
    Store,
    effects::{PendingCall, assert_active, record_output},
    events::run_event,
    runs::{change_state, require_run},
};
use crate::error::{Fault, Result};
use crate::types::{Run, id, now};
use serde_json::{Value, json};
use sqlx::Row;

impl Store {
    pub async fn ask(&self, run: &Run, call: &PendingCall, detail: Value) -> Result<()> {
        let mut tx = self.write().await?;
        assert_active(&mut tx, run).await?;
        let approval = id();
        sqlx::query("INSERT INTO approvals(id,call_id,run_id,detail,state,created_at) VALUES(?,?,?,?,'pending',?)")
            .bind(&approval).bind(&call.id).bind(&run.id).bind(detail.to_string()).bind(now()).execute(&mut *tx).await?;
        sqlx::query("UPDATE calls SET state='approval' WHERE id=? AND state='pending'")
            .bind(&call.id)
            .execute(&mut *tx)
            .await?;
        change_state(&mut tx, run, "waiting_approval", None).await?;
        run_event(
            &mut tx,
            run,
            "approval.requested",
            json!({"approval_id":approval,"call_id":call.id,"provider_call_id":call.call.id,"detail":detail}),
        )
        .await?;
        self.commit(tx).await
    }

    pub async fn approvals(&self, pending_only: bool) -> Result<Vec<Value>> {
        let rows = sqlx::query("SELECT a.*,r.chat_id,r.task_id FROM approvals a JOIN runs r ON r.id=a.run_id
                               WHERE (NOT ? OR a.state='pending') ORDER BY a.created_at DESC, a.id LIMIT 400")
            .bind(pending_only).fetch_all(&self.pool).await?;
        rows.into_iter().map(|r| Ok(json!({
            "id":r.get::<String,_>("id"),"run_id":r.get::<String,_>("run_id"),"call_id":r.get::<String,_>("call_id"),
            "chat_id":r.get::<String,_>("chat_id"),"task_id":r.get::<Option<String>,_>("task_id"),
            "detail":serde_json::from_str::<Value>(&r.get::<String,_>("detail"))?,
            "state":r.get::<String,_>("state"),"created_at":r.get::<i64,_>("created_at"),
            "resolved_at":r.get::<Option<i64>,_>("resolved_at"),"answer":r.get::<Option<String>,_>("answer")
        }))).collect()
    }

    pub async fn decide(&self, approval: &str, allow: bool) -> Result<Run> {
        let mut tx = self.write().await?;
        let (run_id, state, call_id, call_json, detail): (String, String, String, String, String) =
            sqlx::query_as("SELECT a.run_id,a.state,a.call_id,c.call,a.detail FROM approvals a JOIN calls c ON c.id=a.call_id WHERE a.id=?")
                .bind(approval).fetch_optional(&mut *tx).await?.ok_or_else(|| Fault::missing("approval"))?;
        if serde_json::from_str::<Value>(&detail)?["kind"] != "permission" {
            return Err(Fault::invalid(
                "answer the question instead of approving a command",
            ));
        }
        let run = require_run(&mut tx, &run_id).await?;
        let decision = if allow { "approved" } else { "denied" };
        if state == decision {
            return Ok(run);
        }
        if state != "pending" || run.state != "waiting_approval" || run.cancel_requested {
            return Err(Fault::conflict("approval has already been resolved"));
        }
        sqlx::query("UPDATE approvals SET state=?,resolved_at=? WHERE id=?")
            .bind(decision)
            .bind(now())
            .bind(approval)
            .execute(&mut *tx)
            .await?;
        if allow {
            sqlx::query("UPDATE calls SET state='pending',approved=1 WHERE id=?")
                .bind(&call_id)
                .execute(&mut *tx)
                .await?;
        } else {
            let call = serde_json::from_str(&call_json)?;
            record_output(
                &mut tx,
                &run,
                &call_id,
                &call,
                &json!({"ok":false,"error":"user denied the tool call"}),
            )
            .await?;
        }
        run_event(
            &mut tx,
            &run,
            "approval.resolved",
            json!({"approval_id":approval,"decision":decision}),
        )
        .await?;
        change_state(&mut tx, &run, "queued", None).await?;
        self.commit(tx).await?;
        self.run(&run_id).await
    }

    pub async fn answer(&self, approval: &str, answer: &str) -> Result<Run> {
        crate::types::nonempty(answer, 64 * 1024, "answer")?;
        let mut tx = self.write().await?;
        let (run_id, state, call_id, call_json, detail, old_answer): (
            String,
            String,
            String,
            String,
            String,
            Option<String>,
        ) = sqlx::query_as(
            "SELECT a.run_id,a.state,a.call_id,c.call,a.detail,a.answer
                FROM approvals a JOIN calls c ON c.id=a.call_id WHERE a.id=?",
        )
        .bind(approval)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Fault::missing("question"))?;
        let run = require_run(&mut tx, &run_id).await?;
        if serde_json::from_str::<Value>(&detail)?["kind"] != "question" {
            return Err(Fault::invalid("the request needs a permission decision"));
        }
        if old_answer.as_deref() == Some(answer) {
            return Ok(run);
        }
        if state != "pending" || run.state != "waiting_approval" || run.cancel_requested {
            return Err(Fault::conflict("question has already been resolved"));
        }
        sqlx::query("UPDATE approvals SET state='approved',answer=?,resolved_at=? WHERE id=?")
            .bind(answer)
            .bind(now())
            .bind(approval)
            .execute(&mut *tx)
            .await?;
        record_output(
            &mut tx,
            &run,
            &call_id,
            &serde_json::from_str(&call_json)?,
            &json!({"ok":true,"answer":answer}),
        )
        .await?;
        run_event(
            &mut tx,
            &run,
            "approval.resolved",
            json!({"approval_id":approval,"decision":"answered"}),
        )
        .await?;
        change_state(&mut tx, &run, "queued", None).await?;
        self.commit(tx).await?;
        self.run(&run_id).await
    }
}
