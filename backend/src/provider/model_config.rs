use super::secret;
use crate::error::{Fault, Result};
use crate::types::nonempty;
use reqwest::Url;
use serde::{Deserialize, Serialize};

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

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ModelSpec {
    pub name: String,
    pub model: String,
    #[serde(default)]
    pub url: String,
    pub wire: Wire,
    #[serde(default = "default_context")]
    pub context_tokens: usize,
    #[serde(default)]
    pub efforts: Vec<String>,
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
    pub api_key: Option<String>,
    #[serde(default)]
    pub clear_secret: bool,
    #[serde(default)]
    pub rebind_credential: bool,
    #[serde(default)]
    pub service_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Model {
    pub id: String,
    pub spec: ModelSpec,
    pub encrypted_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_id: Option<String>,
    #[serde(skip)]
    pub(super) key_epoch: String,
}

impl ModelSpec {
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
        Ok(())
    }
}
