use crate::codex_mode::config::CodexSandboxMode;
use crate::error::{Fault, Result};
use std::path::Path;
use tokio::fs::File;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

pub(crate) struct InteractiveChild {
    pub stdin: File,
    pub stdout: File,
    pub stderr: File,
    pub wait: JoinHandle<Result<i32>>,
    pub cancel: CancellationToken,
}

#[cfg(windows)]
pub(super) fn pipe_file(pipe: impl Into<std::os::windows::io::OwnedHandle>) -> std::fs::File {
    std::fs::File::from(pipe.into())
}

#[cfg(unix)]
pub(super) fn pipe_file(pipe: impl Into<std::os::fd::OwnedFd>) -> std::fs::File {
    std::fs::File::from(pipe.into())
}

pub(crate) async fn spawn_interactive(
    mode: &CodexSandboxMode,
    root: &Path,
    command: &str,
    cancel: CancellationToken,
) -> Result<InteractiveChild> {
    if cancel.is_cancelled() {
        return Err(Fault::conflict(
            "terminal permissions changed before launch",
        ));
    }
    let writable = match mode {
        CodexSandboxMode::ReadOnly => false,
        CodexSandboxMode::WorkspaceWrite => true,
        CodexSandboxMode::DangerFullAccess => {
            return Err(Fault::invalid("expected a restricted terminal"));
        }
    };
    #[cfg(windows)]
    return super::windows::interactive(root, command, writable, cancel).await;
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    return super::unix::interactive(root, command, writable, cancel);
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = (writable, root, command);
        Err(Fault::invalid(
            "interactive sandbox unavailable on this platform",
        ))
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::time::{Duration, timeout};

    #[tokio::test]
    async fn cancellation_discards_unpublished_workspace_changes() -> anyhow::Result<()> {
        let project = tempfile::tempdir()?;
        let script = "Set-Content -LiteralPath 'pending.txt' 'fixture'; [Console]::WriteLine('ready'); [Console]::ReadLine()";
        let child = spawn_interactive(
            &CodexSandboxMode::WorkspaceWrite,
            &dunce::canonicalize(project.path())?,
            script,
            CancellationToken::new(),
        )
        .await?;
        let mut lines = BufReader::new(child.stdout).lines();
        assert_eq!(
            timeout(Duration::from_secs(12), lines.next_line())
                .await??
                .as_deref(),
            Some("ready")
        );
        child.cancel.cancel();
        assert!(
            timeout(Duration::from_secs(12), child.wait)
                .await??
                .is_err()
        );
        assert!(!project.path().join("pending.txt").exists());
        Ok(())
    }

    #[tokio::test]
    async fn restricted_terminal_streams_before_and_after_input() -> anyhow::Result<()> {
        let project = tempfile::tempdir()?;
        let script = "[Console]::WriteLine('ready'); $reply = [Console]::ReadLine(); [Console]::WriteLine($reply)";
        let mut child = spawn_interactive(
            &CodexSandboxMode::ReadOnly,
            &dunce::canonicalize(project.path())?,
            script,
            CancellationToken::new(),
        )
        .await?;
        let mut lines = BufReader::new(child.stdout).lines();
        assert_eq!(
            timeout(Duration::from_secs(12), lines.next_line())
                .await??
                .as_deref(),
            Some("ready")
        );
        child.stdin.write_all(b"fixture\r\n").await?;
        child.stdin.flush().await?;
        assert_eq!(
            timeout(Duration::from_secs(12), lines.next_line())
                .await??
                .as_deref(),
            Some("fixture")
        );
        assert_eq!(timeout(Duration::from_secs(12), child.wait).await???, 0);
        Ok(())
    }
}
