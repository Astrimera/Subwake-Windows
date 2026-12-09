//! Subwake-localized Codex-compatible layered `config.toml` loader.
//!
//! Uses 100% Codex layered TOML semantics (deep recursive table merge, relative
//! path resolution, project trust gating, user-layer-only `[[skills.config]]`),
//! while being **100% decoupled from external `~/.codex` / `/etc/codex` / `.codex`
//! directories** so Subwake never loads broken or unrelated external Codex CLI
//! configs:
//! - Layer 1 (Data Dir): `<data_dir>/codex-config.toml` (Subwake's own data root)
//! - Layer 2 (User): `~/.subwake/config.toml`
//! - Layer 3 (Project): walking `project_root -> cwd` inclusive, loading
//!   `<dir>/.subwake/config.toml` when the workspace is trusted.
//! - Subwake's SQLite `mcp_servers` registry is merged automatically.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use toml::Value as TomlValue;

pub const DEFAULT_PROJECT_DOC_MAX_BYTES: usize = 32 * 1024;
pub const DEFAULT_MCP_STARTUP_TIMEOUT_SECS: f64 = 30.0;
pub const DEFAULT_MCP_TOOL_TIMEOUT_SECS: f64 = 300.0;
pub const DEFAULT_MCP_OPTIONAL_STARTUP_GRACE_MS: u64 = 1_000;
pub const DEFAULT_COMPACT_TOOL_SCHEMA_BYTES: usize = 5_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CodexSandboxMode {
    ReadOnly,
    WorkspaceWrite,
    DangerFullAccess,
}

impl CodexSandboxMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().replace('_', "-").as_str() {
            "read-only" | "readonly" => Some(Self::ReadOnly),
            "workspace-write" => Some(Self::WorkspaceWrite),
            "danger-full-access" | "host" | "full-access" => Some(Self::DangerFullAccess),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CodexApprovalPolicy {
    Untrusted,
    OnRequest,
    Never,
}

impl CodexApprovalPolicy {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().replace('_', "-").as_str() {
            "untrusted" | "unless-trusted" => Some(Self::Untrusted),
            "on-request" | "on-failure" => Some(Self::OnRequest),
            "never" => Some(Self::Never),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodexWebSearchMode {
    Disabled,
    Cached,
    Live,
}

impl CodexWebSearchMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "disabled" | "off" | "false" | "none" => Some(Self::Disabled),
            "cached" => Some(Self::Cached),
            "live" | "true" | "enabled" => Some(Self::Live),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CodexSkillRule {
    pub path: Option<PathBuf>,
    pub name: Option<String>,
    pub enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CodexSkillsConfig {
    pub include_instructions: bool,
    pub max_context_tokens: Option<usize>,
    /// Evaluated low-to-high; strictly loaded from Subwake user/data-dir layers only.
    pub rules: Vec<CodexSkillRule>,
}

impl Default for CodexSkillsConfig {
    fn default() -> Self {
        Self {
            include_instructions: true,
            max_context_tokens: None,
            rules: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum CodexMcpTransport {
    Stdio {
        command: String,
        args: Vec<String>,
        env: BTreeMap<String, String>,
        env_vars: Vec<String>,
        cwd: Option<PathBuf>,
    },
    StreamableHttp {
        url: String,
        bearer_token_env_var: Option<String>,
        http_headers: BTreeMap<String, String>,
        env_http_headers: BTreeMap<String, String>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CodexMcpServerConfig {
    pub name: String,
    pub transport: CodexMcpTransport,
    pub enabled: bool,
    pub required: bool,
    pub startup_timeout_sec: f64,
    pub tool_timeout_sec: f64,
    pub enabled_tools: Option<Vec<String>>,
    pub disabled_tools: Option<Vec<String>>,
    pub supports_parallel_tool_calls: bool,
    pub tool_input_schema_max_bytes: usize,
    /// Optional Subwake catalog ID when sourced from Subwake's `mcp_servers` table.
    pub subwake_server_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct CodexConfig {
    /// Subwake user home (`~/.subwake`) — strictly decoupled from `~/.codex`.
    pub subwake_home: PathBuf,
    /// Subwake data directory (e.g. `F:\Subwake-data`).
    pub data_dir: Option<PathBuf>,
    pub loaded_layers: Vec<String>,
    pub project_root: Option<PathBuf>,
    pub project_trusted: bool,
    pub project_root_markers: Vec<String>,
    pub project_doc_max_bytes: usize,
    pub project_doc_fallback_filenames: Vec<String>,
    pub base_instructions: Option<String>,
    pub developer_instructions: Option<String>,
    pub personality_none: bool,
    pub sandbox_mode: Option<CodexSandboxMode>,
    pub approval_policy: Option<CodexApprovalPolicy>,
    pub web_search_mode: Option<CodexWebSearchMode>,
    pub update_plan_enabled: bool,
    pub model_auto_compact_token_limit: Option<usize>,
    pub tool_output_token_limit: Option<usize>,
    pub mcp_optional_startup_grace_ms: u64,
    pub mcp_servers: BTreeMap<String, CodexMcpServerConfig>,
    pub(super) mcp_sources: BTreeMap<String, PathBuf>,
    pub(super) project_mcp_names: Vec<String>,
    pub(super) pending_project_mcp: BTreeMap<String, serde_json::Value>,
    pub skills: CodexSkillsConfig,
}

impl Default for CodexConfig {
    fn default() -> Self {
        Self {
            subwake_home: resolve_subwake_home(),
            data_dir: None,
            loaded_layers: Vec::new(),
            project_root: None,
            project_trusted: false,
            project_root_markers: vec![".git".into()],
            project_doc_max_bytes: DEFAULT_PROJECT_DOC_MAX_BYTES,
            project_doc_fallback_filenames: Vec::new(),
            base_instructions: None,
            developer_instructions: None,
            personality_none: false,
            sandbox_mode: None,
            approval_policy: None,
            web_search_mode: None,
            update_plan_enabled: true,
            model_auto_compact_token_limit: None,
            tool_output_token_limit: None,
            mcp_optional_startup_grace_ms: DEFAULT_MCP_OPTIONAL_STARTUP_GRACE_MS,
            mcp_servers: BTreeMap::new(),
            mcp_sources: BTreeMap::new(), project_mcp_names: Vec::new(), pending_project_mcp: BTreeMap::new(),
            skills: CodexSkillsConfig::default(),
        }
    }
}

/// Resolve Subwake's own user home directory (`~/.subwake`, or `$SUBWAKE_HOME`).
/// Never reads `$CODEX_HOME` or `~/.codex`.
pub fn resolve_subwake_home() -> PathBuf {
    if let Ok(custom) = std::env::var("SUBWAKE_HOME") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    home_dir()
        .map(|h| h.join(".subwake"))
        .unwrap_or_else(|| PathBuf::from(".subwake"))
}

pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

/// Only paths below the authorized workspace may contribute project instructions.
/// Collect directories from `project_root` down to `cwd` inclusive.
pub fn ancestor_chain_root_to_cwd(cwd: &Path, project_root: &Path) -> Vec<PathBuf> {
    let mut chain = Vec::new();
    let canon_root = dunce::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf());
    let Ok(canon_cwd) = dunce::canonicalize(cwd) else { return chain; };
    if !canon_cwd.starts_with(&canon_root) { return chain; }
    let mut current = Some(canon_cwd);
    while let Some(dir) = current {
        let canon = dunce::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
        chain.push(dir.clone());
        if canon == canon_root {
            break;
        }
        current = dir.parent().map(Path::to_path_buf);
    }
    chain.reverse();
    chain
}

/// Load and merge Subwake-localized Codex config layers for `cwd` (optional).
/// Strictly reads ONLY Subwake-owned paths (`<data_dir>/codex-config.toml`,
/// `~/.subwake/config.toml`, and trusted `<dir>/.subwake/config.toml`).
pub fn load_codex_config(
    cwd: Option<&Path>,
    workspace_trusted: bool,
    data_dir: Option<&Path>,
    subwake_home_override: Option<&Path>,
) -> CodexConfig {
    let subwake_home = subwake_home_override
        .map(Path::to_path_buf)
        .unwrap_or_else(resolve_subwake_home);
    let mut merged = TomlValue::Table(toml::map::Map::new());
    let mut loaded_layers = Vec::new();
    let mut mcp_sources = BTreeMap::new();
    let mut project_sources = BTreeMap::new();
    let mut user_skill_rules = Vec::new();

    // Layer 1: Subwake data directory config (`<data_dir>/codex-config.toml`)
    if let Some(dir) = data_dir {
        let data_cfg_path = dir.join("codex-config.toml");
        if let Some(table) = read_toml_layer(dir, &data_cfg_path) {
            super::mcp_consent::record_origins(&table, &data_cfg_path, &mut mcp_sources);
            user_skill_rules.extend(parse_skill_rules(&table, dir));
            merge_toml(&mut merged, table);
            loaded_layers.push(data_cfg_path.display().to_string());
        }
    }

    // Layer 2: Subwake user config (`~/.subwake/config.toml`)
    let user_cfg_path = subwake_home.join("config.toml");
    if let Some(table) = read_toml_layer(&subwake_home, &user_cfg_path) {
        super::mcp_consent::record_origins(&table, &user_cfg_path, &mut mcp_sources);
        user_skill_rules.extend(parse_skill_rules(&table, &subwake_home));
        merge_toml(&mut merged, table);
        loaded_layers.push(user_cfg_path.display().to_string());
    }

    let project_root_markers = read_string_array(&merged, "project_root_markers")
        .unwrap_or_else(|| vec![".git".into()]);

    let project_root = cwd.and_then(|dir| dunce::canonicalize(dir).ok());
    let trusted_by_config = cwd
        .map(|dir| is_trusted_in_config(&merged, dir, project_root.as_deref()))
        .unwrap_or(false);
    let project_trusted = workspace_trusted || trusted_by_config;

    // Layer 3: Trusted project layers (root -> cwd inclusive): `<dir>/.subwake/config.toml`
    if project_trusted
        && let (Some(cwd_path), Some(root_path)) = (cwd, project_root.as_deref())
    {
        let canon_home =
            dunce::canonicalize(&subwake_home).unwrap_or_else(|_| subwake_home.clone());
        for dir in ancestor_chain_root_to_cwd(cwd_path, root_path) {
            let dot_subwake = dir.join(".subwake");
            let canon_dot =
                dunce::canonicalize(&dot_subwake).unwrap_or_else(|_| dot_subwake.clone());
            if canon_dot == canon_home {
                continue;
            }
            let cfg_path = dot_subwake.join("config.toml");
            if let Some(mut table) = read_toml_layer(root_path, &cfg_path) {
                if let Some(map) = table.as_table_mut() {
                    map.remove("projects");
                    map.remove("mcp_oauth_credentials_store");
                    if let Some(skills_tbl) =
                        map.get_mut("skills").and_then(TomlValue::as_table_mut)
                    {
                        skills_tbl.remove("config");
                    }
                }
                super::mcp_consent::record_origins(&table, &cfg_path, &mut project_sources);
                merge_toml(&mut merged, table);
                loaded_layers.push(cfg_path.display().to_string());
            }
        }
    }

    let project_mcp_names = project_sources.keys().cloned().collect();
    mcp_sources.extend(project_sources);
    let mut cfg = CodexConfig {
        mcp_sources, project_mcp_names,
        subwake_home,
        data_dir: data_dir.map(Path::to_path_buf),
        loaded_layers,
        project_root,
        project_trusted,
        project_root_markers,
        ..CodexConfig::default()
    };

    if let Some(root) = merged.as_table() {
        if let Some(v) = root.get("project_doc_max_bytes").and_then(TomlValue::as_integer) {
            cfg.project_doc_max_bytes = v.max(0) as usize;
        }
        if let Some(arr) = read_string_array(&merged, "project_doc_fallback_filenames") {
            cfg.project_doc_fallback_filenames = arr;
        }
        if let Some(s) = root.get("base_instructions").and_then(TomlValue::as_str) {
            cfg.base_instructions = Some(s.to_owned());
        }
        if let Some(s) = root.get("developer_instructions").and_then(TomlValue::as_str) {
            cfg.developer_instructions = Some(s.to_owned());
        }
        if let Some(s) = root.get("personality").and_then(TomlValue::as_str) {
            cfg.personality_none = s.trim().eq_ignore_ascii_case("none");
        }
        if let Some(s) = root.get("sandbox_mode").and_then(TomlValue::as_str) {
            cfg.sandbox_mode = CodexSandboxMode::parse(s);
        }
        if let Some(s) = root.get("approval_policy").and_then(TomlValue::as_str) {
            cfg.approval_policy = CodexApprovalPolicy::parse(s);
        }
        if let Some(v) = root.get("web_search") {
            if let Some(s) = v.as_str() {
                cfg.web_search_mode = CodexWebSearchMode::parse(s);
            } else if let Some(b) = v.as_bool() {
                cfg.web_search_mode = Some(if b {
                    CodexWebSearchMode::Live
                } else {
                    CodexWebSearchMode::Disabled
                });
            }
        }
        if let Some(enabled) = root
            .get("tools")
            .and_then(TomlValue::as_table)
            .and_then(|t| t.get("update_plan"))
            .and_then(TomlValue::as_table)
            .and_then(|t| t.get("enabled"))
            .and_then(TomlValue::as_bool)
        {
            cfg.update_plan_enabled = enabled;
        }
        if let Some(v) = root
            .get("model_auto_compact_token_limit")
            .and_then(TomlValue::as_integer)
            && v > 0
        {
            cfg.model_auto_compact_token_limit = Some(v as usize);
        }
        if let Some(v) = root
            .get("tool_output_token_limit")
            .and_then(TomlValue::as_integer)
            && v > 0
        {
            cfg.tool_output_token_limit = Some(v as usize);
        }
        if let Some(v) = root
            .get("mcp_optional_startup_grace_ms")
            .and_then(TomlValue::as_integer)
            && v >= 0
        {
            cfg.mcp_optional_startup_grace_ms = v as u64;
        }

        if let Some(skills_tbl) = root.get("skills").and_then(TomlValue::as_table) {
            if let Some(b) = skills_tbl
                .get("include_instructions")
                .and_then(TomlValue::as_bool)
            {
                cfg.skills.include_instructions = b;
            }
            if let Some(v) = skills_tbl
                .get("max_context_tokens")
                .and_then(TomlValue::as_integer)
                && v > 0
            {
                cfg.skills.max_context_tokens = Some((v as usize).min(10_000));
            }
        }
        cfg.skills.rules = user_skill_rules;

        if let Some(servers_tbl) = root.get("mcp_servers").and_then(TomlValue::as_table) {
            for (name, val) in servers_tbl {
                if !is_valid_mcp_server_name(name) {
                    tracing::warn!(server = %name, "Ignoring Subwake Codex-mode MCP server with invalid name");
                    continue;
                }
                if let Some(server) = parse_mcp_server(name, val) {
                    cfg.mcp_servers.insert(name.clone(), server);
                }
            }
        }
    }

    cfg
}

pub fn is_valid_mcp_server_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 128
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'@' | b'/' | b'.' | b'-'))
}

fn read_toml_layer(root: &Path, path: &Path) -> Option<TomlValue> {
    let relative = path.strip_prefix(root).ok()?;
    let root = dunce::canonicalize(root).ok()?;
    let raw = crate::files::workspace::read_scoped(&root, &root.join(relative), 1024 * 1024).ok()?;
    let raw = String::from_utf8(raw).ok()?;
    let mut parsed: TomlValue = toml::from_str(&raw).ok()?;
    if let Some(base_dir) = path.parent() {
        resolve_relative_paths(&mut parsed, base_dir);
    }
    Some(parsed)
}

fn resolve_relative_paths(value: &mut TomlValue, base_dir: &Path) {
    let Some(root) = value.as_table_mut() else {
        return;
    };
    if let Some(servers) = root.get_mut("mcp_servers").and_then(TomlValue::as_table_mut) {
        for (_, server) in servers.iter_mut() {
            if let Some(tbl) = server.as_table_mut()
                && let Some(cwd_val) = tbl.get_mut("cwd")
                && let Some(raw) = cwd_val.as_str()
            {
                let p = PathBuf::from(raw);
                if p.is_relative() {
                    *cwd_val = TomlValue::String(base_dir.join(p).to_string_lossy().into_owned());
                }
            }
        }
    }
    if let Some(skills_tbl) = root.get_mut("skills").and_then(TomlValue::as_table_mut)
        && let Some(arr) = skills_tbl.get_mut("config").and_then(TomlValue::as_array_mut)
    {
        for entry in arr {
            if let Some(tbl) = entry.as_table_mut()
                && let Some(path_val) = tbl.get_mut("path")
                && let Some(raw) = path_val.as_str()
            {
                let p = PathBuf::from(raw);
                if p.is_relative() {
                    *path_val = TomlValue::String(base_dir.join(p).to_string_lossy().into_owned());
                }
            }
        }
    }
}

pub fn merge_toml(base: &mut TomlValue, overlay: TomlValue) {
    match (base, overlay) {
        (TomlValue::Table(base_map), TomlValue::Table(overlay_map)) => {
            for (k, v) in overlay_map {
                match base_map.get_mut(&k) {
                    Some(existing) if existing.is_table() && v.is_table() => {
                        merge_toml(existing, v);
                    }
                    _ => {
                        base_map.insert(k, v);
                    }
                }
            }
        }
        (base_slot, overlay_val) => {
            *base_slot = overlay_val;
        }
    }
}

fn read_string_array(root: &TomlValue, key: &str) -> Option<Vec<String>> {
    let arr = root.as_table()?.get(key)?.as_array()?;
    Some(
        arr.iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect(),
    )
}

fn is_trusted_in_config(root: &TomlValue, cwd: &Path, project_root: Option<&Path>) -> bool {
    let Some(projects) = root
        .as_table()
        .and_then(|t| t.get("projects"))
        .and_then(TomlValue::as_table)
    else {
        return false;
    };
    let canon_cwd = dunce::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let canon_root = project_root
        .map(|p| dunce::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()));
    for (raw_path, entry) in projects {
        let trusted = entry
            .as_table()
            .and_then(|t| t.get("trust_level"))
            .and_then(TomlValue::as_str)
            .is_some_and(|lvl| lvl.eq_ignore_ascii_case("trusted"));
        if !trusted {
            continue;
        }
        let candidate = PathBuf::from(raw_path);
        let canon = dunce::canonicalize(&candidate).unwrap_or(candidate);
        if canon == canon_cwd
            || canon_cwd.starts_with(&canon)
            || canon_root.as_ref().is_some_and(|r| *r == canon)
        {
            return true;
        }
    }
    false
}

fn parse_skill_rules(user_table: &TomlValue, base_dir: &Path) -> Vec<CodexSkillRule> {
    let mut rules = Vec::new();
    let Some(arr) = user_table
        .as_table()
        .and_then(|t| t.get("skills"))
        .and_then(TomlValue::as_table)
        .and_then(|t| t.get("config"))
        .and_then(TomlValue::as_array)
    else {
        return rules;
    };
    for item in arr {
        let Some(tbl) = item.as_table() else { continue };
        let path = tbl.get("path").and_then(TomlValue::as_str).map(|raw| {
            let p = PathBuf::from(raw);
            let abs = if p.is_relative() { base_dir.join(p) } else { p };
            dunce::canonicalize(&abs).unwrap_or(abs)
        });
        let name = tbl
            .get("name")
            .and_then(TomlValue::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let enabled = tbl
            .get("enabled")
            .and_then(TomlValue::as_bool)
            .unwrap_or(true);
        if path.is_some() == name.is_some() {
            continue;
        }
        rules.push(CodexSkillRule {
            path,
            name,
            enabled,
        });
    }
    rules
}

fn parse_mcp_server(name: &str, val: &TomlValue) -> Option<CodexMcpServerConfig> {
    let tbl = val.as_table()?;
    let command = tbl.get("command").and_then(TomlValue::as_str);
    let url = tbl.get("url").and_then(TomlValue::as_str);
    if command.is_some() == url.is_some() {
        return None;
    }
    let transport = if let Some(cmd) = command {
        let args = tbl
            .get("args")
            .and_then(TomlValue::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let env = tbl
            .get("env")
            .and_then(TomlValue::as_table)
            .map(|m| {
                m.iter()
                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                    .collect()
            })
            .unwrap_or_default();
        let env_vars = tbl
            .get("env_vars")
            .and_then(TomlValue::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| {
                        if let Some(s) = v.as_str() {
                            Some(s.to_owned())
                        } else {
                            let sub = v.as_table()?;
                            if sub.get("source").and_then(TomlValue::as_str) == Some("remote") {
                                return None;
                            }
                            sub.get("name").and_then(TomlValue::as_str).map(str::to_owned)
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        let cwd = tbl.get("cwd").and_then(TomlValue::as_str).map(PathBuf::from);
        CodexMcpTransport::Stdio {
            command: cmd.to_owned(),
            args,
            env,
            env_vars,
            cwd,
        }
    } else {
        if tbl.contains_key("bearer_token") {
            tracing::warn!(server = %name, "Rejecting MCP server with literal bearer_token; use bearer_token_env_var");
            return None;
        }
        let bearer_token_env_var = tbl
            .get("bearer_token_env_var")
            .and_then(TomlValue::as_str)
            .map(str::to_owned);
        let http_headers = tbl
            .get("http_headers")
            .and_then(TomlValue::as_table)
            .map(|m| {
                m.iter()
                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                    .collect()
            })
            .unwrap_or_default();
        let env_http_headers = tbl
            .get("env_http_headers")
            .and_then(TomlValue::as_table)
            .map(|m| {
                m.iter()
                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                    .collect()
            })
            .unwrap_or_default();
        CodexMcpTransport::StreamableHttp {
            url: url?.to_owned(),
            bearer_token_env_var,
            http_headers,
            env_http_headers,
        }
    };

    let enabled = tbl.get("enabled").and_then(TomlValue::as_bool).unwrap_or(true);
    let required = tbl
        .get("required")
        .and_then(TomlValue::as_bool)
        .unwrap_or(false);
    let startup_timeout_sec = read_f64(tbl.get("startup_timeout_sec"))
        .or_else(|| {
            tbl.get("startup_timeout_ms")
                .and_then(TomlValue::as_integer)
                .map(|ms| (ms as f64) / 1000.0)
        })
        .unwrap_or(DEFAULT_MCP_STARTUP_TIMEOUT_SECS)
        .clamp(1.0, 600.0);
    let tool_timeout_sec = read_f64(tbl.get("tool_timeout_sec"))
        .unwrap_or(DEFAULT_MCP_TOOL_TIMEOUT_SECS)
        .clamp(1.0, 3600.0);
    let enabled_tools = tbl.get("enabled_tools").and_then(TomlValue::as_array).map(|a| {
        a.iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect()
    });
    let disabled_tools = tbl
        .get("disabled_tools")
        .and_then(TomlValue::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        });
    let supports_parallel_tool_calls = tbl
        .get("supports_parallel_tool_calls")
        .and_then(TomlValue::as_bool)
        .unwrap_or(false);
    let tool_input_schema_max_bytes = tbl
        .get("tool_input_schema_max_bytes")
        .and_then(TomlValue::as_integer)
        .filter(|&n| n > 0)
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_COMPACT_TOOL_SCHEMA_BYTES);

    Some(CodexMcpServerConfig {
        name: name.to_owned(),
        transport,
        enabled,
        required,
        startup_timeout_sec,
        tool_timeout_sec,
        enabled_tools,
        disabled_tools,
        supports_parallel_tool_calls,
        tool_input_schema_max_bytes,
        subwake_server_id: None,
    })
}

fn read_f64(val: Option<&TomlValue>) -> Option<f64> {
    let v = val?;
    v.as_float().or_else(|| v.as_integer().map(|i| i as f64))
}

/// Merge Subwake's registered MCP servers into CodexConfig (Subwake `.subwake/config.toml`
/// overrides on collision, and Subwake SQLite `mcp_servers` supplies all installed servers).
pub fn merge_subwake_mcp_servers(
    cfg: &mut CodexConfig,
    entries: &[crate::extensions::McpEntry],
) {
    let mut used_names: HashMap<String, ()> = cfg
        .mcp_servers
        .keys()
        .map(|k| (k.to_ascii_lowercase(), ()))
        .collect();
    for entry in entries {
        let mut candidate = entry.spec.name.trim().to_owned();
        if !is_valid_mcp_server_name(&candidate) {
            candidate = candidate
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || matches!(c, '_' | ':' | '@' | '/' | '.' | '-') {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
        }
        if candidate.is_empty() {
            candidate = entry.id.clone();
        }
        if used_names.contains_key(&candidate.to_ascii_lowercase()) {
            continue;
        }
        used_names.insert(candidate.to_ascii_lowercase(), ());
        let transport = match &entry.spec.transport {
            crate::extensions::Transport::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                let mut literal_env = BTreeMap::new();
                let mut passthrough = Vec::new();
                for (k, env_name) in env {
                    if k == env_name {
                        passthrough.push(env_name.clone());
                    } else if let Ok(val) = std::env::var(env_name) {
                        literal_env.insert(k.clone(), val);
                    }
                }
                CodexMcpTransport::Stdio {
                    command: command.clone(),
                    args: args.clone(),
                    env: literal_env,
                    env_vars: passthrough,
                    cwd: cwd.clone(),
                }
            }
            crate::extensions::Transport::Http {
                url,
                bearer_env,
                headers_env,
                ..
            } => CodexMcpTransport::StreamableHttp {
                url: url.clone(),
                bearer_token_env_var: bearer_env.clone(),
                http_headers: BTreeMap::new(),
                env_http_headers: headers_env.clone(),
            },
        };
        cfg.mcp_servers.insert(
            candidate.clone(),
            CodexMcpServerConfig {
                name: candidate,
                transport,
                enabled: true,
                required: false,
                startup_timeout_sec: DEFAULT_MCP_STARTUP_TIMEOUT_SECS,
                tool_timeout_sec: DEFAULT_MCP_TOOL_TIMEOUT_SECS,
                enabled_tools: None,
                disabled_tools: None,
                supports_parallel_tool_calls: false,
                tool_input_schema_max_bytes: DEFAULT_COMPACT_TOOL_SCHEMA_BYTES,
                subwake_server_id: Some(entry.id.clone()),
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_subwake_user_and_trusted_project_layers_and_ignores_dot_codex() {
        let tmp = tempfile::tempdir().unwrap();
        let subwake_home = tmp.path().join("subwake_home");
        let repo = tmp.path().join("repo");
        let sub = repo.join("packages").join("app");
        std::fs::create_dir_all(&subwake_home).unwrap();
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::create_dir_all(repo.join(".subwake")).unwrap();
        std::fs::create_dir_all(repo.join(".codex")).unwrap();
        std::fs::create_dir_all(&sub).unwrap();

        std::fs::write(
            subwake_home.join("config.toml"),
            r#"
project_doc_max_bytes = 16384
approval_policy = "on-request"
[mcp_servers.docs]
command = "npx"
args = ["-y", "docs-mcp"]
tool_timeout_sec = 45
[[skills.config]]
name = "disabled-skill"
enabled = false
"#,
        )
        .unwrap();

        std::fs::write(
            repo.join(".subwake").join("config.toml"),
            r#"
sandbox_mode = "workspace-write"
[mcp_servers.docs]
tool_timeout_sec = 90
[mcp_servers.repo_only]
url = "https://example.com/mcp"
bearer_token_env_var = "MY_TOKEN"
[[skills.config]]
name = "disabled-skill"
enabled = true
"#,
        )
        .unwrap();

        // External `.codex/config.toml` must NEVER be loaded!
        std::fs::write(
            repo.join(".codex").join("config.toml"),
            "[mcp_servers.external_codex_leak]\ncommand = \"bad\"\n",
        )
        .unwrap();

        let nested = load_codex_config(Some(&sub), true, None, Some(&subwake_home));
        assert!(!nested.mcp_servers.contains_key("repo_only"));
        let cfg = load_codex_config(Some(&repo), true, None, Some(&subwake_home));
        assert_eq!(cfg.project_doc_max_bytes, 16_384);
        assert_eq!(cfg.sandbox_mode, Some(CodexSandboxMode::WorkspaceWrite));
        assert_eq!(cfg.approval_policy, Some(CodexApprovalPolicy::OnRequest));
        let docs = cfg.mcp_servers.get("docs").unwrap();
        assert_eq!(docs.tool_timeout_sec, 90.0);
        assert!(cfg.mcp_servers.contains_key("repo_only"));
        assert!(!cfg.mcp_servers.contains_key("external_codex_leak"));
        assert_eq!(cfg.skills.rules.len(), 1);
        assert!(!cfg.skills.rules[0].enabled);
    }
}
