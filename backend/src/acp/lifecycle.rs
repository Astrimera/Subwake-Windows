use super::adapters::{
    CliRunParams, EffectiveProtocol, build_cli_command, build_cli_invocation, effective_protocol,
    resolve_acp_command_and_args,
};
use super::protocol::{prompt_output, rpc_call, rpc_call_streaming};
use super::stream_parser::{StreamAccumulator, strip_ansi};
use super::{AcpSessionRecord, AcpTurnOutcome, AcpWorker};
use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::{Run, nonempty, now};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

const MAX_STDERR_CAPTURE: usize = 16 * 1024;
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Debug, Default)]
pub(crate) struct CliTurnOptions {
    pub read_only: bool,
    pub model_override: Option<String>,
    pub resume_after_interruption: bool,
}

impl Store {
    #[allow(dead_code, clippy::too_many_arguments)]
    pub(crate) async fn run_acp_turn(
        &self,
        worker_id: &str,
        project_id: &str,
        root: &std::path::Path,
        task_id: &str,
        prompt: &str,
        resume_after_interruption: bool,
        timeout: Duration,
    ) -> Result<AcpTurnOutcome> {
        self.run_acp_turn_with_options(
            None,
            worker_id,
            project_id,
            root,
            task_id,
            prompt,
            CliTurnOptions {
                read_only: false,
                model_override: None,
                resume_after_interruption,
            },
            timeout,
        )
        .await
    }

    #[allow(dead_code, clippy::too_many_arguments)]
    pub(crate) async fn run_acp_turn_for_run(
        &self,
        run: Option<&Run>,
        worker_id: &str,
        project_id: &str,
        root: &std::path::Path,
        task_id: &str,
        prompt: &str,
        resume_after_interruption: bool,
        timeout: Duration,
    ) -> Result<AcpTurnOutcome> {
        self.run_acp_turn_with_options(
            run,
            worker_id,
            project_id,
            root,
            task_id,
            prompt,
            CliTurnOptions {
                read_only: false,
                model_override: None,
                resume_after_interruption,
            },
            timeout,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn run_acp_turn_with_options(
        &self,
        run: Option<&Run>,
        worker_id: &str,
        project_id: &str,
        root: &std::path::Path,
        task_id: &str,
        prompt: &str,
        opts: CliTurnOptions,
        timeout: Duration,
    ) -> Result<AcpTurnOutcome> {
        nonempty(task_id, 512, "ACP task ID")?;
        let _guard = self
            .operation_lock(&format!("acp:{task_id}"))
            .await
            .try_lock_owned()
            .map_err(|_| Fault::conflict("an external CLI turn for this task is already running"))?;
        let existing = self.acp_session(task_id).await?;
        let worker = self.enabled_acp_worker(worker_id).await?;
        let prompt_hash = format!("{:x}", Sha256::digest(prompt.as_bytes()));
        if let Some(session) = &existing {
            verify_scope(session, &worker, project_id)?;
            if let Some(pending) = &session.pending_prompt_hash {
                if !opts.resume_after_interruption || pending == &prompt_hash {
                    return Err(uncertain(task_id));
                }
            }
        }

        match effective_protocol(&worker.kind, &worker.protocol) {
            EffectiveProtocol::Acp => {
                self.execute_acp_protocol_turn(
                    run,
                    &worker,
                    existing.as_ref(),
                    project_id,
                    root,
                    task_id,
                    prompt,
                    &prompt_hash,
                    timeout,
                )
                .await
            }
            EffectiveProtocol::Cli => {
                self.execute_native_cli_turn(
                    run,
                    &worker,
                    existing.as_ref(),
                    project_id,
                    root,
                    task_id,
                    prompt,
                    &prompt_hash,
                    &opts,
                    timeout,
                )
                .await
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_acp_protocol_turn(
        &self,
        run: Option<&Run>,
        worker: &AcpWorker,
        existing: Option<&AcpSessionRecord>,
        project_id: &str,
        root: &std::path::Path,
        task_id: &str,
        prompt: &str,
        prompt_hash: &str,
        timeout: Duration,
    ) -> Result<AcpTurnOutcome> {
        let user_args = worker.parsed_args();
        let (program, args) = resolve_acp_command_and_args(&worker.kind, &worker.command, &user_args);
        let extra_env = worker.parsed_env();
        let mut cmd = build_cli_command(&program, &extra_env);
        cmd.args(args)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let (mut child, tree) = crate::process::spawn(&mut cmd)?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| Fault::internal("missing ACP stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| Fault::internal("missing ACP stdout"))?;
        let stderr = child.stderr.take();
        let stderr_task = tokio::spawn(async move {
            let mut buf = Vec::new();
            if let Some(err_stream) = stderr {
                let _ = err_stream.take(MAX_STDERR_CAPTURE as u64).read_to_end(&mut buf).await;
            }
            buf
        });

        let mut reader = BufReader::new(stdout);
        let mut prompt_dispatched = false;
        let exec = async {
            rpc_call(
                None,
                &mut stdin,
                &mut reader,
                1,
                "initialize",
                json!({
                    "protocolVersion": 1, "clientCapabilities": {},
                    "clientInfo": { "name": "subwake", "version": env!("CARGO_PKG_VERSION") }
                }),
            )
            .await?;
            let session_id = match existing {
                Some(session) => {
                    let loaded = rpc_call(
                        None,
                        &mut stdin,
                        &mut reader,
                        2,
                        "session/load",
                        json!({
                            "sessionId": session.external_session_id,
                            "cwd": root,
                            "mcpServers": []
                        }),
                    )
                    .await?;
                    if let Some(id) = loaded.get("sessionId")
                        && id.as_str() != Some(session.external_session_id.as_str())
                    {
                        return Err(Fault::upstream("ACP worker loaded a different session"));
                    }
                    session.external_session_id.clone()
                }
                None => {
                    let created = rpc_call(
                        None,
                        &mut stdin,
                        &mut reader,
                        2,
                        "session/new",
                        json!({
                            "cwd": root,
                            "mcpServers": []
                        }),
                    )
                    .await?;
                    let sid = created
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .ok_or_else(|| Fault::upstream("ACP session/new returned no sessionId"))?;
                    sid.to_owned()
                }
            };
            self.mark_acp_pending(task_id, worker, project_id, &session_id, prompt_hash)
                .await?;
            prompt_dispatched = true;
            let result = rpc_call_streaming(
                Some(self),
                run,
                &mut stdin,
                &mut reader,
                3,
                "session/prompt",
                json!({
                    "sessionId": session_id,
                    "prompt": [{"type": "text", "text": prompt}]
                }),
            )
            .await?;
            let output_text = prompt_output(&result)?;
            Ok(AcpTurnOutcome {
                external_session_id: session_id,
                resumed_existing_session: existing.is_some(),
                output_text,
                protocol_used: "acp".into(),
            })
        };
        let result = tokio::time::timeout(timeout, exec)
            .await
            .unwrap_or_else(|_| Err(Fault::upstream_transport("ACP worker timed out")));
        drop(tree);
        let _ = child.kill().await;
        let _ = child.wait().await;
        let stderr_bytes = stderr_task.await.unwrap_or_default();
        let outcome = match result {
            Ok(outcome) => outcome,
            Err(mut fault) if !prompt_dispatched || fault.code == "acp_turn_stopped" => {
                let diag = format_stderr_snippet(&stderr_bytes);
                if !diag.is_empty() && !fault.message.contains(&diag) {
                    fault.message = format!("{} (stderr: {})", fault.message, diag);
                }
                return Err(fault);
            }
            Err(_) => return Err(uncertain(task_id)),
        };
        self.finish_acp_session(task_id, &outcome.external_session_id, &outcome.output_text)
            .await?;
        Ok(outcome)
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_native_cli_turn(
        &self,
        run: Option<&Run>,
        worker: &AcpWorker,
        existing: Option<&AcpSessionRecord>,
        project_id: &str,
        root: &std::path::Path,
        task_id: &str,
        prompt: &str,
        prompt_hash: &str,
        opts: &CliTurnOptions,
        timeout: Duration,
    ) -> Result<AcpTurnOutcome> {
        let full_access = self.global_permissions().await?.full_access;
        let user_args = worker.parsed_args();
        let model = opts
            .model_override
            .as_deref()
            .or(worker.model.as_deref());
        let invocation = build_cli_invocation(CliRunParams {
            kind: &worker.kind,
            command: &worker.command,
            user_args: &user_args,
            model,
            cwd: root,
            task_id,
            prompt,
            existing_session_id: existing.map(|s| s.external_session_id.as_str()),
            read_only: opts.read_only,
            full_access,
        })?;

        let extra_env = worker.parsed_env();
        let mut cmd = build_cli_command(&invocation.program, &extra_env);
        cmd.args(&invocation.args)
            .current_dir(root)
            .stdin(if invocation.stdin_prompt.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let (mut child, tree) = crate::process::spawn(&mut cmd)?;

        // Mark pending before piping prompt so crash-safe resumption tracks this turn cleanly.
        self.mark_acp_pending(
            task_id,
            worker,
            project_id,
            &invocation.fallback_session_id,
            prompt_hash,
        )
        .await?;

        if let Some(prompt_text) = &invocation.stdin_prompt {
            if let Some(mut stdin) = child.stdin.take() {
                let write_res = async {
                    stdin.write_all(prompt_text.as_bytes()).await?;
                    stdin.shutdown().await
                }
                .await;
                if let Err(err) = write_res {
                    drop(tree);
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    return Err(Fault::upstream_transport(format!(
                        "{} CLI stdin write failed: {err}",
                        worker.name
                    )));
                }
            }
        }

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| Fault::internal("missing CLI stdout"))?;
        let stderr = child.stderr.take();
        let stderr_task = tokio::spawn(async move {
            let mut buf = Vec::new();
            if let Some(err_stream) = stderr {
                let _ = err_stream.take(MAX_STDERR_CAPTURE as u64).read_to_end(&mut buf).await;
            }
            buf
        });

        let exec = async {
            let mut reader = BufReader::new(stdout);
            let mut acc = StreamAccumulator::new(invocation.output_mode);
            let mut raw = Vec::new();
            loop {
                raw.clear();
                let count = (&mut reader)
                    .take((MAX_LINE_BYTES + 1) as u64)
                    .read_until(b'\n', &mut raw)
                    .await
                    .map_err(|e| {
                        Fault::upstream_transport(format!("{} CLI read failed: {e}", worker.name))
                    })?;
                if count == 0 {
                    break;
                }
                let line = String::from_utf8_lossy(&raw);
                let (text_delta, reasoning_delta) = acc.feed_line(&line);
                if let Some(r) = run {
                    if let Some(delta) = text_delta {
                        self.emit_ephemeral(
                            r,
                            "model.delta",
                            json!({"step": r.steps + 1, "text": delta}),
                        );
                    }
                    if let Some(reason) = reasoning_delta {
                        self.emit_ephemeral(
                            r,
                            "model.reasoning",
                            json!({"step": r.steps + 1, "text": reason}),
                        );
                    }
                }
            }
            let status = child.wait().await.map_err(|e| {
                Fault::upstream_transport(format!("{} CLI wait failed: {e}", worker.name))
            })?;
            Ok::<_, Fault>((acc, status))
        };

        let timed = tokio::time::timeout(timeout, exec).await;
        drop(tree);
        let stderr_bytes = match timed {
            Ok(Ok((acc, status))) => {
                let stderr_bytes = stderr_task.await.unwrap_or_default();
                let stderr_diag = format_stderr_snippet(&stderr_bytes);
                let sid = acc
                    .session_id
                    .clone()
                    .unwrap_or_else(|| invocation.fallback_session_id.clone());
                let stream_err = acc.error_message.clone();
                let output_text = acc.into_final_text();

                if !status.success() {
                    let detail = stream_err
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| (!stderr_diag.is_empty()).then_some(stderr_diag))
                        .or_else(|| (!output_text.trim().is_empty()).then(|| output_text.chars().take(600).collect()))
                        .unwrap_or_else(|| format!("exit status {status}"));
                    // Clear pending hash on deterministic CLI exit error (e.g. missing login/API key)
                    let _ = sqlx::query(
                        "UPDATE acp_sessions SET pending_prompt_hash=NULL, updated_at=? WHERE task_id=?",
                    )
                    .bind(now())
                    .bind(task_id)
                    .execute(&self.pool)
                    .await;
                    return Err(Fault::upstream(format!(
                        "{} ({}) failed: {}",
                        worker.name, worker.kind, detail
                    )));
                }

                let final_text = if output_text.trim().is_empty() && !stderr_diag.is_empty() {
                    stderr_diag
                } else {
                    output_text
                };

                self.finish_acp_session(task_id, &sid, &final_text).await?;
                return Ok(AcpTurnOutcome {
                    external_session_id: sid,
                    resumed_existing_session: existing.is_some(),
                    output_text: final_text,
                    protocol_used: "cli".into(),
                });
            }
            Ok(Err(fault)) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                let stderr_bytes = stderr_task.await.unwrap_or_default();
                let diag = format_stderr_snippet(&stderr_bytes);
                let mut f = fault;
                if !diag.is_empty() {
                    f.message = format!("{} (stderr: {})", f.message, diag);
                }
                return Err(f);
            }
            Err(_) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                stderr_task.await.unwrap_or_default()
            }
        };
        let diag = format_stderr_snippet(&stderr_bytes);
        let msg = if diag.is_empty() {
            format!("{} CLI timed out after {}s", worker.name, timeout.as_secs())
        } else {
            format!(
                "{} CLI timed out after {}s (stderr: {})",
                worker.name,
                timeout.as_secs(),
                diag
            )
        };
        Err(Fault::upstream_transport(msg))
    }

    async fn finish_acp_session(
        &self,
        task_id: &str,
        external_session_id: &str,
        output_text: &str,
    ) -> Result<()> {
        let preview: String = output_text.chars().take(240).collect();
        sqlx::query(
            "UPDATE acp_sessions
             SET external_session_id=?, pending_prompt_hash=NULL, last_checkpoint=?, updated_at=?
             WHERE task_id=?",
        )
        .bind(external_session_id)
        .bind(preview)
        .bind(now())
        .bind(task_id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn mark_acp_pending(
        &self,
        task_id: &str,
        worker: &AcpWorker,
        project_id: &str,
        session_id: &str,
        prompt_hash: &str,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO acp_sessions (task_id, worker_id, project_id, external_session_id, pending_prompt_hash, updated_at)
             VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET
             pending_prompt_hash=excluded.pending_prompt_hash, updated_at=excluded.updated_at",
        )
        .bind(task_id)
        .bind(&worker.id)
        .bind(project_id)
        .bind(session_id)
        .bind(prompt_hash)
        .bind(now())
        .execute(&self.pool)
        .await?;
        Ok(())
    }
}

fn format_stderr_snippet(bytes: &[u8]) -> String {
    let raw = String::from_utf8_lossy(bytes);
    let cleaned = strip_ansi(&raw);
    let lines: Vec<&str> = cleaned
        .lines()
        .map(str::trim)
        .filter(|l| {
            !l.is_empty()
                && !l.contains("DeprecationWarning:")
                && !l.starts_with("(Use `node --trace-deprecation")
        })
        .collect();
    let joined = lines.join(" | ");
    if joined.len() > 700 {
        joined.chars().take(700).collect()
    } else {
        joined
    }
}

fn verify_scope(session: &AcpSessionRecord, worker: &AcpWorker, project_id: &str) -> Result<()> {
    if session.worker_id != worker.id || session.project_id.as_deref() != Some(project_id) {
        return Err(Fault::conflict(
            "ACP task does not have a verified binding to this worker and project",
        ));
    }
    Ok(())
}

fn uncertain(task_id: &str) -> Fault {
    Fault::new(
        StatusCode::CONFLICT,
        "acp_result_uncertain",
        format!(
            "ACP task {task_id} has an interrupted prompt which may have run. To inspect the original session, send a new follow-up prompt with resume_after_interruption=true."
        ),
    )
}
