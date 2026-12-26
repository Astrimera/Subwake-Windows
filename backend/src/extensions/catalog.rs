use super::{Skill, Transport, import};
use crate::error::{Fault, Result};
use crate::store::{Store, emit};
use crate::types::{ChatSettings, id, nonempty};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, SqliteConnection};
use std::collections::BTreeSet;
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SkillInstall {
    pub directory: PathBuf,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct McpSpec {
    pub name: String,
    pub transport: Transport,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct McpEntry {
    pub id: String,
    pub spec: McpSpec,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct McpImport {
    pub file: PathBuf,
    pub expected_digest: Option<String>,
    #[serde(default)]
    pub preview: bool,
    #[serde(default)]
    pub format: import::mcp_config::McpFormat,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PluginInstall {
    pub directory: PathBuf,
    #[serde(default)]
    pub preview: Option<bool>,
    #[serde(default)]
    pub expected_digest: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct Plugin {
    pub id: String,
    pub name: String,
    pub description: String,
    pub skills: Vec<String>,
    pub mcp_servers: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub report: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<String>,
}

pub struct Catalog {
    pub role_context: String,
    pub skills: Vec<Skill>,
    pub servers: Vec<McpEntry>,
}

impl Store {
    pub async fn extension_revision(&self) -> Result<i64> {
        Ok(sqlx::query_scalar("SELECT COALESCE(MAX(seq),0) FROM events WHERE kind IN
            ('extensions.changed','extensions.authenticated','extensions.disconnected','roles.changed')")
            .fetch_one(&self.pool).await?)
    }

    pub async fn codex_context_revision(&self) -> Result<i64> {
        Ok(sqlx::query_scalar("SELECT COALESCE(MAX(seq),0) FROM events WHERE kind IN
            ('extensions.changed','extensions.authenticated','extensions.disconnected',
             'roles.changed','permissions.changed','execpolicy.changed','prompt_injection.changed',
             'model.preferences_changed','model.default_changed','model.capabilities_changed','intensity.settings_changed','orchestration.settings_changed',
             'model.created','model.updated','model.saved','model.removed','model.deleted','project.created','project.updated')")
            .fetch_one(&self.pool).await?)
    }

    pub async fn extensions(&self) -> Result<Value> {
        let skills: Vec<Skill> = all(self, "skills").await?;
        let servers: Vec<McpEntry> = all(self, "mcp_servers").await?;
        let plugins: Vec<Plugin> = all(self, "plugins").await?;
        let mut plugins = serde_json::to_value(plugins)?;
        let list = plugins.as_array_mut().expect("plugin list");
        let mut builtin_idx = 0usize;
        if let Some(builtin) = crate::computer::installed() {
            list.insert(builtin_idx, builtin);
            builtin_idx += 1;
        }
        list.insert(builtin_idx, crate::qq_bridge::installed());
        Ok(json!({"skills":skills,"mcp_servers":servers,"plugins":plugins,"manual_selection":true}))
    }

    pub async fn skill_document(&self, id: String, project: Option<&str>) -> Result<String> {
        let skill = if let Some(project_id) = project {
            let root = self.project_root(project_id).await?;
            tokio::task::spawn_blocking(move || {
                super::project::skills(&root)?
                    .0
                    .into_iter()
                    .find(|skill| skill.id == id)
                    .ok_or_else(|| Fault::missing("project skill"))
            })
            .await
            .map_err(Fault::internal)??
        } else {
            one::<Skill>(self, "skills", &id).await?
        };
        tokio::task::spawn_blocking(move || skill.file(None))
            .await
            .map_err(Fault::internal)?
    }

    pub async fn add_skill(&self, request: SkillInstall) -> Result<Skill> {
        if !request.directory.is_absolute() {
            return Err(Fault::invalid("use an absolute skill directory"));
        }
        let skill = tokio::task::spawn_blocking(move || Skill::read(&request.directory))
            .await
            .map_err(Fault::internal)??;
        self.register_skill(skill).await
    }

    pub(crate) async fn register_skill(&self, skill: Skill) -> Result<Skill> {
        let mut tx = self.write().await?;
        insert(&mut tx, "skills", &skill.id, &skill).await?;
        emit(&mut tx, "extensions.changed", json!({"id":skill.id})).await?;
        self.commit(tx).await?;
        Ok(skill)
    }

    pub async fn add_mcp(&self, spec: McpSpec) -> Result<McpEntry> {
        validate_mcp(&spec)?;
        let entry = McpEntry { id: id(), spec };
        let mut tx = self.write().await?;
        super::ownership::register_independent_mcp(&mut tx, &entry).await?;
        emit(&mut tx, "extensions.changed", json!({"id":entry.id})).await?;
        self.commit(tx).await?;
        Ok(entry)
    }

    pub async fn import_mcp_servers(&self, request: McpImport) -> Result<Value> {
        let preview = request.preview;
        let (format, parts, preview_digest) = tokio::task::spawn_blocking(move || {
            import::mcp_config::inspect(&request.file, request.format)
        })
        .await
        .map_err(Fault::internal)??;
        crate::imports::check_preview(request.expected_digest.as_deref(), &preview_digest)?;
        if !preview && !parts.servers.is_empty() {
            let mut tx = self.write().await?;
            for server in &parts.servers {
                super::ownership::register_independent_mcp(&mut tx, server).await?;
                emit(&mut tx, "extensions.changed", json!({"id":server.id})).await?;
            }
            self.commit(tx).await?;
        }
        Ok(
            json!({"preview":preview,"preview_digest":preview_digest,"format":format,"mcp_servers":parts.servers,"report":parts.report}),
        )
    }

    pub async fn import_plugin(&self, request: PluginInstall) -> Result<Value> {
        let preview = request.preview == Some(true);
        if request.preview == Some(false) && request.expected_digest.is_none() {
            return Err(Fault::invalid("preview the plugin and provide expected_digest to confirm installation"));
        }
        let data = self.root.clone();
        let package = tokio::task::spawn_blocking(move || {
            super::snapshot::Package::capture(&data, &request.directory, preview)
        }).await.map_err(Fault::internal)??;
        let super::snapshot::Package { directory, digest, plugin, parts } = package;
        if preview {
            return Ok(
                json!({"plugin":plugin,"preview":true,"preview_digest":digest,"skills":parts.skills,"mcp_servers":parts.servers}),
            );
        }
        if request.expected_digest.as_ref().is_some_and(|expected| expected != &digest) {
            return Err(Fault::conflict("plugin contents changed; preview the plugin again"));
        }
        let mut tx = self.write().await?;
        let previous = super::ownership::previous(&mut tx, &plugin.id).await?;
        for skill in parts.skills {
            insert(&mut tx, "skills", &skill.id, &skill).await?;
        }
        for server in parts.servers {
            insert(&mut tx, "mcp_servers", &server.id, &server).await?;
        }
        insert(&mut tx, "plugins", &plugin.id, &plugin).await?;
        if let Some(previous) = &previous {
            super::ownership::prune_components(&mut tx, previous).await?;
        }
        emit(&mut tx, "extensions.changed", json!({"id":plugin.id})).await?;
        // The committed registration must retain its resource tree even if this
        // request is cancelled while SQLite acknowledges the commit.
        let _ = directory.keep();
        self.commit(tx).await?;
        if let Some(previous) = &previous {
            super::snapshot::retire(self, previous.snapshot.as_deref()).await;
        }
        Ok(serde_json::to_value(plugin)?)
    }

    pub async fn mcp_entry(&self, id: &str) -> Result<McpEntry> {
        one(self, "mcp_servers", id).await
    }

    pub async fn remove_extension(&self, kind: &str, id: &str) -> Result<()> {
        let table = match kind {
            "skills" | "mcp_servers" | "plugins" => kind,
            _ => return Err(Fault::missing("extension kind")),
        };
        let mut tx = self.write().await?;
        let previous = if table == "plugins" {
            super::ownership::previous(&mut tx, id).await?
        } else { None };
        super::ownership::require_detached(&mut tx, &format!("$.{table}"), id).await?;
        // table is selected by the closed allowlist above; IDs use binds.
        if sqlx::query(AssertSqlSafe(format!("DELETE FROM {table} WHERE id=?")))
            .bind(id)
            .execute(&mut *tx)
            .await?
            .rows_affected()
            == 0
        {
            return Err(Fault::missing("extension"));
        }
        if let Some(plugin) = &previous {
            super::ownership::prune_components(&mut tx, plugin).await?;
        }
        emit(&mut tx, "extensions.changed", json!({"id":id})).await?;
        self.commit(tx).await?;
        if let Some(plugin) = previous {
            super::snapshot::retire(self, plugin.snapshot.as_deref()).await;
        }
        Ok(())
    }

    pub async fn installed_catalog(&self) -> Result<Catalog> {
        let skills: Vec<Skill> = all(self, "skills").await?;
        let servers: Vec<McpEntry> = all(self, "mcp_servers").await?;
        Ok(Catalog {
            role_context: String::new(),
            skills,
            servers,
        })
    }

    /// Resolve explicit choices, role and plugin contributions before applying
    /// defaults. Execution and inspection must agree, even with no selections.
    pub(crate) async fn runtime_catalog(&self, chat: &crate::types::Chat) -> Result<Catalog> {
        let settings = &chat.settings;
        let mut result = self.catalog(settings).await?;
        if settings.role_id.is_none() {
            if !settings.manual_skills && result.skills.is_empty() {
                result.skills = all(self, "skills").await?;
            }
            if !settings.manual_mcp_servers
                && result.servers.is_empty()
                && chat.kind != "top"
                && !chat.is_responsibility
            {
                result.servers = all(self, "mcp_servers").await?;
            }
        }
        Ok(result)
    }

    async fn catalog(&self, settings: &ChatSettings) -> Result<Catalog> {
        let mut skills: BTreeSet<_> = settings.skills.iter().cloned().collect();
        let mut servers: BTreeSet<_> = settings.mcp_servers.iter().cloned().collect();
        let role = super::roles::optional(
            &mut *self.pool.acquire().await?,
            settings.role_id.as_deref(),
        )
        .await?;
        if let Some(role) = &role {
            skills.extend(role.skills.iter().cloned());
            if let Some(selected) = &role.mcp_servers {
                servers.extend(selected.iter().cloned());
            }
        }
        for selected in &settings.plugins {
            if (cfg!(windows) && selected == crate::computer::ID)
                || selected == crate::qq_bridge::ID
            {
                continue;
            }
            let plugin: Plugin = one(self, "plugins", selected).await?;
            skills.extend(plugin.skills);
            servers.extend(plugin.mcp_servers);
        }
        if skills.len() > 64 || servers.len() > 16 {
            return Err(Fault::invalid("too many enabled skill or MCP entries"));
        }
        let mut result = Catalog {
            role_context: role
                .map(|role| format!("\nSubwake role {}\n{}", role.name, role.instructions))
                .unwrap_or_default(),
            skills: vec![],
            servers: vec![],
        };
        for id in skills {
            result.skills.push(one(self, "skills", &id).await?);
        }
        for id in servers {
            result.servers.push(one(self, "mcp_servers", &id).await?);
        }
        Ok(result)
    }
}

pub(super) fn validate_mcp(spec: &McpSpec) -> Result<()> {
    nonempty(&spec.name, 128, "MCP server name")?;
    spec.transport.validate()
}

// These private helpers receive static names from the catalog, never requests.
async fn all<T: DeserializeOwned>(store: &Store, table: &'static str) -> Result<Vec<T>> {
    let rows: Vec<String> = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT spec FROM {table} ORDER BY id"
    )))
    .fetch_all(&store.pool)
    .await?;
    rows.iter().map(|r| Ok(serde_json::from_str(r)?)).collect()
}

async fn one<T: DeserializeOwned>(store: &Store, table: &'static str, id: &str) -> Result<T> {
    let row: String = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT spec FROM {table} WHERE id=?"
    )))
    .bind(id)
    .fetch_optional(&store.pool)
    .await?
    .ok_or_else(|| Fault::missing("extension"))?;
    Ok(serde_json::from_str(&row)?)
}

async fn insert(
    db: &mut SqliteConnection,
    table: &'static str,
    id: &str,
    spec: &impl Serialize,
) -> Result<()> {
    sqlx::query(AssertSqlSafe(format!(
        "INSERT INTO {table}(id,spec) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET spec=excluded.spec"
    )))
    .bind(id)
    .bind(serde_json::to_string(spec)?)
    .execute(db)
    .await?;
    Ok(())
}
