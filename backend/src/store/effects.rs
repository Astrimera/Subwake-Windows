use super::{
    Store,
    approvals::{approval_scope, grant_matches, permission_request, record_request},
    commitments::guard,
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

#[cfg(test)]
mod steer_tests;

#[derive(Clone, Debug, sqlx::FromRow)]
pub struct PendingCall {
    pub id: String,
    #[sqlx(json)]
    pub call: Call,
    pub approved: bool,
    protected_arguments: Option<Vec<u8>>,
}

pub enum ToolAccess {
    ExtraReview,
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
            "follow_up_task" | "delegate_task" | "spawn_agent" | "start_manager"
                if arguments["allow_extra_review_round"] == true => Self::ExtraReview,
            "write_file" | "apply_patch" => Self::Write,
            "run_command" | "exec_command" => Self::Shell,
            "write_stdin"
                if arguments["eof"] == true || arguments["chars"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty() && s != "\u{3}") =>
            {
                Self::Shell
            }
            "write_stdin" | "kill_process" => Self::Ordinary,
            "restart_subwake" if !arguments["staged_backend"].is_null() => Self::ConfirmInstall,
            "restart_subwake" => Self::Write,
            "read_skill" => Self::Skill,
            super::credentials::TOOL_NAME if arguments["action"] == "get" => Self::Confirm,
            super::credentials::TOOL_NAME if arguments["action"] == "delete" => Self::Write,
            "create_project" => Self::ConfirmWrite,
            "find_project_folders" if !arguments["within"].is_null() => Self::Confirm,
            "subwake_app" => crate::http::agent_app::access(arguments),
            crate::browser::TOOL => crate::browser::access(arguments),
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
            Self::Skill | Self::ConfirmWrite | Self::Confirm | Self::Ordinary | Self::ExtraReview => None,
        }
    }

    pub(super) fn decision(
        &self,
        policy: &crate::types::Permissions,
        full_access: bool,
    ) -> Decision {
        match self {
            Self::ExtraReview => Decision::Ask,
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
        if let Some(servers) = detail["server_ids"].as_array()
            && !servers.iter().all(|id| id.as_str().is_some_and(|id| scopes.allows_server(id)))
        {
            return false;
        }
        let alias = crate::tools::tool_alias(detail);
        scopes.allows(name, alias.as_deref(), detail["server_id"].as_str())
    }
}

pub enum CallStart {
    Started,
    /// One exact command was allowed by the independent reviewer. This never
    /// grants host escalation or counts as a human approval for other tools.
    Supervised,
    NeedsApproval,
    Denied,
    /// Discard this pending snapshot and reload the queue and policy. A
    /// superseded call already has its matching tool output in the transcript.
    Reload,
}

// Some tools classified as Ordinary for permission purposes can still change
// the outside world (e.g. delegation, a browser click or a user notification).
// Allow known reads through; make a fresh decision for everything else.
fn needs_current_input(run: &Run, call: &PendingCall, args: &Value) -> bool {
    let name = call.call.name.as_str();
    if run.chat_id != "top" || crate::tools::Tools::is_parallel_safe_readonly(name) {
        return false;
    }
    let action = args["action"].as_str();
    match name {
        "view_image" | "web_fetch" | "find_project_folders" | "wait_for_task" => false,
        "long_term_memory" => action != Some("recall"),
        "manage_commitment" => !matches!(action, Some("time" | "list" | "get")),
        "subwake_app" => !matches!(crate::http::agent_app::access(args), ToolAccess::Ordinary),
        crate::browser::TOOL => !matches!(
            action,
            Some("status" | "tabs" | "snapshot" | "screenshot" | "wait_for")
        ),
        crate::computer::TOOL => !matches!(crate::computer::access(args), ToolAccess::Ordinary),
        crate::qq_bridge::TOOL => action != Some("status"),
        super::credentials::TOOL_NAME => action != Some("list"),
        _ => true,
    }
}

async fn has_pending_steer(db: &mut SqliteConnection, run: &Run) -> Result<bool> {
    // The opening submission shares the run's request key. Only later, direct
    // inputs for this run can supersede its calls. Agent reports are notices.
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM inputs i JOIN runs r ON r.id=i.run_id
         WHERE i.run_id=? AND i.message_seq IS NULL AND i.rewound=0
         AND i.user_authored=1 AND i.request_key<>r.request_key
         AND json_extract(i.item,'$.type')='user')",
    )
    .bind(&run.id)
    .fetch_one(db)
    .await?)
}

/// Caller holds the same SQLite write transaction that would start the call
/// or post a question. Leave the input queued until every tool call has a
/// matching result; applying a User in the middle breaks provider pairing.
pub(super) async fn skip_superseded(
    db: &mut SqliteConnection,
    run: &Run,
    call: &PendingCall,
    args: &Value,
) -> Result<bool> {
    let output = if let Some(reason) = guard::block_reason(db, run, &call.call.name, args).await? {
        guard::skipped(reason)
    } else if needs_current_input(run, call, args) && has_pending_steer(db, run).await? {
        json!({
            "ok": false,
            "skipped": true,
            "reason": "new_user_input",
            "error": "This attempt was not started. Reconsider the next action after reading the new user input. Do not retry automatically."
        })
    } else {
        return Ok(false);
    };
    // record_output also finishes running/uncertain calls in recovery paths.
    // Never replace a real result or claim an in-flight call was skipped.
    let pending: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM calls WHERE id=? AND run_id=? AND state='pending')",
    )
    .bind(&call.id)
    .bind(&run.id)
    .fetch_one(&mut *db)
    .await?;
    if !pending {
        return Err(Fault::conflict("tool no longer pending"));
    }
    record_output(db, run, &call.id, &call.call, &output).await?;
    Ok(true)
}

impl Store {
    /// Avoid launching a pre-tool hook for an already obsolete action. The
    /// authoritative check is repeated with the effective post-hook arguments.
    pub(crate) async fn skip_before_hook(
        &self,
        run: &Run,
        call: &PendingCall,
        args: &Value,
    ) -> Result<bool> {
        if !needs_current_input(run, call, args)
            || !has_pending_steer(&mut *self.pool.acquire().await?, run).await?
        {
            return Ok(false);
        }
        let mut tx = self.write().await?;
        assert_active(&mut tx, run).await?;
        let skipped = skip_superseded(&mut tx, run, call, args).await?;
        self.commit(tx).await?;
        Ok(skipped)
    }

    pub async fn pending_calls(&self, run: &Run, limit: usize) -> Result<Vec<PendingCall>> {
        let mut pending: Vec<PendingCall> = sqlx::query_as(
            "SELECT c.id,c.call,c.protected_arguments,
                    (c.approved AND EXISTS(SELECT 1 FROM approvals a WHERE a.run_id=c.run_id AND a.call_id=c.id AND a.state='approved'
                        AND a.rowid=(SELECT MAX(last.rowid) FROM approvals last WHERE last.run_id=c.run_id AND last.call_id=c.id)
                        AND json_extract(a.detail,'$.hook_policy_revision') IS (SELECT value FROM preferences WHERE key='lifecycle_hooks_revision')
                        AND json_extract(a.detail,'$.frozen_arguments')=1 AND json_extract(a.detail,'$.source')='user')) AS approved
             FROM calls c WHERE c.run_id=? AND c.state='pending' ORDER BY c.seq LIMIT ?",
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
        let mut reviewed = None;
        loop {
            let mut tx = self.write().await?;
            assert_active(&mut tx, run).await?;
            if skip_superseded(&mut tx, run, call, arguments).await? {
                self.commit(tx).await?;
                return Ok(CallStart::Reload);
            }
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
                    || current.manual_skills != settings.manual_skills
                    || current.manual_mcp_servers != settings.manual_mcp_servers
                    || current.plugins != settings.plugins
                    || current.role_id != settings.role_id
                {
                    return Ok(CallStart::Reload);
                }
            }
            let mut decision = access.decision(&policy, roles.full_access);
            let mut suggested_prefix = None;
            if matches!(access, ToolAccess::Shell)
                && let Some(command) = arguments["command"].as_str()
            {
                let execpolicy = super::execpolicy::read_in(&mut tx).await?;
                if roles.full_access {
                    if execpolicy.is_explicitly_denied(command) {
                        decision = Decision::Deny;
                    }
                } else {
                    decision = execpolicy.evaluate(command, decision);
                    let escalated = arguments["require_escalated"] == json!(true);
                    let read_only = chat.settings.sandbox_mode.as_deref()
                        .and_then(crate::codex_mode::config::CodexSandboxMode::parse)
                        == Some(crate::codex_mode::config::CodexSandboxMode::ReadOnly);
                    if policy.write == Decision::Ask && !roles.read_only
                        && (escalated || (!read_only && !execpolicy.automatically_readonly(command)))
                    {
                        decision = decision.restrict(Decision::Ask);
                    }
                    if arguments["require_escalated"] == json!(true) && decision == Decision::Allow {
                        decision = Decision::Ask;
                    }
                    if decision == Decision::Ask && policy.shell == Decision::Ask
                        && policy.write != Decision::Ask && arguments["require_escalated"] != true
                    {
                        suggested_prefix = execpolicy.approval_suggestion(command);
                    }
                }
            }
            if decision == Decision::Deny {
                return Ok(CallStart::Denied);
            }
            let supervisor = super::command_review::selected(&mut tx, &access).await?;
            let scope = if reviewed.is_some() || supervisor.is_some() || call.approved || decision == Decision::Ask {
                approval_scope(&mut tx, run, chat.project_id.as_deref(), arguments, json!([policy, roles, chat.settings, access.mcp_detail()])).await?
            } else { String::new() };
            let granted = grant_matches(&mut tx, run, call, arguments, &scope).await?;
            let mut review_detail = None;
            if !granted && let Some(model_id) = supervisor {
                let request = super::command_review::Request::prepare(
                    &mut tx, run, call, model_id, &scope, arguments, &roles,
                ).await?;
                let Some(verdict) = reviewed.take() else {
                    // Never hold a SQLite writer while a provider streams a decision.
                    tx.rollback().await?;
                    reviewed = Some(request.review(self).await);
                    continue;
                };
                let (outcome, detail) = request.apply(&mut tx, run, call, verdict).await?;
                if outcome == Decision::Deny {
                    self.commit(tx).await?;
                    return Ok(CallStart::Denied);
                }
                decision = outcome;
                review_detail = Some(detail);
            } else if reviewed.is_some() && !granted {
                // Supervision was switched off during review. Never reuse that answer.
                decision = Decision::Ask;
            }
            if !granted {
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
                if decision == Decision::Ask || call.approved {
                    let mut detail = credential.unwrap_or_else(|| {
                        json!({
                                "kind":"permission", "tool":call.call.name, "arguments":arguments,
                                "mcp":access.mcp_detail(), "project_id":chat.project_id
                        })
                    });
                    if matches!(call.call.name.as_str(), "run_command" | "exec_command") {
                        detail["shell_argument"] = json!("command");
                    }
                    if matches!(access, ToolAccess::ExtraReview) {
                        detail["review_override"] = super::review_override::binding(&mut tx, &call.call.name, arguments).await?;
                    }
                    if let Some(detail_review) = review_detail {
                        detail["supervision"] = detail_review;
                    } else if let Some(prefix) = suggested_prefix {
                        detail["remember_prefix"] = json!(prefix);
                    }
                    permission_request(&mut tx, run, call, detail, arguments, &scope).await?;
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
            guard::claim(&mut tx, run, &call.id, &call.call.name, arguments).await?;
            run_event(
                &mut tx,
                run,
                "tool.started",
                json!({"call_id":call.id,"provider_call_id":call.call.id,"name":call.call.name}),
            )
            .await?;
            self.commit(tx).await?;
            return Ok(if review_detail.is_some() { CallStart::Supervised } else { CallStart::Started });
        }
    }

    /// Codex-mode call gate: evaluates Codex sandbox/approval policy + execpolicy
    /// within the effective Subwake role, tier and task permission ceilings.
    pub async fn start_codex_call(
        &self,
        run: &Run,
        call: &PendingCall,
        access: ToolAccess,
        arguments: &Value,
        sandbox: &crate::codex_mode::config::CodexSandboxMode,
        approval: &crate::codex_mode::config::CodexApprovalPolicy,
    ) -> Result<CallStart> {
        use crate::codex_mode::config::{CodexApprovalPolicy, CodexSandboxMode};
        let mut reviewed = None;
        loop {
            let mut tx = self.write().await?;
            assert_active(&mut tx, run).await?;
            if skip_superseded(&mut tx, run, call, arguments).await? {
                self.commit(tx).await?;
                return Ok(CallStart::Reload);
            }
            let chat = require_chat(&mut tx, &run.chat_id).await?;
            let (policy, roles) = execution_policy(&mut tx, run).await?;

            let mut suggested_prefix = None;
            let decision = match &access {
                ToolAccess::Write => {
                    if *sandbox == CodexSandboxMode::ReadOnly {
                        Decision::Deny
                    } else if matches!(approval, CodexApprovalPolicy::Never | CodexApprovalPolicy::OnRequest)
                        || roles.full_access
                    {
                        Decision::Allow
                    } else {
                        Decision::Ask
                    }
                }
                ToolAccess::Shell => {
                    let cmd = arguments["cmd"]
                        .as_str()
                        .or_else(|| arguments["command"].as_str())
                        .unwrap_or_default();
                    let wants_escalated = arguments["sandbox_permissions"].as_str()
                        == Some("require_escalated")
                        || arguments["require_escalated"] == json!(true);
                    let execpolicy = super::execpolicy::read_in(&mut tx).await?;
                    if execpolicy.is_explicitly_denied(cmd) {
                        Decision::Deny
                    } else if wants_escalated {
                        match approval {
                            CodexApprovalPolicy::Never => Decision::Deny,
                            CodexApprovalPolicy::OnRequest | CodexApprovalPolicy::Untrusted => {
                                Decision::Ask
                            }
                        }
                    } else {
                        let base = match approval {
                            CodexApprovalPolicy::Never | CodexApprovalPolicy::OnRequest => {
                                Decision::Allow
                            }
                            CodexApprovalPolicy::Untrusted => Decision::Ask,
                        };
                        let mut evaluated = execpolicy.evaluate(cmd, base);
                        if evaluated == Decision::Ask && base == Decision::Ask
                            && policy.shell == Decision::Allow && policy.write != Decision::Ask
                            && call.call.name == "exec_command"
                        {
                            suggested_prefix = execpolicy.approval_suggestion(cmd);
                        }
                        if !roles.full_access && !roles.read_only && policy.write == Decision::Ask
                            && *sandbox != CodexSandboxMode::ReadOnly && !execpolicy.automatically_readonly(cmd) {
                            evaluated = evaluated.restrict(Decision::Ask);
                        }
                        if evaluated == Decision::Ask && *approval == CodexApprovalPolicy::Never {
                            Decision::Deny
                        } else {
                            evaluated
                        }
                    }
                }
                ToolAccess::Mcp(_) => {
                    if policy.mcp == Decision::Deny && !roles.full_access {
                        Decision::Deny
                    } else if call.call.name == "connect_project_mcp" || (*approval == CodexApprovalPolicy::Untrusted && !roles.full_access) {
                        Decision::Ask
                    } else {
                        Decision::Allow
                    }
                }
                _ => Decision::Allow,
            };

            let name = call.call.name.as_str();
            let tier = Tier::of(&chat);
            let Some(role_tool) = roles.codex_role_tool(&chat, name) else {
                return Ok(CallStart::Denied);
            };
            if !access.allowed_by(&roles, role_tool) {
                return Ok(CallStart::Denied);
            }
            let mut decision = decision.restrict(access.decision(&policy, roles.full_access));
            if name == "exec_command" && arguments["cmd"].as_str().is_some_and(|cmd|
                crate::codex_mode::apply_patch::try_extract_shell_apply_patch(cmd).is_some()
            ) {
                if !roles.allows_tier(tier, "apply_patch") || !ToolAccess::Write.allowed_by(&roles, "apply_patch") {
                    return Ok(CallStart::Denied);
                }
                decision = decision.restrict(ToolAccess::Write.decision(&policy, roles.full_access));
            }
            if decision == Decision::Ask && *approval == CodexApprovalPolicy::Never && name != "connect_project_mcp" {
                return Ok(CallStart::Denied);
            }
            if decision == Decision::Deny {
                return Ok(CallStart::Denied);
            }
            let supervisor = super::command_review::selected(&mut tx, &access).await?;
            let scope = if reviewed.is_some() || supervisor.is_some() || call.approved || decision == Decision::Ask {
                approval_scope(&mut tx, run, chat.project_id.as_deref(), arguments, json!([policy, roles, chat.settings, sandbox, approval, access.mcp_detail()])).await?
            } else { String::new() };
            let granted = grant_matches(&mut tx, run, call, arguments, &scope).await?;
            let mut review_detail = None;
            if !granted && let Some(model_id) = supervisor {
                let request = super::command_review::Request::prepare(
                    &mut tx, run, call, model_id, &scope, arguments, &roles,
                ).await?;
                let Some(verdict) = reviewed.take() else {
                    // Never hold a SQLite writer while a provider streams a decision.
                    tx.rollback().await?;
                    reviewed = Some(request.review(self).await);
                    continue;
                };
                let (outcome, detail) = request.apply(&mut tx, run, call, verdict).await?;
                if outcome == Decision::Deny {
                    self.commit(tx).await?;
                    return Ok(CallStart::Denied);
                }
                decision = outcome;
                review_detail = Some(detail);
            } else if reviewed.is_some() && !granted {
                // Supervision was switched off during review. Never reuse that answer.
                decision = Decision::Ask;
            }
            if (call.approved || decision == Decision::Ask) && !granted {
                let mut detail = json!({
                    "kind": "permission",
                    "tool": call.call.name,
                    "arguments": arguments,
                    "mcp": access.mcp_detail(),
                    "project_id": chat.project_id,
                });
                if call.call.name == "exec_command" { detail["shell_argument"] = json!("cmd"); }
                if let Some(just) = arguments["justification"].as_str()
                    && !just.trim().is_empty()
                {
                    detail["justification"] = json!(just);
                }
                if let Some(detail_review) = review_detail {
                    detail["supervision"] = detail_review;
                } else if let Some(prefix) = suggested_prefix {
                    detail["remember_prefix"] = json!(prefix);
                }
                permission_request(&mut tx, run, call, detail, arguments, &scope).await?;
                self.commit(tx).await?;
                return Ok(CallStart::NeedsApproval);
            }
            if name == "request_user_input" {
                let detail = crate::codex_mode::tools::codex_question_detail(arguments)?;
                record_request(&mut tx, run, call, detail).await?;
                self.commit(tx).await?;
                return Ok(CallStart::NeedsApproval);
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
            guard::claim(&mut tx, run, &call.id, &call.call.name, arguments).await?;
            run_event(
                &mut tx,
                run,
                "tool.started",
                json!({"call_id":call.id,"provider_call_id":call.call.id,"name":call.call.name}),
            )
            .await?;
            self.commit(tx).await?;
            return Ok(if review_detail.is_some() { CallStart::Supervised } else { CallStart::Started });
        }
    }

    pub async fn finish_call(&self, run: &Run, call: &PendingCall, output: &Value) -> Result<()> {
        let mut tx = self.write().await?;
        record_output(&mut tx, run, &call.id, &call.call, output).await?;
        if run.chat_id != "top" {
            guard::settle_recovery(&mut tx, run, &call.id).await?;
        }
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
    let tracked: Option<bool> = sqlx::query_scalar(
        "UPDATE calls SET state='done',output=?,wait_task=NULL,protected_arguments=NULL
         WHERE id=? AND run_id=? AND state<>'done' RETURNING work_link IS NOT NULL",
    )
    .bind(output.to_string()).bind(id).bind(&run.id).fetch_optional(&mut *db).await?;
    // A duplicate may be the first definitive outcome of an unknown call.
    // All untracked first completions avoid the assignment lookup.
    if run.chat_id != "top" && tracked != Some(false) {
        guard::completed(db, id, &output, tracked.is_some()).await?;
    }
    if tracked.is_some() {
        let item = Item::Tool {
            call_id: call.id.clone(),
            name: call.name.clone(),
            output: output.clone(),
        };
        let seq = append(db, &run.chat_id, Some(run), &item).await?;
        if matches!(call.name.as_str(), "read_file" | "read_attachment" | "read_task_artifact")
            && output["ok"] == true
        {
            super::commitments::evidence::observe_call(db, run, id, seq).await?;
        }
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
