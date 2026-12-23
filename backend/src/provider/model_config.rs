use super::secret;
use crate::error::{Fault, Result};
use crate::types::nonempty;
use reqwest::Url;
use serde::{Deserialize, Serialize};

/// Standard seven-level reasoning capability set used for newly imported API
/// models when the provider does not advertise a list.
pub const DEFAULT_REASONING_EFFORTS: [&str; 7] = [
    "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];

pub fn default_reasoning_efforts() -> Vec<String> {
    DEFAULT_REASONING_EFFORTS
        .iter()
        .map(|value| (*value).to_owned())
        .collect()
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Wire {
    Responses,
    ChatCompletions,
}

impl Wire {
    pub fn path(self) -> &'static str {
        match self {
            Self::Responses => "responses",
            Self::ChatCompletions => "chat/completions",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelAuth {
    #[default]
    Api,
    Chatgpt,
}

impl ModelAuth {
    pub fn is_api(&self) -> bool {
        matches!(self, Self::Api)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ServiceTierOption {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum ContextSelection {
    #[default]
    Default,
    Maximum,
    Custom {
        tokens: usize,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ContextPolicy {
    pub default_tokens: usize,
    pub max_tokens: usize,
    pub effective_percent: usize,
    #[serde(default)]
    pub selection: ContextSelection,
}

impl ContextPolicy {
    pub fn from_catalog(item: &serde_json::Value, default_tokens: usize) -> Self {
        let max_tokens = item["max_context_window"]
            .as_u64()
            .filter(|&n| (default_tokens as u64..=10_000_000).contains(&n))
            .map_or(default_tokens, |n| n as usize);
        let effective_percent = item["effective_context_window_percent"]
            .as_u64()
            .filter(|&n| (1..=100).contains(&n))
            .unwrap_or(95) as usize;
        Self {
            default_tokens,
            max_tokens,
            effective_percent,
            selection: ContextSelection::Default,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ModelSpec {
    pub name: String,
    pub model: String,
    #[serde(default)]
    pub url: String,
    pub wire: Wire,
    #[serde(default, skip_serializing_if = "ModelAuth::is_api")]
    pub auth: ModelAuth,
    #[serde(default = "default_context")]
    pub context_tokens: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_policy: Option<ContextPolicy>,
    #[serde(default)]
    pub efforts: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub service_tiers: Vec<ServiceTierOption>,
    #[serde(default)]
    pub image_input: bool,
    #[serde(default)]
    pub input_price: Option<f64>,
    #[serde(default)]
    pub output_price: Option<f64>,
    #[serde(default)]
    pub api_key_env: Option<String>,
    #[serde(default = "stream_default")]
    pub stream: bool,
    /// Optional per-model verbosity preference (`low` | `medium` | `high`) sent on Responses API.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verbosity: Option<String>,
    /// Optional per-model tool output truncation ceiling in bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncation_bytes: Option<usize>,
    /// Optional per-model tool output truncation ceiling in tokens (from `/models` `truncation_policy`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncation_tokens: Option<usize>,
    /// Optional per-model auto-compaction trigger token threshold override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_compact_tokens: Option<usize>,
    /// Optional server-delivered default reasoning effort (`low` | `medium` | `high` | ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_reasoning_level: Option<String>,
    /// Optional server capability flag for Responses API client `tool_search`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_search_tool: Option<bool>,
    /// Optional server-delivered model base instructions (`model_messages.instructions_template` or `base_instructions`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_instructions: Option<String>,
    /// Optional server-delivered persistent-mode instructions (`model_messages.persistent_instructions`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persistent_instructions: Option<String>,
    /// Optional server-delivered default collaboration mode text (`model_messages.collaboration_modes.default`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collaboration_mode_default: Option<String>,
}

pub fn normalize_chatgpt_service_tier(raw: Option<&str>, model: &ModelSpec) -> Option<String> {
    if model.auth != ModelAuth::Chatgpt {
        return None;
    }
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lowered = trimmed.to_ascii_lowercase();
    if matches!(lowered.as_str(), "default" | "standard") {
        return None;
    }
    let canonical = match lowered.as_str() {
        "fast" | "priority" => "priority",
        other => other,
    };
    if !model.service_tiers.is_empty() {
        if let Some(found) = model.service_tiers.iter().find(|tier| {
            tier.id.eq_ignore_ascii_case(canonical)
                || tier.id.eq_ignore_ascii_case(&lowered)
                || tier.name.eq_ignore_ascii_case(&lowered)
        }) {
            return Some(found.id.clone());
        }
        return None;
    }
    match canonical {
        "priority" | "ultrafast" => Some(canonical.to_owned()),
        _ => None,
    }
}

fn default_context() -> usize {
    32_768
}
fn stream_default() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelInput {
    pub spec: ModelSpec,
    #[serde(default)]
    pub context_selection: Option<ContextSelection>,
    pub api_key: Option<String>,
    #[serde(default)]
    pub clear_secret: bool,
    #[serde(default)]
    pub rebind_credential: bool,
    // Omission retains an existing link; JSON null explicitly detaches the model.
    #[serde(default, deserialize_with = "service_link")]
    pub service_id: Option<Option<String>>,
}

fn service_link<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(deserializer).map(Some)
}

#[derive(Clone, Debug, Serialize)]
pub struct Model {
    pub id: String,
    pub spec: ModelSpec,
    pub encrypted_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_id: Option<String>,
    #[serde(skip)]
    pub(crate) key_epoch: String,
}

impl ModelSpec {
    /// Only catalog metadata already held by the backend can authorize a larger window.
    pub(super) fn select_context(&mut self, choice: ContextSelection) -> Result<()> {
        let policy = self.context_policy.as_mut().ok_or_else(|| {
            Fault::invalid("refresh subscription models before selecting a window")
        })?;
        let tokens = match choice {
            ContextSelection::Default => policy.default_tokens,
            ContextSelection::Maximum => policy.max_tokens,
            ContextSelection::Custom { tokens }
                if (8_192.min(policy.default_tokens)..=policy.max_tokens).contains(&tokens) =>
            {
                tokens
            }
            _ => {
                return Err(Fault::invalid(
                    "context window outside the model's allowed range",
                ));
            }
        };
        self.context_tokens = tokens;
        policy.selection = choice;
        Ok(())
    }

    pub fn endpoint(&self) -> Result<Url> {
        let mut url = Url::parse(&self.url).map_err(|_| Fault::invalid("invalid model API URL"))?;
        if !matches!(url.scheme(), "https" | "http")
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
            || url.query().is_some()
        {
            return Err(Fault::invalid(
                "model URL must be HTTP(S) without credentials, query or fragment",
            ));
        }
        if !crate::extensions::http_endpoint::permits_credentials(&url) {
            return Err(Fault::invalid("remote model endpoints require HTTPS; HTTP is supported on loopback"));
        }
        let required = self.wire.path();
        let current = url.path().trim_end_matches('/').to_owned();
        if current.ends_with("/responses") || current.ends_with("/chat/completions") {
            if !current.ends_with(&format!("/{required}")) {
                return Err(Fault::invalid(
                    "model endpoint and wire protocol do not match",
                ));
            }
            url.set_path(&current);
        } else {
            url.set_path(&format!("{current}/{required}"));
        }
        if self.auth == ModelAuth::Chatgpt {
            let trusted = format!("{}/responses", super::chatgpt::codex_responses_base());
            if self.wire != Wire::Responses || url.as_str() != trusted {
                return Err(Fault::invalid(
                    "subscription models require the managed Responses endpoint",
                ));
            }
        }
        Ok(url)
    }

    pub(super) fn validate(&self) -> Result<()> {
        nonempty(&self.name, 128, "model display name")?;
        nonempty(&self.model, 256, "model ID")?;
        self.endpoint()?;
        if !(1_024..=10_000_000).contains(&self.context_tokens) || self.efforts.len() > 16 {
            return Err(Fault::invalid(
                "invalid model context length or reasoning settings",
            ));
        }
        for effort in &self.efforts {
            nonempty(effort, 32, "reasoning effort")?;
        }
        if self.service_tiers.len() > 8 {
            return Err(Fault::invalid("too many service tiers configured on model"));
        }
        for tier in &self.service_tiers {
            nonempty(&tier.id, 32, "service tier id")?;
            nonempty(&tier.name, 64, "service tier name")?;
            if let Some(desc) = &tier.description
                && desc.len() > 200
            {
                return Err(Fault::invalid("service tier description is too long"));
            }
        }
        if [self.input_price, self.output_price]
            .into_iter()
            .flatten()
            .any(|p| !p.is_finite() || p < 0.0)
        {
            return Err(Fault::invalid("model prices must be nonnegative"));
        }
        if let Some(env) = &self.api_key_env {
            secret::validate_env(env)?;
        }
        if let Some(level) = &self.default_reasoning_level {
            nonempty(level, 32, "default reasoning level")?;
        }
        for (label, text) in [
            ("model base instructions", &self.base_instructions),
            ("model persistent instructions", &self.persistent_instructions),
            ("model collaboration mode default", &self.collaboration_mode_default),
        ] {
            if let Some(val) = text
                && val.len() > 256 * 1024
            {
                return Err(Fault::invalid(format!("{label} is too long")));
            }
        }
        Ok(())
    }
}
