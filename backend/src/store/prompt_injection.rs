use super::{Store, emit};
use crate::error::{Fault, Result};
use crate::types::{id, now};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{Executor, Sqlite};
use std::collections::HashSet;
use std::io::Read;
use std::path::PathBuf;

const KEY: &str = "prompt_injection_settings";
pub const MAX_PROMPT_BYTES: usize = 64 * 1024;
pub const MAX_PRESETS: usize = 32;
pub const MAX_CHAT_PRESET_IDS: usize = 32;
pub const MAX_PRESET_NAME_CHARS: usize = 80;
pub const MAX_PRESET_DESC_CHARS: usize = 240;

fn default_true() -> bool {
    true
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptInjectionLayer {
    /// System / Developer instruction layer (highest instruction precedence).
    #[default]
    Developer,
    /// Project / AGENTS.md context instruction layer.
    AgentsMd,
    /// Prepended directly before outgoing user messages.
    UserPrefix,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct PromptInjectionPreset {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub layer: PromptInjectionLayer,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub enabled_globally: bool,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct PromptInjectionSettings {
    /// Master Developer Mode gate: manual prompt injection UI and runtime
    /// injection only take effect when `developer_mode` is enabled.
    #[serde(default)]
    pub developer_mode: bool,
    pub enabled: bool,
    pub layer: PromptInjectionLayer,
    pub content: String,
    pub presets: Vec<PromptInjectionPreset>,
    pub revision: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct ChatPromptInjection {
    /// Whether this chat inherits global injection content and globally-enabled presets.
    #[serde(default = "default_true")]
    pub inherit_global: bool,
    /// Whether this chat's custom `content` is enabled.
    #[serde(default)]
    pub enabled: bool,
    /// Target wire injection layer for this chat's custom `content`.
    #[serde(default)]
    pub layer: PromptInjectionLayer,
    /// Per-chat custom injected prompt text.
    #[serde(default)]
    pub content: String,
    /// Preset IDs explicitly activated for this chat (in addition to any inherited global presets).
    #[serde(default)]
    pub active_preset_ids: Vec<String>,
    /// Globally-enabled preset IDs muted specifically for this chat.
    #[serde(default)]
    pub disabled_global_preset_ids: Vec<String>,
}

impl Default for ChatPromptInjection {
    fn default() -> Self {
        Self {
            inherit_global: true,
            enabled: false,
            layer: PromptInjectionLayer::Developer,
            content: String::new(),
            active_preset_ids: Vec::new(),
            disabled_global_preset_ids: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ResolvedPromptInjection {
    pub developer: String,
    pub agents_md: String,
    pub user_prefix: String,
}

impl ResolvedPromptInjection {
    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.developer.is_empty() && self.agents_md.is_empty() && self.user_prefix.is_empty()
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct CodexAgentsMdStatus {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub bytes: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct PromptInjectionView {
    pub settings: PromptInjectionSettings,
    pub codex_agents_md: CodexAgentsMdStatus,
}

#[derive(Clone, Debug, Serialize)]
pub struct CodexAgentsMdImport {
    pub path: String,
    pub content: String,
    pub truncated: bool,
}

pub fn validate_prompt_text(field: &str, text: &str) -> Result<()> {
    if text.contains('\0') {
        return Err(Fault::invalid(format!("{field} cannot contain NUL bytes")));
    }
    if text.len() > MAX_PROMPT_BYTES {
        return Err(Fault::invalid(format!(
            "{field} exceeds maximum length of {} KiB",
            MAX_PROMPT_BYTES / 1024
        )));
    }
    Ok(())
}

pub fn validate_chat_prompt_injection(chat: &ChatPromptInjection) -> Result<()> {
    validate_prompt_text("chat prompt_injection.content", &chat.content)?;
    if chat.active_preset_ids.len() > MAX_CHAT_PRESET_IDS {
        return Err(Fault::invalid(format!(
            "chat prompt_injection.active_preset_ids supports at most {MAX_CHAT_PRESET_IDS} entries"
        )));
    }
    if chat.disabled_global_preset_ids.len() > MAX_CHAT_PRESET_IDS {
        return Err(Fault::invalid(format!(
            "chat prompt_injection.disabled_global_preset_ids supports at most {MAX_CHAT_PRESET_IDS} entries"
        )));
    }
    for pid in chat
        .active_preset_ids
        .iter()
        .chain(chat.disabled_global_preset_ids.iter())
    {
        let trimmed = pid.trim();
        if trimmed.is_empty() || trimmed.len() > 128 || trimmed.contains('\0') {
            return Err(Fault::invalid("invalid preset id in chat prompt_injection"));
        }
    }
    Ok(())
}

pub fn combine_prefixes(persistent: &str, one_shot: Option<&str>) -> Option<String> {
    let mut parts = Vec::new();
    let p = persistent.trim();
    if !p.is_empty() {
        parts.push(p);
    }
    if let Some(os) = one_shot.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(os);
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n\n"))
    }
}

pub fn combine_user_prompt(prefix: Option<&str>, text: &str) -> String {
    let Some(prefix) = prefix.map(str::trim).filter(|s| !s.is_empty()) else {
        return text.to_owned();
    };
    if text.trim().is_empty() {
        prefix.to_owned()
    } else {
        format!("{prefix}\n\n{text}")
    }
}

impl PromptInjectionSettings {
    pub fn normalize_and_validate(
        mut self,
        prev_revision: i64,
        prev_presets: &[PromptInjectionPreset],
    ) -> Result<Self> {
        validate_prompt_text("prompt_injection.content", &self.content)?;
        if self.presets.len() > MAX_PRESETS {
            return Err(Fault::invalid(format!(
                "prompt_injection supports at most {MAX_PRESETS} presets"
            )));
        }
        let timestamp = now();
        let mut seen_ids = HashSet::new();
        for preset in &mut self.presets {
            preset.name = preset.name.trim().to_owned();
            if preset.name.is_empty() {
                return Err(Fault::invalid("preset name cannot be empty"));
            }
            if preset.name.chars().count() > MAX_PRESET_NAME_CHARS {
                return Err(Fault::invalid(format!(
                    "preset name exceeds {MAX_PRESET_NAME_CHARS} characters"
                )));
            }
            if preset.name.contains('\0') {
                return Err(Fault::invalid("preset name cannot contain NUL bytes"));
            }
            preset.description = preset.description.trim().to_owned();
            if preset.description.chars().count() > MAX_PRESET_DESC_CHARS {
                return Err(Fault::invalid(format!(
                    "preset description exceeds {MAX_PRESET_DESC_CHARS} characters"
                )));
            }
            if preset.description.contains('\0') {
                return Err(Fault::invalid("preset description cannot contain NUL bytes"));
            }
            validate_prompt_text("preset content", &preset.content)?;
            let trimmed_id = preset.id.trim().to_owned();
            preset.id = if trimmed_id.is_empty() {
                format!("pi_{}", id())
            } else {
                if trimmed_id.len() > 128 || trimmed_id.contains('\0') {
                    return Err(Fault::invalid("invalid preset id"));
                }
                trimmed_id
            };
            if !seen_ids.insert(preset.id.clone()) {
                return Err(Fault::invalid(format!(
                    "duplicate prompt injection preset id: {}",
                    preset.id
                )));
            }
            let unchanged = prev_presets.iter().find(|old| old.id == preset.id).is_some_and(|old| {
                old.name == preset.name
                    && old.description == preset.description
                    && old.layer == preset.layer
                    && old.content == preset.content
                    && old.enabled_globally == preset.enabled_globally
                    && old.updated_at > 0
            });
            if unchanged {
                if let Some(old) = prev_presets.iter().find(|old| old.id == preset.id) {
                    preset.updated_at = old.updated_at;
                }
            } else {
                preset.updated_at = timestamp;
            }
        }
        self.revision = prev_revision.saturating_add(1).max(1);
        Ok(self)
    }

    pub fn resolve_for_chat(
        &self,
        chat: Option<&ChatPromptInjection>,
    ) -> ResolvedPromptInjection {
        if !self.developer_mode {
            return ResolvedPromptInjection::default();
        }
        let mut dev_parts: Vec<&str> = Vec::new();
        let mut agents_parts: Vec<&str> = Vec::new();
        let mut user_parts: Vec<&str> = Vec::new();

        fn push<'a>(
            layer: PromptInjectionLayer,
            text: &'a str,
            dev: &mut Vec<&'a str>,
            agents: &mut Vec<&'a str>,
            user: &mut Vec<&'a str>,
        ) {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return;
            }
            match layer {
                PromptInjectionLayer::Developer => dev.push(trimmed),
                PromptInjectionLayer::AgentsMd => agents.push(trimmed),
                PromptInjectionLayer::UserPrefix => user.push(trimmed),
            }
        }

        let inherit_global = chat.map_or(true, |c| c.inherit_global);
        let disabled_global: HashSet<&str> = chat
            .map(|c| {
                c.disabled_global_preset_ids
                    .iter()
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let mut included_presets: HashSet<&str> = HashSet::new();

        if inherit_global {
            if self.enabled {
                push(
                    self.layer,
                    &self.content,
                    &mut dev_parts,
                    &mut agents_parts,
                    &mut user_parts,
                );
            }
            for preset in &self.presets {
                if preset.enabled_globally
                    && !disabled_global.contains(preset.id.as_str())
                    && included_presets.insert(preset.id.as_str())
                {
                    push(
                        preset.layer,
                        &preset.content,
                        &mut dev_parts,
                        &mut agents_parts,
                        &mut user_parts,
                    );
                }
            }
        }

        if let Some(chat_cfg) = chat {
            for pid in &chat_cfg.active_preset_ids {
                let trimmed = pid.trim();
                if trimmed.is_empty() || !included_presets.insert(trimmed) {
                    continue;
                }
                if let Some(preset) = self.presets.iter().find(|p| p.id == trimmed) {
                    push(
                        preset.layer,
                        &preset.content,
                        &mut dev_parts,
                        &mut agents_parts,
                        &mut user_parts,
                    );
                }
            }
            if chat_cfg.enabled {
                push(
                    chat_cfg.layer,
                    &chat_cfg.content,
                    &mut dev_parts,
                    &mut agents_parts,
                    &mut user_parts,
                );
            }
        }

        ResolvedPromptInjection {
            developer: dev_parts.join("\n\n"),
            agents_md: agents_parts.join("\n\n"),
            user_prefix: user_parts.join("\n\n"),
        }
    }
}

fn find_codex_agents_md_path() -> Option<PathBuf> {
    let codex_home = std::env::var_os("CODEX_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .filter(|v| !v.is_empty())
                .map(|home| PathBuf::from(home).join(".codex"))
        })?;
    for filename in ["AGENTS.override.md", "AGENTS.md"] {
        let candidate = codex_home.join(filename);
        if let Ok(meta) = std::fs::metadata(&candidate)
            && meta.is_file()
            && meta.len() > 0
        {
            return Some(candidate);
        }
    }
    None
}

pub fn probe_codex_agents_md() -> CodexAgentsMdStatus {
    let Some(path) = find_codex_agents_md_path() else {
        return CodexAgentsMdStatus {
            available: false,
            path: None,
            bytes: 0,
        };
    };
    let bytes = std::fs::metadata(&path)
        .map(|m| m.len() as usize)
        .unwrap_or(0);
    CodexAgentsMdStatus {
        available: bytes > 0,
        path: Some(path.display().to_string()),
        bytes,
    }
}

pub fn read_codex_agents_md() -> Result<CodexAgentsMdImport> {
    let path = find_codex_agents_md_path()
        .ok_or_else(|| Fault::missing("~/.codex/AGENTS.md file not found"))?;
    let file = std::fs::File::open(&path)
        .map_err(|err| Fault::invalid(format!("failed to open {}: {err}", path.display())))?;
    let (content, truncated) = import_prompt_prefix(file)
        .map_err(|err| Fault::invalid(format!("failed to read {}: {err}", path.display())))?;
    Ok(CodexAgentsMdImport {
        path: path.display().to_string(),
        content,
        truncated,
    })
}

fn import_prompt_prefix(reader: impl Read) -> std::io::Result<(String, bool)> {
    // Probe one byte past the limit. A large file should never be loaded in
    // full just to offer a 64 KiB preview.
    let mut raw = Vec::new();
    reader
        .take(MAX_PROMPT_BYTES as u64 + 1)
        .read_to_end(&mut raw)?;
    let shortened = raw.len() > MAX_PROMPT_BYTES;
    if shortened {
        raw.truncate(MAX_PROMPT_BYTES);
        if let Err(error) = std::str::from_utf8(&raw)
            && error.error_len().is_none()
        {
            raw.truncate(error.valid_up_to());
        }
    }
    let text = String::from_utf8_lossy(&raw).into_owned();
    let mut content = text.replace('\0', "");
    let truncated = shortened || content.len() > MAX_PROMPT_BYTES;
    content.truncate(content.floor_char_boundary(MAX_PROMPT_BYTES));
    Ok((content, truncated))
}

impl Store {
    pub async fn prompt_injection_settings(&self) -> Result<PromptInjectionSettings> {
        read_settings(&self.pool).await
    }

    pub async fn prompt_injection_view(&self) -> Result<PromptInjectionView> {
        let settings = self.prompt_injection_settings().await?;
        let codex_agents_md = tokio::task::spawn_blocking(probe_codex_agents_md)
            .await
            .map_err(Fault::internal)?;
        Ok(PromptInjectionView {
            settings,
            codex_agents_md,
        })
    }

    pub async fn set_prompt_injection_settings(
        &self,
        incoming: PromptInjectionSettings,
    ) -> Result<PromptInjectionView> {
        let mut tx = self.write().await?;
        let current = read_settings(&mut *tx).await?;
        // Legacy imports omit the revision. The editor always has a nonzero
        // revision once Developer Mode has been enabled.
        if incoming.revision != 0 && incoming.revision != current.revision {
            return Err(Fault::conflict("settings have changed elsewhere"));
        }
        let next = incoming.normalize_and_validate(current.revision, &current.presets)?;
        sqlx::query(
            "INSERT INTO preferences(key,value) VALUES(?,?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(KEY)
        .bind(serde_json::to_string(&next)?)
        .execute(&mut *tx)
        .await?;
        emit(&mut tx, "prompt_injection.changed", json!(next)).await?;
        self.commit(tx).await?;
        let codex_agents_md = tokio::task::spawn_blocking(probe_codex_agents_md)
            .await
            .map_err(Fault::internal)?;
        Ok(PromptInjectionView {
            settings: next,
            codex_agents_md,
        })
    }

    pub async fn set_developer_mode(&self, enabled: bool) -> Result<PromptInjectionView> {
        let mut tx = self.write().await?;
        let mut current = read_settings(&mut *tx).await?;
        current.developer_mode = enabled;
        current.revision = current.revision.saturating_add(1).max(1);
        sqlx::query(
            "INSERT INTO preferences(key,value) VALUES(?,?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(KEY)
        .bind(serde_json::to_string(&current)?)
        .execute(&mut *tx)
        .await?;
        emit(&mut tx, "prompt_injection.changed", json!(current)).await?;
        self.commit(tx).await?;
        let codex_agents_md = tokio::task::spawn_blocking(probe_codex_agents_md)
            .await
            .map_err(Fault::internal)?;
        Ok(PromptInjectionView {
            settings: current,
            codex_agents_md,
        })
    }

    pub async fn import_codex_agents_md(&self) -> Result<CodexAgentsMdImport> {
        tokio::task::spawn_blocking(read_codex_agents_md)
            .await
            .map_err(Fault::internal)?
    }
}

pub(crate) async fn read_settings<'e>(
    db: impl Executor<'e, Database = Sqlite>,
) -> Result<PromptInjectionSettings> {
    let value: Option<String> = sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
        .bind(KEY)
        .fetch_optional(db)
        .await?;
    match value {
        Some(value) => Ok(serde_json::from_str(&value)?),
        None => Ok(PromptInjectionSettings::default()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_reads_only_a_bounded_utf8_prefix() {
        let large = "文".repeat(MAX_PROMPT_BYTES);
        let mut reader = std::io::Cursor::new(large);
        let (content, truncated) = import_prompt_prefix(&mut reader).unwrap();
        assert!(truncated);
        assert_eq!(reader.position(), MAX_PROMPT_BYTES as u64 + 1);
        assert_eq!(content, "文".repeat(MAX_PROMPT_BYTES / 3));
        let exact = "a".repeat(MAX_PROMPT_BYTES);
        assert_eq!(
            import_prompt_prefix(exact.as_bytes()).unwrap(),
            (exact, false)
        );
        assert_eq!(
            import_prompt_prefix(&b"ab\0c"[..]).unwrap(),
            ("abc".into(), false)
        );
    }

    #[test]
    fn resolves_layers_with_inheritance_and_overrides() {
        let mut global = PromptInjectionSettings {
            developer_mode: false,
            enabled: true,
            layer: PromptInjectionLayer::Developer,
            content: "Global dev rule".into(),
            presets: vec![
                PromptInjectionPreset {
                    id: "p_agents".into(),
                    name: "Agents preset".into(),
                    description: String::new(),
                    layer: PromptInjectionLayer::AgentsMd,
                    content: "Global agents block".into(),
                    enabled_globally: true,
                    updated_at: 1,
                },
                PromptInjectionPreset {
                    id: "p_prefix".into(),
                    name: "Prefix preset".into(),
                    description: String::new(),
                    layer: PromptInjectionLayer::UserPrefix,
                    content: "Chat prefix block".into(),
                    enabled_globally: false,
                    updated_at: 1,
                },
            ],
            revision: 1,
        };

        // Developer mode OFF disables all manual prompt injection
        assert!(global.resolve_for_chat(None).is_empty());

        // Turn Developer Mode ON
        global.developer_mode = true;

        // Default chat inherits global + global presets
        let r0 = global.resolve_for_chat(None);
        assert_eq!(r0.developer, "Global dev rule");
        assert_eq!(r0.agents_md, "Global agents block");
        assert_eq!(r0.user_prefix, "");

        // Chat mutes global preset, enables non-global preset, adds custom developer rule
        let chat = ChatPromptInjection {
            inherit_global: true,
            enabled: true,
            layer: PromptInjectionLayer::Developer,
            content: "Chat dev rule".into(),
            active_preset_ids: vec!["p_prefix".into(), "p_prefix".into()],
            disabled_global_preset_ids: vec!["p_agents".into()],
        };
        let r1 = global.resolve_for_chat(Some(&chat));
        assert_eq!(r1.developer, "Global dev rule\n\nChat dev rule");
        assert_eq!(r1.agents_md, "");
        assert_eq!(r1.user_prefix, "Chat prefix block");

        // Chat disables global inheritance altogether
        let isolated = ChatPromptInjection {
            inherit_global: false,
            enabled: true,
            layer: PromptInjectionLayer::AgentsMd,
            content: "Only chat agents".into(),
            active_preset_ids: vec!["p_prefix".into()],
            disabled_global_preset_ids: vec![],
        };
        let r2 = global.resolve_for_chat(Some(&isolated));
        assert_eq!(r2.developer, "");
        assert_eq!(r2.agents_md, "Only chat agents");
        assert_eq!(r2.user_prefix, "Chat prefix block");
    }

    #[test]
    fn combines_prefixes_and_user_prompts_cleanly() {
        assert_eq!(combine_prefixes("", None), None);
        assert_eq!(combine_prefixes("  ", Some("   ")), None);
        assert_eq!(
            combine_prefixes("A", Some("B")).as_deref(),
            Some("A\n\nB")
        );
        assert_eq!(
            combine_user_prompt(Some("Prefix"), "Hello"),
            "Prefix\n\nHello"
        );
        assert_eq!(combine_user_prompt(None, "Hello"), "Hello");
    }
}
