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
    pub revision: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PermissionPatch {
    pub write: Option<Decision>,
    pub shell: Option<Decision>,
    pub mcp: Option<Decision>,
}

#[derive(Clone, Copy)]
pub(super) enum PermissionKind {
    Write,
    Shell,
    Mcp,
}

impl PermissionKind {
    pub(super) fn decision(self, policy: &Permissions) -> Decision {
        match self {
            Self::Write => policy.write,
            Self::Shell => policy.shell,
            Self::Mcp => policy.mcp,
        }
    }

    fn edited(self, patch: &PermissionPatch) -> bool {
        match self {
            Self::Write => patch.write.is_some(),
            Self::Shell => patch.shell.is_some(),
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
        let mut tx = self.write().await?;
        let mut current = read_global(&mut tx).await?;
        if patch.write.is_none() && patch.shell.is_none() && patch.mcp.is_none() {
            return Ok(current);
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
        reconcile_pending(&mut tx, &patch).await?;
        self.commit(tx).await?;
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
            revision: 0,
        };
        sqlx::query("INSERT INTO preferences(key,value) VALUES('global_permissions',?)")
            .bind(serde_json::to_string(&initial)?)
            .execute(db)
            .await?;
    }
    Ok(())
}

async fn read_global(db: &mut SqliteConnection) -> Result<GlobalPermissions> {
    let raw: String =
        sqlx::query_scalar("SELECT value FROM preferences WHERE key='global_permissions'")
            .fetch_one(db)
            .await?;
    Ok(serde_json::from_str(&raw)?)
}

async fn scoped_settings(db: &mut SqliteConnection, run: &Run) -> Result<Vec<ChatSettings>> {
    let settings: Vec<String> = sqlx::query_scalar(
        "WITH RECURSIVE sources(id,source_chat_id,parent_task_id) AS (
                SELECT id,source_chat_id,parent_task_id FROM tasks WHERE id=?
                UNION SELECT t.id,t.source_chat_id,t.parent_task_id FROM tasks t
                    JOIN sources s ON t.id=s.parent_task_id
            ), chats_in_scope(id,parent_id,settings) AS (
                SELECT id,parent_id,settings FROM chats
                    WHERE id=? OR id IN (SELECT source_chat_id FROM sources)
                UNION SELECT c.id,c.parent_id,c.settings FROM chats c
                    JOIN chats_in_scope p ON c.id=p.parent_id
            ) SELECT settings FROM chats_in_scope",
    )
    .bind(&run.task_id)
    .bind(&run.chat_id)
    .fetch_all(db)
    .await?;
    settings
        .iter()
        .map(|raw| Ok(serde_json::from_str(raw)?))
        .collect()
}

pub(super) async fn execution_policy(
    db: &mut SqliteConnection,
    run: &Run,
) -> Result<(Permissions, RoleScope)> {
    let mut policy = read_global(db).await?.permissions;
    let settings = scoped_settings(db, run).await?;
    let scope = RoleScope::from_settings(db, &settings).await?;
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
        let access = ToolAccess::classify(&call.name, &detail["arguments"], detail["mcp"].clone());
        let Some(kind) = access.permission().filter(|kind| kind.edited(patch)) else {
            continue;
        };
        let run = require_run(db, &run_id).await?;
        let chat = require_chat(db, &run.chat_id).await?;
        let (policy, roles) = execution_policy(db, &run).await?;
        let decision =
            if Tier::of(&chat).allows(&call.name) && access.allowed_by(&roles, &call.name) {
                kind.decision(&policy)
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
