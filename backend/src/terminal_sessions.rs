//! Persistent background and interactive terminal sessions (`exec_command`,
//! `write_stdin`, `kill_process`).
//!
//! Mirrors Codex's `unified_exec` / Claude Code's background Bash lifecycle:
//! commands run in a kill-on-close `ProcessTree` with piped interactive stdin,
//! continuously drained stdout/stderr ring buffers, optional spill-to-disk for
//! oversized logs, and non-destructive `yield_time_ms` handoff so long-running
//! builds, test suites, or dev servers stay alive across turns.

use crate::error::{Fault, Result};
use crate::process::ProcessTree;
use crate::process::interactive;
use crate::codex_mode::config::CodexSandboxMode;
use crate::process::output_logs::{self, LogRedactor};
use crate::types::{id, now};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::sync::{Mutex, Notify};

const MAX_SESSIONS: usize = 64;
const DEFAULT_MAX_OUTPUT_BYTES: usize = 24 * 1024;
const SPILL_THRESHOLD_BYTES: usize = 24 * 1024;

#[derive(Clone, Debug, Serialize)]
pub struct SessionSummary {
    pub session_id: String,
    pub chat_id: String,
    pub command: String,
    pub workdir: String,
    pub status: String,
    pub exit_code: Option<i32>,
    pub started_at: i64,
    pub total_output_bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_file: Option<String>,
}

struct OutputRing {
    /// Only sanitized output enters the rolling buffer or the tool response.
    buf: VecDeque<u8>,
    /// Absolute byte offset corresponding to `buf[0]`.
    base_offset: usize,
    /// Absolute byte offset of the last unread byte returned to the caller.
    read_cursor: usize,
    /// Total bytes written since session start.
    total_bytes: usize,
    /// Optional disk log path once output exceeded `SPILL_THRESHOLD_BYTES`.
    spill_path: Option<PathBuf>,
    spill_root: PathBuf,
    chat_id: String,
    session_id: String,
    dirty: bool,
}

impl OutputRing {
    fn new(spill_root: PathBuf, chat_id: String, session_id: String) -> Self {
        Self {
            buf: VecDeque::new(),
            base_offset: 0,
            read_cursor: 0,
            total_bytes: 0,
            spill_path: None,
            spill_root,
            chat_id,
            session_id,
            dirty: false,
        }
    }

    fn push(&mut self, byte_count: usize, safe: &[u8]) {
        self.total_bytes = self.total_bytes.saturating_add(byte_count);
        if !safe.is_empty() {
            let keep = safe.len().min(output_logs::FILE_BYTES);
            let drop = (self.buf.len() + keep).saturating_sub(output_logs::FILE_BYTES);
            self.buf.drain(..drop);
            self.buf.extend(&safe[safe.len() - keep..]);
            self.base_offset = self.base_offset.saturating_add(drop + safe.len() - keep);
            self.dirty = true;
        }
    }

    // Publish a bounded rolling log on poll and exit; output floods cannot trigger disk writes.
    async fn save_snapshot(&mut self) {
        if self.total_bytes <= SPILL_THRESHOLD_BYTES || self.buf.is_empty() {
            return;
        }
        if !self.dirty && self.spill_path.as_ref().is_some_and(|p| p.is_file()) {
            return;
        }
        let root = self.spill_root.clone();
        let scope = self.chat_id.clone();
        let key = self.session_id.clone();
        let safe = self.buf.iter().copied().collect::<Vec<_>>();
        self.spill_path = tokio::task::spawn_blocking(move || output_logs::snapshot(&root, &scope, &key, &safe))
            .await.ok().and_then(Result::ok);
        self.dirty = self.spill_path.is_none();
    }

    /// Consume unread bytes since `read_cursor`, returning `(rendered_text, truncated, spill_path)`.
    fn take_unread(&mut self, max_bytes: usize) -> (String, bool, Option<String>) {
        let start = self.read_cursor.saturating_sub(self.base_offset).min(self.buf.len());
        let dropped_before = self.base_offset.saturating_sub(self.read_cursor);
        self.read_cursor = self.base_offset + self.buf.len();
        let unread = &self.buf.make_contiguous()[start..];

        let spill = self
            .spill_path
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned());

        if dropped_before == 0 && unread.len() <= max_bytes {
            return (
                String::from_utf8_lossy(unread).into_owned(),
                false,
                spill,
            );
        }

        // Preserve 1/3 head + omission marker + 2/3 tail of the unread slice.
        let cap = max_bytes.clamp(512, 96 * 1024);
        let head_cap = cap / 3;
        let tail_cap = cap.saturating_sub(head_cap);
        let omitted = dropped_before + unread.len().saturating_sub(head_cap + tail_cap);
        let marker = format!("\n...[{} bytes omitted]...\n", omitted);
        let mut out = Vec::with_capacity(cap + marker.len());
        if dropped_before == 0 {
            let head_end = head_cap.min(unread.len());
            out.extend_from_slice(&unread[..head_end]);
            out.extend_from_slice(marker.as_bytes());
            let tail_start = unread.len().saturating_sub(tail_cap).max(head_end);
            out.extend_from_slice(&unread[tail_start..]);
        } else {
            out.extend_from_slice(marker.as_bytes());
            let tail_start = unread.len().saturating_sub(cap);
            out.extend_from_slice(&unread[tail_start..]);
        }
        (String::from_utf8_lossy(&out).into_owned(), true, spill)
    }
}

#[derive(Clone, Debug)]
struct ExitInfo {
    success: bool,
    code: Option<i32>,
    error: Option<Fault>,
}

struct ManagedSession {
    id: String,
    chat_id: String,
    command: String,
    workdir: PathBuf,
    started_at: i64,
    stdin: Mutex<Option<interactive::Input>>,
    output: Arc<Mutex<OutputRing>>,
    exit: Arc<Mutex<Option<ExitInfo>>>,
    exit_notify: Arc<Notify>,
    mode: CodexSandboxMode,
    lifetime: interactive::Lifetime,
}

impl ManagedSession {
    async fn summary(&self) -> SessionSummary {
        let exit = self.exit.lock().await.clone();
        let out = self.output.lock().await;
        SessionSummary {
            session_id: self.id.clone(),
            chat_id: self.chat_id.clone(),
            command: self.command.clone(),
            workdir: self.workdir.to_string_lossy().into_owned(),
            status: if exit.is_some() { "exited" } else { "running" }.into(),
            exit_code: exit.and_then(|e| e.code),
            started_at: self.started_at,
            total_output_bytes: out.total_bytes,
            output_file: out
                .spill_path
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
        }
    }

    async fn kill(&self) {
        self.lifetime.0.cancel();
        self.stdin.lock().await.take();
    }
}

#[derive(Clone, Default)]
pub struct TerminalManager {
    sessions: Arc<Mutex<HashMap<String, Arc<ManagedSession>>>>,
}

impl TerminalManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn exec_command(
        &self,
        chat_id: &str,
        root: &Path,
        command: &str,
        yield_time_ms: u64,
        max_output_bytes: usize,
        spill_root: &Path,
        mode: &CodexSandboxMode,
        grant: Arc<tokio_util::sync::CancellationToken>,
    ) -> Result<Value> {
        // Evict completed sessions first if near capacity.
        self.evict_finished_if_needed().await?;

        let session_id = format!("term-{}", id());
        let root = dunce::canonicalize(root).map_err(Fault::internal)?;
        let proc = match mode {
            CodexSandboxMode::DangerFullAccess => interactive::Process::host(grant, || spawn_interactive_shell(&root, command))?,
            _ => interactive::Process::restricted(mode, &root, command, grant).await?,
        };
        let abort_on_drop = proc.lifetime.0.as_ref().clone().drop_guard();

        let output = Arc::new(Mutex::new(OutputRing::new(spill_root.into(), chat_id.into(), session_id.clone())));
        let exit = Arc::new(Mutex::new(None));
        let exit_notify = Arc::new(Notify::new());
        let stdout_done = tokio::spawn(drain_pipe(proc.stdout, output.clone()));
        let stderr_done = tokio::spawn(drain_pipe(proc.stderr, output.clone()));
        {
            let exit = exit.clone();
            let exit_notify = exit_notify.clone();
            let finished_output = output.clone();
            tokio::spawn(async move {
                let status = proc.wait.await.map_err(Fault::internal).and_then(|r| r);
                let _ = tokio::join!(stdout_done, stderr_done);
                finished_output.lock().await.save_snapshot().await;
                let info = match status {
                    Ok(code) => ExitInfo {
                        success: code == 0,
                        code: Some(code),
                        error: None,
                    },
                    Err(err) => ExitInfo {
                        success: false,
                        code: None,
                        error: Some(err),
                    },
                };
                *exit.lock().await = Some(info);
                exit_notify.notify_waiters();
            });
        }

        let managed = Arc::new(ManagedSession {
            id: session_id.clone(),
            chat_id: chat_id.to_owned(),
            command: String::from_utf8_lossy(&output_logs::sanitized(command.as_bytes())).into_owned(),
            workdir: root,
            started_at: now(),
            stdin: Mutex::new(Some(proc.stdin)),
            output,
            exit,
            exit_notify,
            mode: mode.clone(),
            lifetime: proc.lifetime,
        });

        self.sessions
            .lock()
            .await
            .insert(session_id.clone(), managed.clone());

        let yield_ms = yield_time_ms.clamp(250, 30_000);
        let cap = if max_output_bytes == 0 {
            DEFAULT_MAX_OUTPUT_BYTES
        } else {
            max_output_bytes.clamp(1024, 96 * 1024)
        };
        let result = self.wait_and_snapshot(&managed, Duration::from_millis(yield_ms), cap).await;
        abort_on_drop.disarm();
        result
    }

    pub async fn write_stdin(
        &self,
        chat_id: &str,
        session_id: &str,
        chars: &str,
        eof: bool,
        yield_time_ms: u64,
        max_output_bytes: usize,
        mode: &CodexSandboxMode,
        workspace: Option<&Path>,
    ) -> Result<Value> {
        let managed = self.require_owned(chat_id, session_id).await?;
        if !interactive::within_scope(&managed.mode, &managed.workdir, mode, workspace) {
            managed.kill().await;
            self.sessions.lock().await.remove(session_id);
            return Err(Fault::invalid("terminal stopped because its original permissions exceed the current scope"));
        }
        let abort_on_drop = managed.lifetime.0.as_ref().clone().drop_guard();
        if chars == "\u{0003}" {
            // Ctrl+C on piped shell: cleanly terminate process tree.
            managed.kill().await;
        } else if !chars.is_empty() {
            let mut stdin_guard = managed.stdin.lock().await;
            if let Some(stdin) = stdin_guard.as_mut() {
                tokio::select! {
                    biased;
                    _ = managed.lifetime.0.cancelled() => return Err(Fault::conflict("terminal stopped")),
                    r = async { stdin.write_all(chars.as_bytes()).await?; stdin.flush().await } => r.map_err(Fault::internal)?,
                }
            } else {
                return Err(Fault::conflict("terminal session stdin is already closed"));
            }
        }
        if eof {
            managed.stdin.lock().await.take();
        }
        let yield_ms = yield_time_ms.clamp(250, 30_000);
        let cap = if max_output_bytes == 0 {
            DEFAULT_MAX_OUTPUT_BYTES
        } else {
            max_output_bytes.clamp(1024, 96 * 1024)
        };
        let result = self.wait_and_snapshot(&managed, Duration::from_millis(yield_ms), cap).await;
        abort_on_drop.disarm();
        result
    }

    pub async fn kill_process(&self, chat_id: &str, session_id: &str) -> Result<Value> {
        let managed = self.require_owned(chat_id, session_id).await?;
        managed.kill().await;
        self.sessions.lock().await.remove(session_id);
        Ok(json!({
            "ok": true,
            "session_id": session_id,
            "terminated": true
        }))
    }

    pub async fn list_sessions(&self, chat_id: Option<&str>) -> Vec<SessionSummary> {
        let list: Vec<Arc<ManagedSession>> = {
            let guard = self.sessions.lock().await;
            guard
                .values()
                .filter(|s| chat_id.is_none_or(|cid| s.chat_id == cid))
                .cloned()
                .collect()
        };
        let mut summaries = Vec::with_capacity(list.len());
        for s in list {
            summaries.push(s.summary().await);
        }
        summaries.sort_by_key(|s| s.started_at);
        summaries
    }

    pub async fn shutdown_all(&self) {
        let all: Vec<Arc<ManagedSession>> = self
            .sessions
            .lock()
            .await
            .drain()
            .map(|(_, v)| v)
            .collect();
        for session in all {
            session.kill().await;
        }
    }

    async fn require_owned(&self, chat_id: &str, session_id: &str) -> Result<Arc<ManagedSession>> {
        let session = self
            .sessions
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| Fault::missing("terminal session"))?;
        if session.chat_id != chat_id {
            return Err(Fault::invalid(
                "terminal session belongs to another chat",
            ));
        }
        Ok(session)
    }

    async fn evict_finished_if_needed(&self) -> Result<()> {
        let mut guard = self.sessions.lock().await;
        if guard.len() < MAX_SESSIONS {
            return Ok(());
        }
        let mut finished = Vec::new();
        for (k, v) in guard.iter() {
            if v.exit.lock().await.is_some() {
                finished.push(k.clone());
            }
        }
        for key in finished {
            guard.remove(&key);
        }
        if guard.len() >= MAX_SESSIONS {
            return Err(Fault::conflict(format!(
                "maximum concurrent background terminal sessions ({MAX_SESSIONS}) reached; terminate an idle session with kill_process first"
            )));
        }
        Ok(())
    }

    async fn wait_and_snapshot(
        &self,
        managed: &Arc<ManagedSession>,
        wait: Duration,
        max_bytes: usize,
    ) -> Result<Value> {
        if managed.exit.lock().await.is_none() {
            let notified = managed.exit_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if managed.exit.lock().await.is_none() {
                let _ = tokio::time::timeout(wait, notified).await;
            }
        }
        let exit_info = managed.exit.lock().await.clone();
        let (output_text, truncated, spill_file) = {
            let mut out = managed.output.lock().await;
            out.save_snapshot().await;
            out.take_unread(max_bytes)
        };
        if let Some(info) = exit_info {
            self.sessions.lock().await.remove(&managed.id);
            let mut val = json!({
                "ok": info.success,
                "status": "exited",
                "session_id": managed.id,
                "exit_code": info.code,
                "output": output_text,
                "output_truncated": truncated,
            });
            if let Some(path) = spill_file {
                val["output_file"] = json!(path);
            }
            if let Some(error) = info.error {
                val["error"] = json!(error.message);
                val["error_code"] = json!(error.code);
            }
            Ok(val)
        } else {
            let mut val = json!({
                "ok": true,
                "status": "running",
                "session_id": managed.id,
                "output": output_text,
                "output_truncated": truncated,
                "hint": "Process is still running in the background. Call write_stdin(session_id=...) to send input or poll new output, or kill_process(session_id=...) to stop it."
            });
            if let Some(path) = spill_file {
                val["output_file"] = json!(path);
            }
            Ok(val)
        }
    }
}

async fn drain_pipe(mut pipe: impl AsyncRead + Unpin, output: Arc<Mutex<OutputRing>>) {
    let mut buf = [0u8; 4096];
    let mut redactor = LogRedactor::default();
    let mut safe = Vec::new();
    loop {
        safe.clear();
        match pipe.read(&mut buf).await {
            Ok(0) | Err(_) => {
                redactor.flush(&mut safe);
                output.lock().await.push(0, &safe);
                break;
            }
            Ok(n) => {
                redactor.push(&buf[..n], &mut safe);
                redactor.flush_prompt(&mut safe);
                output.lock().await.push(n, &safe);
            }
        }
    }
}

fn spawn_interactive_shell(root: &Path, script: &str) -> Result<(tokio::process::Child, ProcessTree)> {
    #[cfg(windows)]
    let mut command = {
        let powershell = crate::process::windows_system_dir()?
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        let mut command = crate::process::command(powershell);
        let wrapped = format!(
            "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding = [Console]::OutputEncoding; $OutputEncoding = [Console]::OutputEncoding;\n{script}"
        );
        command.args(["-NoLogo", "-NoProfile", "-Command", &wrapped]);
        command
    };
    #[cfg(unix)]
    let mut command = {
        let mut command = crate::process::command("/bin/sh");
        command.args(["-c", script]);
        command
    };
    command
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::process::spawn(&mut command)
}

#[cfg(test)]
mod interactive_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn oversized_terminal_log_is_readable_bounded_and_sanitized() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = dunce::canonicalize(tmp.path())?;
        let output = Arc::new(Mutex::new(OutputRing::new(root, "scope".into(), "term-test".into())));
        let mut lines = "compiling project sources\n".repeat(60_000);
        lines.push_str("password=fixture-secret\nBuild completed successfully\n");
        drain_pipe(lines.as_bytes(), output.clone()).await;
        let mut ring = output.lock().await;
        ring.save_snapshot().await;
        let (inline, truncated, file) = ring.take_unread(4096);
        assert!(truncated && inline.contains("Build completed successfully"));
        let bytes = std::fs::read(file.expect("large outputs have an on-disk diagnostic snapshot"))?;
        assert_eq!(bytes.len(), output_logs::FILE_BYTES);
        let retained = String::from_utf8(bytes)?;
        assert!(retained.contains("compiling project sources") && retained.ends_with("Build completed successfully\n"));
        assert!(!retained.contains("fixture-secret") && !inline.contains("fixture-secret"));
        Ok(())
    }

    #[tokio::test]
    async fn completed_commands_return_a_readable_log_in_an_isolated_profile() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = dunce::canonicalize(tmp.path())?;
        #[cfg(windows)]
        let cmd = "1..1500 | ForEach-Object { Write-Output 'compiling source modules' }; Write-Output 'password=sample-only'; Write-Output 'COMPLETE'";
        #[cfg(unix)]
        let cmd = "i=0; while [ $i -lt 1500 ]; do echo 'compiling source modules'; i=$((i + 1)); done; echo 'password=sample-only'; echo COMPLETE";
        let mgr = TerminalManager::new();
        let terminal = mgr.exec_command("chat", &root, cmd, 30_000, 1024, &root, &CodexSandboxMode::DangerFullAccess, Arc::default()).await?;
        let mut foreground = crate::process::shell(&root, cmd, 30).await?;
        crate::process::spill_oversized_output(&root, "run", "call", &mut foreground);
        for result in [&terminal, &foreground] {
            assert_eq!(result["ok"], true, "{result}");
            let path = result["output_file"].as_str().expect("expected output_file");
            let log = std::fs::read_to_string(path)?;
            assert!(log.contains("compiling source modules") && log.contains("COMPLETE"));
            assert!(log.contains("[REDACTED]") && !log.contains("sample-only"));
        }
        Ok(())
    }

    #[tokio::test]
    async fn exec_command_yields_background_session_and_supports_kill() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let mgr = TerminalManager::new();
        #[cfg(windows)]
        let cmd = "Write-Output 'READY'; Start-Sleep -Seconds 30";
        #[cfg(unix)]
        let cmd = "echo READY; sleep 30";

        let started = mgr
            .exec_command("chat-1", temp.path(), cmd, 800, 16 * 1024, temp.path(), &CodexSandboxMode::DangerFullAccess, Arc::default())
            .await?;
        assert_eq!(started["status"], "running", "{started}");
        let sid = started["session_id"].as_str().unwrap().to_owned();
        assert_eq!(mgr.list_sessions(Some("chat-1")).await.len(), 1);

        let killed = mgr.kill_process("chat-1", &sid).await?;
        assert_eq!(killed["terminated"], true);
        assert!(mgr.list_sessions(Some("chat-1")).await.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn exec_command_completes_fast_command_synchronously() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let mgr = TerminalManager::new();
        let res = mgr
            .exec_command(
                "chat-1",
                temp.path(),
                "echo hello_subwake_term",
                5_000,
                16 * 1024,
                temp.path(),
                &CodexSandboxMode::DangerFullAccess,
                Arc::default(),
            )
            .await?;
        assert_eq!(res["status"], "exited", "{res}");
        assert_eq!(res["ok"], true);
        assert!(res["output"].as_str().unwrap_or("").contains("hello_subwake_term"));
        assert!(mgr.list_sessions(Some("chat-1")).await.is_empty());
        Ok(())
    }
}
