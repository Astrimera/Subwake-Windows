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

mod trusted;
#[cfg(windows)]
pub(crate) use trusted::readonly_search_dirs;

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
            if prefix_matches(rule, &tokens) {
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
            && trusted::available(&tokens[0])
        {
            return Decision::Allow;
        }

        coarse
    }

    pub(crate) fn automatically_readonly(&self, command: &str) -> bool {
        self.auto_allow_readonly && readonly_tokens(command).is_some_and(|tokens| trusted::available(&tokens[0]))
    }

    pub(crate) fn readonly_candidate(&self, command: &str) -> bool {
        self.auto_allow_readonly && readonly_tokens(command).is_some()
    }

    /// Evaluate ONLY explicit `Deny` rules, used even in `full_access` mode so
    /// administrator/user denylists can never be bypassed.
    pub fn is_explicitly_denied(&self, command: &str) -> bool {
        let Some(tokens) = tokenize_command(command) else {
            return false;
        };
        if tokens.is_empty() {
            return false;
        }
        self.rules.iter().any(|rule| {
            rule.decision == RuleDecision::Deny && prefix_matches(rule, &tokens)
        })
    }
}

fn readonly_tokens(command: &str) -> Option<Vec<String>> {
    if has_shell_metacharacters(command) {
        return None;
    }
    let tokens = tokenize_command(command)?;
    (!is_destructive(&tokens) && is_builtin_readonly(&tokens)).then_some(tokens)
}

pub(crate) fn prepare_shell<'a>(
    command: &'a str, mode: &crate::codex_mode::config::CodexSandboxMode, approved: bool,
) -> Result<std::borrow::Cow<'a, str>> {
    use crate::codex_mode::config::CodexSandboxMode;
    if *mode == CodexSandboxMode::ReadOnly && !approved
        && let Some(tokens) = readonly_tokens(command)
    {
        return trusted::bind(&tokens).map(std::borrow::Cow::Owned).ok_or_else(||
            Fault::invalid("no trusted installation for this read-only command; request approval using the executable's absolute path"));
    }
    Ok(std::borrow::Cow::Borrowed(command))
}

fn priority(decision: RuleDecision) -> u8 {
    match decision {
        RuleDecision::Allow => 1,
        RuleDecision::Ask => 2,
        RuleDecision::Deny => 3,
    }
}

/// Interpreters and generic wrappers that must NEVER be auto-approved as a
/// bare 1-token prefix (e.g. `python foo.py` must not allow arbitrary `python -c ...`).
fn is_unbounded_interpreter(exe: &str) -> bool {
    matches!(
        exe,
        "python"
            | "python3"
            | "py"
            | "node"
            | "deno"
            | "bun"
            | "ruby"
            | "perl"
            | "php"
            | "lua"
            | "bash"
            | "sh"
            | "zsh"
            | "fish"
            | "dash"
            | "cmd"
            | "powershell"
            | "pwsh"
            | "env"
            | "xargs"
            | "find"
            | "awk"
            | "gawk"
            | "sed"
            | "curl"
            | "wget"
            | "iwr"
            | "irm"
            | "invoke-webrequest"
            | "invoke-restmethod"
            | "eval"
            | "exec"
    )
}

/// Derive a safe 1-or-2 token prefix from a simple shell command when the user
/// chooses "remember prefix" on an approval card. Returns `None` for compound
/// shell chains, destructive commands, or bare script interpreters.
pub fn derive_remember_prefix(command: &str) -> Option<Vec<String>> {
    if has_shell_metacharacters(command) {
        return None;
    }
    let tokens = tokenize_command(command)?;
    if tokens.is_empty() || is_destructive(&tokens) {
        return None;
    }
    let exe = plain_program(&tokens[0])?;
    if exe.is_empty() || is_unbounded_interpreter(&exe) {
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
    } else if has_subcommand {
        None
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

fn plain_program(raw: &str) -> Option<String> {
    let lower = raw.to_ascii_lowercase();
    let name = lower.strip_suffix(".exe").unwrap_or(&lower);
    if name.is_empty() || !name.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-')) {
        return None;
    }
    Some(name.to_owned())
}

fn prefix_matches(rule: &CommandRule, tokens: &[String]) -> bool {
    let prefix = &rule.prefix;
    if prefix.is_empty() || tokens.len() < prefix.len() {
        return false;
    }
    let program_matches = match rule.decision {
        RuleDecision::Allow => match plain_program(&prefix[0]) {
            Some(program) => plain_program(&tokens[0]).as_ref() == Some(&program),
            None => std::path::Path::new(&prefix[0]).is_absolute() && prefix[0] == tokens[0],
        },
        _ => normalize_exe(&prefix[0]) == normalize_exe(&tokens[0]),
    };
    if !program_matches {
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
        if ch.is_control() || matches!(ch, '$' | '`' | '{' | '}' | '(' | ')' | '%' | '!' | '#') {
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
        if !in_single && !in_double && matches!(ch, ';' | '|' | '&' | '>' | '<') {
            return true;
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
        "mv" | "move" | "move-item" | "mi" | "cp" | "copy" | "copy-item" | "set-content"
        | "sc" | "add-content" | "out-file" => true,
        "curl" | "wget" | "iwr" | "irm" | "invoke-webrequest" | "invoke-restmethod" => true,
        "powershell" | "pwsh" | "cmd" | "bash" | "sh" | "zsh" => true,
        "chmod" | "chown" | "icacls" | "takeown" | "reg" | "net" | "taskkill" | "stop-process" => {
            true
        }
        "shutdown" | "reboot" | "format" | "format-volume" | "mkfs" | "diskpart" | "dd" => true,
        "git" => {
            let sub = lower.get(1).map(String::as_str).unwrap_or("");
            match sub {
                "reset" => lower.iter().any(|t| t == "--hard" || t == "--merge"),
                "push" => lower
                    .iter()
                    .any(|t| t == "-f" || t == "--force" || t == "--force-with-lease"),
                "clean" => lower.iter().any(|t| t.contains('f')),
                "checkout" | "restore" | "rebase" | "merge" => true,
                "stash" => lower
                    .get(2)
                    .is_some_and(|t| matches!(t.as_str(), "drop" | "clear")),
                "branch" => lower
                    .iter()
                    .any(|t| matches!(t.as_str(), "-d" | "-f" | "--delete" | "--force")),
                _ => false,
            }
        }
        _ => false,
    }
}

/// Return true if any token references an external path (`..`, absolute path,
/// UNC path, drive prefix, or home expansion `~`) so read-only auto-allow stays
/// confined to the workspace root.
fn has_external_path_arg(tokens: &[String]) -> bool {
    for raw in tokens.iter().skip(1) {
        let arg = raw.trim();
        if arg.is_empty() {
            continue;
        }
        // Check value portion of `--flag=value` as well as bare positional args.
        let candidate = if let Some((_, val)) = arg.split_once('=') {
            val
        } else if arg.starts_with('-') {
            continue;
        } else {
            arg
        };
        if candidate.contains(':') || candidate.starts_with('/')
            || candidate.starts_with('\\')
            || candidate.starts_with('~')
            || candidate.contains("..")
        {
            return true;
        }
        let bytes = candidate.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return true;
        }
    }
    false
}

fn readonly_options(exe: &str, args: &[String]) -> bool {
    // Match known read/display flags. Unknown options often select plugins,
    // preprocessors, output paths, or shell-specific providers.
    let safe: &[&str] = match exe {
        "git" => &[
            "--",
            "--no-pager",
            "--stat",
            "--short",
            "--porcelain",
            "--branch",
            "--oneline",
            "--name-only",
            "--name-status",
            "--show-toplevel",
            "--show-current",
            "--list",
            "--all",
            "--remotes",
            "--no-color",
            "--contains",
            "--merged",
            "--no-merged",
            "--cached",
            "--staged",
            "--abbrev-ref",
            "-a",
            "-r",
            "-v",
            "-vv",
            "-b",
            "-s",
            "-n",
        ],
        "rg" | "grep" | "findstr" | "select-string" => &[
            "--",
            "-n",
            "-i",
            "-r",
            "-l",
            "-h",
            "-w",
            "-s",
            "-e",
            "-f",
            "-g",
            "--files",
            "--hidden",
            "--line-number",
            "--ignore-case",
            "--fixed-strings",
            "--glob",
            "--count",
            "--files-with-matches",
            "--no-heading",
            "--no-filename",
            "-pattern",
            "-path",
            "-literalpath",
            "-simplematch",
        ],
        "ls" | "dir" | "get-childitem" => &[
            "--",
            "-a",
            "-l",
            "-la",
            "-al",
            "-h",
            "-lh",
            "-name",
            "-file",
            "-directory",
            "-recurse",
            "-force",
            "-path",
            "-literalpath",
        ],
        "cat" | "head" | "tail" | "wc" => &[
            "--",
            "-n",
            "-c",
            "-w",
            "-l",
            "-m",
            "-raw",
            "-path",
            "-literalpath",
        ],
        "cargo" | "rustc" | "node" | "npm" | "python" | "python3" | "py" => &["--version", "-v"],
        _ => &[],
    };
    args.iter().all(|arg| {
        !arg.starts_with('-')
            || safe.contains(&arg.as_str())
            || (matches!(exe, "git" | "head" | "tail")
                && arg
                    .strip_prefix('-')
                    .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())))
    })
}

fn is_builtin_readonly(tokens: &[String]) -> bool {
    let Some(first) = tokens.first() else {
        return false;
    };
    let Some(exe) = plain_program(first) else { return false; };
    let lower: Vec<String> = tokens.iter().map(|t| t.to_ascii_lowercase()).collect();
    if has_external_path_arg(tokens) || !readonly_options(&exe, &lower[1..]) {
        return false;
    }
    match exe.as_str() {
        "git" => {
            // Reject `-C <dir>`, `-c <cfg>`, `--git-dir`, `--work-tree`, `--output`, `--ext-diff`.
            if tokens.iter().skip(1).any(|t| {
                let tl = t.to_ascii_lowercase();
                t == "-C"
                    || tl == "-c"
                    || tl.starts_with("--git-dir")
                    || tl.starts_with("--work-tree")
                    || tl.starts_with("--output")
                    || tl == "--ext-diff"
                    || tl == "--textconv"
            }) {
                return false;
            }
            let mut idx = 1;
            while idx < lower.len() && lower[idx] == "--no-pager" {
                idx += 1;
            }
            let sub = lower.get(idx).map(String::as_str).unwrap_or("");
            match sub {
                "status" | "diff" | "log" | "show" | "rev-parse" | "ls-files" | "grep"
                | "describe" | "blame" => true,
                "branch" => {
                    // Only allow pure listing flags (`-a`, `-r`, `-v`, `-vv`, `--list`, `--show-current`, `--all`, `--remotes`).
                    lower[idx + 1..].iter().all(|t| {
                        matches!(
                            t.as_str(),
                            "-a" | "-r"
                                | "-v"
                                | "-vv"
                                | "--list"
                                | "--show-current"
                                | "--all"
                                | "--remotes"
                                | "--no-color"
                                | "--contains"
                                | "--merged"
                                | "--no-merged"
                        )
                    })
                }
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

impl ExecPolicySettings {
    // A card is a shortcut to a *global* allow rule. Keep the suggestions much
    // narrower than the manual editor and never shadow an existing ask/deny.
    pub(super) fn approval_suggestion(&self, command: &str) -> Option<Vec<String>> {
        let prefix = derive_remember_prefix(command)?;
        let common = match prefix.as_slice() {
            [exe] => matches!(exe.as_str(), "echo" | "pwd" | "get-location"),
            [exe, sub] => exe == "git" && sub == "status",
            _ => false,
        };
        let tokens = tokenize_command(command)?;
        if !common
            || self.rules.len() >= MAX_RULES
            || self.rules.iter().any(|rule| prefix_matches(rule, &tokens))
        {
            return None;
        }
        Some(prefix)
    }
}

pub(crate) async fn remember_prefix_in(db: &mut SqliteConnection, command: &str) -> Result<bool> {
    let Some(prefix) = derive_remember_prefix(command) else {
        return Ok(false);
    };
    let mut current = read_in(db).await?;
    if current.rules.len() >= MAX_RULES
        || current
            .rules
            .iter()
            .any(|rule| prefix_matches(rule, &prefix))
    {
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

    pub async fn save_execpolicy(
        &self,
        settings: ExecPolicySettings,
        expected_revision: Option<&str>,
    ) -> Result<ExecPolicySettings> {
        settings.validate()?;
        let mut tx = self.write().await?;
        let previous = read_in(&mut tx).await?;
        if let Some(expected) = expected_revision
            && expected != crate::types::digest(&serde_json::to_vec(&previous)?)
        {
            return Err(Fault::conflict("command rules changed, reload before saving"));
        }
        let changed = previous.auto_allow_readonly != settings.auto_allow_readonly
            || previous.rules.len() != settings.rules.len()
            || previous.rules.iter().zip(&settings.rules).any(|(old, new)| {
                old.prefix != new.prefix || old.decision != new.decision
            });
        save_in(&mut tx, &settings).await?;
        self.commit(tx).await?;
        if changed {
            self.terminal_grants.revoke(None);
        }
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

        // Built-in read-only upgrades Ask -> Allow inside workspace
        let installed = |name| if trusted::available(name) { Decision::Allow } else { Decision::Ask };
        assert_eq!(policy.evaluate("pwd", Decision::Ask), Decision::Allow);
        assert_eq!(policy.evaluate("git status", Decision::Ask), installed("git"));
        assert_eq!(
            policy.evaluate("git --no-pager diff --stat", Decision::Ask),
            installed("git")
        );
        assert!(readonly_tokens("rg TODO src").is_some());
        assert_eq!(policy.evaluate("rg TODO src", Decision::Ask), installed("rg"));

        // Path escapes and write/mutation flags are NEVER auto-allowed
        assert_eq!(
            policy.evaluate("git -C f:/codey diff --stat", Decision::Ask),
            Decision::Ask
        );
        assert_eq!(
            policy.evaluate("cat /etc/passwd", Decision::Ask),
            Decision::Ask
        );
        assert_eq!(
            policy.evaluate("cat ../secret.env", Decision::Ask),
            Decision::Ask
        );
        assert_eq!(
            policy.evaluate("git diff --output=pwn.txt", Decision::Ask),
            Decision::Ask
        );
        assert_eq!(
            policy.evaluate("git branch -f main HEAD~1", Decision::Ask),
            Decision::Ask
        );
        assert_eq!(
            policy.evaluate("git branch new-branch", Decision::Ask),
            Decision::Ask
        );
        assert_eq!(
            policy.evaluate("git branch --list", Decision::Ask),
            installed("git")
        );

        for disguised in ["./git status", r".\git.cmd status", "git.ps1 status", "./cargo test", "cargo.bat test"] {
            assert_eq!(policy.evaluate(disguised, Decision::Ask), Decision::Ask);
            assert!(derive_remember_prefix(disguised).is_none());
        }
        // Explicit deny check works independently of full_access
        assert!(policy.is_explicitly_denied("git push origin main"));
        assert!(!policy.is_explicitly_denied("git status"));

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
    fn limits_card_suggestions_to_simple_commands_without_existing_rules() {
        let mut settings = ExecPolicySettings::default();
        assert_eq!(
            settings.approval_suggestion("git status --short"),
            Some(vec!["git".to_owned(), "status".to_owned()])
        );
        for cmd in [
            "npm run build",
            "git add .",
            "git status && echo ok",
            "python tools.py",
            "unknown_tool",
        ] {
            assert!(settings.approval_suggestion(cmd).is_none());
        }
        settings.rules.push(CommandRule {
            prefix: vec!["git".into()],
            decision: RuleDecision::Ask,
            note: None,
        });
        assert!(settings.approval_suggestion("git status --short").is_none());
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
        assert_eq!(derive_remember_prefix("python foo.py"), None);
        assert_eq!(derive_remember_prefix("node script.js"), None);
        assert_eq!(derive_remember_prefix("powershell -c dir"), None);
        assert_eq!(derive_remember_prefix("curl https://example.com"), None);
    }
}
