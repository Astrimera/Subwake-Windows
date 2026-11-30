//! External CLI / ACP (Agent Client Protocol) optional worker integration with
//! crash-safe `session/load` resumption before retry.

use crate::error::{Fault, Result};
use crate::store::{Store, emit};
use crate::types::{id, nonempty, now};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

const VALID_KINDS: &[&str] = &["claude", "codex", "gemini", "opencode", "custom"];

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct AcpWorker {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub command: String,
    pub args_json: String,
    pub enabled: bool,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct AcpSessionRecord {
    pub task_id: String,
    pub worker_id: String,
    pub external_session_id: String,
    pub last_checkpoint: Option<String>,
    pub updated_at: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AcpWorkerInput {
    pub name: String,
    pub kind: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize)]
pub struct DetectedCliAgent {
    pub kind: String,
    pub name: String,
    pub command: String,
    pub available: bool,
}

/// Detects locally installed external coding CLI agents on PATH without executing user code.
pub fn detect_local_cli_agents() -> Vec<DetectedCliAgent> {
    let specs = [
        ("claude", "Claude Code CLI", "claude"),
        ("codex", "OpenAI Codex CLI", "codex"),
        ("gemini", "Gemini CLI", "gemini"),
        ("opencode", "OpenCode CLI", "opencode"),
    ];
    specs
        .into_iter()
        .map(|(kind, name, bin)| {
            let found = find_on_path(bin);
            let available = found.is_some();
            DetectedCliAgent {
                kind: kind.into(),
                name: name.into(),
                command: found.unwrap_or_else(|| bin.into()),
                available,
            }
        })
        .collect()
}

fn find_on_path(bin: &str) -> Option<String> {
    let path_var = std::env::var_os("PATH")?;
    let exts: &[&str] = if cfg!(windows) {
        &["", ".exe", ".cmd", ".bat"]
    } else {
        &[""]
    };
    for dir in std::env::split_paths(&path_var) {
        for ext in exts {
            let candidate = dir.join(format!("{bin}{ext}"));
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    None
}

#[derive(Clone, Debug, Serialize)]
pub struct AcpTurnOutcome {
    pub external_session_id: String,
    pub resumed_existing_session: bool,
    pub output_text: String,
}

/// Runs one ACP JSON-RPC 2.0 stdio turn against an external CLI agent.
///
/// Idempotent resume discipline: if `existing_session_id` is present for this task,
/// sends `session/load` first to inspect and continue inside the original session
/// instead of spawning a duplicate fresh session that could replay side effects.
pub async fn run_acp_turn(
    command: &str,
    args: &[String],
    cwd: &Path,
    prompt: &str,
    existing_session_id: Option<&str>,
    timeout: Duration,
) -> Result<AcpTurnOutcome> {
    nonempty(command, 512, "ACP command")?;
    let mut cmd = Command::new(command);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| Fault::upstream(format!("failed to start ACP worker `{command}`: {e}")))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| Fault::internal("missing ACP stdin"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| Fault::internal("missing ACP stdout"))?;
    let mut reader = BufReader::new(stdout).lines();

    let exec = async {
        // 1. JSON-RPC initialize
        rpc_call(
            &mut stdin,
            &mut reader,
            1,
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientInfo": { "name": "subwake", "version": env!("CARGO_PKG_VERSION") }
            }),
        )
        .await?;

        // 2. Prefer session/load when resuming an existing side-effecting task
        let (session_id, resumed) = if let Some(existing) = existing_session_id {
            match rpc_call(
                &mut stdin,
                &mut reader,
                2,
                "session/load",
                json!({
                    "sessionId": existing,
                    "cwd": cwd.to_string_lossy()
                }),
            )
            .await
            {
                Ok(res) => {
                    let sid = res
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .unwrap_or(existing)
                        .to_owned();
                    (sid, true)
                }
                Err(_) => {
                    let created = rpc_call(
                        &mut stdin,
                        &mut reader,
                        3,
                        "session/new",
                        json!({ "cwd": cwd.to_string_lossy() }),
                    )
                    .await?;
                    let sid = created
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .ok_or_else(|| Fault::upstream("ACP session/new returned no sessionId"))?
                        .to_owned();
                    (sid, false)
                }
            }
        } else {
            let created = rpc_call(
                &mut stdin,
                &mut reader,
                2,
                "session/new",
                json!({ "cwd": cwd.to_string_lossy() }),
            )
            .await?;
            let sid = created
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| Fault::upstream("ACP session/new returned no sessionId"))?
                .to_owned();
            (sid, false)
        };

        // 3. Execute session/prompt
        let prompt_res = rpc_call(
            &mut stdin,
            &mut reader,
            4,
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": prompt }]
            }),
        )
        .await?;
        let text = prompt_res
            .get("text")
            .or_else(|| prompt_res.get("output"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| prompt_res.to_string());

        Ok(AcpTurnOutcome {
            external_session_id: session_id,
            resumed_existing_session: resumed,
            output_text: text,
        })
    };

    let outcome = match tokio::time::timeout(timeout, exec).await {
        Ok(res) => res,
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(Fault::upstream("ACP worker timed out"));
        }
    };
    let _ = child.kill().await;
    let _ = child.wait().await;
    outcome
}

async fn rpc_call(
    stdin: &mut tokio::process::ChildStdin,
    lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    req_id: u64,
    method: &str,
    params: Value,
) -> Result<Value> {
    const MAX_SKIPPED_LINES: usize = 4096;
    const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
    let payload = json!({
        "jsonrpc": "2.0",
        "id": req_id,
        "method": method,
        "params": params
    });
    let mut line = serde_json::to_string(&payload)?;
    line.push('\n');
    stdin
        .write_all(line.as_bytes())
        .await
        .map_err(|e| Fault::upstream(format!("ACP write failed on {method}: {e}")))?;
    stdin
        .flush()
        .await
        .map_err(|e| Fault::upstream(format!("ACP flush failed on {method}: {e}")))?;

    let mut skipped = 0usize;
    loop {
        let Some(raw) = lines
            .next_line()
            .await
            .map_err(|e| Fault::upstream(format!("ACP read failed on {method}: {e}")))?
        else {
            return Err(Fault::upstream(format!(
                "ACP worker exited before replying to {method}"
            )));
        };
        if raw.len() > MAX_LINE_BYTES {
            return Err(Fault::upstream(format!(
                "ACP worker line exceeded size limit on {method}"
            )));
        }
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            skipped += 1;
            if skipped > MAX_SKIPPED_LINES {
                return Err(Fault::upstream(format!(
                    "ACP worker emitted too many non-JSON lines on {method}"
                )));
            }
            continue;
        };
        if msg.get("id").and_then(Value::as_u64) != Some(req_id) {
            // Skip asynchronous progress notifications until our response arrives.
            skipped += 1;
            if skipped > MAX_SKIPPED_LINES {
                return Err(Fault::upstream(format!(
                    "ACP worker exceeded notification limit waiting for {method}"
                )));
            }
            continue;
        }
        if let Some(err) = msg.get("error") {
            let reason = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("ACP error");
            return Err(Fault::upstream(format!("ACP {method} failed: {reason}")));
        }
        return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
    }
}

impl Store {
    pub async fn acp_workers(&self) -> Result<Vec<AcpWorker>> {
        Ok(
            sqlx::query_as("SELECT * FROM acp_workers ORDER BY updated_at DESC, id")
                .fetch_all(&self.pool)
                .await?,
        )
    }

    pub async fn save_acp_worker(&self, input: AcpWorkerInput) -> Result<AcpWorker> {
        let kind = input.kind.trim().to_ascii_lowercase();
        if !VALID_KINDS.contains(&kind.as_str()) {
            return Err(Fault::invalid(
                "ACP worker kind must be claude, codex, gemini, opencode, or custom",
            ));
        }
        nonempty(&input.name, 120, "worker name")?;
        nonempty(&input.command, 512, "worker command")?;
        let ts = now();
        let mut tx = self.write().await?;
        let row: AcpWorker = sqlx::query_as(
            "INSERT INTO acp_workers (id, name, kind, command, args_json, enabled, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *",
        )
        .bind(id())
        .bind(input.name.trim())
        .bind(&kind)
        .bind(input.command.trim())
        .bind(serde_json::to_string(&input.args)?)
        .bind(if input.enabled { 1 } else { 0 })
        .bind(ts)
        .fetch_one(&mut *tx)
        .await?;
        emit(&mut tx, "acp_workers.changed", json!({"id": row.id})).await?;
        self.commit(tx).await?;
        Ok(row)
    }

    pub async fn delete_acp_worker(&self, worker_id: &str) -> Result<()> {
        let mut tx = self.write().await?;
        let rows = sqlx::query("DELETE FROM acp_workers WHERE id = ?")
            .bind(worker_id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        if rows == 0 {
            return Err(Fault::missing("acp worker"));
        }
        emit(&mut tx, "acp_workers.changed", json!({"id": worker_id})).await?;
        self.commit(tx).await
    }

    pub async fn acp_session(&self, task_id: &str) -> Result<Option<AcpSessionRecord>> {
        Ok(
            sqlx::query_as("SELECT * FROM acp_sessions WHERE task_id = ?")
                .bind(task_id)
                .fetch_optional(&self.pool)
                .await?,
        )
    }

    pub async fn upsert_acp_session(
        &self,
        task_id: &str,
        worker_id: &str,
        external_session_id: &str,
        last_checkpoint: Option<&str>,
    ) -> Result<()> {
        let mut tx = self.write().await?;
        sqlx::query(
            "INSERT INTO acp_sessions (task_id, worker_id, external_session_id, last_checkpoint, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(task_id) DO UPDATE SET
                 worker_id=excluded.worker_id,
                 external_session_id=excluded.external_session_id,
                 last_checkpoint=excluded.last_checkpoint,
                 updated_at=excluded.updated_at",
        )
        .bind(task_id)
        .bind(worker_id)
        .bind(external_session_id)
        .bind(last_checkpoint)
        .bind(now())
        .execute(&mut *tx)
        .await?;
        self.commit(tx).await
    }
}
