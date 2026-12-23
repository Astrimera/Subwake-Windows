use crate::error::{Fault, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn nonempty(value: &str, limit: usize, field: &str) -> Result<()> {
    if value.trim().is_empty() || value.len() > limit || value.contains('\0') {
        return Err(Fault::invalid(format!("invalid {field}")));
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    #[default]
    Ask,
    Allow,
    Deny,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Permissions {
    pub write: Decision,
    pub shell: Decision,
    pub mcp: Decision,
}

impl Permissions {
    pub(crate) const FULL: Self = Self {
        write: Decision::Allow,
        shell: Decision::Allow,
        mcp: Decision::Allow,
    };
    pub(crate) const READ_ONLY: Self = Self {
        write: Decision::Deny,
        shell: Decision::Deny,
        mcp: Decision::Deny,
    };

    pub fn restrict(&self, ceiling: &Self) -> Self {
        Self {
            write: self.write.restrict(ceiling.write),
            shell: self.shell.restrict(ceiling.shell),
            mcp: self.mcp.restrict(ceiling.mcp),
        }
    }
}

impl Decision {
    pub(crate) fn restrict(self, other: Self) -> Self {
        match (self, other) {
            (Self::Deny, _) | (_, Self::Deny) => Self::Deny,
            (Self::Ask, _) | (_, Self::Ask) => Self::Ask,
            _ => Self::Allow,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct ChatSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_id: Option<String>,
    pub model_id: Option<String>,
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_intensity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_intensity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_precision: Option<String>,
    /// Optional per-chat agent runtime mode: `codex` (100% Codex architecture),
    /// `subwake` (Subwake native architecture), or omitted/`default` (inherits
    /// the global `agent_architecture` preference).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_mode: Option<String>,
    /// Optional registered external CLI / ACP worker ID executing turns in this chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acp_worker_id: Option<String>,
    /// Per-conversation choices in the external application's own namespace.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acp_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acp_effort: Option<String>,
    /// Shell execution sandbox mode: `host` (default), `workspace_write`, or `read_only`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_mode: Option<String>,
    /// Collaboration mode: `default` (full execution) or `plan` (read-only exploration + plan).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collaboration_mode: Option<String>,
    /// Enable provider-hosted `web_search` tool on Responses API models.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub web_search_enabled: bool,
    /// Optional per-chat manual prompt injection settings and preset overrides.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_injection: Option<crate::store::prompt_injection::ChatPromptInjection>,
    pub permissions: Permissions,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_ceiling: Option<Permissions>,
    pub skills: Vec<String>,
    pub mcp_servers: Vec<String>,
    /// Old settings used an empty list to inherit installed entries. An
    /// explicitly empty selection must stay empty, including after reload.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub manual_skills: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub manual_mcp_servers: bool,
    pub plugins: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, sqlx::FromRow)]
pub struct Chat {
    pub id: String,
    pub kind: String,
    pub mode: String,
    pub title: String,
    pub project_id: Option<String>,
    pub parent_id: Option<String>,
    pub depth: i64,
    #[sqlx(json)]
    pub settings: ChatSettings,
    pub archived: bool,
    pub pinned: bool,
    #[serde(default)]
    #[sqlx(default)]
    pub is_responsibility: bool,
    pub read_seq: i64,
    #[serde(default)]
    #[sqlx(default)]
    pub history_revision: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Chat {
    /// An edit forks the prompt prefix, even when the subsequent text is identical.
    pub(crate) fn history_cache_key(&self) -> String {
        if self.history_revision == 0 {
            self.id.clone()
        } else {
            format!("{}:history:{}", self.id, self.history_revision)
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, sqlx::FromRow)]
pub struct Project {
    pub id: String,
    pub title: String,
    pub root: String,
    pub manager_chat_id: Option<String>,
    pub workspace_trusted: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    pub text: String,
    #[serde(default)]
    pub files: Vec<String>,
    /// Optional one-shot prompt prefix prepended to this user turn when sent to the model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub injected_prefix: Option<String>,
}

impl Input {
    pub fn validate(&self) -> Result<()> {
        if self.text.trim().is_empty() && self.files.is_empty() {
            return Err(Fault::invalid("write a message or attach a file"));
        }
        if self.text.len() > 128 * 1024 || self.files.len() > 12 {
            return Err(Fault::invalid("message or attachment count is too large"));
        }
        if let Some(prefix) = &self.injected_prefix {
            crate::store::prompt_injection::validate_prompt_text("input.injected_prefix", prefix)?;
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Call {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Item {
    User {
        text: String,
        files: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        injected_prefix: Option<String>,
    },
    Assistant {
        text: String,
        calls: Vec<Call>,
        provider_items: Vec<Value>,
    },
    Tool {
        call_id: String,
        name: String,
        output: Value,
    },
    Notice {
        text: String,
    },
}

impl From<Input> for Item {
    fn from(input: Input) -> Self {
        let injected_prefix = input
            .injected_prefix
            .map(|p| p.trim().to_owned())
            .filter(|p| !p.is_empty());
        Self::User {
            text: input.text,
            files: input.files,
            injected_prefix,
        }
    }
}

#[derive(Debug, Deserialize, Serialize, sqlx::FromRow)]
pub struct Message {
    pub seq: i64,
    pub chat_id: String,
    pub run_id: Option<String>,
    #[sqlx(json)]
    pub item: Item,
    pub created_at: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, sqlx::FromRow)]
pub struct Run {
    pub seq: i64,
    pub id: String,
    pub chat_id: String,
    pub task_id: Option<String>,
    pub state: String,
    pub model_id: String,
    pub effort: Option<String>,
    pub steps: i64,
    pub max_steps: i64,
    #[serde(default)]
    pub awaiting_reports: bool,
    #[serde(skip)]
    pub turn_start_step: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[sqlx(default)]
    pub rest_until: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[sqlx(default)]
    pub up_next: Option<String>,
    #[serde(default)]
    #[sqlx(default)]
    pub result_ready: bool,
    pub answer_ready: bool,
    pub error: Option<String>,
    pub cancel_requested: bool,
    #[serde(default)]
    pub hop_count: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wakeup_cause: Option<String>,
    #[serde(default)]
    pub silent: bool,
    pub started_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Run {
    pub(crate) fn project_goal_decision(&self) -> bool {
        self.wakeup_cause.as_deref()
            .and_then(|v| serde_json::from_str::<serde_json::Value>(v).ok())
            .is_some_and(|v| v["trigger_rule"] == "project_goal")
    }

    pub fn terminal(&self) -> bool {
        matches!(self.state.as_str(), "succeeded" | "failed" | "cancelled")
    }
}

#[derive(Debug, Deserialize, Serialize, sqlx::FromRow)]
pub struct Event {
    pub seq: i64,
    pub kind: String,
    pub chat_id: Option<String>,
    pub run_id: Option<String>,
    pub task_id: Option<String>,
    #[sqlx(json)]
    pub data: Value,
    pub created_at: i64,
}
