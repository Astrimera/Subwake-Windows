mod formats;
mod policy;

pub(crate) use policy::RoleScope;

use crate::error::{Fault, Result};
use crate::store::{Store, emit};
use crate::types::{Permissions, nonempty};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqliteConnection;
use std::{collections::BTreeMap, path::PathBuf};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Role {
    pub id: String,
    pub name: String,
    pub description: String,
    pub instructions: String,
    pub model_hint: Option<String>,
    pub model_id: Option<String>,
    pub effort: Option<String>,
    pub tools: Option<Vec<String>>,
    pub disallowed_tools: Vec<String>,
    pub permissions: Permissions,
    pub skills: Vec<String>,
    pub mcp_servers: Option<Vec<String>>,
    pub completion_checks: Vec<String>,
    pub report: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoleImport {
    pub file: PathBuf,
    pub format: Option<String>,
    #[serde(default)]
    pub model_aliases: BTreeMap<String, String>,
    #[serde(default)]
    pub preview: bool,
}

pub async fn get(db: &mut SqliteConnection, id: &str) -> Result<Role> {
    let spec: String = sqlx::query_scalar("SELECT spec FROM roles WHERE id=?")
        .bind(id)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| Fault::missing("Subwake agent role"))?;
    Ok(serde_json::from_str(&spec)?)
}

pub async fn optional(db: &mut SqliteConnection, id: Option<&str>) -> Result<Option<Role>> {
    if let Some(id) = id {
        Ok(Some(get(db, id).await?))
    } else {
        Ok(None)
    }
}

impl Store {
    pub async fn roles(&self) -> Result<Vec<Role>> {
        let items: Vec<String> =
            sqlx::query_scalar("SELECT spec FROM roles ORDER BY json_extract(spec,'$.name'),id")
                .fetch_all(&self.pool)
                .await?;
        items
            .iter()
            .map(|item| Ok(serde_json::from_str(item)?))
            .collect()
    }

    pub async fn import_role(&self, request: RoleImport) -> Result<Role> {
        let RoleImport {
            file,
            format,
            model_aliases,
            preview,
        } = request;
        if model_aliases.len() > 64 {
            return Err(Fault::invalid("too many model aliases"));
        }
        let mut role = tokio::task::spawn_blocking(move || formats::load(&file, format.as_deref()))
            .await
            .map_err(Fault::internal)??;
        let mut tx = self.write().await?;
        if let Some(hint) = &role.model_hint {
            let mapped = model_aliases.get(hint).map(String::as_str).unwrap_or(hint);
            let candidates:Vec<String>=sqlx::query_scalar("SELECT id FROM models WHERE id=? OR json_extract(spec,'$.model')=? OR json_extract(spec,'$.name')=?")
                .bind(mapped).bind(mapped).bind(mapped).fetch_all(&mut *tx).await?;
            if let [id] = candidates.as_slice() {
                role.model_id = Some(id.clone());
            } else {
                role.report.push(format!(
                    "model hint {hint} requires an unambiguous Subwake model mapping"
                ));
            }
        }
        role.skills = resolve_bindings(&mut tx, "skills", &role.skills, &mut role.report).await?;
        if let Some(servers) = &role.mcp_servers {
            role.mcp_servers =
                Some(resolve_bindings(&mut tx, "mcp_servers", servers, &mut role.report).await?);
        }
        if preview {
            return Ok(role);
        }
        let previous: Option<String> = sqlx::query_scalar(
            "SELECT spec FROM roles WHERE id=? AND EXISTS
            (SELECT 1 FROM chats WHERE json_extract(settings,'$.role_id')=roles.id)",
        ).bind(&role.id).fetch_optional(&mut *tx).await?;
        let terminal_policy_changed = previous.as_deref().is_some_and(|spec| {
            serde_json::from_str::<Role>(spec).map_or(true, |old| {
                old.tools != role.tools || old.disallowed_tools != role.disallowed_tools
                    || old.permissions.shell != role.permissions.shell || old.permissions.write != role.permissions.write
            })
        });
        sqlx::query("INSERT INTO roles(id,spec) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET spec=excluded.spec")
            .bind(&role.id).bind(serde_json::to_string(&role)?).execute(&mut *tx).await?;
        emit(&mut tx, "roles.changed", json!({"id":role.id})).await?;
        self.commit(tx).await?;
        if terminal_policy_changed {
            self.terminal_grants.revoke(None);
        }
        Ok(role)
    }

    pub async fn remove_role(&self, id: &str) -> Result<Value> {
        let mut tx = self.write().await?;
        let attached: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM chats WHERE json_extract(settings,'$.role_id')=?)",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        if attached {
            return Err(Fault::conflict(
                "detach this role from its chats before removing it",
            ));
        }
        if sqlx::query("DELETE FROM roles WHERE id=?")
            .bind(id)
            .execute(&mut *tx)
            .await?
            .rows_affected()
            == 0
        {
            return Err(Fault::missing("Subwake agent role"));
        }
        emit(&mut tx, "roles.changed", json!({"id":id,"removed":true})).await?;
        self.commit(tx).await?;
        Ok(json!({"ok":true}))
    }
}

async fn resolve_bindings(
    db: &mut SqliteConnection,
    table: &str,
    refs: &[String],
    report: &mut Vec<String>,
) -> Result<Vec<String>> {
    let sql = match table {
        "skills" => "SELECT id FROM skills WHERE id=? OR json_extract(spec,'$.name')=?",
        _ => "SELECT id FROM mcp_servers WHERE id=? OR json_extract(spec,'$.spec.name')=?",
    };
    let mut result = vec![];
    for name in refs {
        nonempty(name, 256, "extension reference")?;
        let matches: Vec<String> = sqlx::query_scalar(sql)
            .bind(name)
            .bind(name)
            .fetch_all(&mut *db)
            .await?;
        if let [id] = matches.as_slice() {
            if !result.contains(id) {
                result.push(id.clone())
            }
        } else {
            report.push(format!(
                "{table} reference {name} requires registration or an unambiguous name"
            ));
        }
    }
    Ok(result)
}
