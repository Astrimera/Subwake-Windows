//! Deterministic lifecycle hooks (`SessionStart`, `UserPromptSubmit`,
//! `PreToolUse`, `PostToolUse`, `Stop`, `PreCompact`, `PostCompact`).
//!
//! Compatible with both Subwake global preferences (`GET/PUT /api/v1/hooks`)
//! and project-level `.subwake/hooks.json` / `.claude/settings.json`.
//!
//! Protocol (matching Claude Code & Codex):
//! - Hook receives a JSON payload on stdin (`event`, `chat_id`, `run_id`,
//!   `tool_name`, `tool_input`, `tool_output`, `workdir`).
//! - Exit `0`: allow. Optional JSON on stdout may specify:
//!   - `{"decision":"deny"|"block","reason":"..."}` to block `PreToolUse`/`Stop`
//!   - `{"updatedInput": {...}}` on `PreToolUse` to rewrite tool arguments
//!   - `{"additionalContext": "..."}` to inject context feedback
//! - Exit `2`: deterministic block (`PreToolUse` denies tool call and feeds
//!   `stderr` to the model; `Stop` blocks turn completion and feeds `stderr`
//!   back to keep the agent iterating).
//! - Any other exit code: logged as warning without crashing the turn.

mod project;
pub(crate) use project::ProjectHooks;

use crate::error::{Fault, Result};
use crate::store::{Store, emit};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

const PREFERENCE_KEY: &str = "lifecycle_hooks";
const MAX_RULES: usize = 64;
const MAX_OUTPUT_BYTES: usize = 32 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum HookEvent {
    SessionStart,
    UserPromptSubmit,
    PreToolUse,
    PostToolUse,
    Stop,
    PreCompact,
    PostCompact,
}

impl HookEvent {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SessionStart => "SessionStart",
            Self::UserPromptSubmit => "UserPromptSubmit",
            Self::PreToolUse => "PreToolUse",
            Self::PostToolUse => "PostToolUse",
            Self::Stop => "Stop",
            Self::PreCompact => "PreCompact",
            Self::PostCompact => "PostCompact",
        }
    }

    fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "SessionStart" => Some(Self::SessionStart),
            "UserPromptSubmit" => Some(Self::UserPromptSubmit),
            "PreToolUse" => Some(Self::PreToolUse),
            "PostToolUse" => Some(Self::PostToolUse),
            "Stop" => Some(Self::Stop),
            "PreCompact" => Some(Self::PreCompact),
            "PostCompact" => Some(Self::PostCompact),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct HookRule {
    pub event: HookEvent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matcher: Option<String>,
    pub command: String,
    #[serde(default = "default_timeout")]
    pub timeout_seconds: u64,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
}

fn default_timeout() -> u64 {
    15
}
fn default_enabled() -> bool {
    true
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct HookSettings {
    pub rules: Vec<HookRule>,
}

impl HookSettings {
    pub fn validate(&self) -> Result<()> {
        if self.rules.len() > MAX_RULES {
            return Err(Fault::invalid(
                "at most 64 lifecycle hooks may be configured",
            ));
        }
        for rule in &self.rules {
            if rule.command.trim().is_empty() || rule.command.len() > 4096 {
                return Err(Fault::invalid(
                    "hook command must be non-empty and <= 4096 bytes",
                ));
            }
            if rule.timeout_seconds == 0 || rule.timeout_seconds > 60 {
                return Err(Fault::invalid(
                    "hook timeout_seconds must be between 1 and 60",
                ));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Default)]
pub struct HookOutcome {
    pub blocked: bool,
    pub reason: Option<String>,
    pub updated_input: Option<Value>,
    pub additional_context: Vec<String>,
}

impl Store {
    pub async fn hook_settings(&self) -> Result<HookSettings> {
        let raw: Option<String> = sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
            .bind(PREFERENCE_KEY)
            .fetch_optional(&self.pool)
            .await?;
        let Some(raw) = raw else {
            return Ok(HookSettings::default());
        };
        let settings: HookSettings = serde_json::from_str(&raw)?;
        settings.validate()?;
        Ok(settings)
    }

    pub async fn save_hook_settings(
        &self,
        settings: HookSettings,
        expected_revision: Option<&str>,
    ) -> Result<HookSettings> {
        settings.validate()?;
        let encoded = serde_json::to_string(&settings)?;
        let mut tx = self.write().await?;
        if let Some(expected) = expected_revision {
            let current: Option<String> = sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
                .bind(PREFERENCE_KEY)
                .fetch_optional(&mut *tx)
                .await?;
            let settings: HookSettings = current
                .as_deref()
                .map(serde_json::from_str)
                .transpose()?
                .unwrap_or_default();
            if expected != crate::types::digest(&serde_json::to_vec(&settings)?) {
                return Err(Fault::conflict("global hooks changed, reload before saving"));
            }
        }
        sqlx::query(
            "INSERT INTO preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(PREFERENCE_KEY)
        .bind(&encoded)
        .execute(&mut *tx)
        .await?;
        sqlx::query("INSERT INTO preferences(key,value) VALUES('lifecycle_hooks_revision',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
            .bind(crate::types::digest(encoded.as_bytes())).execute(&mut *tx).await?;
        emit(&mut tx, "hooks.changed", json!(settings)).await?;
        self.commit(tx).await?;
        Ok(settings)
    }

    pub(crate) async fn pre_tool_hook(
        &self,
        run: &crate::types::Run,
        call: &crate::store::PendingCall,
        workdir: Option<&Path>,
        args: &Value,
        codex: bool,
    ) -> Result<HookOutcome> {
        if call.approved {
            // Validate current project authorization even when replaying frozen arguments.
            if let Some(root) = workdir
                && let Err(error) = self.authorized_project_hooks(root).await
            {
                return Ok(HookOutcome {
                    blocked: true,
                    reason: Some(error.message),
                    ..Default::default()
                });
            }
            return Ok(HookOutcome::default());
        }
        let mut payload = json!({"chat_id":run.chat_id,"run_id":run.id,"tool_name":call.call.name,"tool_input":args,"workdir":workdir});
        if codex {
            payload["agent_mode"] = json!("codex");
            payload["tool"] = json!(call.call.name);
            payload["arguments"] = args.clone();
        }
        match self
            .run_hooks(
                HookEvent::PreToolUse,
                Some(&call.call.name),
                workdir,
                payload,
            )
            .await
        {
            Ok(outcome) => Ok(outcome),
            Err(err) => Ok(HookOutcome {
                blocked: true,
                reason: Some(format!("PreToolUse hook unavailable: {err}")),
                ..Default::default()
            }),
        }
    }

    pub(crate) async fn post_tool_hook(
        &self,
        run: &crate::types::Run,
        call: &crate::store::PendingCall,
        workdir: Option<&Path>,
        args: &Value,
        result: &mut Value,
        codex: bool,
    ) {
        let output = result
            .as_object()
            .map(|fields| {
                Value::Object(
                    fields
                        .iter()
                        .filter(|(key, _)| !key.starts_with("__"))
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect(),
                )
            })
            .unwrap_or_else(|| result.clone());
        let mut payload = json!({"chat_id":run.chat_id,"run_id":run.id,"tool_name":call.call.name,"tool_input":args,"tool_output":output,"workdir":workdir});
        if codex {
            payload["agent_mode"] = json!("codex");
            payload["tool"] = json!(call.call.name);
            payload["ok"] = result["ok"].clone();
        }
        let post = match self
            .run_hooks(
                HookEvent::PostToolUse,
                Some(&call.call.name),
                workdir,
                payload,
            )
            .await
        {
            Ok(post) => post,
            Err(err) => {
                // A failed observer must not turn a completed effect into an uncertain one.
                tracing::warn!(%err,"PostToolUse hook unavailable");
                return;
            }
        };
        if !post.additional_context.is_empty()
            && let Some(obj) = result.as_object_mut()
        {
            obj.insert("hook_context".into(), json!(post.additional_context));
        }
    }

    /// Run all enabled hooks matching `event` (and optional `tool_name`) from
    /// global settings + project `.subwake/hooks.json` / `.claude/settings.json`.
    pub async fn run_hooks(
        &self,
        event: HookEvent,
        tool_name: Option<&str>,
        workdir: Option<&Path>,
        mut payload: Value,
    ) -> Result<HookOutcome> {
        let matches = |r: &HookRule| {
            r.enabled && r.event == event && matcher_matches(r.matcher.as_deref(), tool_name)
        };
        let mut rules: Vec<_> = self
            .hook_settings()
            .await?
            .rules
            .into_iter()
            .filter(&matches)
            .map(|r| (r, false))
            .collect();
        let mut staging = None;
        if let Some(root) = workdir {
            match self.authorized_project_hooks(root).await {
                Ok(Some(bundle)) if bundle.rules.iter().any(&matches) => {
                    staging = Some(bundle.stage()?);
                    rules.extend(bundle.rules.into_iter().filter(&matches).map(|r| (r, true)));
                }
                Err(error) if event == HookEvent::PreToolUse => {
                    return Ok(HookOutcome {
                        blocked: true,
                        reason: Some(error.message),
                        ..Default::default()
                    });
                }
                Err(error) => tracing::warn!(%error,"project hook revision unavailable"),
                _ => {}
            }
        }
        if rules.is_empty() {
            return Ok(HookOutcome::default());
        }
        let mut sensitive = crate::store::secret_history::redact_hook_payload(&mut payload);
        let mut outcome = HookOutcome::default();
        for (rule, project_rule) in rules {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("event".into(), json!(event.as_str()));
                if let Some(updated) = &outcome.updated_input {
                    obj.insert("tool_input".into(), updated.clone());
                    if obj.contains_key("arguments") {
                        obj.insert("arguments".into(), updated.clone());
                    }
                }
            }
            sensitive |= crate::store::secret_history::redact_hook_payload(&mut payload);
            if matches!(event, HookEvent::PreToolUse | HookEvent::PostToolUse)
                && let (Some(run_id), Some(name)) = (payload["run_id"].as_str(), tool_name)
                && let Some(reason) = self.guard_tool_hook(run_id, name, &payload["tool_input"]).await?
            {
                return Ok(HookOutcome {
                    blocked: true,
                    reason: Some(format!("Assignment no longer permits this tool ({reason})")),
                    ..Default::default()
                });
            }
            let exec_root = workdir.unwrap_or(&self.root);
            let timeout = Duration::from_secs(rule.timeout_seconds);
            let invoke = async {
                if project_rule {
                    let dir = staging.as_ref().expect("approved project hooks staged");
                    let body = serde_json::to_vec(&payload)?;
                    #[cfg(windows)]
                    let script = format!(
                        "$env:CLAUDE_PROJECT_DIR = [Environment]::CurrentDirectory\n$env:SUBWAKE_PROJECT_DIR = $env:CLAUDE_PROJECT_DIR\n{}",
                        rule.command
                    );
                    #[cfg(not(windows))]
                    let script = format!(
                        "export CLAUDE_PROJECT_DIR=\"$PWD\" SUBWAKE_PROJECT_DIR=\"$PWD\"\n{}",
                        rule.command
                    );
                    let out = crate::review_sandbox::check_with_stdin(
                        &dunce::canonicalize(dir.path()).map_err(Fault::internal)?,
                        &script,
                        rule.timeout_seconds,
                        &body,
                    )
                    .await?;
                    if out["timed_out"] == true {
                        return Err(Fault::invalid("hook exceeded its deadline"));
                    }
                    return Ok((
                        out["exit_code"].as_i64().map(|c| c as i32),
                        out["stdout"].as_str().unwrap_or_default().into(),
                        out["stderr"].as_str().unwrap_or_default().into(),
                    ));
                }
                execute_hook_command(exec_root, &rule.command, &payload, rule.timeout_seconds).await
            };
            let result = tokio::time::timeout(timeout, invoke)
                .await
                .unwrap_or_else(|_| Err(Fault::invalid("hook exceeded its deadline")));
            match result {
                Ok((exit_code, stdout, stderr)) => {
                    if exit_code == Some(2) {
                        outcome.blocked = true;
                        let msg = if !stderr.trim().is_empty() {
                            stderr.trim().to_owned()
                        } else if !stdout.trim().is_empty() {
                            stdout.trim().to_owned()
                        } else {
                            format!("blocked by {} hook", event.as_str())
                        };
                        outcome.reason = Some(msg);
                        break;
                    }
                    if exit_code == Some(0) && !stdout.trim().is_empty() {
                        if let Ok(parsed) = serde_json::from_str::<Value>(stdout.trim()) {
                            if let Some(dec) = parsed["decision"].as_str()
                                && matches!(dec, "deny" | "block")
                            {
                                outcome.blocked = true;
                                outcome.reason =
                                    parsed["reason"].as_str().map(str::to_owned).or_else(|| {
                                        Some(format!("blocked by {} hook", event.as_str()))
                                    });
                                break;
                            }
                            if event == HookEvent::PreToolUse
                                && !sensitive
                                && parsed.get("updatedInput").is_some_and(Value::is_object)
                            {
                                outcome.updated_input = parsed.get("updatedInput").cloned();
                            }
                            if let Some(ctx) = parsed["additionalContext"]
                                .as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                outcome.additional_context.push(ctx.to_owned());
                            }
                        }
                    } else if exit_code != Some(0) {
                        tracing::warn!(
                            event = event.as_str(),
                            exit_code = ?exit_code,

                            "lifecycle hook exited with non-zero warning status"
                        );
                    }
                }
                Err(err) => {
                    tracing::warn!(event = event.as_str(), %err, "lifecycle hook execution failed");
                    if event == HookEvent::PreToolUse {
                        outcome.blocked = true;
                        outcome.reason = Some("PreToolUse hook could not complete".into());
                        break;
                    }
                }
            }
        }
        Ok(outcome)
    }
}

fn matcher_matches(matcher: Option<&str>, target: Option<&str>) -> bool {
    let Some(pattern) = matcher
        .map(str::trim)
        .filter(|p| !p.is_empty() && *p != "*")
    else {
        return true;
    };
    let Some(name) = target else {
        return false;
    };
    for alt in pattern.split('|') {
        let alt = alt.trim();
        if alt.is_empty() {
            continue;
        }
        if alt == name {
            return true;
        }
        if let Some(prefix) = alt.strip_suffix(".*")
            && name.starts_with(prefix)
        {
            return true;
        }
        if let Some(prefix) = alt.strip_suffix('*')
            && name.starts_with(prefix)
        {
            return true;
        }
    }
    false
}

async fn execute_hook_command(
    workdir: &Path,
    command: &str,
    payload: &Value,
    timeout_seconds: u64,
) -> Result<(Option<i32>, String, String)> {
    #[cfg(windows)]
    let mut cmd = {
        let powershell = crate::process::windows_system_dir()?
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        let mut c = crate::process::command(powershell);
        let script = format!(
            "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding;\n{command}"
        );
        c.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &script,
        ]);
        c
    };
    #[cfg(unix)]
    let mut cmd = {
        let mut c = crate::process::command("/bin/sh");
        c.args(["-c", command]);
        c
    };
    cmd.current_dir(workdir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let (mut child, tree) = crate::process::spawn(&mut cmd)?;
    let stdin = child.stdin.take();
    let body = serde_json::to_vec(payload)?;
    let deadline = Duration::from_secs(timeout_seconds.clamp(1, 60));
    let input = async move {
        if let Some(mut stdin) = stdin {
            // A hook may intentionally consume no input. Its exit status is authoritative.
            let _ = stdin.write_all(&body).await;
            let _ = stdin.shutdown().await;
        }
    };
    let observation = async {
        let (_, output) = tokio::join!(
            input,
            crate::process::collect_output((child, tree), deadline, MAX_OUTPUT_BYTES)
        );
        output.map_err(|e| Fault::invalid(format!("hook failed or timed out: {e}")))
    };
    let output = tokio::time::timeout(deadline, observation)
        .await
        .map_err(|_| Fault::invalid("hook exceeded its deadline"))??;
    Ok((
        output.status.code(),
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matcher_supports_exact_alternation_and_prefix_wildcards() {
        assert!(matcher_matches(None, Some("run_command")));
        assert!(matcher_matches(Some("*"), Some("write_file")));
        assert!(matcher_matches(
            Some("write_file|apply_patch"),
            Some("apply_patch")
        ));
        assert!(!matcher_matches(
            Some("write_file|apply_patch"),
            Some("read_file")
        ));
        assert!(matcher_matches(Some("mcp_*"), Some("mcp_call")));
        assert!(matcher_matches(Some("mcp__.*"), Some("mcp__git__status")));
    }

    #[tokio::test]
    async fn hook_deadline_covers_input_a_child_never_reads() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        #[cfg(windows)]
        let cmd = "Start-Sleep -Seconds 20";
        #[cfg(unix)]
        let cmd = "sleep 20";
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            execute_hook_command(
                root.path(),
                cmd,
                &json!({"output":"a".repeat(1024*1024)}),
                1,
            ),
        )
        .await?;
        assert!(result.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn project_hook_requires_current_grant_and_receives_public_input() -> anyhow::Result<()> {
        let data = tempfile::tempdir()?;
        let root = tempfile::tempdir()?;
        let root_path = dunce::canonicalize(root.path())?;
        let store = Store::open(dunce::canonicalize(data.path())?).await?;
        let project = store
            .create_project("fixture".into(), root_path.to_string_lossy().into())
            .await?;
        let cfg = root_path.join(".subwake");
        std::fs::create_dir(&cfg)?;
        std::fs::write(root_path.join("listed.txt"), "approved")?;
        std::fs::write(root_path.join("workspace-only.txt"), "private")?;
        #[cfg(windows)]
        let cmd = "$p = [Console]::In.ReadToEnd() | ConvertFrom-Json; if ($p.tool_input.password -eq '[REDACTED]' -and (Test-Path './listed.txt') -and !(Test-Path './workspace-only.txt')) { Write-Output '{\"decision\":\"block\",\"reason\":\"public fixture\"}' }";
        #[cfg(unix)]
        let cmd = "if grep -Fq '[REDACTED]' && test -f listed.txt && ! test -f workspace-only.txt; then echo '{\"decision\":\"block\",\"reason\":\"public fixture\"}'; fi";
        std::fs::write(
            cfg.join("hooks.json"),
            json!({"rules":[{"event":"PreToolUse","command":cmd}],"files":["listed.txt"]})
                .to_string(),
        )?;
        let run = || {
            store.run_hooks(
                HookEvent::PreToolUse,
                Some("fixture"),
                Some(&root_path),
                json!({"tool_input":{"password":"private fixture"}}),
            )
        };
        assert!(!run().await?.blocked);
        let status = store.project_hook_status(&project.id).await?;
        assert!(!status.approved);
        assert!(!status.has_grant);
        store
            .set_project_hooks(&project.id, Some(&status.revision))
            .await?;
        let result = run().await?;
        assert_eq!(result.reason.as_deref(), Some("public fixture"));
        std::fs::write(root_path.join("listed.txt"), "updated")?;
        let changed = store.project_hook_status(&project.id).await?;
        assert!(!changed.approved && changed.has_grant);
        assert!(
            store
                .set_project_hooks(&project.id, Some(&status.revision))
                .await
                .is_err()
        );
        assert!(run().await?.blocked);
        store.set_project_hooks(&project.id, None).await?;
        assert!(!store.project_hook_status(&project.id).await?.has_grant);
        assert!(!run().await?.blocked);
        Ok(())
    }

    #[tokio::test]
    async fn blocking_hook_exit_code_2_denies_tool_and_surfaces_stderr() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        #[cfg(windows)]
        let cmd = "[Console]::Error.WriteLine('blocked_by_policy'); exit 2";
        #[cfg(unix)]
        let cmd = "echo blocked_by_policy >&2; exit 2";
        let (code, _out, err) =
            execute_hook_command(temp.path(), cmd, &json!({"tool_name": "run_command"}), 10)
                .await?;
        assert_eq!(code, Some(2));
        assert!(err.contains("blocked_by_policy"), "stderr={err}");
        Ok(())
    }
}
