use super::secret;
use crate::error::{Fault, Result};
use crate::types::nonempty;
use reqwest::Url;
use serde::{Deserialize, Serialize};

/// Standard reasoning capability set used for newly imported API
/// models when the provider does not advertise a list.
pub const DEFAULT_REASONING_EFFORTS: [&str; 6] = [
    "minimal", "low", "medium", "high", "xhigh", "max",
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
    Anthropic,
    Gemini,
}

impl Wire {
    pub fn path(self) -> &'static str {
        match self {
            Self::Responses => "responses",
            Self::ChatCompletions => "chat/completions",
            Self::Anthropic => "messages",
            Self::Gemini => "generateContent",
        }
    }

    pub(crate) fn authenticate(
        self,
        mut request: reqwest::RequestBuilder,
        key: Option<&str>,
    ) -> reqwest::RequestBuilder {
        let name = match self {
            Self::Anthropic => {
                request = request.header("anthropic-version", "2023-06-01");
                "x-api-key"
            }
            Self::Gemini => "x-goog-api-key",
            _ => return match key {
                Some(key) => request.bearer_auth(key),
                None => request,
            },
        };
        let Some(key) = key else { return request };
        let Ok(mut value) = reqwest::header::HeaderValue::from_bytes(key.as_bytes()) else {
            // Use reqwest's normal invalid-header error instead of omitting the key.
            return request.header(name, key);
        };
        value.set_sensitive(true);
        request.header(name, value)
    }

    // Preserve reverse proxy prefixes and explicit versions. OpenAI-compatible
    // services continue to use their configured path exactly as before.
    pub(super) fn versioned_base(self, base: &str) -> String {
        let base = base.trim_end_matches('/');
        let version = match self {
            Self::Anthropic => "v1",
            Self::Gemini => "v1beta",
            _ => return base.into(),
        };
        if matches!(base.rsplit('/').next(), Some("v1" | "v1beta" | "v1alpha")) {
            base.into()
        } else {
            format!("{base}/{version}")
        }
    }
}

pub(super) fn gemini_route(path: &str) -> Option<(&str, &str)> {
    let route = path.strip_suffix(":generateContent")
        .or_else(|| path.strip_suffix(":streamGenerateContent"))?;
    route.rsplit_once("/models/")
}

fn gemini_id(model: &str) -> Result<&str> {
    let slug = model.strip_prefix("models/").unwrap_or(model);
    // This value is a path component, never a URL or a query.
    if slug.is_empty() || matches!(slug, "." | "..")
        || !slug.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err(Fault::invalid("invalid Gemini model ID"));
    }
    Ok(slug)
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

/// A native Responses deadline requires a hosted clock. Compatible gateways
/// can instead use Subwake's durable sleep, resume, and local clock tools.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PersistentMode {
    Native,
    Local,
    Off,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ModelSpec {
    pub name: String,
    pub model: String,
    #[serde(default)]
    pub url: String,
    // Derived exclusively from the linked service. Never trust a submitted model spec.
    #[serde(skip)]
    pub(crate) approved_http_url: Option<String>,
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
    #[serde(default = "enabled_by_default")]
    pub image_input: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_input: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_input: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persistent_mode: Option<PersistentMode>,
    #[serde(default)]
    pub input_price: Option<f64>,
    #[serde(default)]
    pub output_price: Option<f64>,
    #[serde(default)]
    pub api_key_env: Option<String>,
    #[serde(default = "enabled_by_default")]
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
    /// When true, the model stays registered in Settings/Models but is excluded from invocation and routing.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub paused: bool,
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
    model
        .service_tiers
        .iter()
        .find(|tier| {
            tier.id.eq_ignore_ascii_case(canonical)
                || tier.id.eq_ignore_ascii_case(&lowered)
                || tier.name.eq_ignore_ascii_case(&lowered)
        })
        .map(|tier| tier.id.clone())
}

fn default_context() -> usize {
    272_000
}
fn enabled_by_default() -> bool {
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
    pub(crate) fn is_astra63(&self) -> bool {
        matches!(self.wire, Wire::Responses | Wire::ChatCompletions)
            && super::pricing::model_slug(&self.model) == "gpt-6.3-astra"
    }

    pub(crate) fn accepts_audio(&self) -> bool {
        self.audio_input.unwrap_or_else(|| matches!(super::pricing::model_slug(&self.model).as_str(),
            "gpt-6.3-astra" | "gpt-audio" | "gpt-audio-mini" | "gpt-audio-1.5" |
            "gpt-4o-audio-preview" | "gpt-4o-mini-audio-preview"))
    }

    pub(crate) fn accepts_video(&self) -> bool {
        self.video_input.unwrap_or_else(|| self.is_astra63())
    }

    pub(crate) fn native_persistent(&self) -> bool {
        self.auth.is_api() && self.is_astra63() && match self.persistent_mode {
            Some(PersistentMode::Off | PersistentMode::Local) => false,
            Some(PersistentMode::Native) => true,
            None => self.wire == Wire::Responses,
        }
    }

    pub(crate) fn canonical_effort<'a>(&self, level: &'a str) -> &'a str {
        if level.eq_ignore_ascii_case("ultra")
            && (self.auth == ModelAuth::Chatgpt || super::pricing::model_slug(&self.model).starts_with("gpt-"))
        {
            "max"
        } else {
            level
        }
    }

    // Project an effective catalog for old records too. No write-back to the
    // user's database is needed when an application update adds a capability.
    pub(crate) fn normalize_capabilities(&mut self) {
        if matches!(self.wire, Wire::Anthropic | Wire::Gemini) {
            self.efforts.clear();
            self.default_reasoning_level = None;
            self.audio_input = Some(false);
            self.video_input = Some(false);
            self.persistent_mode = None;
            self.service_tiers.clear();
            return;
        }
        let mut levels = Vec::new();
        for raw in &self.efforts {
            let level = self.canonical_effort(raw);
            if !levels.iter().any(|l| l == level) {
                levels.push(level.to_owned());
            }
        }
        if let Some(default) = &self.default_reasoning_level {
            self.default_reasoning_level = Some(self.canonical_effort(default).to_owned());
        }
        if self.auth.is_api() && self.is_astra63() {
            if self.persistent_mode == Some(PersistentMode::Off) {
                levels.retain(|s| s != "persistent");
                if self.default_reasoning_level.as_deref() == Some("persistent") {
                    self.default_reasoning_level = None;
                }
            } else if !levels.iter().any(|s| s == "persistent") && levels.len() < 16 {
                levels.push("persistent".into());
            }
        }
        self.efforts = levels;
    }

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
        if self.wire == Wire::Gemini && url.query() == Some("alt=sse")
            && url.path().trim_end_matches('/').ends_with(":streamGenerateContent")
        {
            url.set_query(None);
        }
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
        if !crate::extensions::http_endpoint::permits_credentials(&url)
            && !(self.auth == ModelAuth::Api && self.approved_http_url.as_ref() == Some(&self.url))
        {
            return Err(Fault::invalid("remote model endpoints require HTTPS; HTTP is supported on loopback"));
        }
        let required = self.wire.path();
        let current = url.path().trim_end_matches('/').to_owned();
        if let Some((base, model)) = gemini_route(&current) {
            if self.wire != Wire::Gemini || gemini_id(&self.model)? != model {
                return Err(Fault::invalid("Gemini endpoint and model ID do not match"));
            }
            url.set_path(base);
        } else if current.ends_with("/responses") || current.ends_with("/chat/completions")
            || current.ends_with("/messages")
        {
            if !current.ends_with(&format!("/{required}")) {
                return Err(Fault::invalid(
                    "model endpoint and wire protocol do not match",
                ));
            }
            url.set_path(&current);
        } else if self.wire == Wire::Gemini {
            let base = current.strip_suffix("/models").unwrap_or(&current);
            url.set_path(&self.wire.versioned_base(base));
        } else {
            url.set_path(&format!("{}/{required}", self.wire.versioned_base(&current)));
        }
        if self.wire == Wire::Gemini {
            let model = gemini_id(&self.model)?;
            let action = if self.stream { "streamGenerateContent" } else { "generateContent" };
            let path = format!("{}/models/{model}:{action}", url.path().trim_end_matches('/'));
            url.set_path(&path);
            if self.stream {
                url.set_query(Some("alt=sse"));
            }
        }
        if self.auth == ModelAuth::Chatgpt {
            let trusted = format!("{}/responses", super::chatgpt::api_base());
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

#[cfg(test)]
mod native_tests {
    use super::*;
    use serde_json::json;

    fn spec(wire: Wire, base: &str, model: &str, stream: bool) -> ModelSpec {
        serde_json::from_value(json!({
            "name":"Native","model": model, "stream":stream,
            "wire":wire,"url":format!("https://fixture.invalid{base}"),
        })).unwrap()
    }

    #[test]
    fn native_endpoints_respect_versions_and_stream_mode() -> anyhow::Result<()> {
        for base in ["", "/v1/", "/v1/messages/"] {
            assert_eq!(spec(Wire::Anthropic, base, "claude", true).endpoint()?.path(), "/v1/messages");
        }
        for base in ["/proxy", "/proxy/v1beta/", "/proxy/v1beta/models", "/proxy/v1beta/models/gemini-flash:generateContent"] {
            let mut model = spec(Wire::Gemini, base, "models/gemini-flash", true);
            let stream = model.endpoint()?;
            assert_eq!(stream.path(), "/proxy/v1beta/models/gemini-flash:streamGenerateContent");
            assert_eq!(stream.query(), Some("alt=sse"));
            model.url = stream.into();
            model.stream = false;
            let plain = model.endpoint()?;
            assert_eq!(plain.path(), "/proxy/v1beta/models/gemini-flash:generateContent");
            assert_eq!(plain.query(), None);
        }
        assert_eq!(
            spec(Wire::Gemini, "/v1", "custom-model", false).endpoint()?.path(),
            "/v1/models/custom-model:generateContent"
        );
        Ok(())
    }

    #[test]
    fn native_endpoints_reject_mismatched_models_or_credentials_in_urls() {
        for id in ["..", "models/../../other", "unsafe?key=secret", "bad%2fpath", "a#b"] {
            assert!(spec(Wire::Gemini, "", id, true).endpoint().is_err());
        }
        for path in ["/v1/messages", "/v1/chat/completions", "/v1beta/models/other:generateContent",
                     "/v1beta/models/id:streamGenerateContent?alt=sse&key=secret"] {
            assert!(spec(Wire::Gemini, path, "id", true).endpoint().is_err());
        }
        let mut model = spec(Wire::Anthropic, "", "gpt-6.3-astra", true);
        model.efforts = vec!["persistent".into()];
        model.normalize_capabilities();
        assert!(model.efforts.is_empty() && !model.accepts_video() && !model.accepts_audio());
        model.auth = ModelAuth::Chatgpt;
        assert!(model.endpoint().is_err());
    }

    #[test]
    fn native_key_headers_are_sensitive_and_protocol_specific() -> anyhow::Result<()> {
        let client = reqwest::Client::new();
        for (wire, expected, absent) in [
            (Wire::Gemini, "x-goog-api-key", "x-api-key"),
            (Wire::Anthropic, "x-api-key", "x-goog-api-key"),
        ] {
            let request = wire.authenticate(client.get("https://fixture.invalid"), Some("dummy-test-key")).build()?;
            assert!(request.headers()[expected].is_sensitive());
            assert_eq!(request.headers()[expected], "dummy-test-key");
            assert!(!request.headers().contains_key(absent));
            assert!(!request.headers().contains_key("authorization"));
            assert!(!format!("{request:?}").contains("dummy-test-key"));
            assert!(wire.authenticate(client.get("https://fixture.invalid"), Some("bad\nheader")).build().is_err());
        }
        Ok(())
    }
}
