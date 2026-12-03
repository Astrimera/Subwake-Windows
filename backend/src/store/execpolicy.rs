//! Declarative command execution policy (`execpolicy`), modeled after Codex.
//!
//! Evaluates `run_command` invocations against:
//! 1. Explicit user-configured prefix rules (`allow` / `ask` / `deny`), persisted
//!    in `preferences` under key `'execpolicy'`.
//! 2. Built-in strictly read-only single commands (`auto_allow_readonly`), which
//!    upgrade `ask` -> `allow` ONLY when the command contains zero shell chaining,
//!    pipes, redirections, subshells, or destructive flags.

use super::{Store, emit};
use crate::error::{Fault, Result};
use crate::types::Decision;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::SqliteConnection;

const PREFERENCE_KEY: &str = "execpolicy";
const MAX_RULES: usize = 256;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RuleDecision {
    Allow,
    Ask,
    Deny,
}

impl From<RuleDecision> for Decision {
    fn from(value: RuleDecision) -> Self {
        match value {
            RuleDecision::Allow => Decision::Allow,
            RuleDecision::Ask => Decision::Ask,
            RuleDecision::Deny => Decision::Deny,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CommandRule {
    pub prefix: Vec<String>,
    pub decision: RuleDecision,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

fn default_auto_allow_readonly() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ExecPolicySettings {
    #[serde(default = "default_auto_allow_readonly")]
    pub auto_allow_readonly: bool,
    #[serde(default)]
    pub rules: Vec<CommandRule>,
}

impl Default for ExecPolicySettings {
    fn default() -> Self {
        Self {
            auto_allow_readonly: true,
            rules: Vec::new(),
        }
    }
}

impl ExecPolicySettings {
    pub fn validate(&self) -> Result<()> {
        if self.rules.len() > MAX_RULES {
            return Err(Fault::invalid(format!(
                "execpolicy cannot exceed {MAX_RULES} rules"
            )));
        }
        for rule in &self.rules {
            if rule.prefix.is_empty() || rule.prefix.len() > 8 {
                return Err(Fault::invalid(
                    "each execpolicy rule prefix must contain 1..=8 tokens",
                ));
            }
            for token in &rule.prefix {
                let t = token.trim();
                if t.is_empty() || t.len() > 128 || t.chars().any(char::is_control) {
                    return Err(Fault::invalid("invalid execpolicy prefix token"));
                }
            }
            if let Some(note) = &rule.note
                && note.len() > 240
            {
                return Err(Fault::invalid("execpolicy note cannot exceed 240 bytes"));
            }
        }
        Ok(())
    }

    /// Evaluate a shell command against configured rules and read-only defaults.
    /// Returns `Some(Decision)` when an explicit rule or read-only policy applies,
    /// or `None` to defer to the coarse `Permissions.shell` decision.
    pub fn evaluate(&self, command: &str, coarse: Decision) -> Decision {
        if coarse == Decision::Deny {
            return Decision::Deny;
        }
        let Some(tokens) = tokenize_command(command) else {
            // Unparseable quotes -> never auto-allow.
            return coarse;
        };
        if tokens.is_empty() {
            return coarse;
        }
        let compound = has_shell_metacharacters(command);
        let destructive = is_destructive(&tokens);

        // Match user-configured prefix rules (longest matching prefix wins; Deny > Ask > Allow).
        let mut best_match: Option<(usize, RuleDecision)> = None;
        for rule in &self.rules {
            if prefix_matches(&rule.prefix, &tokens) {
                let len = rule.prefix.len();
                let replace = match best_match {
                    None => true,
                    Some((best_len, best_dec)) => {
                        len > best_len
                            || (len == best_len && priority(rule.decision) > priority(best_dec))
                    }
                };
                if replace {
                    best_match = Some((len, rule.decision));
                }
            }
        }

        if let Some((_, decision)) = best_match {
            return match decision {
                RuleDecision::Deny => Decision::Deny,
                RuleDecision::Ask => Decision::Ask,
                // Never auto-allow compound shell chains or destructive flags via prefix rules.
                RuleDecision::Allow if !compound && !destructive => Decision::Allow,
                RuleDecision::Allow => Decision::Ask,
            };
        }

        // Built-in strictly read-only single commands upgrade Ask -> Allow when enabled.
        if coarse == Decision::Ask
            && self.auto_allow_readonly
            && !compound
            && !destructive
            && is_builtin_readonly(&tokens)
        {
            return Decision::Allow;
        }

        coarse
    }
}

fn priority(decision: RuleDecision) -> u8 {
    match decision {
        RuleDecision::Allow => 1,
        RuleDecision::Ask => 2,
        RuleDecision::Deny => 3,
    }
}

/// Derive a safe 1-or-2 token prefix from a simple shell command when the user
/// chooses "remember prefix" on an approval card. Returns `None` for compound
/// shell chains or destructive commands.
pub fn derive_remember_prefix(command: &str) -> Option<Vec<String>> {
    if has_shell_metacharacters(command) {
        return None;
    }
    let tokens = tokenize_command(command)?;
    if tokens.is_empty() || is_destructive(&tokens) {
        return None;
    }
    let exe = normalize_exe(&tokens[0]);
    if exe.is_empty() {
        return None;
    }
    let has_subcommand = matches!(
        exe.as_str(),
        "git"
            | "cargo"
            | "npm"
            | "npx"
            | "pnpm"
            | "yarn"
            | "bun"
            | "docker"
            | "kubectl"
            | "gh"
            | "uv"
            | "pip"
            | "pip3"
            | "dotnet"
            | "go"
            | "rustup"
            | "winget"
            | "choco"
            | "brew"
            | "apt"
            | "systemctl"
    );
    if has_subcommand && tokens.len() >= 2 && !tokens[1].starts_with('-') && tokens[1].len() <= 48 {
        Some(vec![exe, tokens[1].clone()])
    } else {
        Some(vec![exe])
    }
}

fn normalize_exe(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(raw)
        .trim();
    let lower = base.to_ascii_lowercase();
    for ext in [".exe", ".cmd", ".bat", ".ps1"] {
        if let Some(stem) = lower.strip_suffix(ext) {
            return stem.to_owned();
        }
    }
    lower
}

fn prefix_matches(prefix: &[String], tokens: &[String]) -> bool {
    if prefix.is_empty() || tokens.len() < prefix.len() {
        return false;
    }
    if normalize_exe(&prefix[0]) != normalize_exe(&tokens[0]) {
        return false;
    }
    prefix[1..]
        .iter()
        .zip(&tokens[1..])
        .all(|(p, t)| p.eq_ignore_ascii_case(t))
}

/// Detect shell chaining, pipes, redirections, subshells, or newlines outside quotes.
fn has_shell_metacharacters(command: &str) -> bool {
    let mut in_single = false;
    let mut in_double = false;
    let chars: Vec<char> = command.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '\n' || ch == '\r' {
            return true;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
            i += 1;
            continue;
        }
        if ch == '"' && !in_single {
            in_double = !in_double;
            i += 1;
            continue;
        }
        if !in_single {
            if ch == '`' || (ch == '$' && chars.get(i + 1) == Some(&'(')) {
                return true;
            }
            if !in_double && matches!(ch, ';' | '|' | '&' | '>' | '<') {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn tokenize_command(command: &str) -> Option<Vec<String>> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut chars = command.chars().peekable();
    while let Some(ch) = chars.next() {
        if in_single {
            if ch == '\'' {
                in_single = false;
            } else {
                current.push(ch);
            }
        } else if in_double {
            if ch == '"' {
                in_double = false;
            } else if ch == '\\'
                && let Some(&next) = chars.peek()
                && matches!(next, '"' | '\\')
            {
                current.push(chars.next().unwrap());
            } else {
                current.push(ch);
            }
        } else if ch.is_whitespace() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
        } else if ch == '\'' {
            in_single = true;
        } else if ch == '"' {
            in_double = true;
        } else {
            current.push(ch);
        }
    }
    if in_single || in_double {
        return None;
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    Some(tokens)
}

fn is_destructive(tokens: &[String]) -> bool {
    let Some(first) = tokens.first() else {
        return false;
    };
    let exe = normalize_exe(first);
    let lower: Vec<String> = tokens.iter().map(|t| t.to_ascii_lowercase()).collect();
    match exe.as_str() {
        "rm" | "rmdir" | "rd" | "del" | "erase" | "remove-item" | "ri" => true,
        "shutdown" | "reboot" | "format" | "format-volume" | "mkfs" | "diskpart" | "dd" => true,
        "git" => {
            let sub = lower.get(1).map(String::as_str).unwrap_or("");
            match sub {
                "reset" => lower.iter().any(|t| t == "--hard"),
                "push" => lower
                    .iter()
                    .any(|t| t == "-f" || t == "--force" || t == "--force-with-lease"),
                "clean" => lower.iter().any(|t| t.contains('f')),
                "branch" => lower.iter().any(|t| t == "-d" || t == "-D" || t == "--delete"),
                _ => false,
            }
        }
        _ => false,
    }
}

fn is_builtin_readonly(tokens: &[String]) -> bool {
    let Some(first) = tokens.first() else {
        return false;
    };
    let exe = normalize_exe(first);
    let lower: Vec<String> = tokens.iter().map(|t| t.to_ascii_lowercase()).collect();
    match exe.as_str() {
        "git" => {
            let mut idx = 1;
            // Allow read-only `-C <dir>` or `--no-pager` before subcommand.
            while idx < lower.len() {
                if lower[idx] == "-c" && idx + 1 < lower.len() && tokens[idx] == "-C" {
                    idx += 2;
                } else if lower[idx] == "--no-pager" {
                    idx += 1;
                } else {
                    break;
                }
            }
            let sub = lower.get(idx).map(String::as_str).unwrap_or("");
            match sub {
                "status" | "diff" | "log" | "show" | "rev-parse" | "ls-files" | "grep"
                | "describe" | "blame" => true,
                "branch" => !lower[idx + 1..]
                    .iter()
                    .any(|t| matches!(t.as_str(), "-d" | "-m" | "-c" | "--delete" | "--move" | "--copy")),
                _ => false,
            }
        }
        "rg" | "grep" | "findstr" | "ls" | "dir" | "pwd" | "get-location" | "get-childitem"
        | "select-string" | "cat" | "head" | "tail" | "wc" | "which" | "where" => true,
        "cargo" | "rustc" | "node" | "npm" | "python" | "python3" | "py" => {
            tokens.len() == 2 && matches!(lower[1].as_str(), "--version" | "-v" | "-V")
        }
        _ => false,
    }
}

pub(crate) async fn read_in(db: &mut SqliteConnection) -> Result<ExecPolicySettings> {
    let raw: Option<String> = sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
        .bind(PREFERENCE_KEY)
        .fetch_optional(&mut *db)
        .await?;
    let Some(raw) = raw else {
        return Ok(ExecPolicySettings::default());
    };
    match serde_json::from_str::<ExecPolicySettings>(&raw) {
        Ok(parsed) => Ok(parsed),
        Err(err) => {
            tracing::warn!(%err, "Invalid execpolicy preference; falling back to default");
            Ok(ExecPolicySettings::default())
        }
    }
}

pub(crate) async fn remember_prefix_in(db: &mut SqliteConnection, command: &str) -> Result<bool> {
    let Some(prefix) = derive_remember_prefix(command) else {
        return Ok(false);
    };
    let mut current = read_in(db).await?;
    let exists = current.rules.iter().any(|rule| {
        rule.decision == RuleDecision::Allow
            && rule.prefix.len() == prefix.len()
            && rule
                .prefix
                .iter()
                .zip(&prefix)
                .all(|(a, b)| a.eq_ignore_ascii_case(b))
    });
    if exists || current.rules.len() >= MAX_RULES {
        return Ok(false);
    }
    current.rules.push(CommandRule {
        prefix,
        decision: RuleDecision::Allow,
        note: Some("Remembered from approval".into()),
    });
    save_in(db, &current).await?;
    Ok(true)
}

async fn save_in(db: &mut SqliteConnection, settings: &ExecPolicySettings) -> Result<()> {
    settings.validate()?;
    let encoded = serde_json::to_string(settings)?;
    sqlx::query(
        "INSERT INTO preferences(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .bind(PREFERENCE_KEY)
    .bind(encoded)
    .execute(&mut *db)
    .await?;
    emit(db, "execpolicy.changed", json!(settings)).await?;
    Ok(())
}

impl Store {
    pub async fn execpolicy(&self) -> Result<ExecPolicySettings> {
        let mut conn = self.pool.acquire().await?;
        read_in(&mut conn).await
    }

    pub async fn save_execpolicy(&self, settings: ExecPolicySettings) -> Result<ExecPolicySettings> {
        settings.validate()?;
        let mut tx = self.write().await?;
        save_in(&mut tx, &settings).await?;
        self.commit(tx).await?;
        Ok(settings)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_readonly_defaults_custom_prefixes_and_blocks_shell_chaining() {
        let policy = ExecPolicySettings {
            auto_allow_readonly: true,
            rules: vec![
                CommandRule {
                    prefix: vec!["cargo".into(), "test".into()],
                    decision: RuleDecision::Allow,
                    note: None,
                },
                CommandRule {
                    prefix: vec!["git".into(), "push".into()],
                    decision: RuleDecision::Deny,
                    note: None,
                },
            ],
        };

        // Built-in read-only upgrades Ask -> Allow
        assert_eq!(policy.evaluate("git status", Decision::Ask), Decision::Allow);
        assert_eq!(
            policy.evaluate("git -C f:/codey diff --stat", Decision::Ask),
            Decision::Allow
        );
        assert_eq!(policy.evaluate("rg TODO src", Decision::Ask), Decision::Allow);

        // Non-readonly command like echo still requires Ask
        assert_eq!(policy.evaluate("echo test", Decision::Ask), Decision::Ask);

        // Shell chaining / redirection NEVER auto-allows even for git status or cargo test
        assert_eq!(
            policy.evaluate("git status && rm -rf /tmp/x", Decision::Ask),
            Decision::Ask
        );
        assert_eq!(
            policy.evaluate("cargo test > out.txt", Decision::Ask),
            Decision::Ask
        );

        // User allow prefix rule works for clean command
        assert_eq!(
            policy.evaluate("cargo test --locked", Decision::Ask),
            Decision::Allow
        );

        // User deny rule blocks even when coarse permission is Allow
        assert_eq!(
            policy.evaluate("git push origin main", Decision::Allow),
            Decision::Deny
        );

        // Coarse Deny is never relaxed
        assert_eq!(
            policy.evaluate("git status", Decision::Deny),
            Decision::Deny
        );
    }

    #[test]
    fn derives_safe_prefixes_and_rejects_compound_or_destructive_commands() {
        assert_eq!(
            derive_remember_prefix("cargo.exe test --locked"),
            Some(vec!["cargo".into(), "test".into()])
        );
        assert_eq!(derive_remember_prefix("cargo test && echo ok"), None);
        assert_eq!(derive_remember_prefix("rm -rf build"), None);
        assert_eq!(derive_remember_prefix("git reset --hard HEAD"), None);
    }
}
