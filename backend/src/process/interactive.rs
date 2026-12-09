use crate::codex_mode::config::CodexSandboxMode;
use crate::error::{Fault, Result};
use std::path::Path;
use std::sync::Arc;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

pub(crate) type Input = Box<dyn AsyncWrite + Unpin + Send>;
pub(crate) type Output = Box<dyn AsyncRead + Unpin + Send>;

pub(crate) struct Process {
    pub stdin: Input,
    pub stdout: Output,
    pub stderr: Output,
    pub wait: JoinHandle<Result<i32>>,
    pub lifetime: Lifetime,
}

pub(crate) struct Lifetime(pub Arc<CancellationToken>);

impl Drop for Lifetime {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

impl Process {
    pub(crate) async fn restricted(
        mode: &CodexSandboxMode,
        root: &Path,
        script: &str,
        grant: Arc<CancellationToken>,
    ) -> Result<Self> {
        let lifetime = Lifetime(grant);
        let child = crate::review_sandbox::spawn_interactive(
            mode,
            root,
            script,
            lifetime.0.as_ref().clone(),
        )
        .await?;
        if child.cancel.is_cancelled() {
            return Err(Fault::conflict("terminal permissions changed during launch"));
        }
        Ok(Self {
            stdin: Box::new(child.stdin),
            stdout: Box::new(child.stdout),
            stderr: Box::new(child.stderr),
            wait: child.wait,
            lifetime,
        })
    }

    pub(crate) fn host(
        grant: Arc<CancellationToken>,
        spawn: impl FnOnce() -> Result<(tokio::process::Child, super::ProcessTree)>,
    ) -> Result<Self> {
        if grant.is_cancelled() {
            return Err(Fault::conflict(
                "terminal permissions changed before launch",
            ));
        }
        let lifetime = Lifetime(grant);
        let (mut child, tree) = spawn()?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| Fault::internal("missing terminal stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| Fault::internal("missing terminal stdout"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| Fault::internal("missing terminal stderr"))?;
        let cancel = lifetime.0.clone();
        let wait = tokio::spawn(async move {
            let status = tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    drop(tree);
                    let _ = child.start_kill();
                    child.wait().await
                }
                status = child.wait() => status,
            }
            .map_err(Fault::internal)?;
            Ok(status.code().unwrap_or(-1))
        });
        Ok(Self {
            stdin: Box::new(stdin),
            stdout: Box::new(stdout),
            stderr: Box::new(stderr),
            wait,
            lifetime,
        })
    }
}

pub(crate) fn within_scope(
    start: &CodexSandboxMode,
    cwd: &Path,
    current: &CodexSandboxMode,
    root: Option<&Path>,
) -> bool {
    use CodexSandboxMode::*;
    if *current == DangerFullAccess {
        return true;
    }
    if *start == DangerFullAccess || (*current == ReadOnly && *start == WorkspaceWrite) {
        return false;
    }
    root.and_then(|r| dunce::canonicalize(r).ok())
        .is_some_and(|r| cwd.starts_with(r))
}
