//! Market-wide external AI coding CLI catalog, binary discovery (including `F:\ai-clis\bin`),
//! Windows-safe command construction, version probing, and per-CLI flag adaptation.

use super::desktop;
use crate::error::{Fault, Result};
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EffectiveProtocol {
    Acp,
    Cli,
    Desktop,
}

// Keep window bindings separate from the executable catalog. PATH discovery and
// CLI auto-registration must never select a desktop app.
pub(super) const DESKTOP_APPS: &[(&str, &str, &str)] = &[
    ("chatgpt-desktop", "ChatGPT Desktop", "OpenAI"),
    ("claude-desktop", "Claude Desktop", "Anthropic"),
    ("antigravity-desktop", "Antigravity Desktop", "Google"),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CliOutputMode {
    StreamJson,
    PlainText,
}

#[derive(Clone, Copy, Debug)]
pub struct CliCatalogEntry {
    pub kind: &'static str,
    pub name: &'static str,
    pub vendor: &'static str,
    pub description: &'static str,
    pub binaries: &'static [&'static str],
    pub default_protocol: &'static str,
    pub supports_acp: bool,
    pub acp_args: &'static [&'static str],
    pub supports_stream_json: bool,
    pub supports_resume: bool,
    pub supports_read_only: bool,
    pub install_hint: &'static str,
}

pub const CLI_CATALOG: &[CliCatalogEntry] = &[
    CliCatalogEntry {
        kind: "claude",
        name: "Claude Code",
        vendor: "Anthropic",
        description: "Anthropic flagship terminal coding agent (stream-json, session resume, plan/acceptEdits/bypass modes).",
        binaries: &["claude"],
        default_protocol: "cli",
        supports_acp: false,
        acp_args: &[],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: true,
        install_hint: "npm i -g @anthropic-ai/claude-code",
    },
    CliCatalogEntry {
        kind: "codex",
        name: "OpenAI Codex CLI",
        vendor: "OpenAI",
        description: "OpenAI Codex terminal agent (`codex exec --json`, `exec resume`, sandbox policies).",
        binaries: &["codex"],
        default_protocol: "cli",
        supports_acp: false,
        acp_args: &[],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: true,
        install_hint: "npm i -g @openai/codex",
    },
    CliCatalogEntry {
        kind: "gemini",
        name: "Google Gemini CLI",
        vendor: "Google",
        description: "Google Gemini CLI with stream-json headless mode, approval modes (plan/auto_edit/yolo), and native `--acp`.",
        binaries: &["gemini"],
        default_protocol: "cli",
        supports_acp: true,
        acp_args: &["--acp"],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: true,
        install_hint: "npm i -g @google/gemini-cli",
    },
    CliCatalogEntry {
        kind: "antigravity",
        name: "Google Antigravity CLI",
        vendor: "Google",
        description: "Google Antigravity terminal agent (`agy -p --output-format stream-json`, `--conversation` resume, `--mode plan`, and native `agy acp`).",
        binaries: &["agy"],
        default_protocol: "cli",
        supports_acp: true,
        acp_args: &["acp"],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: true,
        install_hint: "irm https://antigravity.google/cli/install.ps1 | iex",
    },
    CliCatalogEntry {
        kind: "opencode",
        name: "OpenCode",
        vendor: "OpenCode",
        description: "Open-source multi-provider coding CLI (`opencode run --format json` and native `opencode acp`).",
        binaries: &["opencode"],
        default_protocol: "cli",
        supports_acp: true,
        acp_args: &["acp"],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: false,
        install_hint: "npm i -g opencode-ai",
    },
    CliCatalogEntry {
        kind: "kilo",
        name: "Kilo Code CLI",
        vendor: "Kilo",
        description: "Multi-provider open-source coding CLI (`kilo run --format json` and native `kilo acp`).",
        binaries: &["kilo", "kilocode"],
        default_protocol: "cli",
        supports_acp: true,
        acp_args: &["acp"],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: false,
        install_hint: "npm i -g @kilocode/cli",
    },
    CliCatalogEntry {
        kind: "qwen",
        name: "Qwen Code",
        vendor: "Alibaba Qwen",
        description: "Qwen Code terminal agent with stream-json headless mode, plan/auto-edit/yolo approval, and `--acp`.",
        binaries: &["qwen"],
        default_protocol: "cli",
        supports_acp: true,
        acp_args: &["--acp"],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: true,
        install_hint: "npm i -g @qwen-code/qwen-code",
    },
    CliCatalogEntry {
        kind: "cline",
        name: "Cline CLI",
        vendor: "Cline",
        description: "Autonomous Cline terminal agent (`--json`, `--plan`/`-y`, `--id` resume, and `--acp`).",
        binaries: &["cline"],
        default_protocol: "cli",
        supports_acp: true,
        acp_args: &["--acp"],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: true,
        install_hint: "npm i -g cline",
    },
    CliCatalogEntry {
        kind: "copilot",
        name: "GitHub Copilot CLI",
        vendor: "GitHub",
        description: "GitHub Copilot terminal agent (`-p --output-format json`, `--allow-all`, and `--acp`).",
        binaries: &["copilot"],
        default_protocol: "cli",
        supports_acp: true,
        acp_args: &["--acp"],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: false,
        install_hint: "npm i -g @github/copilot",
    },
    CliCatalogEntry {
        kind: "amp",
        name: "Sourcegraph Amp",
        vendor: "Sourcegraph",
        description: "Sourcegraph Amp coding agent (`-x --stream-json`, `threads continue`, deep research mode).",
        binaries: &["amp"],
        default_protocol: "cli",
        supports_acp: false,
        acp_args: &[],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: false,
        install_hint: "npm i -g @sourcegraph/amp",
    },
    CliCatalogEntry {
        kind: "auggie",
        name: "Augment Auggie",
        vendor: "Augment Code",
        description: "Augment Code CLI (`-p --mode json`, session resume, and native `--acp`).",
        binaries: &["auggie"],
        default_protocol: "cli",
        supports_acp: true,
        acp_args: &["--acp"],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: false,
        install_hint: "npm i -g @augmentcode/auggie",
    },
    CliCatalogEntry {
        kind: "droid",
        name: "Factory Droid",
        vendor: "Factory AI",
        description: "Factory autonomous engineering CLI (`droid exec -o stream-json`, `--auto`, `-s` resume, `exec -o acp`).",
        binaries: &["droid"],
        default_protocol: "cli",
        supports_acp: true,
        acp_args: &["exec", "-o", "acp"],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: true,
        install_hint: "npm i -g @factory/cli",
    },
    CliCatalogEntry {
        kind: "pi",
        name: "Pi Coding Agent",
        vendor: "Pi",
        description: "Lightweight multi-provider coding CLI (`pi -p --mode json`, `--no-tools` read-only, `--session`).",
        binaries: &["pi"],
        default_protocol: "cli",
        supports_acp: false,
        acp_args: &[],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: true,
        install_hint: "npm i -g @mariozechner/pi-coding-agent",
    },
    CliCatalogEntry {
        kind: "iflow",
        name: "iFlow CLI",
        vendor: "iFlow",
        description: "iFlow terminal coding agent (`-p`, `--plan`/`-y`, `-r` resume, `--experimental-acp`).",
        binaries: &["iflow"],
        default_protocol: "cli",
        supports_acp: true,
        acp_args: &["--experimental-acp"],
        supports_stream_json: false,
        supports_resume: true,
        supports_read_only: true,
        install_hint: "npm i -g @iflow-ai/iflow-cli",
    },
    CliCatalogEntry {
        kind: "crush",
        name: "Charm Crush",
        vendor: "Charm",
        description: "Charm terminal-first AI coding assistant (`crush run -q`, `-y`/`-yy`, `--session` resume).",
        binaries: &["crush"],
        default_protocol: "cli",
        supports_acp: false,
        acp_args: &[],
        supports_stream_json: false,
        supports_resume: true,
        supports_read_only: false,
        install_hint: "npm i -g @charmland/crush",
    },
    CliCatalogEntry {
        kind: "aider",
        name: "Aider",
        vendor: "Aider",
        description: "Git-native multi-model pair programming CLI (`--message-file`, `--yes-always`, `--dry-run`, per-task history).",
        binaries: &["aider"],
        default_protocol: "cli",
        supports_acp: false,
        acp_args: &[],
        supports_stream_json: false,
        supports_resume: true,
        supports_read_only: true,
        install_hint: "uv tool install aider-chat",
    },
    CliCatalogEntry {
        kind: "vibe",
        name: "Mistral Vibe",
        vendor: "Mistral AI",
        description: "Mistral Vibe coding CLI (`-p --output streaming`, `--prompt-file`, `--auto-approve`, `--resume`, `vibe-acp`).",
        binaries: &["vibe"],
        default_protocol: "cli",
        supports_acp: true,
        acp_args: &[],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: true,
        install_hint: "uv tool install mistral-vibe",
    },
    CliCatalogEntry {
        kind: "kimi",
        name: "Kimi Code CLI",
        vendor: "Moonshot AI",
        description: "Moonshot Kimi coding agent (`--print --output-format stream-json`, `--yolo`, and `--acp`).",
        binaries: &["kimi", "kimi-cli"],
        default_protocol: "cli",
        supports_acp: true,
        acp_args: &["--acp"],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: false,
        install_hint: "uv tool install kimi-cli",
    },
    CliCatalogEntry {
        kind: "goose",
        name: "Block Goose",
        vendor: "Block / AAIF",
        description: "Block Goose autonomous developer agent (`goose run --output-format stream-json`, named session resume, `goose acp`).",
        binaries: &["goose"],
        default_protocol: "cli",
        supports_acp: true,
        acp_args: &["acp"],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: false,
        install_hint: "github.com/aaif-goose/goose/releases",
    },
    CliCatalogEntry {
        kind: "cursor",
        name: "Cursor Agent CLI",
        vendor: "Cursor",
        description: "Cursor terminal agent (`cursor-agent -p --output-format stream-json`, `--force`, `--resume`).",
        binaries: &["cursor-agent", "agent"],
        default_protocol: "cli",
        supports_acp: false,
        acp_args: &[],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: false,
        install_hint: "cursor.com/cli",
    },
    CliCatalogEntry {
        kind: "kiro",
        name: "Kiro CLI",
        vendor: "AWS Kiro",
        description: "Kiro spec-driven terminal coding agent (`kiro-cli chat --no-interactive --trust-all-tools`).",
        binaries: &["kiro-cli", "kiro"],
        default_protocol: "cli",
        supports_acp: false,
        acp_args: &[],
        supports_stream_json: false,
        supports_resume: true,
        supports_read_only: false,
        install_hint: "kiro.dev",
    },
    CliCatalogEntry {
        kind: "roocode",
        name: "Roo Code CLI",
        vendor: "Roo Code",
        description: "Roo Code autonomous terminal coding runner (`roo -p --output-format json`).",
        binaries: &["roo", "roo-code"],
        default_protocol: "cli",
        supports_acp: false,
        acp_args: &[],
        supports_stream_json: true,
        supports_resume: true,
        supports_read_only: false,
        install_hint: "npm i -g @quantum-ai/roo-code-cli",
    },
    CliCatalogEntry {
        kind: "openhands",
        name: "OpenHands CLI",
        vendor: "All Hands AI",
        description: "OpenHands software engineering agent CLI (`openhands --headless -t`).",
        binaries: &["openhands"],
        default_protocol: "cli",
        supports_acp: false,
        acp_args: &[],
        supports_stream_json: false,
        supports_resume: false,
        supports_read_only: false,
        install_hint: "uv tool install openhands-ai",
    },
    CliCatalogEntry {
        kind: "custom",
        name: "Custom CLI / ACP Worker",
        vendor: "Custom",
        description: "Connect any custom ACP JSON-RPC 2.0 stdio agent (default) or custom headless CLI command.",
        binaries: &[],
        default_protocol: "acp",
        supports_acp: true,
        acp_args: &[],
        supports_stream_json: false,
        supports_resume: false,
        supports_read_only: false,
        install_hint: "Specify command + args manually",
    },
];

/// Normalize user/agent-provided CLI aliases to a canonical catalog `kind`.
pub fn normalize_kind(raw: &str) -> Option<&'static str> {
    let key = raw.trim().to_ascii_lowercase();
    let canonical = match key.as_str() {
        "claude" | "claude-code" | "claudecode" | "anthropic" => "claude",
        "codex" | "codex-cli" | "openai-codex" => "codex",
        "gemini" | "gemini-cli" | "google-gemini" => "gemini",
        "antigravity" | "antigravity-cli" | "google-antigravity" | "agy" | "agy-cli" => {
            "antigravity"
        }
        "opencode" | "opencode-ai" | "open-code" => "opencode",
        "kilo" | "kilocode" | "kilo-code" => "kilo",
        "qwen" | "qwen-code" | "qwencode" => "qwen",
        "cline" | "cline-cli" => "cline",
        "copilot" | "github-copilot" | "copilot-cli" => "copilot",
        "amp" | "sourcegraph-amp" => "amp",
        "auggie" | "augment" | "augment-code" => "auggie",
        "droid" | "factory" | "factory-droid" => "droid",
        "pi" | "pi-coding-agent" | "pi-cli" => "pi",
        "iflow" | "iflow-cli" => "iflow",
        "crush" | "charm-crush" => "crush",
        "aider" | "aider-chat" => "aider",
        "vibe" | "mistral-vibe" | "mistral" => "vibe",
        "kimi" | "kimi-cli" | "kimi-code" | "moonshot" => "kimi",
        "goose" | "block-goose" | "goose-cli" => "goose",
        "cursor" | "cursor-agent" | "cursor-cli" => "cursor",
        "kiro" | "kiro-cli" => "kiro",
        "roocode" | "roo" | "roo-code" => "roocode",
        "openhands" | "open-hands" | "openhands-ai" => "openhands",
        "custom" | "custom-acp" | "custom_acp" | "acp" => "custom",
        _ => {
            return DESKTOP_APPS
                .iter()
                .find_map(|&(id, _, _)| (id == key).then_some(id));
        }
    };
    Some(canonical)
}

pub fn catalog_entry(kind: &str) -> Option<&'static CliCatalogEntry> {
    let norm = normalize_kind(kind)?;
    CLI_CATALOG.iter().find(|e| e.kind == norm)
}

pub fn normalize_protocol(raw: Option<&str>) -> Result<&'static str> {
    match raw.map(str::trim).unwrap_or("auto").to_ascii_lowercase().as_str() {
        "" | "auto" => Ok("auto"),
        "cli" | "headless" | "stream-json" => Ok("cli"),
        "acp" | "jsonrpc" => Ok("acp"),
        "desktop" => Ok("desktop"),
        _ => Err(Fault::invalid(
            "protocol must be auto, cli, acp, or desktop",
        )),
    }
}

pub fn effective_protocol(kind: &str, protocol: &str) -> EffectiveProtocol {
    // Fail closed on a malformed/stale binding: a window id is never a program.
    if desktop::is_kind(kind) || protocol.trim().eq_ignore_ascii_case("desktop") {
        return EffectiveProtocol::Desktop;
    }
    match protocol.trim().to_ascii_lowercase().as_str() {
        "acp" => EffectiveProtocol::Acp,
        "cli" => EffectiveProtocol::Cli,
        _ => match catalog_entry(kind).map(|e| e.default_protocol) {
            Some("acp") => EffectiveProtocol::Acp,
            _ => EffectiveProtocol::Cli,
        },
    }
}

pub(super) fn supports_read_only(kind: &str, protocol: &str) -> bool {
    effective_protocol(kind, protocol) == EffectiveProtocol::Cli
        && catalog_entry(kind).is_some_and(|entry| entry.supports_read_only)
}

// Keep this list limited to invocation branches that actually pass the model.
pub(super) fn supports_cli_model(kind: &str) -> bool {
    matches!(
        kind,
        "claude" | "codex" | "gemini" | "antigravity" | "opencode" | "kilo"
            | "qwen" | "cline" | "copilot" | "auggie" | "droid" | "pi" | "iflow"
            | "crush" | "aider" | "vibe" | "kimi" | "goose" | "cursor" | "roocode"
            | "openhands"
    )
}

pub(super) fn check_cli_model(kind: &str, model: Option<&str>) -> Result<()> {
    if model.is_some_and(|m| !m.trim().is_empty()) && !supports_cli_model(kind) {
        return Err(Fault::invalid(format!(
            "{kind} 适配器不支持指定模型，请清除模型设置并使用 CLI 默认值。"
        )));
    }
    Ok(())
}

fn read_only_args_conflict(kind: &str, args: &[String]) -> bool {
    args.iter().enumerate().any(|(index, arg)| {
        let (flag, value) = match arg.split_once('=') {
            Some((flag, value)) => (flag, Some(value)),
            None => (arg.as_str(), args.get(index + 1).map(String::as_str)),
        };
        match (kind, flag) {
            (_, "--dangerously-skip-permissions" | "--dangerously-bypass-approvals-and-sandbox"
                | "--yolo" | "-y" | "--skip-permissions-unsafe" | "--auto-approve"
                | "--autoEdit" | "--no-dry-run" | "--full-auto") => true,
            ("claude", "--permission-mode") | ("antigravity", "--mode")
            | ("gemini" | "qwen", "--approval-mode") => value != Some("plan"),
            ("codex", "--sandbox" | "-s") => value != Some("read-only"),
            ("codex", short) if short.starts_with("-s") => short != "-sread-only",
            ("pi", "--tools") => value != Some("read"),
            ("vibe", "--approval-policy") => value != Some("ask"),
            ("droid", "--auto") => value != Some("low"),
            _ => false,
        }
    })
}

/// Ordered directories searched when discovering installed coding CLIs on this machine.
pub fn cli_search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(custom) = std::env::var_os("SUBWAKE_CLI_DIR") {
        let p = PathBuf::from(custom);
        dirs.push(p.join("bin"));
        dirs.push(p);
    }
    #[cfg(windows)]
    {
        for candidate in [
            r"F:\ai-clis\bin",
            r"F:\ai-clis\npm\node_modules\.bin",
            r"C:\ai-clis\bin",
        ] {
            let p = PathBuf::from(candidate);
            if p.is_dir() {
                dirs.push(p);
            }
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            if !dir.as_os_str().is_empty() && !dirs.iter().any(|d| d == &dir) {
                dirs.push(dir);
            }
        }
    }
    #[cfg(windows)]
    {
        if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA") {
            for rel in ["agy\\bin", "Programs\\antigravity\\bin"] {
                let p = PathBuf::from(&local_appdata).join(rel);
                if p.is_dir() && !dirs.iter().any(|d| d == &p) {
                    dirs.push(p);
                }
            }
        }
        if let Some(appdata) = std::env::var_os("APPDATA") {
            let p = PathBuf::from(appdata).join("npm");
            if p.is_dir() && !dirs.iter().any(|d| d == &p) {
                dirs.push(p);
            }
        }
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            for rel in [
                ".antigravity\\bin",
                ".local\\bin",
                ".cargo\\bin",
                "scoop\\shims",
            ] {
                let p = PathBuf::from(&profile).join(rel);
                if p.is_dir() && !dirs.iter().any(|d| d == &p) {
                    dirs.push(p);
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            for rel in [".local/bin", ".antigravity/bin"] {
                let p = PathBuf::from(&home).join(rel);
                if p.is_dir() && !dirs.iter().any(|d| d == &p) {
                    dirs.push(p);
                }
            }
        }
    }
    dirs
}

pub fn find_binary(bin: &str) -> Option<String> {
    let trimmed = bin.trim();
    if trimmed.is_empty() {
        return None;
    }
    let direct = Path::new(trimmed);
    if direct.is_absolute() && direct.is_file() {
        return Some(direct.to_string_lossy().into_owned());
    }
    let exts: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".bat", ""]
    } else {
        &[""]
    };
    for dir in cli_search_dirs() {
        for ext in exts {
            let candidate = dir.join(format!("{trimmed}{ext}"));
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    None
}

pub fn detect_entry_command(entry: &CliCatalogEntry) -> Option<String> {
    entry.binaries.iter().find_map(|bin| find_binary(bin))
}

/// Build an isolated, Windows-friendly subprocess `Command` for running an external coding CLI.
/// Preserves proxy/runtime/CLI-auth environment variables plus worker-specific overrides, while
/// ensuring UTF-8 encoding and clean non-colored output.
pub fn build_cli_command(program: &str, extra_env: &BTreeMap<String, String>) -> Command {
    let resolved = find_binary(program).unwrap_or_else(|| program.to_owned());
    let mut cmd = Command::new(&resolved);
    cmd.env_clear().kill_on_drop(true);

    // Build enriched PATH so F:\ai-clis\bin & Node 22 (if installed) are always reachable
    let mut path_entries: Vec<PathBuf> = Vec::new();
    #[cfg(windows)]
    {
        for p in [
            r"F:\ai-clis\bin",
            r"F:\ai-clis\npm\node_modules\.bin",
            r"C:\Users\Administrator\AppData\Roaming\nvm\v22.6.0",
        ] {
            let pb = PathBuf::from(p);
            if pb.is_dir() {
                path_entries.push(pb);
            }
        }
        if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA") {
            for rel in ["agy\\bin", "Programs\\antigravity\\bin"] {
                let pb = PathBuf::from(&local_appdata).join(rel);
                if pb.is_dir() && !path_entries.iter().any(|d| d == &pb) {
                    path_entries.push(pb);
                }
            }
        }
    }
    if let Some(existing) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&existing) {
            if !dir.as_os_str().is_empty() && !path_entries.iter().any(|d| d == &dir) {
                path_entries.push(dir);
            }
        }
    }
    if let Ok(joined) = std::env::join_paths(&path_entries) {
        cmd.env("PATH", joined);
    }

    // Standard OS, runtime, proxy, and external-CLI auth variables (when set in host env)
    for key in [
        "PATHEXT",
        "SystemRoot",
        "WINDIR",
        "SystemDrive",
        "ComSpec",
        "OS",
        "COMPUTERNAME",
        "USERNAME",
        "USERDOMAIN",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramData",
        "TEMP",
        "TMP",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "HOME",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "CARGO_HOME",
        "RUSTUP_HOME",
        "JAVA_HOME",
        "VIRTUAL_ENV",
        "DOTNET_ROOT",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
        // Provider/CLI credentials configured by the user for external coding CLIs
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_BASE_URL",
        "OPENAI_API_KEY",
        "OPENAI_BASE_URL",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "GOOGLE_CLOUD_PROJECT",
        "GOOGLE_CLOUD_LOCATION",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "ANTIGRAVITY_API_KEY",
        "AGY_ACCOUNT",
        "VERTEX_PROJECT",
        "VERTEX_LOCATION",
        "DASHSCOPE_API_KEY",
        "OPENROUTER_API_KEY",
        "MISTRAL_API_KEY",
        "MOONSHOT_API_KEY",
        "KIMI_API_KEY",
        "DEEPSEEK_API_KEY",
        "AMP_API_KEY",
        "AUGMENT_API_TOKEN",
        "FACTORY_API_KEY",
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "COPILOT_GITHUB_TOKEN",
        "GOOSE_PROVIDER",
        "GOOSE_MODEL",
        "CURSOR_API_KEY",
        "IFLOW_API_KEY",
    ] {
        if let Some(val) = std::env::var_os(key) {
            cmd.env(key, val);
        }
    }

    // Force UTF-8 and clean non-ANSI output across Python/Node/Rust CLIs on Windows
    cmd.env("PYTHONUTF8", "1");
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("NO_COLOR", "1");
    cmd.env("FORCE_COLOR", "0");
    cmd.env("TERM", "dumb");
    cmd.env("NODE_NO_WARNINGS", "1");

    // Per-worker explicit environment overrides
    for (k, v) in extra_env {
        let key = k.trim();
        if !key.is_empty() && !key.contains('\0') && !v.contains('\0') {
            cmd.env(key, v);
        }
    }

    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd
}

/// RAII temp file deleted automatically when the CLI turn exits.
pub struct TempFileGuard {
    pub path: PathBuf,
}

impl TempFileGuard {
    pub fn write_utf8(prefix: &str, ext: &str, content: &str) -> Result<Self> {
        let name = format!("subwake-{prefix}-{}.{ext}", crate::types::id());
        let path = std::env::temp_dir().join(name);
        std::fs::write(&path, content.as_bytes())
            .map_err(|e| Fault::internal(format!("failed to create CLI prompt file: {e}")))?;
        Ok(Self { path })
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

pub struct CliInvocation {
    pub program: String,
    pub args: Vec<String>,
    pub stdin_prompt: Option<String>,
    pub output_mode: CliOutputMode,
    pub fallback_session_id: String,
    pub _temp_files: Vec<TempFileGuard>,
}

pub struct CliRunParams<'a> {
    pub kind: &'a str,
    pub command: &'a str,
    pub user_args: &'a [String],
    pub model: Option<&'a str>,
    pub cwd: &'a Path,
    pub task_id: &'a str,
    pub prompt: &'a str,
    pub existing_session_id: Option<&'a str>,
    pub read_only: bool,
    pub full_access: bool,
}

/// Resolve ACP startup arguments when running a worker in ACP JSON-RPC 2.0 mode.
pub fn resolve_acp_command_and_args(
    kind: &str,
    command: &str,
    user_args: &[String],
) -> (String, Vec<String>) {
    // Mistral Vibe ships a dedicated `vibe-acp` executable alongside `vibe`
    if kind == "vibe"
        && user_args.is_empty()
        && let Some(vibe_acp) = find_binary("vibe-acp")
    {
        return (vibe_acp, Vec::new());
    }
    let mut args = Vec::new();
    if let Some(entry) = catalog_entry(kind) {
        if !entry.acp_args.is_empty() {
            let already_has_acp = user_args
                .iter()
                .any(|a| a == "acp" || a == "--acp" || a == "--experimental-acp");
            if !already_has_acp {
                args.extend(entry.acp_args.iter().map(|s| (*s).to_owned()));
            }
        }
    }
    args.extend(user_args.iter().cloned());
    (command.to_owned(), args)
}

// Codex accepts profiles on "exec", but not on its "resume" subcommand.
// Keep all other flags and anything after the option terminator in place.
fn codex_resume_args(exec: &mut Vec<String>, extra: &[String]) -> Result<Vec<String>> {
    let mut rest = Vec::new();
    let mut it = extra.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--" => {
                rest.push(arg.clone());
                rest.extend(it.cloned());
                break;
            }
            "-p" | "--profile" => {
                let value = it.next().filter(|s| !s.trim().is_empty() && !s.starts_with('-'))
                    .ok_or_else(|| Fault::invalid("Codex --profile requires a profile name"))?;
                exec.extend([arg.clone(), value.clone()]);
            }
            flag if flag.starts_with("--profile=") || flag.starts_with("-p") => {
                exec.push(arg.clone());
            }
            _ => rest.push(arg.clone()),
        }
    }
    Ok(rest)
}

/// Build the exact, verified headless command invocation for any supported CLI.
pub fn build_cli_invocation(p: CliRunParams<'_>) -> Result<CliInvocation> {
    if desktop::is_kind(p.kind) {
        return Err(Fault::invalid(
            "desktop workers cannot be run as CLI programs",
        ));
    }
    let mut args: Vec<String> = Vec::new();
    let mut stdin_prompt: Option<String> = None;
    let mut temp_files: Vec<TempFileGuard> = Vec::new();
    let mut output_mode = CliOutputMode::StreamJson;
    let fallback_session_id = p
        .existing_session_id
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{}-{}", p.kind, p.task_id));

    let model = p.model.map(str::trim).filter(|m| !m.is_empty());
    check_cli_model(p.kind, model)?;
    if p.read_only && read_only_args_conflict(p.kind, p.user_args) {
        return Err(Fault::invalid("CLI 附加参数与只读模式冲突，请检查权限参数。"));
    }
    let has_flag = |needle: &str| p.user_args.iter().any(|a| a == needle);

    match p.kind {
        "claude" => {
            args.push("-p".into());
            args.push("--output-format".into());
            args.push("stream-json".into());
            args.push("--verbose".into());
            if let Some(m) = model {
                args.push("--model".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("--resume".into());
                args.push(sid.into());
            }
            if !has_flag("--permission-mode") && !has_flag("--dangerously-skip-permissions") {
                if p.read_only {
                    args.push("--permission-mode".into());
                    args.push("plan".into());
                } else if p.full_access {
                    args.push("--dangerously-skip-permissions".into());
                } else {
                    args.push("--permission-mode".into());
                    args.push("acceptEdits".into());
                }
            }
            args.extend(p.user_args.iter().cloned());
            stdin_prompt = Some(p.prompt.to_owned());
        }
        "codex" => {
            args.push("exec".into());
            if p.read_only {
                // --sandbox belongs to exec, including when followed by resume.
                args.extend(["-s".into(), "read-only".into()]);
            }
            let extra = if let Some(sid) = p.existing_session_id {
                let rest = codex_resume_args(&mut args, p.user_args)?;
                args.push("resume".into());
                args.push(sid.into());
                rest
            } else {
                p.user_args.to_vec()
            };
            args.push("--json".into());
            args.push("--skip-git-repo-check".into());
            if let Some(m) = model {
                args.push("-m".into());
                args.push(m.into());
            }
            if !p.read_only && p.existing_session_id.is_none()
                && !has_flag("--sandbox")
                && !has_flag("-s")
                && !has_flag("--dangerously-bypass-approvals-and-sandbox")
            {
                if p.full_access {
                    args.push("--dangerously-bypass-approvals-and-sandbox".into());
                } else {
                    args.push("-s".into());
                    args.push("workspace-write".into());
                }
            }
            args.extend(extra);
            args.push("-".into()); // read prompt cleanly from stdin
            stdin_prompt = Some(p.prompt.to_owned());
        }
        "gemini" => {
            args.push("-p".into());
            args.push(String::new()); // prompt piped on stdin (appended to -p)
            args.push("--output-format".into());
            args.push("stream-json".into());
            if let Some(m) = model {
                args.push("-m".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("--resume".into());
                args.push(sid.into());
            }
            if !has_flag("--approval-mode") && !has_flag("--yolo") && !has_flag("-y") {
                args.push("--approval-mode".into());
                if p.read_only {
                    args.push("plan".into());
                } else if p.full_access {
                    args.push("yolo".into());
                } else {
                    args.push("auto_edit".into());
                }
            }
            args.extend(p.user_args.iter().cloned());
            stdin_prompt = Some(p.prompt.to_owned());
        }
        "antigravity" => {
            args.push("-p".into());
            args.push(safe_arg_prompt(p.prompt, &mut temp_files)?);
            args.push("--output-format".into());
            args.push("stream-json".into());
            if let Some(m) = model {
                args.push("--model".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("--conversation".into());
                args.push(sid.into());
            }
            if !has_flag("--mode") && !has_flag("--dangerously-skip-permissions") {
                if p.read_only {
                    args.push("--mode".into());
                    args.push("plan".into());
                } else if p.full_access {
                    args.push("--dangerously-skip-permissions".into());
                } else {
                    args.push("--mode".into());
                    args.push("accept-edits".into());
                }
            }
            args.extend(p.user_args.iter().cloned());
        }
        "opencode" | "kilo" => {
            args.push("run".into());
            args.push("--format".into());
            args.push("json".into());
            if let Some(m) = model {
                args.push("-m".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("-s".into());
                args.push(sid.into());
            }
            if p.full_access && !p.read_only && !has_flag("--auto") {
                args.push("--auto".into());
            }
            args.extend(p.user_args.iter().cloned());
            args.push(safe_arg_prompt(p.prompt, &mut temp_files)?);
        }
        "qwen" => {
            args.push("-p".into());
            args.push(String::new());
            args.push("--output-format".into());
            args.push("stream-json".into());
            if let Some(m) = model {
                args.push("-m".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("--resume".into());
                args.push(sid.into());
            }
            if !has_flag("--approval-mode") && !has_flag("--yolo") && !has_flag("-y") {
                args.push("--approval-mode".into());
                if p.read_only {
                    args.push("plan".into());
                } else if p.full_access {
                    args.push("yolo".into());
                } else {
                    args.push("auto-edit".into());
                }
            }
            args.extend(p.user_args.iter().cloned());
            stdin_prompt = Some(p.prompt.to_owned());
        }
        "cline" => {
            args.push("--json".into());
            args.push("-c".into());
            args.push(p.cwd.to_string_lossy().into_owned());
            if let Some(m) = model {
                args.push("-m".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("--id".into());
                args.push(sid.into());
            }
            if p.read_only {
                args.push("--plan".into());
            } else if p.full_access && !has_flag("-y") && !has_flag("--yolo") {
                args.push("-y".into());
            }
            args.extend(p.user_args.iter().cloned());
            args.push(safe_arg_prompt(p.prompt, &mut temp_files)?);
        }
        "copilot" => {
            args.push("-p".into());
            args.push(safe_arg_prompt(p.prompt, &mut temp_files)?);
            args.push("--output-format".into());
            args.push("json".into());
            if let Some(m) = model {
                args.push("--model".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("--resume".into());
                args.push(sid.into());
            }
            if !p.read_only && !has_flag("--allow-all") && !has_flag("--allow-all-tools") {
                if p.full_access {
                    args.push("--allow-all".into());
                } else {
                    args.push("--allow-all-tools".into());
                }
            }
            args.extend(p.user_args.iter().cloned());
        }
        "amp" => {
            if let Some(sid) = p.existing_session_id {
                args.push("threads".into());
                args.push("continue".into());
                args.push(sid.into());
            }
            args.push("-x".into());
            args.push("--stream-json".into());
            if p.full_access && !p.read_only && !has_flag("--dangerously-allow-all") {
                args.push("--dangerously-allow-all".into());
            }
            args.extend(p.user_args.iter().cloned());
            stdin_prompt = Some(p.prompt.to_owned());
        }
        "auggie" => {
            args.push("-p".into());
            args.push("--mode".into());
            args.push("json".into());
            if let Some(m) = model {
                args.push("--model".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("--session".into());
                args.push(sid.into());
            }
            args.extend(p.user_args.iter().cloned());
            args.push(safe_arg_prompt(p.prompt, &mut temp_files)?);
        }
        "droid" => {
            args.push("exec".into());
            args.push("-o".into());
            args.push("stream-json".into());
            args.push("--cwd".into());
            args.push(p.cwd.to_string_lossy().into_owned());
            if let Some(m) = model {
                args.push("-m".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("-s".into());
                args.push(sid.into());
            }
            if !has_flag("--auto") && !has_flag("--skip-permissions-unsafe") {
                if p.read_only {
                    args.push("--auto".into());
                    args.push("low".into());
                } else if p.full_access {
                    args.push("--skip-permissions-unsafe".into());
                } else {
                    args.push("--auto".into());
                    args.push("high".into());
                }
            }
            let prompt_file = TempFileGuard::write_utf8("droid-prompt", "txt", p.prompt)?;
            args.push("-f".into());
            args.push(prompt_file.path.to_string_lossy().into_owned());
            temp_files.push(prompt_file);
            args.extend(p.user_args.iter().cloned());
        }
        "pi" => {
            args.push("-p".into());
            args.push("--mode".into());
            args.push("json".into());
            if let Some(m) = model {
                args.push("--model".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("--session".into());
                args.push(sid.into());
            }
            if p.read_only && !has_flag("--no-tools") && !has_flag("--tools") {
                args.push("--tools".into());
                args.push("read".into());
            }
            args.extend(p.user_args.iter().cloned());
            args.push(safe_arg_prompt(p.prompt, &mut temp_files)?);
        }
        "iflow" => {
            output_mode = CliOutputMode::PlainText;
            args.push("-p".into());
            args.push(String::new());
            if let Some(m) = model {
                args.push("-m".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("-r".into());
                args.push(sid.into());
            }
            if p.read_only {
                args.push("--plan".into());
            } else if p.full_access && !has_flag("-y") && !has_flag("--yolo") {
                args.push("-y".into());
            } else if !has_flag("--autoEdit") {
                args.push("--autoEdit".into());
            }
            args.extend(p.user_args.iter().cloned());
            stdin_prompt = Some(p.prompt.to_owned());
        }
        "crush" => {
            output_mode = CliOutputMode::PlainText;
            args.push("run".into());
            args.push("-q".into());
            args.push("-c".into());
            args.push(p.cwd.to_string_lossy().into_owned());
            if let Some(m) = model {
                args.push("-m".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("-s".into());
                args.push(sid.into());
            }
            if !p.read_only && !has_flag("-y") && !has_flag("-yy") && !has_flag("--yolo") {
                args.push(if p.full_access { "-yy" } else { "-y" }.into());
            }
            args.extend(p.user_args.iter().cloned());
            stdin_prompt = Some(p.prompt.to_owned());
        }
        "aider" => {
            output_mode = CliOutputMode::PlainText;
            args.push("--yes-always".into());
            args.push("--no-pretty".into());
            args.push("--no-stream".into());
            args.push("--no-auto-commits".into());
            args.push("--no-check-update".into());
            if let Some(m) = model {
                args.push("--model".into());
                args.push(m.into());
            }
            if p.read_only {
                args.push("--dry-run".into());
            }
            let hist_file = std::env::temp_dir()
                .join(format!("subwake-aider-hist-{}.md", sanitize_id(p.task_id)));
            args.push("--chat-history-file".into());
            args.push(hist_file.to_string_lossy().into_owned());
            if p.existing_session_id.is_some() {
                args.push("--restore-chat-history".into());
            }
            let prompt_file = TempFileGuard::write_utf8("aider-msg", "txt", p.prompt)?;
            args.push("--message-file".into());
            args.push(prompt_file.path.to_string_lossy().into_owned());
            temp_files.push(prompt_file);
            args.extend(p.user_args.iter().cloned());
        }
        "vibe" => {
            args.push("--output".into());
            args.push("streaming".into());
            args.push("--trust".into());
            args.push("--workdir".into());
            args.push(p.cwd.to_string_lossy().into_owned());
            if let Some(m) = model {
                args.push("--model".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("--resume".into());
                args.push(sid.into());
            }
            if !has_flag("--approval-policy") && !has_flag("--auto-approve") {
                if p.read_only {
                    args.push("--approval-policy".into());
                    args.push("ask".into());
                } else if p.full_access {
                    args.push("--auto-approve".into());
                } else {
                    args.push("--smart-approve".into());
                }
            }
            let prompt_file = TempFileGuard::write_utf8("vibe-prompt", "txt", p.prompt)?;
            args.push("--prompt-file".into());
            args.push(prompt_file.path.to_string_lossy().into_owned());
            temp_files.push(prompt_file);
            args.extend(p.user_args.iter().cloned());
        }
        "kimi" => {
            args.push("--print".into());
            args.push("--output-format".into());
            args.push("stream-json".into());
            if let Some(m) = model {
                args.push("-m".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("--session".into());
                args.push(sid.into());
            }
            if p.full_access && !p.read_only && !has_flag("--yolo") {
                args.push("--yolo".into());
            }
            args.extend(p.user_args.iter().cloned());
            stdin_prompt = Some(p.prompt.to_owned());
        }
        "goose" => {
            args.push("run".into());
            args.push("--output-format".into());
            args.push("stream-json".into());
            args.push("-q".into());
            if let Some(m) = model {
                args.push("--model".into());
                args.push(m.into());
            }
            let session_name = p
                .existing_session_id
                .map(str::to_owned)
                .unwrap_or_else(|| format!("subwake-{}", sanitize_id(p.task_id)));
            args.push("--name".into());
            args.push(session_name);
            if p.existing_session_id.is_some() {
                args.push("--resume".into());
            }
            let prompt_file = TempFileGuard::write_utf8("goose-inst", "md", p.prompt)?;
            args.push("--instructions".into());
            args.push(prompt_file.path.to_string_lossy().into_owned());
            temp_files.push(prompt_file);
            args.extend(p.user_args.iter().cloned());
        }
        "cursor" => {
            args.push("-p".into());
            args.push("--output-format".into());
            args.push("stream-json".into());
            if let Some(m) = model {
                args.push("--model".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("--resume".into());
                args.push(sid.into());
            }
            if p.full_access && !p.read_only && !has_flag("--force") {
                args.push("--force".into());
            }
            args.extend(p.user_args.iter().cloned());
            args.push(safe_arg_prompt(p.prompt, &mut temp_files)?);
        }
        "kiro" => {
            output_mode = CliOutputMode::PlainText;
            args.push("chat".into());
            args.push("--no-interactive".into());
            if p.full_access && !p.read_only && !has_flag("--trust-all-tools") {
                args.push("--trust-all-tools".into());
            }
            if p.existing_session_id.is_some() {
                args.push("--resume".into());
            }
            args.extend(p.user_args.iter().cloned());
            args.push(safe_arg_prompt(p.prompt, &mut temp_files)?);
        }
        "roocode" => {
            args.push("-p".into());
            args.push("--output-format".into());
            args.push("json".into());
            if let Some(m) = model {
                args.push("-m".into());
                args.push(m.into());
            }
            if let Some(sid) = p.existing_session_id {
                args.push("--session".into());
                args.push(sid.into());
            }
            args.extend(p.user_args.iter().cloned());
            args.push(safe_arg_prompt(p.prompt, &mut temp_files)?);
        }
        "openhands" => {
            output_mode = CliOutputMode::PlainText;
            args.push("--headless".into());
            if let Some(m) = model {
                args.push("--model".into());
                args.push(m.into());
            }
            args.push("-t".into());
            args.push(safe_arg_prompt(p.prompt, &mut temp_files)?);
            args.extend(p.user_args.iter().cloned());
        }
        _ => {
            // Generic custom headless CLI (`protocol = "cli"`):
            // Supports `{prompt}` placeholder in args, or pipes prompt cleanly via stdin.
            output_mode = CliOutputMode::PlainText;
            let mut substituted = false;
            for arg in p.user_args {
                if arg.contains("{prompt}") {
                    args.push(arg.replace("{prompt}", p.prompt));
                    substituted = true;
                } else {
                    args.push(arg.clone());
                }
            }
            if !substituted {
                stdin_prompt = Some(p.prompt.to_owned());
            }
        }
    }

    Ok(CliInvocation {
        program: p.command.to_owned(),
        args,
        stdin_prompt,
        output_mode,
        fallback_session_id,
        _temp_files: temp_files,
    })
}

/// Safely pass prompts to CLIs expecting a positional argument. On Windows `.cmd`
/// wrappers, very long or multi-line prompts (> 3500 bytes) are offloaded to a UTF-8
/// temp file with a concise pointer instruction so `cmd.exe` never truncates or corrupts them.
fn safe_arg_prompt(prompt: &str, temp_files: &mut Vec<TempFileGuard>) -> Result<String> {
    #[cfg(windows)]
    {
        if prompt.len() > 3500 || prompt.contains('\n') {
            let file = TempFileGuard::write_utf8("cli-task", "md", prompt)?;
            let pointer = format!(
                "Read and execute the full task instructions stored in UTF-8 file: {}",
                file.path.display()
            );
            temp_files.push(file);
            return Ok(pointer);
        }
    }
    let _ = temp_files;
    Ok(prompt.to_owned())
}

fn sanitize_id(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(48)
        .collect();
    if cleaned.is_empty() {
        "session".into()
    } else {
        cleaned
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct CliProbeResult {
    pub ok: bool,
    pub resolved_command: Option<String>,
    pub version: Option<String>,
    pub effective_protocol: String,
    pub error: Option<String>,
}

/// Returns true for CLIs whose resumable session/conversation IDs are minted by the CLI itself
/// (not chosen by Subwake), meaning a synthetic `"{kind}-{task_id}"` fallback must NEVER be passed
/// to `--resume` / `--conversation`.
pub fn uses_server_session_id(kind: &str) -> bool {
    !matches!(kind, "aider" | "goose" | "kiro")
}

pub fn is_synthetic_session_id(kind: &str, task_id: &str, session_id: &str) -> bool {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return true;
    }
    if !uses_server_session_id(kind) {
        return false;
    }
    trimmed == format!("{kind}-{task_id}")
}

/// Resolve `(idle_timeout, max_total_timeout)` with optional per-worker environment overrides
/// (`SUBWAKE_CLI_IDLE_TIMEOUT_SECS` and `SUBWAKE_CLI_MAX_TIMEOUT_SECS`).
pub fn resolve_cli_timeouts(
    extra_env: &BTreeMap<String, String>,
    default_idle: Duration,
    default_max: Duration,
) -> (Duration, Duration) {
    let parse_secs = |key: &str| -> Option<Duration> {
        extra_env
            .get(key)
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&s| s >= 10)
            .map(|s| Duration::from_secs(s.clamp(10, 14_400)))
    };
    let idle = parse_secs("SUBWAKE_CLI_IDLE_TIMEOUT_SECS").unwrap_or(default_idle);
    let max_total = parse_secs("SUBWAKE_CLI_MAX_TIMEOUT_SECS")
        .unwrap_or(default_max)
        .max(idle);
    (idle, max_total)
}

/// Non-intrusive health probe: verifies binary resolution and runs `<cmd> --version`
/// with a Windows-friendly 15-second timeout.
pub async fn probe_cli_worker(
    kind: &str,
    command: &str,
    protocol: &str,
    extra_env: &BTreeMap<String, String>,
) -> CliProbeResult {
    let eff = match effective_protocol(kind, protocol) {
        EffectiveProtocol::Acp => "acp",
        EffectiveProtocol::Cli => "cli",
        EffectiveProtocol::Desktop => return desktop::probe(kind, command).await,
    };
    let resolved = find_binary(command);
    let Some(path) = resolved else {
        return CliProbeResult {
            ok: false,
            resolved_command: None,
            version: None,
            effective_protocol: eff.into(),
            error: Some(format!("Command not found on PATH or F:\\ai-clis\\bin: {command}")),
        };
    };

    let mut cmd = build_cli_command(&path, extra_env);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let spawned = match crate::process::spawn(&mut cmd) {
        Ok(pair) => pair,
        Err(err) => {
            return CliProbeResult {
                ok: false,
                resolved_command: Some(path),
                version: None,
                effective_protocol: eff.into(),
                error: Some(err.to_string()),
            };
        }
    };

    match crate::process::collect_output(spawned, Duration::from_secs(15), 16 * 1024).await {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            let combined = format!("{stdout}\n{stderr}");
            let ver = combined
                .lines()
                .map(|l| super::stream_parser::strip_ansi(l).trim().to_owned())
                .find(|l| {
                    !l.is_empty()
                        && !l.contains("DeprecationWarning")
                        && !l.starts_with("(Use `node --trace")
                });
            // Some CLIs print a valid version on stderr. A failing wrapper can
            // also print a diagnostic there, which is not a successful probe.
            let ok = out.status.success();
            CliProbeResult {
                ok,
                resolved_command: Some(path),
                version: if ok { ver } else { None },
                effective_protocol: eff.into(),
                error: if ok {
                    None
                } else {
                    Some(format!("Exited with status {}", out.status))
                },
            }
        }
        Err(err) => CliProbeResult {
            ok: false,
            resolved_command: Some(path),
            version: None,
            effective_protocol: eff.into(),
            error: Some(format!("Version probe failed or timed out: {err}")),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn probe_requires_zero_exit_even_with_nonempty_stderr() {
        let dir = tempfile::tempdir().unwrap();
        let probe = dir.path().join(if cfg!(windows) {
            "check.cmd"
        } else {
            "check.sh"
        });
        for code in [7, 0] {
            #[cfg(windows)]
            std::fs::write(
                &probe,
                format!("@echo off\r\n@echo sample 2.0.1 1>&2\r\n@exit /b {code}\r\n"),
            )
            .unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::write(
                    &probe,
                    format!("#!/bin/sh\necho 'sample 2.0.1' >&2\nexit {code}\n"),
                )
                .unwrap();
                std::fs::set_permissions(&probe, std::fs::Permissions::from_mode(0o700)).unwrap();
            }
            let result =
                probe_cli_worker("custom", probe.to_str().unwrap(), "cli", &BTreeMap::new()).await;
            assert_eq!(result.ok, code == 0);
            assert_eq!(
                result.version.as_deref(),
                (code == 0).then_some("sample 2.0.1")
            );
            assert_eq!(result.error.is_some(), code != 0);
        }
    }

    #[test]
    fn desktop_workers_never_resolve_to_executables() {
        assert_eq!(normalize_protocol(Some("Desktop")).unwrap(), "desktop");
        for &(kind, _, _) in DESKTOP_APPS {
            assert_eq!(normalize_kind(&kind.to_uppercase()), Some(kind));
            assert!(catalog_entry(kind).is_none());
            for protocol in ["desktop", "auto", "cli", "acp"] {
                assert_eq!(
                    effective_protocol(kind, protocol),
                    EffectiveProtocol::Desktop
                );
            }
        }
    }

    #[test]
    fn normalizes_market_cli_aliases() {
        assert_eq!(normalize_kind("Claude-Code"), Some("claude"));
        assert_eq!(normalize_kind("openai-codex"), Some("codex"));
        assert_eq!(normalize_kind("gemini-cli"), Some("gemini"));
        assert_eq!(normalize_kind("agy"), Some("antigravity"));
        assert_eq!(normalize_kind("Antigravity-CLI"), Some("antigravity"));
        assert_eq!(normalize_kind("google-antigravity"), Some("antigravity"));
        assert_eq!(normalize_kind("kilocode"), Some("kilo"));
        assert_eq!(normalize_kind("factory-droid"), Some("droid"));
        assert_eq!(normalize_kind("mistral-vibe"), Some("vibe"));
        assert_eq!(normalize_kind("kimi-code"), Some("kimi"));
        assert_eq!(normalize_kind("cursor-agent"), Some("cursor"));
        assert_eq!(normalize_kind("unknown-xyz"), None);
    }

    #[test]
    fn custom_defaults_to_acp_and_named_clis_default_to_native_cli() {
        assert_eq!(effective_protocol("custom", "auto"), EffectiveProtocol::Acp);
        assert_eq!(effective_protocol("claude", "auto"), EffectiveProtocol::Cli);
        assert_eq!(effective_protocol("codex", "auto"), EffectiveProtocol::Cli);
        assert_eq!(effective_protocol("gemini", "acp"), EffectiveProtocol::Acp);
        assert_eq!(effective_protocol("antigravity", "auto"), EffectiveProtocol::Cli);
        assert_eq!(effective_protocol("antigravity", "acp"), EffectiveProtocol::Acp);
        assert_eq!(
            resolve_acp_command_and_args("antigravity", "agy", &[]),
            ("agy".to_owned(), vec!["acp".to_owned()])
        );
        assert_eq!(effective_protocol("custom", "cli"), EffectiveProtocol::Cli);
    }

    #[test]
    fn amp_never_silently_discards_a_model() {
        let params = |model| CliRunParams {
            kind: "amp", command: "offline", user_args: &[], model,
            cwd: Path::new("."), task_id: "fixture", prompt: "test",
            existing_session_id: Some("session"), read_only: false, full_access: false,
        };
        assert!(build_cli_invocation(params(Some("selected"))).is_err());
        let invocation = build_cli_invocation(params(None)).unwrap();
        assert_eq!(&invocation.args[0..3], &["threads", "continue", "session"]);
        assert_eq!(invocation.stdin_prompt.as_deref(), Some("test"));
    }

    #[test]
    fn codex_profiles_belong_to_exec_when_resuming() {
        for profile in [
            vec!["-p", "work"], vec!["--profile", "work"],
            vec!["--profile=work"], vec!["-pwork"], vec!["-p=work"],
        ] {
            let extra: Vec<String> = ["-c", "model_reasoning_effort=high"].into_iter()
                .chain(profile.iter().copied()).chain(["--ephemeral"]).map(str::to_owned).collect();
            let invocation = build_cli_invocation(CliRunParams {
                kind: "codex", command: "offline", user_args: &extra, model: Some("test-model"),
                cwd: Path::new("."), task_id: "fixture", prompt: "continue",
                existing_session_id: Some("session"), read_only: true, full_access: false,
            }).unwrap();
            let mut expected = vec!["exec", "-s", "read-only"];
            expected.extend(profile);
            expected.extend(["resume", "session", "--json", "--skip-git-repo-check", "-m",
                "test-model", "-c", "model_reasoning_effort=high", "--ephemeral", "-"]);
            assert_eq!(invocation.args, expected);
            assert_eq!(invocation.stdin_prompt.as_deref(), Some("continue"));
        }
    }

    #[test]
    fn codex_resume_rejects_missing_profile_and_preserves_literal_arguments() {
        let mut exec = vec![];
        assert!(codex_resume_args(&mut exec, &["-p".into()]).is_err());
        assert!(codex_resume_args(&mut exec, &["--profile".into(), "--json".into()]).is_err());
        let literal = vec!["--".into(), "-p".into(), "word".into()];
        assert_eq!(codex_resume_args(&mut exec, &literal).unwrap(), literal);
        assert!(exec.is_empty());
    }

    #[test]
    fn read_only_codex_resume_keeps_exec_sandbox() {
        let invocation = build_cli_invocation(CliRunParams {
            kind: "codex", command: "offline", user_args: &[], model: None,
            cwd: Path::new("."), task_id: "fixture", prompt: "test",
            existing_session_id: Some("session"), read_only: true, full_access: true,
        }).unwrap();
        assert_eq!(&invocation.args[0..5], &["exec", "-s", "read-only", "resume", "session"]);
        assert!(read_only_args_conflict("codex", &["--sandbox=workspace-write".into()]));
        assert!(read_only_args_conflict("claude", &["--dangerously-skip-permissions".into()]));
        assert!(read_only_args_conflict("gemini", &["--approval-mode".into(), "yolo".into()]));
        assert!(!read_only_args_conflict("claude", &["--permission-mode".into(), "plan".into()]));
    }

    #[test]
    fn builds_exact_flags_for_major_clis() {
        let cwd = Path::new(".");
        let claude = build_cli_invocation(CliRunParams {
            kind: "claude",
            command: "claude",
            user_args: &[],
            model: Some("claude-sonnet-4-6"),
            cwd,
            task_id: "t1",
            prompt: "hello",
            existing_session_id: Some("sess-9"),
            read_only: true,
            full_access: false,
        })
        .unwrap();
        assert!(claude.args.contains(&"-p".to_owned()));
        assert!(claude.args.contains(&"stream-json".to_owned()));
        assert!(claude.args.contains(&"--resume".to_owned()));
        assert!(claude.args.contains(&"sess-9".to_owned()));
        assert!(claude.args.contains(&"plan".to_owned()));
        assert_eq!(claude.stdin_prompt.as_deref(), Some("hello"));

        let codex = build_cli_invocation(CliRunParams {
            kind: "codex",
            command: "codex",
            user_args: &[],
            model: Some("gpt-5.4"),
            cwd,
            task_id: "t2",
            prompt: "fix bug",
            existing_session_id: Some("thr-7"),
            read_only: false,
            full_access: true,
        })
        .unwrap();
        assert_eq!(&codex.args[0..3], &["exec", "resume", "thr-7"]);
        assert!(codex.args.contains(&"--json".to_owned()));
        assert_eq!(codex.stdin_prompt.as_deref(), Some("fix bug"));

        let gemini = build_cli_invocation(CliRunParams {
            kind: "gemini",
            command: "gemini",
            user_args: &[],
            model: None,
            cwd,
            task_id: "t3",
            prompt: "analyze",
            existing_session_id: None,
            read_only: true,
            full_access: false,
        })
        .unwrap();
        assert!(gemini.args.contains(&"--approval-mode".to_owned()));
        assert!(gemini.args.contains(&"plan".to_owned()));

        let agy_plan = build_cli_invocation(CliRunParams {
            kind: "antigravity",
            command: "agy",
            user_args: &[],
            model: Some("gemini-3.1-pro"),
            cwd,
            task_id: "t4",
            prompt: "review architecture",
            existing_session_id: Some("conv-42"),
            read_only: true,
            full_access: false,
        })
        .unwrap();
        assert_eq!(&agy_plan.args[0..2], &["-p", "review architecture"]);
        assert!(agy_plan.args.contains(&"--output-format".to_owned()));
        assert!(agy_plan.args.contains(&"stream-json".to_owned()));
        assert!(agy_plan.args.contains(&"--model".to_owned()));
        assert!(agy_plan.args.contains(&"gemini-3.1-pro".to_owned()));
        assert!(agy_plan.args.contains(&"--conversation".to_owned()));
        assert!(agy_plan.args.contains(&"conv-42".to_owned()));
        assert!(agy_plan.args.contains(&"--mode".to_owned()));
        assert!(agy_plan.args.contains(&"plan".to_owned()));
        assert!(agy_plan.stdin_prompt.is_none());

        let agy_yolo = build_cli_invocation(CliRunParams {
            kind: "antigravity",
            command: "agy",
            user_args: &[],
            model: None,
            cwd,
            task_id: "t5",
            prompt: "apply patch",
            existing_session_id: None,
            read_only: false,
            full_access: true,
        })
        .unwrap();
        assert!(agy_yolo.args.contains(&"--dangerously-skip-permissions".to_owned()));
        assert!(is_synthetic_session_id("antigravity", "t4", "antigravity-t4"));
        assert!(!is_synthetic_session_id("antigravity", "t4", "92387ab0-0f56-41d2-afc9-3e600f274753"));
        assert!(!is_synthetic_session_id("goose", "t4", "goose-t4"));

        let mut env = BTreeMap::new();
        env.insert("SUBWAKE_CLI_IDLE_TIMEOUT_SECS".into(), "900".into());
        env.insert("SUBWAKE_CLI_MAX_TIMEOUT_SECS".into(), "4200".into());
        let (idle, max_t) = resolve_cli_timeouts(&env, Duration::from_secs(600), Duration::from_secs(3600));
        assert_eq!(idle, Duration::from_secs(900));
        assert_eq!(max_t, Duration::from_secs(4200));
    }
}
