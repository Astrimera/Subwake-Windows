use super::{
    Store,
    events::{append, run_event},
    permissions::effective_permissions,
    require_chat,
    runs::{change_state, require_run},
};
use crate::error::{Fault, Result};
use crate::types::{Call, ChatSettings, Decision, Item, Run};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

#[derive(Debug, sqlx::FromRow)]
pub struct PendingCall {
    pub id: String,
    #[sqlx(json)]
    pub call: Call,
    pub approved: bool,
}

pub enum ToolAccess {
    Write,
    Shell,
    Mcp {
        alias: Option<String>,
        server_id: Option<String>,
    },
    Skill,
    Ordinary,
}

pub enum CallStart {
    Started,
    NeedsApproval,
    Denied,
    Reload,
}

impl Store {
    pub async fn next_call(&self, run: &Run) -> Result<Option<PendingCall>> {
        Ok(sqlx::query_as("SELECT id,call,approved FROM calls WHERE run_id=? AND state='pending' ORDER BY seq LIMIT 1")
            .bind(&run.id).fetch_optional(&self.pool).await?)
    }

    pub async fn start_call(
        &self,
        run: &Run,
        call: &PendingCall,
        access: ToolAccess,
        settings: &ChatSettings,
    ) -> Result<CallStart> {
        let mut tx = self.write().await?;
        assert_active(&mut tx, run).await?;
        let (alias, server) = match &access {
            ToolAccess::Mcp { alias, server_id } => (alias.as_deref(), server_id.as_deref()),
            _ => (None, None),
        };
        let roles = crate::extensions::roles::scopes(&mut tx, run).await?;
        if !roles.allows(&call.call.name, alias, server) {
            return Ok(CallStart::Denied);
        }
        if matches!(access, ToolAccess::Mcp { .. } | ToolAccess::Skill) {
            let current = require_chat(&mut tx, &run.chat_id).await?.settings;
            if current.skills != settings.skills
                || current.mcp_servers != settings.mcp_servers
                || current.plugins != settings.plugins
                || current.role_id != settings.role_id
            {
                return Ok(CallStart::Reload);
            }
        }
        let decision = match access {
            ToolAccess::Write => effective_permissions(&mut tx, run).await?.write,
            ToolAccess::Shell => effective_permissions(&mut tx, run).await?.shell,
            ToolAccess::Mcp { .. } => effective_permissions(&mut tx, run).await?.mcp,
            ToolAccess::Skill | ToolAccess::Ordinary => Decision::Allow,
        };
        match decision {
            Decision::Deny => return Ok(CallStart::Denied),
            Decision::Ask if !call.approved => return Ok(CallStart::NeedsApproval),
            _ => {}
        }
        let updated = sqlx::query(
            "UPDATE calls SET state='running' WHERE id=? AND run_id=? AND state='pending'",
        )
        .bind(&call.id)
        .bind(&run.id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if updated != 1 {
            return Err(Fault::conflict("tool no longer pending"));
        }
        run_event(
            &mut tx,
            run,
            "tool.started",
            json!({"call_id":call.id,"provider_call_id":call.call.id,"name":call.call.name}),
        )
        .await?;
        self.commit(tx).await?;
        Ok(CallStart::Started)
    }

    pub async fn finish_call(&self, run: &Run, call: &PendingCall, output: &Value) -> Result<()> {
        let mut tx = self.write().await?;
        record_output(&mut tx, run, &call.id, &call.call, output).await?;
        self.commit(tx).await
    }

    pub async fn wait_for_task(&self, run: &Run, call: &PendingCall, task: &str) -> Result<()> {
        let mut tx = self.write().await?;
        assert_active(&mut tx, run).await?;
        let cycle: bool = sqlx::query_scalar(
            "WITH RECURSIVE targets(id) AS (
            SELECT target_chat_id FROM tasks WHERE id=?
            UNION SELECT t.target_chat_id FROM targets x
            JOIN runs r ON r.chat_id=x.id AND r.state='waiting_workers'
            JOIN calls c ON c.run_id=r.id AND c.state='waiting'
            JOIN tasks t ON t.id=c.wait_task
          ) SELECT EXISTS(SELECT 1 FROM targets WHERE id=?)",
        )
        .bind(task)
        .bind(&run.chat_id)
        .fetch_one(&mut *tx)
        .await?;
        if cycle {
            return Err(Fault::conflict(
                "waiting would create a cycle between chats",
            ));
        }
        sqlx::query("UPDATE calls SET state='waiting',wait_task=? WHERE id=? AND state='pending'")
            .bind(task)
            .bind(&call.id)
            .execute(&mut *tx)
            .await?;
        change_state(&mut tx, run, "waiting_workers", None).await?;
        run_event(
            &mut tx,
            run,
            "run.waiting_for_task",
            json!({"task_id":task}),
        )
        .await?;
        self.commit(tx).await
    }

    pub async fn wake_waiters(&self) -> Result<()> {
        let mut tx = self.write().await?;
        let pairs: Vec<(String, String)> = sqlx::query_as("SELECT c.id,r.id FROM calls c JOIN runs r ON r.id=c.run_id
              JOIN tasks t ON t.id=c.wait_task WHERE c.state='waiting' AND r.state='waiting_workers' AND t.state<>'open'")
            .fetch_all(&mut *tx).await?;
        if pairs.is_empty() {
            return Ok(());
        }
        for (call, run) in pairs {
            sqlx::query("UPDATE calls SET state='pending',wait_task=NULL WHERE id=?")
                .bind(call)
                .execute(&mut *tx)
                .await?;
            let run = require_run(&mut tx, &run).await?;
            change_state(&mut tx, &run, "queued", None).await?;
        }
        self.commit(tx).await
    }
}

pub(super) async fn assert_active(db: &mut SqliteConnection, run: &Run) -> Result<()> {
    let current = require_run(db, &run.id).await?;
    if current.state != "running" || current.cancel_requested {
        return Err(Fault::conflict("run is no longer active"));
    }
    Ok(())
}

pub(super) async fn record_output(
    db: &mut SqliteConnection,
    run: &Run,
    id: &str,
    call: &Call,
    output: &Value,
) -> Result<()> {
    let changed = sqlx::query("UPDATE calls SET state='done',output=?,wait_task=NULL WHERE id=? AND run_id=? AND state<>'done'")
        .bind(output.to_string()).bind(id).bind(&run.id).execute(&mut *db).await?.rows_affected();
    if changed == 1 {
        let item = Item::Tool {
            call_id: call.id.clone(),
            name: call.name.clone(),
            output: output.clone(),
        };
        let seq = append(db, &run.chat_id, Some(run), &item).await?;
        run_event(
            db,
            run,
            "tool.completed",
            json!({"call_id":id,"provider_call_id":call.id,"name":call.name,"message_seq":seq,"ok":output["ok"]}),
        )
        .await?;
    }
    Ok(())
}

pub(super) async fn close_calls(db: &mut SqliteConnection, run: &Run, reason: &str) -> Result<()> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT id,call,state FROM calls WHERE run_id=? AND state<>'done' ORDER BY seq",
    )
    .bind(&run.id)
    .fetch_all(&mut *db)
    .await?;
    for (id, call, state) in rows {
        record_output(db, run, &id, &serde_json::from_str(&call)?,
            &json!({"ok":false,"error":reason,"outcome_unknown":matches!(state.as_str(),"running"|"uncertain")})).await?;
    }
    Ok(())
}

pub(super) async fn release_wait(db: &mut SqliteConnection, run: &Run) -> Result<()> {
    close_calls(
        db,
        run,
        "the user sent a follow-up while the run was waiting",
    )
    .await?;
    change_state(db, run, "queued", None).await
}

pub(super) async fn skip_unknown(
    db: &mut SqliteConnection,
    run: &Run,
    id: &str,
    call: &Call,
) -> Result<()> {
    record_output(
        db,
        run,
        id,
        call,
        &json!({"ok":false,"error":"skipped after interruption","outcome_unknown":true}),
    )
    .await
}
