use super::{
    Store,
    approvals::record_request,
    events::{append, run_event},
    permissions::{PermissionKind, execution_policy},
    require_chat,
    runs::{change_state, require_run},
};
use crate::agents::Tier;
use crate::error::{Fault, Result};
use crate::extensions::roles::RoleScope;
use crate::types::{Call, ChatSettings, Decision, Item, Run};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

#[derive(Debug, sqlx::FromRow)]
pub struct PendingCall {
    pub id: String,
    #[sqlx(json)]
    pub call: Call,
    pub approved: bool,
    protected_arguments: Option<Vec<u8>>,
}

pub enum ToolAccess {
    Write,
    Shell,
    ScheduledShell,
    Mcp(Value),
    Skill,
    Confirm,
    ConfirmWrite,
    ConfirmInstall,
    Ordinary,
}

impl ToolAccess {
    pub(crate) fn classify(name: &str, arguments: &Value, mcp: Value) -> Self {
        match name {
            "write_file" | "apply_patch" => Self::Write,
            "run_command" => Self::Shell,
            "restart_subwake" if !arguments["staged_backend"].is_null() => Self::ConfirmInstall,
            "restart_subwake" => Self::Write,
            "read_skill" => Self::Skill,
            super::credentials::TOOL_NAME if arguments["action"] == "get" => Self::Confirm,
            super::credentials::TOOL_NAME if arguments["action"] == "delete" => Self::Write,
            "create_project" => Self::ConfirmWrite,
            "find_project_folders" if !arguments["within"].is_null() => Self::Confirm,
            "subwake_app" => crate::http::agent_app::access(arguments),
            crate::computer::TOOL => crate::computer::access(arguments),
            crate::qq_bridge::TOOL => crate::qq_bridge::access(arguments),
            "mcp_search_tools" => Self::Ordinary,
            name if name.starts_with("mcp_") => Self::Mcp(mcp),
            _ => Self::Ordinary,
        }
    }

    pub(super) fn permission(&self) -> Option<PermissionKind> {
        match self {
            Self::Write => Some(PermissionKind::Write),
            Self::Shell => Some(PermissionKind::Shell),
            Self::ScheduledShell | Self::ConfirmInstall => Some(PermissionKind::ScheduledShell),
            Self::Mcp(_) => Some(PermissionKind::Mcp),
            Self::Skill | Self::ConfirmWrite | Self::Confirm | Self::Ordinary => None,
        }
    }

    pub(super) fn decision(
        &self,
        policy: &crate::types::Permissions,
        full_access: bool,
    ) -> Decision {
        match self {
            _ if full_access => Decision::Allow,
            Self::ConfirmInstall if policy.write == Decision::Deny || policy.shell == Decision::Deny => Decision::Deny,
            Self::ConfirmInstall => Decision::Ask,
            Self::ConfirmWrite if policy.write == Decision::Deny => Decision::Deny,
            Self::Confirm | Self::ConfirmWrite => Decision::Ask,
            _ => self
                .permission()
                .map_or(Decision::Allow, |kind| kind.decision(policy)),
        }
    }

    fn mcp_detail(&self) -> &Value {
        match self {
            Self::Mcp(detail) => detail,
            _ => &Value::Null,
        }
    }

    pub(super) fn allowed_by(&self, scopes: &RoleScope, name: &str) -> bool {
        let detail = self.mcp_detail();
        if matches!(self, Self::ScheduledShell) && !scopes.allows("run_command", None, None) {
            return false;
        }
        let alias = crate::tools::tool_alias(detail);
        scopes.allows(name, alias.as_deref(), detail["server_id"].as_str())
    }
}

pub enum CallStart {
    Started,
    NeedsApproval,
    Denied,
    Reload,
}

impl Store {
    pub async fn pending_calls(&self, run: &Run, limit: usize) -> Result<Vec<PendingCall>> {
        let mut pending: Vec<PendingCall> = sqlx::query_as(
            "SELECT id,call,approved,protected_arguments FROM calls WHERE run_id=? AND state='pending' ORDER BY seq LIMIT ?",
        )
        .bind(&run.id)
        .bind(limit.clamp(1, 32) as i64)
        .fetch_all(&self.pool)
        .await?;
        for call in &mut pending {
            if let Some(protected) = call.protected_arguments.take() {
                call.call.arguments = crate::provider::secret::unprotect(&protected)?;
            }
        }
        Ok(pending)
    }

    #[cfg(test)]
    pub async fn next_call(&self, run: &Run) -> Result<Option<PendingCall>> {
        Ok(self.pending_calls(run, 1).await?.into_iter().next())
    }

    pub async fn start_call(
        &self,
        run: &Run,
        call: &PendingCall,
        access: ToolAccess,
        settings: &ChatSettings,
        arguments: &Value,
        catalog_full_access: bool,
    ) -> Result<CallStart> {
        let mut tx = self.write().await?;
        assert_active(&mut tx, run).await?;
        let chat = require_chat(&mut tx, &run.chat_id).await?;
        let (policy, roles) = execution_policy(&mut tx, run).await?;
        if roles.full_access != catalog_full_access {
            return Ok(CallStart::Reload);
        }
        if !roles.allows_tier(Tier::of(&chat), &call.call.name)
            || (call.call.name == "report_to_parent" && run.task_id.is_none())
        {
            return Ok(CallStart::Denied);
        }
        if !access.allowed_by(&roles, &call.call.name) {
            return Ok(CallStart::Denied);
        }
        if matches!(access, ToolAccess::Mcp(_) | ToolAccess::Skill) {
            let current = &chat.settings;
            if current.skills != settings.skills
                || current.mcp_servers != settings.mcp_servers
                || current.plugins != settings.plugins
                || current.role_id != settings.role_id
            {
                return Ok(CallStart::Reload);
            }
        }
        let mut decision = access.decision(&policy, roles.full_access);
        if !roles.full_access
            && matches!(access, ToolAccess::Shell)
            && let Some(command) = arguments["command"].as_str()
        {
            let execpolicy = super::execpolicy::read_in(&mut tx).await?;
            decision = execpolicy.evaluate(command, decision);
        }
        if decision == Decision::Deny {
            return Ok(CallStart::Denied);
        }
        if !call.approved {
            let credential = if call.call.name == super::credentials::TOOL_NAME
                && arguments["action"] == "get"
            {
                match super::credentials::disclosure::request(&mut tx, run, &chat, arguments).await
                {
                    Ok(detail) => Some(detail),
                    Err(error) if matches!(error.code, "invalid_request" | "not_found") => {
                        return Ok(CallStart::Denied);
                    }
                    Err(error) => return Err(error),
                }
            } else {
                None
            };
            if decision == Decision::Ask {
                let detail = credential.unwrap_or_else(|| {
                    json!({
                            "kind":"permission", "tool":call.call.name, "arguments":arguments,
                            "mcp":access.mcp_detail(), "project_id":chat.project_id
                    })
                });
                record_request(&mut tx, run, call, detail).await?;
                self.commit(tx).await?;
                return Ok(CallStart::NeedsApproval);
            }
            if let Some(grant) = credential {
                super::credentials::disclosure::record_full_access(&mut tx, run, &call.id, grant)
                    .await?;
            }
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
    let mut output = output.clone();
    super::secret_history::redact_output(&call.name, &mut output);
    let changed = sqlx::query("UPDATE calls SET state='done',output=?,wait_task=NULL,protected_arguments=NULL WHERE id=? AND run_id=? AND state<>'done'")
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
    change_state(db, run, "queued", None).await.map(|_| ())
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
