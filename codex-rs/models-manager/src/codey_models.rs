//! Model metadata registered by the local CodeY desktop settings.

use codex_protocol::openai_models::InputModality;
use codex_protocol::openai_models::ModelInfo;
use codex_protocol::openai_models::ModelOrigin;
use codex_protocol::openai_models::ModelVisibility;
use codex_protocol::openai_models::ReasoningEffort;
use codex_protocol::openai_models::ReasoningEffortPreset;
use codex_protocol::protocol::MultiAgentVersion;
use serde::Deserialize;

use crate::CatalogModel;
use crate::model_info::generic_model_info;

#[derive(Deserialize)]
struct Entry {
    id: String,
    name: String,
    model: String,
    context_window: i64,
    efforts: Vec<ReasoningEffort>,
    vision: bool,
}

pub fn is_custom_model(slug: &str) -> bool {
    slug.strip_prefix("codey-custom-")
        .is_some_and(|id| id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

pub(crate) fn models() -> Vec<ModelInfo> {
    let Some(path) = std::env::var_os("CODEY_CUSTOM_MODELS_FILE") else {
        return Vec::new();
    };
    let entries: Vec<Entry> = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    entries
        .into_iter()
        .filter(|entry| is_custom_model(&entry.id))
        .map(|entry| {
            let mut info = generic_model_info(&entry.id);
            info.display_name = entry.name;
            info.description = Some(format!("Custom API · {}", entry.model));
            info.visibility = ModelVisibility::List;
            info.priority = i32::MAX;
            info.context_window = Some(entry.context_window);
            info.max_context_window = Some(entry.context_window);
            info.default_reasoning_level = entry.efforts.first().cloned();
            info.supported_reasoning_levels = entry
                .efforts
                .into_iter()
                .map(|effort| ReasoningEffortPreset {
                    description: effort.to_string(),
                    effort,
                })
                .collect();
            info.supports_reasoning_summary_parameter = false;
            info.multi_agent_version = Some(MultiAgentVersion::V2);
            if !entry.vision {
                info.input_modalities = vec![InputModality::Text];
            }
            info
        })
        .collect()
}

pub(crate) fn catalog_entries() -> impl Iterator<Item = CatalogModel> {
    models().into_iter().map(|model| CatalogModel {
        model: model.into(),
        origin: ModelOrigin::Provider,
    })
}
