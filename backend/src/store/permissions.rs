use super::{
    Store, approvals::resolve_for_policy, effects::ToolAccess, emit, require_chat,
    runs::require_run,
};
use crate::agents::Tier;
use crate::error::Result;
use crate::extensions::roles::RoleScope;
use crate::types::{ChatSettings, Decision, Permissions, Run};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::SqliteConnection;

#[derive(Deserialize, Serialize)]
pub struct GlobalPermissions {
    pub permissions: Permissions,
    #[serde(default)]
    pub full_access: bool,
    #[serde(default)]
    pub supervisor_model_id: Option<String>,
    pub revision: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PermissionPatch {
    pub write: Option<Decision>,
    pub shell: Option<Decision>,
    pub mcp: Option<Decision>,
    pub full_access: Option<bool>,
    /// Omit to keep the selection, send "" to disable automatic supervision.
    pub supervisor_model_id: Option<String>,
}

#[derive(Clone, Copy)]
pub(super) enum PermissionKind {
    Write,
    Shell,
    ScheduledShell,
    Mcp,
}

impl PermissionKind {
    pub(super) fn decision(self, policy: &Permissions) -> Decision {
        match self {
            Self::Write => policy.write,
            Self::Shell => policy.shell,
            Self::ScheduledShell => policy.write.restrict(policy.shell),
            Self::Mcp => policy.mcp,
        }
    }

    fn edited(self, patch: &PermissionPatch) -> bool {
        match self {
            Self::Write => patch.write.is_some(),
            Self::Shell => patch.shell.is_some(),
            Self::ScheduledShell => patch.write.is_some() || patch.shell.is_some(),
            Self::Mcp => patch.mcp.is_some(),
        }
    }
}

impl Store {
    pub(crate) async fn execution_policy(&self, run: &Run) -> Result<(Permissions, RoleScope)> {
        let mut tx = self.pool.begin().await?;
        let policy = execution_policy(&mut tx, run).await?;
        tx.commit().await?;
        Ok(policy)
    }

    pub async fn global_permissions(&self) -> Result<GlobalPermissions> {
        read_global(&mut *self.pool.acquire().await?).await
    }

    pub async fn change_global_permissions(
        &self,
        patch: PermissionPatch,
    ) -> Result<GlobalPermissions> {
        self.apply_permission_change(patch, true).await
    }

    pub(crate) async fn apply_permission_change(
        &self,
        patch: PermissionPatch,
        authorized_in_managed_mode: bool,
    ) -> Result<GlobalPermissions> {
        let mut tx = self.write().await?;
        let mut current = read_global(&mut tx).await?;
        if !current.full_access && !authorized_in_managed_mode {
            return Err(crate::error::Fault::conflict(
                "permission changes now require user approval",
            ));
        }
        if patch.supervisor_model_id.is_none()
            && patch.write.is_none()
            && patch.shell.is_none()
            && patch.mcp.is_none()
            && patch
                .full_access
                .is_none_or(|enabled| enabled == current.full_access)
        {
            return Ok(current);
        }
        let old_full = current.full_access;
        let old_reviewer = current.supervisor_model_id.clone();
        let old = current.permissions.clone();
        if let Some(id) = &patch.supervisor_model_id {
            if id.is_empty() {
                current.supervisor_model_id = None;
            } else {
                if patch.full_access == Some(true) {
                    return Err(crate::error::Fault::invalid("choose supervised or full access"));
                }
                crate::provider::registry::select_model(&mut tx, Some(id), None).await?;
                current.supervisor_model_id = Some(id.clone());
                current.full_access = false;
            }
        }
        current.full_access = patch.full_access.unwrap_or(current.full_access);
        if current.full_access {
            current.supervisor_model_id = None;
        }
        current.permissions = Permissions {
            write: patch.write.unwrap_or(current.permissions.write),
            shell: patch.shell.unwrap_or(current.permissions.shell),
            mcp: patch.mcp.unwrap_or(current.permissions.mcp),
        };
        current.revision += 1;
        sqlx::query("UPDATE preferences SET value=? WHERE key='global_permissions'")
            .bind(serde_json::to_string(&current)?)
            .execute(&mut *tx)
            .await?;
        emit(
            &mut tx,
            "permissions.changed",
            serde_json::to_value(&current)?,
        )
        .await?;
        let tighter = |before: Decision, after| before != after && before.restrict(after) == after;
        if !current.full_access {
            let before = if old_full { Permissions::FULL } else { old.clone() };
            super::commitments::guard::tighten(
                &mut tx,
                tighter(before.write, current.permissions.write),
                tighter(before.shell, current.permissions.shell),
                tighter(before.mcp, current.permissions.mcp),
            )
            .await?;
        }
        reconcile_pending(&mut tx, &patch).await?;
        self.commit(tx).await?;
        if old_reviewer != current.supervisor_model_id || (old_full && !current.full_access) || (!current.full_access
            && (tighter(old.shell, current.permissions.shell) || tighter(old.write, current.permissions.write))) {
            self.terminal_grants.revoke(None);
        }
        Ok(current)
    }
}

pub(super) async fn initialize(db: &mut SqliteConnection) -> Result<()> {
    let initialized: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM preferences WHERE key='global_permissions')",
    )
    .fetch_one(&mut *db)
    .await?;
    if !initialized {
        let top = require_chat(db, "top").await?;
        let initial = GlobalPermissions {
            permissions: top.settings.permissions,
            full_access: false,
            supervisor_model_id: None,
            revision: 0,
        };
        sqlx::query("INSERT INTO preferences(key,value) VALUES('global_permissions',?)")
            .bind(serde_json::to_string(&initial)?)
            .execute(db)
            .await?;
    }
    Ok(())
}

pub(super) async fn read_global(db: &mut SqliteConnection) -> Result<GlobalPermissions> {
    let raw: String =
        sqlx::query_scalar("SELECT value FROM preferences WHERE key='global_permissions'")
            .fetch_one(db)
            .await?;
    Ok(serde_json::from_str(&raw)?)
}

pub(crate) async fn full_access(db: &mut SqliteConnection) -> Result<bool> {
    Ok(read_global(db).await?.full_access)
}

pub(super) async fn scoped_settings(db: &mut SqliteConnection, chat_id: &str, task_id: Option<&str>) -> Result<(Vec<ChatSettings>, bool, bool)> {
    let rows: Vec<(String, bool, bool)> = sqlx::query_as(
        "WITH RECURSIVE sources(id,source_chat_id,parent_task_id,spec) AS (
                SELECT id,source_chat_id,parent_task_id,spec FROM tasks WHERE id=?
                UNION SELECT t.id,t.source_chat_id,t.parent_task_id,t.spec FROM tasks t
                    JOIN sources s ON t.id=s.parent_task_id
            ), chats_in_scope(id,parent_id,kind,settings) AS (
                SELECT id,parent_id,kind,settings FROM chats
                    WHERE id=? OR id IN (SELECT source_chat_id FROM sources)
                UNION SELECT c.id,c.parent_id,c.kind,c.settings FROM chats c
                    JOIN chats_in_scope p ON c.id=p.parent_id
            ), scoped_specs(spec) AS (
                SELECT spec FROM sources
                UNION ALL
                SELECT (SELECT spec FROM tasks WHERE target_chat_id=c.id ORDER BY rowid LIMIT 1)
                FROM chats_in_scope c WHERE c.kind='agent'
                    AND json_extract(c.settings,'$.permission_ceiling.write')='deny'
            ) SELECT settings, EXISTS(SELECT 1 FROM scoped_specs
                WHERE json_extract(spec,'$.read_only')=1 OR json_extract(spec,'$.task_kind')
                    IN ('advisor_plan','advisor_copy','code_review')),
                EXISTS(SELECT 1 FROM scoped_specs WHERE json_extract(spec,'$.task_kind')='code_review')
                AND NOT EXISTS(SELECT 1 FROM scoped_specs WHERE COALESCE(json_extract(spec,'$.task_kind'),'') != 'code_review'
                    AND (json_extract(spec,'$.read_only')=1 OR json_extract(spec,'$.task_kind') IN ('advisor_plan','advisor_copy')))
                FROM chats_in_scope",
    )
    .bind(task_id)
    .bind(chat_id)
    .fetch_all(db)
    .await?;
    let read_only = rows.first().is_some_and(|(_, ro, _)| *ro);
    let review_shell = rows.first().is_some_and(|(_, _, review)| *review);
    let settings = rows.iter().map(|(raw, _, _)| serde_json::from_str(raw)).collect::<serde_json::Result<_>>()?;
    Ok((settings, read_only, review_shell))
}

pub(super) async fn execution_policy(
    db: &mut SqliteConnection,
    run: &Run,
) -> Result<(Permissions, RoleScope)> {
    scoped_policy(db, &run.chat_id, run.task_id.as_deref()).await
}

pub(super) async fn scoped_policy(
    db: &mut SqliteConnection,
    chat_id: &str,
    task_id: Option<&str>,
) -> Result<(Permissions, RoleScope)> {
    let global = read_global(db).await?;
    if global.full_access {
        return Ok((Permissions::FULL, RoleScope::full_access()));
    }
    let mut policy = global.permissions;
    let (settings, mut read_only, mut review_shell) = scoped_settings(db, chat_id, task_id).await?;
    let in_plan_mode = settings.iter().any(|s| {
        s.collaboration_mode
            .as_deref()
            .is_some_and(|m| m.eq_ignore_ascii_case("plan"))
    });
    if in_plan_mode {
        read_only = true;
        review_shell = false;
    }
    let scope = RoleScope::from_settings(db, &settings, read_only, review_shell).await?;
    if read_only {
        policy = policy.restrict(&Permissions {
            shell: if review_shell { Decision::Allow } else { Decision::Deny },
            ..Permissions::READ_ONLY
        });
    }
    for settings in settings {
        if let Some(ceiling) = &settings.permission_ceiling {
            policy = policy.restrict(ceiling);
        }
    }
    for role in &scope.roles {
        policy = policy.restrict(&role.permissions);
    }
    Ok((policy, scope))
}

async fn reconcile_pending(db: &mut SqliteConnection, patch: &PermissionPatch) -> Result<()> {
    let pending: Vec<(String, String, String, String, String)> = sqlx::query_as(
        "SELECT a.id,a.run_id,a.call_id,c.call,a.detail FROM approvals a
            JOIN runs r ON r.id=a.run_id JOIN calls c ON c.id=a.call_id
            WHERE a.state='pending' AND c.state='approval' AND r.state='waiting_approval'
              AND NOT r.cancel_requested AND json_extract(a.detail,'$.kind')='permission'
            ORDER BY c.seq",
    )
    .fetch_all(&mut *db)
    .await?;
    for (approval, run_id, call_id, raw_call, detail) in pending {
        let call: crate::types::Call = serde_json::from_str(&raw_call)?;
        let detail: Value = serde_json::from_str(&detail)?;
        let access = if detail.get("credential_disclosure").is_some() {
            ToolAccess::Confirm
        } else {
            ToolAccess::classify(&call.name, &detail["arguments"], detail["mcp"].clone())
        };
        if patch.full_access.is_none()
            && !access.permission().is_some_and(|kind| kind.edited(patch))
        {
            continue;
        }
        let run = require_run(db, &run_id).await?;
        let chat = require_chat(db, &run.chat_id).await?;
        let (policy, roles) = execution_policy(db, &run).await?;
        let decision = if roles.allows_tier(Tier::of(&chat), &call.name)
            && access.allowed_by(&roles, &call.name)
        {
            access.decision(&policy, roles.full_access)
        } else {
            Decision::Deny
        };
        if decision != Decision::Ask {
            resolve_for_policy(
                db,
                &run,
                &approval,
                &call_id,
                &call,
                decision == Decision::Allow,
            )
            .await?;
        }
    }
    Ok(())
}
