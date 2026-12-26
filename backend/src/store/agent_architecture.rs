use super::{Store, emit};
use crate::error::{Fault, Result};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{Executor, Sqlite};

const KEY: &str = "agent_architecture";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AgentArchitecture {
    #[default]
    Checkpoint,
    RollingHistory,
    /// Compiled from the chat ledger: offload, batched masking, then an
    /// anchored card built in the background.
    Ledger,
    /// 100% Codex-compatible native agent runtime: Codex prompt/context layout,
    /// WorldState diffs, compaction, freeform apply_patch, unified exec,
    /// Codex MCP (config.toml + namespaced tools + resources + tool_search),
    /// and Codex progressive-disclosure Skills ($skill mentions).
    Codex,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct AgentArchitectureSettings {
    pub architecture: AgentArchitecture,
    pub compact_after_tokens: usize,
    pub retain_recent_tokens: usize,
}

impl Default for AgentArchitectureSettings {
    fn default() -> Self {
        Self {
            architecture: AgentArchitecture::Checkpoint,
            compact_after_tokens: 32_768,
            retain_recent_tokens: 8_192,
        }
    }
}

impl AgentArchitectureSettings {
    fn validate(self) -> Result<()> {
        if !(4_096..=160_000).contains(&self.compact_after_tokens) {
            return Err(Fault::invalid(
                "compact_after_tokens must be in 4096..=160000",
            ));
        }
        if !(512..=self.compact_after_tokens / 2).contains(&self.retain_recent_tokens) {
            return Err(Fault::invalid(
                "retain_recent_tokens must be at least 512 and at most half the trigger",
            ));
        }
        Ok(())
    }
}

impl Store {
    pub(crate) async fn agent_architecture(&self) -> Result<AgentArchitectureSettings> {
        read_settings(&self.pool).await
    }

    pub(crate) async fn set_agent_architecture(
        &self,
        settings: AgentArchitectureSettings,
    ) -> Result<AgentArchitectureSettings> {
        settings.validate()?;
        let mut tx = self.write().await?;
        sqlx::query(
            "INSERT INTO preferences(key,value) VALUES(?,?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(KEY)
        .bind(serde_json::to_string(&settings)?)
        .execute(&mut *tx)
        .await?;
        emit(&mut tx, "agent_architecture.changed", json!(settings)).await?;
        self.commit(tx).await?;
        Ok(settings)
    }
}

pub(super) async fn read_settings<'e>(
    db: impl Executor<'e, Database = Sqlite>,
) -> Result<AgentArchitectureSettings> {
    let value: Option<String> = sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
        .bind(KEY)
        .fetch_optional(db)
        .await?;
    match value {
        Some(value) => Ok(serde_json::from_str(&value)?),
        None => {
            let mut defaults = AgentArchitectureSettings::default();
            // The desktop opts into its default runtime. Existing standalone
            // clients which never sent an architecture retain their contract.
            if std::env::var("SUBWAKE_DEFAULT_AGENT_ARCHITECTURE").as_deref() == Ok("codex") {
                defaults.architecture = AgentArchitecture::Codex;
            }
            Ok(defaults)
        }
    }
}
