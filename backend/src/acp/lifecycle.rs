use super::protocol::{prompt_output, rpc_call, rpc_call_streaming};
use super::{AcpSessionRecord, AcpTurnOutcome, AcpWorker};
use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::{Run, nonempty, now};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::BufReader;

impl Store {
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
        self.run_acp_turn_for_run(
            None,
            worker_id,
            project_id,
            root,
            task_id,
            prompt,
            resume_after_interruption,
            timeout,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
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
        nonempty(task_id, 512, "ACP task ID")?;
        let _guard = self
            .operation_lock(&format!("acp:{task_id}"))
            .await
            .try_lock_owned()
            .map_err(|_| Fault::conflict("an ACP turn for this task is already running"))?;
        let existing = self.acp_session(task_id).await?;
        let worker = self.enabled_acp_worker(worker_id).await?;
        let prompt_hash = format!("{:x}", Sha256::digest(prompt.as_bytes()));
        if let Some(session) = &existing {
            verify_scope(session, &worker, project_id)?;
            if let Some(pending) = &session.pending_prompt_hash {
                if !resume_after_interruption || pending == &prompt_hash {
                    return Err(uncertain(task_id));
                }
            }
        }

        let args: Vec<String> = serde_json::from_str(&worker.args_json)?;
        // Use sanitized `process::command` instead of raw `Command::new` so host
        // API secrets are never leaked into external ACP worker subprocesses.
        let mut cmd = crate::process::command(&worker.command);
        cmd.args(args)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let (mut child, tree) = crate::process::spawn(&mut cmd)?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| Fault::internal("missing ACP stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| Fault::internal("missing ACP stdout"))?;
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
            let session_id =
                match &existing {
                    Some(session) => {
                        let loaded = rpc_call(None, &mut stdin, &mut reader, 2, "session/load", json!({
                        "sessionId": session.external_session_id, "cwd": root, "mcpServers": []
                    })).await?;
                        if let Some(id) = loaded.get("sessionId") {
                            if id.as_str() != Some(session.external_session_id.as_str()) {
                                return Err(Fault::upstream(
                                    "ACP worker loaded a different session",
                                ));
                            }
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
                                "cwd": root, "mcpServers": []
                            }),
                        )
                        .await?;
                        let sid = created
                            .get("sessionId")
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                            .ok_or_else(|| {
                                Fault::upstream("ACP session/new returned no sessionId")
                            })?;
                        sid.to_owned()
                    }
                };
            // Commit before the first prompt byte. Cancellation, timeout, lost replies and
            // process crashes therefore leave the original session available for inspection.
            self.mark_acp_pending(task_id, &worker, project_id, &session_id, &prompt_hash)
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
                    "sessionId": session_id, "prompt": [{"type": "text", "text": prompt}]
                }),
            )
            .await?;
            let output_text = prompt_output(&result)?;
            Ok(AcpTurnOutcome {
                external_session_id: session_id,
                resumed_existing_session: existing.is_some(),
                output_text,
            })
        };
        let result = tokio::time::timeout(timeout, exec)
            .await
            .unwrap_or_else(|_| Err(Fault::upstream_transport("ACP worker timed out")));
        drop(tree);
        let _ = child.kill().await;
        let _ = child.wait().await;
        let outcome = match result {
            Ok(outcome) => outcome,
            Err(fault) if !prompt_dispatched || fault.code == "acp_turn_stopped" => return Err(fault),
            Err(_) => return Err(uncertain(task_id)),
        };
        let preview: String = outcome.output_text.chars().take(240).collect();
        sqlx::query("UPDATE acp_sessions SET pending_prompt_hash=NULL, last_checkpoint=?, updated_at=? WHERE task_id=?")
            .bind(preview).bind(now()).bind(task_id).execute(&self.pool).await?;
        Ok(outcome)
    }

    async fn mark_acp_pending(
        &self,
        task_id: &str,
        worker: &AcpWorker,
        project_id: &str,
        session_id: &str,
        prompt_hash: &str,
    ) -> Result<()> {
        sqlx::query("INSERT INTO acp_sessions (task_id, worker_id, project_id, external_session_id, pending_prompt_hash, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET
                     pending_prompt_hash=excluded.pending_prompt_hash, updated_at=excluded.updated_at")
            .bind(task_id).bind(&worker.id).bind(project_id).bind(session_id).bind(prompt_hash).bind(now())
            .execute(&self.pool).await?;
        Ok(())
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
