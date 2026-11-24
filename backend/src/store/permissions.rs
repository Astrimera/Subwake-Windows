use super::Store;
use crate::error::Result;
use crate::types::{ChatSettings, Decision, Permissions, Run};
use sqlx::SqliteConnection;

impl Store {
    pub async fn effective_permissions(&self, run: &Run) -> Result<Permissions> {
        effective_permissions(&mut *self.pool.acquire().await?, run).await
    }
}

pub(crate) async fn scoped_settings(
    db: &mut SqliteConnection,
    run: &Run,
) -> Result<Vec<ChatSettings>> {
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

pub(super) async fn effective_permissions(
    db: &mut SqliteConnection,
    run: &Run,
) -> Result<Permissions> {
    let settings = scoped_settings(db, run).await?;
    let mut policy = Permissions {
        write: Decision::Allow,
        shell: Decision::Allow,
        mcp: Decision::Allow,
    };
    for settings in settings {
        policy = policy.restrict(&settings.permissions);
        if let Some(id) = settings.role_id {
            let role = crate::extensions::roles::get(db, &id).await?;
            policy = policy.restrict(&role.permissions);
        }
    }
    Ok(policy)
}
