use super::catalog::{McpEntry, Plugin};
use crate::error::{Fault, Result};
use sqlx::SqliteConnection;

impl crate::store::Store {
    /// Explain removal conflicts without exporting chat settings or role prompts.
    /// Include archived chats, as well as components that would disappear with a plugin.
    pub async fn extension_usage(&self, kind: &str, id: &str) -> Result<serde_json::Value> {
        let field = match kind {
            "skills" => "$.skills",
            "mcp_servers" => "$.mcp_servers",
            "plugins" => "$.plugins",
            "roles" => "$.role_id",
            _ => return Err(Fault::missing("extension kind")),
        };
        let rows: Vec<(String, String, String, Option<String>, bool)> = sqlx::query_as(
            "WITH targets(field,id) AS (
                SELECT ?1, ?2
                UNION ALL
                SELECT '$.skills', j.value FROM plugins p, json_each(p.spec,'$.skills') j
                  WHERE ?1='$.plugins' AND p.id=?2 AND NOT EXISTS (
                    SELECT 1 FROM plugins o, json_each(o.spec,'$.skills') k
                    WHERE o.id<>p.id AND k.value=j.value)
                UNION ALL
                SELECT '$.mcp_servers', j.value FROM plugins p, json_each(p.spec,'$.mcp_servers') j
                  WHERE ?1='$.plugins' AND p.id=?2
                  AND NOT EXISTS (SELECT 1 FROM independent_mcp_servers WHERE server_id=j.value)
                  AND NOT EXISTS (
                    SELECT 1 FROM plugins o, json_each(o.spec,'$.mcp_servers') k
                    WHERE o.id<>p.id AND k.value=j.value)
            )
            SELECT 'chat', c.id, c.title, p.title, c.archived
              FROM chats c LEFT JOIN projects p ON c.project_id=p.id
             WHERE EXISTS (
                SELECT 1 FROM targets t, json_each(c.settings,t.field) j WHERE j.value=t.id)
            UNION ALL
            SELECT 'role', r.id, json_extract(r.spec,'$.name'), NULL, 0 FROM roles r
             WHERE EXISTS (
                SELECT 1 FROM targets t, json_each(r.spec,t.field) j WHERE j.value=t.id)
            UNION ALL
            SELECT 'plugin', p.id, json_extract(p.spec,'$.name'), NULL, 0 FROM plugins p
             WHERE EXISTS (SELECT 1 FROM json_each(p.spec,?1) j WHERE j.value=?2)
            ORDER BY 5, 1, 3, 2",
        )
        .bind(field)
        .bind(id)
        .fetch_all(&self.pool)
        .await?;
        let references = rows.into_iter().map(|(kind, id, name, project, archived)| {
            serde_json::json!({
                "kind":kind, "id":id, "name":name, "project":project, "archived":archived,
            })
        }).collect::<Vec<_>>();
        Ok(serde_json::json!({"references":references}))
    }
}

pub(super) async fn previous(db: &mut SqliteConnection, id: &str) -> Result<Option<Plugin>> {
    let spec: Option<String> = sqlx::query_scalar("SELECT spec FROM plugins WHERE id=?")
        .bind(id)
        .fetch_optional(db)
        .await?;
    Ok(spec.as_deref().map(serde_json::from_str).transpose()?)
}

async fn owned_by_plugin(db: &mut SqliteConnection, field: &str, id: &str) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM plugins p, json_each(p.spec,?) j WHERE j.value=?)",
    )
    .bind(field)
    .bind(id)
    .fetch_one(db)
    .await?)
}

async fn require_unselected(db: &mut SqliteConnection, field: &str, id: &str) -> Result<()> {
    let selected: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM chats c, json_each(c.settings,?) j WHERE j.value=?
         UNION ALL SELECT 1 FROM roles r, json_each(r.spec,?) j WHERE j.value=?)",
    )
    .bind(field)
    .bind(id)
    .bind(field)
    .bind(id)
    .fetch_one(&mut *db)
    .await?;
    if selected {
        return Err(Fault::conflict(format!(
            "disable references to the extension {id} before removing it"
        )));
    }
    Ok(())
}

pub(super) async fn require_detached(
    db: &mut SqliteConnection,
    field: &str,
    id: &str,
) -> Result<()> {
    if owned_by_plugin(db, field, id).await? {
        return Err(Fault::conflict(
            "remove the owning plugin before removing its component",
        ));
    }
    require_unselected(db, field, id).await
}

pub(super) async fn register_independent_mcp(
    db: &mut SqliteConnection,
    entry: &McpEntry,
) -> Result<()> {
    let spec = serde_json::to_string(entry)?;
    // A plugin may have the same ID with paths rebased into its managed snapshot.
    // The plugin stays active until its last owner is removed.
    if !owned_by_plugin(db, "$.mcp_servers", &entry.id).await? {
        sqlx::query("INSERT INTO mcp_servers(id,spec) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET spec=excluded.spec")
            .bind(&entry.id)
            .bind(&spec)
            .execute(&mut *db)
            .await?;
    }
    sqlx::query("INSERT INTO independent_mcp_servers(server_id,spec) VALUES(?,?) ON CONFLICT(server_id) DO UPDATE SET spec=excluded.spec")
        .bind(&entry.id)
        .bind(spec)
        .execute(db)
        .await?;
    Ok(())
}

/// Call after deleting or replacing the plugin row, in the same write transaction.
pub(super) async fn prune_components(db: &mut SqliteConnection, previous: &Plugin) -> Result<()> {
    for id in &previous.skills {
        if !owned_by_plugin(db, "$.skills", id).await? {
            require_unselected(db, "$.skills", id).await?;
            sqlx::query("DELETE FROM skills WHERE id=?")
                .bind(id)
                .execute(&mut *db)
                .await?;
        }
    }
    for id in &previous.mcp_servers {
        if owned_by_plugin(db, "$.mcp_servers", id).await? {
            continue;
        }
        let restored = sqlx::query(
            "UPDATE mcp_servers SET spec=(SELECT spec FROM independent_mcp_servers WHERE server_id=?)
             WHERE id=? AND EXISTS(SELECT 1 FROM independent_mcp_servers WHERE server_id=?)",
        )
        .bind(id)
        .bind(id)
        .bind(id)
        .execute(&mut *db)
        .await?;
        if restored.rows_affected() == 0 {
            require_unselected(db, "$.mcp_servers", id).await?;
            sqlx::query("DELETE FROM mcp_servers WHERE id=?")
                .bind(id)
                .execute(&mut *db)
                .await?;
        }
    }
    Ok(())
}
