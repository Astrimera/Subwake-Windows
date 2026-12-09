use crate::error::{Fault, Result};
use serde_json::{Value, json};
use std::path::Path;
use tokio_util::sync::CancellationToken;

mod interactive;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod unix;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub(crate) use windows::{current_user_sid, sid_string};
pub(crate) use interactive::{InteractiveChild, spawn_interactive};

fn input_file(bytes: &[u8]) -> Result<std::fs::File> {
    use std::io::{Seek, Write};
    let mut file = tempfile::tempfile().map_err(Fault::internal)?;
    file.write_all(bytes).map_err(Fault::internal)?;
    file.rewind().map_err(Fault::internal)?;
    Ok(file)
}

pub(crate) async fn check_with_stdin(
    root: &Path,
    command: &str,
    seconds: u64,
    input: &[u8],
) -> Result<Value> {
    restricted(
        root,
        command,
        seconds,
        input,
        false,
        CancellationToken::new(),
    )
    .await
}

async fn restricted(
    root: &Path,
    command: &str,
    seconds: u64,
    input: &[u8],
    writable: bool,
    cancel: CancellationToken,
) -> Result<Value> {
    let _cancel_on_drop = cancel.clone().drop_guard();
    #[cfg(windows)]
    let mut result = windows::run(root, command, seconds, input, writable, cancel).await?;
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let mut result = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(Fault::conflict("command cancelled")),
        out = unix::run(root, command, seconds, writable, input) => out?,
    };
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    let mut result: Value = {
        let _ = (root, command, seconds, input, writable);
        return Err(Fault::invalid(
            "command sandbox unavailable on this platform",
        ));
    };
    annotate_sandbox_denial(
        &mut result,
        if writable {
            "workspace_write"
        } else {
            "read_only"
        },
    );
    Ok(result)
}

pub(crate) async fn tool_mode(
    store: &crate::store::Store,
    run: &crate::types::Run,
    tool: &str,
    command: Option<&str>,
    approved: bool,
    escalated: bool,
) -> Result<crate::codex_mode::config::CodexSandboxMode> {
    use crate::codex_mode::config::CodexSandboxMode;
    use crate::types::Decision;
    let (policy, roles) = store.execution_policy(run).await?;
    let chat = store.chat(&run.chat_id).await?;
    if !roles.allows_tier(crate::agents::Tier::of(&chat), tool) || !roles.allows(tool, None, None) {
        return Err(Fault::invalid(
            "tool is outside the current role's permissions",
        ));
    }
    if policy.shell == Decision::Deny || (roles.read_only && !roles.review_shell) {
        return Err(Fault::invalid("shell access is disabled for this task"));
    }
    if roles.read_only || (!roles.full_access && policy.write == Decision::Deny) {
        return Ok(CodexSandboxMode::ReadOnly);
    }
    if escalated && (approved || roles.full_access) {
        return Ok(CodexSandboxMode::DangerFullAccess);
    }
    let configured = chat
        .settings
        .sandbox_mode
        .as_deref()
        .and_then(CodexSandboxMode::parse)
        .unwrap_or(CodexSandboxMode::DangerFullAccess);
    if !roles.full_access
        && !approved
        && (policy.shell == Decision::Ask || policy.write == Decision::Ask)
    {
        if let Some(command) = command {
            let rules = store.execpolicy().await?;
            if rules.readonly_candidate(command) {
                return Ok(CodexSandboxMode::ReadOnly);
            }
            if policy.shell == Decision::Ask
                && configured == CodexSandboxMode::DangerFullAccess
                && rules.evaluate(command, Decision::Ask) == Decision::Allow
            {
                return Ok(CodexSandboxMode::WorkspaceWrite);
            }
        } else {
            return Err(Fault::invalid(
                "access to this terminal requires shell approval",
            ));
        }
    }
    Ok(configured)
}

pub(crate) async fn command(
    mode: &crate::codex_mode::config::CodexSandboxMode,
    root: &Path,
    command: &str,
    seconds: u64,
    cancel: CancellationToken,
) -> Result<Value> {
    use crate::codex_mode::config::CodexSandboxMode;
    if *mode == CodexSandboxMode::DangerFullAccess {
        return tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(Fault::conflict("command cancelled")),
            out = crate::process::shell(root, command, seconds) => out,
        };
    }
    restricted(
        root,
        command,
        seconds,
        &[],
        *mode == CodexSandboxMode::WorkspaceWrite,
        cancel,
    )
    .await
}

fn annotate_sandbox_denial(result: &mut Value, mode: &str) {
    let Some(obj) = result.as_object_mut() else {
        return;
    };
    obj.entry("sandbox".to_owned())
        .or_insert_with(|| json!(mode));
    if obj.get("ok") == Some(&json!(false)) {
        let stderr = obj
            .get("stderr")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let denied = stderr.contains("operation not permitted")
            || stderr.contains("read-only file system")
            || stderr.contains("access is denied")
            || stderr.contains("permission denied")
            || stderr.contains("unauthorizedaccessexception");
        if denied {
            if cfg!(windows) && mode == "workspace_write" {
                obj.insert("workspace_path_hint".into(), json!("For PowerShell path resolution errors, use a native workspace path: Join-Path $env:SUBWAKE_WORKSPACE_ROOT 'relative/path'."));
            }
            obj.insert("sandbox_denied".into(), json!(true));
            obj.insert(
                "escalation_hint".into(),
                json!("Command appears blocked by sandbox policy. Retry with require_escalated=true only if host/network access is genuinely required for the user's task."),
            );
        }
    }
}
