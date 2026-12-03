use super::Service;
use crate::error::{Fault, Result};
use crate::store::PendingCall;
use crate::types::{Chat, Run, nonempty};
use serde::Deserialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

pub(crate) fn installed_launcher() -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    let exe = std::env::current_exe().ok()?;
    let backend = exe.parent()?;
    if !exe.file_name()?.eq_ignore_ascii_case("subwake-backend.exe")
        || !backend.file_name()?.eq_ignore_ascii_case("backend")
    {
        return None;
    }
    let root = backend.parent()?;
    let launcher = root.join("Subwake.exe");
    (launcher.is_file() && root.join("app/SubwakeApp.exe").is_file()).then_some(launcher)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RestartArgs {
    continuation: String,
    staged_backend: Option<PathBuf>,
    expected_sha256: Option<String>,
}

impl Service {
    pub(super) async fn restart_desktop(
        &self,
        run: &Run,
        chat: &Chat,
        call: &PendingCall,
        args: Value,
    ) -> Result<()> {
        let args: RestartArgs = serde_json::from_value(args)
            .map_err(|_| Fault::invalid("invalid restart_subwake arguments"))?;
        nonempty(&args.continuation, 2048, "restart continuation")?;
        let launcher = installed_launcher().ok_or_else(|| {
            Fault::invalid("restart_subwake requires the installed Windows desktop")
        })?;
        let expected = args
            .expected_sha256
            .map(|digest| digest.to_ascii_lowercase());
        let candidate = match (args.staged_backend, &expected) {
            (None, None) => None,
            (Some(path), Some(hash))
                if path.is_absolute()
                    && hash.len() == 64
                    && hash.bytes().all(|b| b.is_ascii_hexdigit()) =>
            {
                let path = dunce::canonicalize(path)
                    .map_err(|_| Fault::invalid("staged backend file does not exist"))?;
                let (_, scope) = self.store.execution_policy(run).await?;
                if !scope.full_access && !path.starts_with(self.store.workspace(chat).await?) {
                    return Err(Fault::invalid(
                        "stage the backend inside the assigned project",
                    ));
                }
                Some(path)
            }
            _ => {
                return Err(Fault::invalid(
                    "pass both an absolute staged_backend path and its SHA-256, or omit both",
                ));
            }
        };
        let lock = self.store.operation_lock("desktop-restart").await;
        let _guard = lock
            .try_lock()
            .map_err(|_| Fault::conflict("another restart is in progress"))?;
        let mut helper = Command::new(&launcher);
        helper
            .arg("--agent-restart")
            .arg(std::process::id().to_string())
            .arg(&call.id);
        if let Some(path) = candidate {
            helper.arg(path);
        }
        helper
            .env("SUBWAKE_DATA_DIR", &self.store.root)
            .current_dir(launcher.parent().unwrap_or(Path::new(".")))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        helper.creation_flags(0x0800_0000);
        // The helper must survive the backend. Before COMMIT, EOF aborts it.
        let mut helper = helper
            .spawn()
            .map_err(|_| Fault::invalid("could not start desktop restart helper"))?;
        let output = helper
            .stdout
            .take()
            .ok_or_else(|| Fault::internal("restart helper stdout missing"))?;
        let mut line = String::new();
        let n = tokio::time::timeout(
            Duration::from_secs(30),
            BufReader::new(output.take(2048)).read_line(&mut line),
        )
        .await
        .map_err(|_| Fault::conflict("desktop restart helper did not become ready"))?
        .map_err(|_| Fault::conflict("desktop restart handshake failed"))?;
        if n == 0 || !line.ends_with('\n') {
            return Err(Fault::conflict(
                "the installed launcher did not acknowledge the restart",
            ));
        }
        let ready = line.trim_end_matches(['\r', '\n']);
        let expected_reply = expected
            .as_ref()
            .map_or_else(|| "READY".into(), |hash| format!("READY {hash}"));
        if ready != expected_reply {
            let detail = ready
                .strip_prefix("ERROR ")
                .unwrap_or("restart helper rejected request or staged SHA-256 differs");
            return Err(Fault::conflict(detail.to_owned()));
        }
        let mut input = helper
            .stdin
            .take()
            .ok_or_else(|| Fault::internal("restart helper stdin missing"))?;
        self.store
            .prepare_app_restart(run, call, &args.continuation, expected.as_deref())
            .await?;
        input
            .write_all(b"COMMIT\n")
            .await
            .map_err(|_| Fault::conflict("restart helper disconnected before commit"))?;
        self.shutdown.cancel();
        Ok(())
    }
}
