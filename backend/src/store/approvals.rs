use super::{
    Store,
    effects::{PendingCall, assert_active, record_output},
    events::run_event,
    runs::{change_state, require_run},
    supervision::{Report, ReportKind, report},
};
use crate::error::{Fault, Result};
use crate::types::{Call, Run, id, now};
use serde_json::{Value, json};
use sqlx::{Row, SqliteConnection};

impl Store {
    pub async fn ask(&self, run: &Run, call: &PendingCall, detail: Value) -> Result<String> {
        let mut tx = self.write().await?;
        assert_active(&mut tx, run).await?;
        let approval_id = record_request(&mut tx, run, call, detail).await?;
        self.commit(tx).await?;
        Ok(approval_id)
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
        self.decide_with_options(approval, allow, false).await
    }

    pub async fn decide_with_options(
        &self,
        approval: &str,
        allow: bool,
        remember_prefix: bool,
    ) -> Result<Run> {
        let mut tx = self.write().await?;
        let run = Self::decide_in(&mut tx, approval, allow).await?;
        if allow && remember_prefix {
            let detail: Option<String> =
                sqlx::query_scalar("SELECT detail FROM approvals WHERE id=?")
                    .bind(approval)
                    .fetch_optional(&mut *tx)
                    .await?;
            if let Some(raw) = detail
                && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
                && parsed["tool"] == "run_command"
                && let Some(command) = parsed["arguments"]["command"].as_str()
            {
                let _ = super::execpolicy::remember_prefix_in(&mut tx, command).await?;
            }
        }
        self.commit(tx).await?;
        Ok(run)
    }

    pub(crate) async fn decide_in(db: &mut SqliteConnection, approval: &str, allow: bool) -> Result<Run> {
        let (run_id, state, call_id, call_json, detail): (String, String, String, String, String) =
            sqlx::query_as("SELECT a.run_id,a.state,a.call_id,c.call,a.detail FROM approvals a JOIN calls c ON c.id=a.call_id WHERE a.id=?")
                .bind(approval).fetch_optional(&mut *db).await?.ok_or_else(|| Fault::missing("approval"))?;
        if serde_json::from_str::<Value>(&detail)?["kind"] != "permission" {
            return Err(Fault::invalid(
                "answer the question instead of approving a command",
            ));
        }
        let run = require_run(db, &run_id).await?;
        let decision = if allow { "approved" } else { "denied" };
        if state == decision {
            return Ok(run);
        }
        if state != "pending" || run.state != "waiting_approval" || run.cancel_requested {
            return Err(Fault::conflict("approval has already been resolved"));
        }
        resolve_permission(
            db,
            &run,
            approval,
            &call_id,
            &serde_json::from_str(&call_json)?,
            allow,
            true,
        )
        .await?;
        require_run(db, &run_id).await
    }

    pub async fn answer(&self, approval: &str, answer: &str) -> Result<Run> {
        let mut tx = self.write().await?;
        let run = Self::answer_in(&mut tx, approval, answer).await?;
        self.commit(tx).await?;
        Ok(run)
    }

    pub(crate) async fn answer_in(db: &mut SqliteConnection, approval: &str, answer: &str) -> Result<Run> {
        crate::types::nonempty(answer, 64 * 1024, "answer")?;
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
        .fetch_optional(&mut *db)
        .await?
        .ok_or_else(|| Fault::missing("question"))?;
        let run = require_run(db, &run_id).await?;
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
            .execute(&mut *db)
            .await?;
        record_output(
            db,
            &run,
            &call_id,
            &serde_json::from_str(&call_json)?,
            &json!({"ok":true,"answer":answer}),
        )
        .await?;
        run_event(
            db,
            &run,
            "approval.resolved",
            json!({"approval_id":approval,"decision":"answered"}),
        )
        .await?;
        change_state(db, &run, "queued", None).await?;
        require_run(db, &run_id).await
    }
}

pub(super) async fn record_request(
    db: &mut SqliteConnection,
    run: &Run,
    call: &PendingCall,
    mut detail: Value,
) -> Result<String> {
    if let Some(args) = detail.get_mut("arguments") {
        super::secret_history::redact_arguments(&call.call.name, args);
    }
    let changed = sqlx::query(
        "UPDATE calls SET state='approval' WHERE id=? AND run_id=? AND state='pending'",
    )
    .bind(&call.id)
    .bind(&run.id)
    .execute(&mut *db)
    .await?
    .rows_affected();
    if changed != 1 {
        return Err(Fault::conflict("tool no longer pending"));
    }
    let approval = id();
    sqlx::query("INSERT INTO approvals(id,call_id,run_id,detail,state,created_at) VALUES(?,?,?,?,'pending',?)")
        .bind(&approval).bind(&call.id).bind(&run.id).bind(detail.to_string()).bind(now()).execute(&mut *db).await?;
    change_state(db, run, "waiting_approval", None).await?;
    run_event(
        db,
        run,
        "approval.requested",
        json!({"approval_id":approval,"call_id":call.id,"provider_call_id":call.call.id,"detail":detail}),
    )
    .await?;
    let blocker = detail["question"]
        .as_str()
        .or_else(|| detail["text"].as_str())
        .unwrap_or("执行已暂停，需要批准工具调用。");
    report(
        db,
        run,
        Report {
            key: &format!("approval:{approval}"),
            kind: ReportKind::Blocked,
            text: blocker,
            message_seq: None,
            approval_id: Some(&approval),
        },
    )
    .await?;
    Ok(approval)
}

pub(super) async fn resolve_for_policy(
    db: &mut SqliteConnection,
    run: &Run,
    approval: &str,
    call_id: &str,
    call: &Call,
    allow: bool,
) -> Result<()> {
    resolve_permission(db, run, approval, call_id, call, allow, false).await
}

async fn resolve_permission(
    db: &mut SqliteConnection,
    run: &Run,
    approval: &str,
    call_id: &str,
    call: &Call,
    allow: bool,
    manual: bool,
) -> Result<()> {
    let decision = if allow { "approved" } else { "denied" };
    let source = if manual { "user" } else { "global_permissions" };
    sqlx::query("UPDATE approvals SET state=?,resolved_at=?,detail=json_set(detail,'$.source',?) WHERE id=?")
        .bind(decision)
        .bind(now())
        .bind(source)
        .bind(approval)
        .execute(&mut *db)
        .await?;
    if allow {
        // A policy update requeues the original call, which still reads the latest policy at start.
        sqlx::query("UPDATE calls SET state='pending',approved=? WHERE id=?")
            .bind(manual)
            .bind(call_id)
            .execute(&mut *db)
            .await?;
    } else {
        let error = if manual {
            "user denied the tool call"
        } else {
            "denied by tool permissions"
        };
        record_output(db, run, call_id, call, &json!({"ok":false,"error":error})).await?;
    }
    run_event(
        db,
        run,
        "approval.resolved",
        json!({"approval_id":approval,"decision":decision,"source":source}),
    )
    .await?;
    change_state(db, run, "queued", None).await?;
    Ok(())
}
