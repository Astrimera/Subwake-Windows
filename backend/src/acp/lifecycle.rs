mod desktop;
pub(crate) mod steer;

use super::adapters::{
    CliRunParams, EffectiveProtocol, build_cli_command, build_cli_invocation, effective_protocol,
    is_synthetic_session_id, resolve_acp_command_and_args, resolve_cli_timeouts,
};
use super::protocol::{prompt_output, rpc_call, rpc_call_streaming_tracked};
use super::stream_parser::{StreamAccumulator, strip_ansi};
use super::{AcpSessionRecord, AcpTurnOutcome, AcpWorker, CliActiveTurn};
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
const DEFAULT_CLI_MAX_TOTAL_SECS: u64 = 3600;
const HEARTBEAT_INTERVAL_SECS: u64 = 10;

// agy prints this state only to stderr, then may be silent for the entire
// lifetime of a delegated job. Never infer it from a tool name or user text.
fn agy_background_tasks(line: &str) -> Option<u32> {
    let clean = strip_ansi(line);
    let (count, suffix) = clean.trim()
        .strip_prefix("root agent idle; waiting for ")?
        .split_once(' ')?;
    if !matches!(suffix, "background task(s) to finish" | "background task to finish" | "background tasks to finish") {
        return None;
    }
    count.parse::<u32>().ok().filter(|n| *n > 0)
}

// read_until appends bytes before it yields. A heartbeat or the other pipe
// winning select! must not discard that prefix, even on a final line at EOF.
async fn read_cli_line(
    reader: &mut (impl tokio::io::AsyncBufRead + Unpin),
    buf: &mut Vec<u8>,
    limit: usize,
) -> std::io::Result<usize> {
    let remaining = (limit + 1).saturating_sub(buf.len());
    reader.take(remaining as u64).read_until(b'\n', buf).await?;
    Ok(buf.len())
}

#[derive(Clone, Debug, Default)]
pub(crate) struct CliTurnOptions {
    pub read_only: bool,
    pub model_override: Option<String>,
    pub effort_override: Option<String>,
    pub resume_after_interruption: bool,
    pub idle_timeout: Option<Duration>,
    pub max_total_timeout: Option<Duration>,
}

pub(super) fn emit_cli_status_event(
    store: &Store,
    run: Option<&Run>,
    turn: &CliActiveTurn,
    state: &str,
    error: Option<&str>,
) {
    let ts = now();
    let elapsed_secs = ((ts - turn.started_at).max(0) / 1000) as u64;
    let idle_secs = ((ts - turn.last_activity_at).max(0) / 1000) as u64;
    let payload = json!({
        "task_id": turn.task_id,
        "worker_id": turn.worker_id,
        "worker_name": turn.worker_name,
        "worker_kind": turn.worker_kind,
        "protocol": turn.protocol,
        "run_id": turn.run_id,
        "chat_id": turn.chat_id,
        "project_id": turn.project_id,
        "external_session_id": turn.external_session_id,
        "state": state,
        "activity": turn.activity,
        "started_at": turn.started_at,
        "last_activity_at": turn.last_activity_at,
        "elapsed_secs": elapsed_secs,
        "idle_secs": idle_secs,
        "idle_timeout_secs": turn.idle_timeout_secs,
        "max_timeout_secs": turn.max_timeout_secs,
        "step_count": turn.step_count,
        "output_chars": turn.output_chars,
        "recent_steps": turn.recent_steps,
        "background_tasks": turn.background_tasks,
        "error": error,
    });
    if let Some(r) = run {
        store.emit_ephemeral(r, "cli.status", payload);
    } else {
        store.emit_ephemeral_ids(
            turn.chat_id.as_deref(),
            turn.run_id.as_deref(),
            "cli.status",
            payload,
        );
    }
}

struct ActiveCliTurnGuard {
    store: Store,
    task_id: String,
    finished: bool,
}

impl ActiveCliTurnGuard {
    fn start(
        store: &Store,
        run: Option<&Run>,
        worker: &AcpWorker,
        protocol: &str,
        task_id: &str,
        project_id: &str,
        existing_sid: Option<&str>,
        idle_timeout: Duration,
        max_timeout: Duration,
    ) -> Self {
        let ts = now();
        let initial_activity = format!("正在启动 {}…", worker.name);
        let turn = CliActiveTurn {
            task_id: task_id.to_owned(),
            worker_id: worker.id.clone(),
            worker_name: worker.name.clone(),
            worker_kind: worker.kind.clone(),
            protocol: protocol.to_owned(),
            run_id: run.map(|r| r.id.clone()),
            chat_id: run.map(|r| r.chat_id.clone()),
            project_id: (project_id != "__global__").then(|| project_id.to_owned()),
            external_session_id: existing_sid.map(str::to_owned),
            started_at: ts,
            last_activity_at: ts,
            idle_timeout_secs: idle_timeout.as_secs(),
            max_timeout_secs: max_timeout.as_secs(),
            activity: initial_activity.clone(),
            step_count: 0,
            output_chars: 0,
            recent_steps: vec![initial_activity],
            background_tasks: None,
            reply_tail: String::new(),
        };
        store.cli_runtime.start_turn(turn.clone());
        emit_cli_status_event(store, run, &turn, "running", None);
        Self {
            store: store.clone(),
            task_id: task_id.to_owned(),
            finished: false,
        }
    }

    fn finish(mut self, run: Option<&Run>, state: &str, error: Option<&str>) {
        self.finished = true;
        if let Some(mut turn) = self.store.cli_runtime.finish_turn(&self.task_id) {
            if let Some(err) = error {
                turn.activity = err.chars().take(160).collect();
            } else if state == "succeeded" {
                turn.activity = "已完成".into();
            }
            emit_cli_status_event(&self.store, run, &turn, state, error);
        }
    }
}

impl Drop for ActiveCliTurnGuard {
    fn drop(&mut self) {
        if !self.finished {
            if let Some(mut turn) = self.store.cli_runtime.finish_turn(&self.task_id) {
                turn.activity = "已中止".into();
                emit_cli_status_event(&self.store, None, &turn, "cancelled", Some("已中止执行"));
            }
        }
    }
}

enum NativeAttemptOutcome {
    Success(AcpTurnOutcome),
    StaleSessionNotFound(String),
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
                effort_override: None,
                resume_after_interruption,
                idle_timeout: None,
                max_total_timeout: None,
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
                effort_override: None,
                resume_after_interruption,
                idle_timeout: None,
                max_total_timeout: None,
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
        let _lifetime = self.cli_runtime.worker_lifetime(worker_id)?
            .try_read_owned().map_err(|_| Fault::conflict("worker is being removed"))?;
        let _guard = self
            .operation_lock(&format!("acp:{task_id}"))
            .await
            .try_lock_owned()
            .map_err(|_| Fault::conflict("an external CLI turn for this task is already running"))?;
        let mut worker = self.enabled_acp_worker(worker_id).await?;
        let app = super::desktop::native::is_app(&worker.kind, &worker.command);
        let _desktop_lease = if super::desktop::is_kind(&worker.kind) && !app {
            let guard = self.operation_lock(&format!("desktop-worker:{worker_id}"))
                .await.try_lock_owned()
                .map_err(|_| Fault::conflict("该桌面通道正在收发消息，请等待当前轮次结束。"))?;
            worker = self.enabled_acp_worker(worker_id).await?;
            Some(guard)
        } else { None };
        let mut existing = self.acp_session(task_id).await?;
        let proto = effective_protocol(&worker.kind, &worker.protocol);
        let handoff = if existing.as_ref().is_some_and(|s| s.worker_id == worker.id)
            && worker.kind == "codex" && proto == EffectiveProtocol::Cli
        {
            self.codex_handoff(task_id, worker_id, run, prompt).await?
        } else {
            None
        };
        let prompt = handoff.as_deref().unwrap_or(prompt);
        let prompt_hash = format!("{:x}", Sha256::digest(prompt.as_bytes()));
        // ACP peers may run tools without ever asking the client for permission.
        // Refuse before launching the peer or changing a saved session.
        if opts.read_only && proto == EffectiveProtocol::Acp {
            return Err(Fault::invalid("此 ACP 连接无法强制只读，请改用支持只读的 CLI。"));
        }
        if opts.read_only && proto == EffectiveProtocol::Cli
            && !super::adapters::supports_read_only(&worker.kind, &worker.protocol)
        {
            return Err(Fault::invalid("此 CLI 不支持只读模式，请改用支持只读的 CLI。"));
        }
        if proto == EffectiveProtocol::Cli {
            super::adapters::check_cli_model(&worker.kind, worker.model.as_deref())?;
        }
        super::choices::validate(&worker.kind, opts.model_override.as_deref(), opts.effort_override.as_deref())?;
        if proto == EffectiveProtocol::Acp && (opts.model_override.is_some() || opts.effort_override.is_some()) {
            return Err(Fault::invalid("此 ACP 连接没有开放模型选择。"));
        }
        if proto == EffectiveProtocol::Desktop {
            if opts.read_only || (!app && !super::desktop::native::is_target(&worker.command)
                && (opts.model_override.is_some() || opts.effort_override.is_some())) {
                return Err(Fault::invalid("桌面应用沿用自身的模型与权限，无法强制只读或指定模型。"));
            }
            nonempty(prompt, 16 * 1024, "desktop prompt")?;
            if prompt.contains('\0') {
                return Err(Fault::invalid("桌面消息不能包含空字符。"));
            }
            let taken: bool = !app && sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM acp_sessions WHERE worker_id=? AND task_id<>?)")
                .bind(&worker.id).bind(task_id).fetch_one(&self.pool).await?;
            if taken {
                return Err(Fault::conflict("该桌面会话已分配给其他对话或任务。请返回原对话，或在设置中选择“释放占用”后再试。"));
            }
        }

        if let Some(session) = &existing {
            if task_id.starts_with("chat:") && session.worker_id != worker.id {
                // User switched this direct chat to a different CLI worker: start a fresh
                // external session for the new worker instead of rejecting with a scope conflict.
                let _ = sqlx::query("DELETE FROM acp_sessions WHERE task_id=?")
                    .bind(task_id)
                    .execute(&self.pool)
                    .await;
                existing = None;
            } else {
                verify_scope(session, &worker, project_id)?;
                if let Some(pending) = &session.pending_prompt_hash {
                    if proto == EffectiveProtocol::Desktop {
                        return Err(Fault::conflict("上一次桌面消息的发送结果不确定。请核对原会话后重置此对话的外部会话，未自动重发。"));
                    }
                    // For strict ACP JSON-RPC sessions, guard against accidental double-replay unless
                    // explicitly resumed. For native CLIs, clear stale interruption flags cleanly on
                    // user/supervisor follow-up so a prior timeout or crash never permanently bricks the chat.
                    let block_acp = proto == EffectiveProtocol::Acp
                        && (!opts.resume_after_interruption || pending == &prompt_hash);
                    if block_acp {
                        return Err(uncertain(task_id));
                    }
                    let _ = sqlx::query(
                        "UPDATE acp_sessions SET pending_prompt_hash=NULL, updated_at=? WHERE task_id=?",
                    )
                    .bind(now())
                    .bind(task_id)
                    .execute(&self.pool)
                    .await;
                }
            }
        }

        let extra_env = worker.parsed_env();
        let default_idle = opts.idle_timeout.unwrap_or(timeout);
        let default_max = opts.max_total_timeout.unwrap_or_else(|| {
            if timeout >= Duration::from_secs(60) {
                timeout.max(Duration::from_secs(DEFAULT_CLI_MAX_TOTAL_SECS))
            } else {
                timeout
            }
        });
        let (idle_timeout, max_timeout) =
            resolve_cli_timeouts(&extra_env, default_idle, default_max);

        match proto {
            EffectiveProtocol::Desktop => {
                let guard = ActiveCliTurnGuard::start(self, run, &worker, "desktop", task_id,
                    project_id, existing.as_ref().map(|s| s.external_session_id.as_str()), idle_timeout, max_timeout);
                let attempt = self.desktop_turn(run, &worker, existing.as_ref(), project_id, root, task_id,
                    prompt, &prompt_hash, &opts, idle_timeout);
                let result = tokio::time::timeout(max_timeout, attempt).await
                    .unwrap_or_else(|_| Err(Fault::conflict("等待桌面回复超时。请检查原会话，未自动重发。")));
                match &result {
                    Ok(_) => guard.finish(run, "succeeded", None),
                    Err(e) => guard.finish(run, "failed", Some(&e.message)),
                }
                result
            }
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
                    opts.read_only,
                    idle_timeout,
                    max_timeout,
                )
                .await
            }
            EffectiveProtocol::Cli => {
                self.execute_native_cli_turn(
                    run,
                    &worker,
                    existing.as_ref().filter(|_| handoff.is_none()),
                    project_id,
                    root,
                    task_id,
                    prompt,
                    &prompt_hash,
                    &opts,
                    idle_timeout,
                    max_timeout,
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
        read_only: bool,
        idle_timeout: Duration,
        max_timeout: Duration,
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

        let turn_guard = ActiveCliTurnGuard::start(
            self,
            run,
            worker,
            "acp",
            task_id,
            project_id,
            existing.map(|s| s.external_session_id.as_str()),
            idle_timeout,
            max_timeout,
        );

        let (mut child, tree) = match crate::process::spawn(&mut cmd) {
            Ok(pair) => pair,
            Err(err) => {
                turn_guard.finish(run, "failed", Some(&err.message));
                return Err(err);
            }
        };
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
            if let Some(snap) = self
                .cli_runtime
                .update_turn(task_id, Some("正在握手 ACP 协议…"), None, "")
            {
                emit_cli_status_event(self, run, &snap, "running", None);
            }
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
            if let Some(snap) = self.cli_runtime.update_turn(
                task_id,
                Some("已建立 ACP 会话，等待代理执行…"),
                Some(&session_id),
                "",
            ) {
                emit_cli_status_event(self, run, &snap, "running", None);
            }
            self.mark_acp_pending(task_id, worker, project_id, &session_id, prompt_hash)
                .await?;
            prompt_dispatched = true;
            let result = rpc_call_streaming_tracked(
                Some(self),
                run,
                Some(task_id),
                read_only,
                Some(idle_timeout),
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
        let result = tokio::time::timeout(max_timeout, exec)
            .await
            .unwrap_or_else(|_| {
                Err(Fault::upstream_transport(format!(
                    "{} ACP worker timed out after {}s",
                    worker.name,
                    max_timeout.as_secs()
                )))
            });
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
                let state = if fault.message.contains("timed out") || fault.message.contains("idle timeout") {
                    "timed_out"
                } else {
                    "failed"
                };
                turn_guard.finish(run, state, Some(&fault.message));
                return Err(fault);
            }
            Err(fault) => {
                let state = if fault.message.contains("timed out") || fault.message.contains("idle timeout") {
                    "timed_out"
                } else {
                    "failed"
                };
                turn_guard.finish(run, state, Some(&fault.message));
                return Err(uncertain(task_id));
            }
        };
        self.finish_acp_session(task_id, &outcome.external_session_id, &outcome.output_text)
            .await?;
        turn_guard.finish(run, "succeeded", None);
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
        idle_timeout: Duration,
        max_timeout: Duration,
    ) -> Result<AcpTurnOutcome> {
        // Never resume from a synthetic fallback session ID (e.g. `antigravity-<task_id>` left by
        // an older failed first turn). Treat such rows as unverified and start cleanly.
        let resumable_sid = existing
            .map(|s| s.external_session_id.as_str())
            .filter(|sid| !is_synthetic_session_id(&worker.kind, task_id, sid));

        match self
            .run_native_cli_once(
                run,
                worker,
                resumable_sid,
                project_id,
                root,
                task_id,
                prompt,
                prompt_hash,
                opts,
                idle_timeout,
                max_timeout,
            )
            .await?
        {
            NativeAttemptOutcome::Success(outcome) => Ok(outcome),
            NativeAttemptOutcome::StaleSessionNotFound(detail) => {
                if sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM cli_session_origins WHERE task_id=?)")
                    .bind(task_id).fetch_one(&self.pool).await? {
                    return Err(Fault::conflict("无法恢复所选 CLI 会话。请刷新会话目录，消息没有自动重发。"));
                }
                tracing::warn!(
                    worker = %worker.name,
                    task_id = %task_id,
                    error = %detail,
                    "external CLI reported saved session not found; resetting session and retrying fresh"
                );
                self.clear_failed_binding(task_id).await?;
                if let Some(r) = run {
                    self.emit_ephemeral(
                        r,
                        "model.reasoning",
                        json!({
                            "step": r.steps + 1,
                            "text": format!("\n• 旧 {} 外部会话已失效，正在自动开启新会话重试…\n", worker.name)
                        }),
                    );
                }
                match self
                    .run_native_cli_once(
                        run,
                        worker,
                        None,
                        project_id,
                        root,
                        task_id,
                        prompt,
                        prompt_hash,
                        opts,
                        idle_timeout,
                        max_timeout,
                    )
                    .await?
                {
                    NativeAttemptOutcome::Success(outcome) => Ok(outcome),
                    NativeAttemptOutcome::StaleSessionNotFound(err) => Err(Fault::upstream(format!(
                        "{} ({}) failed: {}",
                        worker.name, worker.kind, err
                    ))),
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_native_cli_once(
        &self,
        run: Option<&Run>,
        worker: &AcpWorker,
        resumable_sid: Option<&str>,
        project_id: &str,
        root: &std::path::Path,
        task_id: &str,
        prompt: &str,
        prompt_hash: &str,
        opts: &CliTurnOptions,
        idle_timeout: Duration,
        max_timeout: Duration,
    ) -> Result<NativeAttemptOutcome> {
        let full_access = self.global_permissions().await?.full_access;
        // Never mutate or serialize provider credentials into saved worker settings.
        let mut effective = worker.clone();
        let profile = self.prepare_cli_profile(&mut effective, project_id, root).await?;
        let worker = &effective;
        let user_args = super::choices::cli_args(worker, opts)?;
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
            existing_session_id: resumable_sid,
            read_only: opts.read_only,
            full_access,
        })?;

        let turn_guard = ActiveCliTurnGuard::start(
            self,
            run,
            worker,
            "cli",
            task_id,
            project_id,
            resumable_sid,
            idle_timeout,
            max_timeout,
        );

        let extra_env = worker.parsed_env();
        let launch = || {
            let mut cmd = build_cli_command(&invocation.program, &extra_env);
            if let Some(profile) = &profile { profile.apply(&mut cmd); }
            cmd
        };
        let mut cmd = launch();
        if let Some(r) = run
            && let Some(mut params) = steer::params(worker, r, root, opts, full_access, model)
        {
            let home = if profile.is_some() {
                params["modelProvider"] = json!("subwake");
                None
            } else { steer::PrivateHome::select(
                &self.root, &worker.id, &extra_env, &params, resumable_sid,
            )? };
            if let Some(home) = &home {
                home.apply(&mut cmd);
            }
            cmd.args(["app-server", "--listen", "stdio://"])
                .current_dir(root)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            let opened = tokio::time::timeout(idle_timeout.min(max_timeout).min(Duration::from_secs(30)),
                super::desktop::native::codex::Server::cli_thread(cmd, resumable_sid, params)
            ).await;
            match opened {
                Ok(Ok((sid, turn))) => {
                    if let Some(home) = &home && resumable_sid.is_none() {
                        home.remember(&sid)?;
                    }
                    self.mark_acp_pending(task_id, worker, project_id, &sid, prompt_hash).await?;
                    let mut live = steer::CliProgress::new(self, r, task_id, idle_timeout, &sid);
                    let result = tokio::time::timeout(max_timeout,
                        turn.send_inner(prompt, opts, self, run, Some(&mut live))
                    ).await.unwrap_or_else(|_| Err(Fault::conflict("Codex CLI 已达到运行时限。")));
                    match result {
                        Ok(text) => {
                            self.finish_acp_session(task_id, &sid, &text).await?;
                            turn_guard.finish(run, "succeeded", None);
                            return Ok(NativeAttemptOutcome::Success(AcpTurnOutcome {
                                external_session_id: sid,
                                resumed_existing_session: resumable_sid.is_some(),
                                output_text: text,
                                protocol_used: "cli".into(),
                            }));
                        }
                        Err(mut err) => {
                            let _ = live.flush().await;
                            self.cleanup_failed_native_session(task_id, worker, resumable_sid, Some(&sid), None).await;
                            if err.message.contains("桌面") || err.message.contains("ChatGPT") {
                                err = Fault::conflict("Codex CLI 未确认投递结果，请核对会话。未自动重发。");
                            }
                            turn_guard.finish(run, "failed", Some(&err.message));
                            return Err(err);
                        }
                    }
                }
                Ok(Err(err)) if err.message.starts_with("Codex CLI") => {
                    turn_guard.finish(run, "failed", Some(&err.message));
                    return Err(err);
                }
                _ if home.is_some() => {
                    // Running exec in the shared home here could expose the handoff
                    // or silently start a different session. No prompt was sent.
                    let err = Fault::conflict("Codex CLI 无法打开独立会话，未发送消息。请检查 CLI 版本和服务配置。");
                    turn_guard.finish(run, "failed", Some(&err.message));
                    return Err(err);
                }
                _ => {
                    // Older binaries may lack the protocol. Only fall back before
                    // turn/start, when the child has not received any user input.
                    cmd = launch();
                }
            }
        }
        cmd.args(&invocation.args)
            .current_dir(root)
            .stdin(if invocation.stdin_prompt.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let (mut child, tree) = match crate::process::spawn(&mut cmd) {
            Ok(pair) => pair,
            Err(err) => {
                turn_guard.finish(run, "failed", Some(&err.message));
                return Err(err);
            }
        };

        // Track pending prompt (using real resumable_sid when present, fallback otherwise; cleaned up
        // automatically if this turn fails/times out without discovering a verified session ID).
        self.mark_acp_pending(
            task_id,
            worker,
            project_id,
            resumable_sid.unwrap_or(&invocation.fallback_session_id),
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
                    let msg = format!("{} CLI stdin write failed: {err}", worker.name);
                    self.cleanup_failed_native_session(task_id, worker, resumable_sid, None, None)
                        .await;
                    turn_guard.finish(run, "failed", Some(&msg));
                    return Err(Fault::upstream_transport(msg));
                }
            }
        }

        if let Some(snap) = self.cli_runtime.update_turn(
            task_id,
            Some(&format!("已启动 {}，等待首条输出…", worker.name)),
            resumable_sid,
            "",
        ) {
            emit_cli_status_event(self, run, &snap, "running", None);
        }

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| Fault::internal("missing CLI stdout"))?;
        let stderr = child.stderr.take();

        let mut stdout_reader = BufReader::new(stdout);
        let mut stderr_reader = stderr.map(BufReader::new);
        let mut stdout_open = true;
        let mut stderr_open = stderr_reader.is_some();

        let mut stdout_buf = Vec::new();
        let mut stderr_buf = Vec::new();
        let mut stderr_captured = Vec::new();
        let diagnostic = |bytes: &[u8]| {
            let mut raw = String::from_utf8_lossy(bytes).into_owned();
            if let Some(p) = &profile { p.redact(&mut raw); }
            format_stderr_snippet(raw.as_bytes())
        };
        let mut acc = StreamAccumulator::new(invocation.output_mode);
        let mut last_mirrored_activity: Option<String> = None;
        let mut message_started_at = None;
        let is_agy = worker.kind == "antigravity";
        let mut waiting_for_background = false;

        let started_instant = tokio::time::Instant::now();
        let max_deadline = started_instant + max_timeout;
        let idle_sleep = tokio::time::sleep(idle_timeout);
        tokio::pin!(idle_sleep);
        let max_sleep = tokio::time::sleep_until(max_deadline);
        tokio::pin!(max_sleep);
        let mut heartbeat = tokio::time::interval(Duration::from_secs(HEARTBEAT_INTERVAL_SECS));
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        heartbeat.tick().await; // consume immediate t=0 tick

        enum LoopStop {
            Eof,
            ReadError(Fault),
            IdleTimeout,
            MaxTimeout,
        }

        let stop_reason = loop {
            if !stdout_open && !stderr_open {
                break LoopStop::Eof;
            }
            tokio::select! {
                res = read_cli_line(&mut stdout_reader, &mut stdout_buf, MAX_LINE_BYTES), if stdout_open => {
                    match res {
                        Ok(0) => {
                            stdout_open = false;
                        }
                        Ok(_) => {
                            // Any stdout line proves the CLI is actively working -> reset idle deadline!
                            idle_sleep.as_mut().reset(tokio::time::Instant::now() + idle_timeout);
                            let mut line = String::from_utf8_lossy(&stdout_buf);
                            if let Some(p) = &profile { p.redact(line.to_mut()); }
                            let feed = acc.feed_line_rich(&line);
                            stdout_buf.clear();
                            // Tool events can arrive out of order across the two
                            // pipes. Only root-agent output ends an explicit wait.
                            if waiting_for_background && feed.agent_active {
                                waiting_for_background = false;
                                self.cli_runtime.set_background_wait(task_id, None, idle_timeout.as_secs());
                            }

                            // Immediately persist real external session ID once discovered
                            if let Some(ref discovered_sid) = feed.session_id_discovered
                                && !is_synthetic_session_id(&worker.kind, task_id, discovered_sid)
                            {
                                let _ = sqlx::query(
                                    "UPDATE acp_sessions SET external_session_id=?, updated_at=? WHERE task_id=?",
                                )
                                .bind(discovered_sid)
                                .bind(now())
                                .bind(task_id)
                                .execute(&self.pool)
                                .await;
                            }

                            let updated_snap = self.cli_runtime.update_turn(
                                task_id,
                                feed.activity.as_deref().filter(|_| !waiting_for_background),
                                feed.session_id_discovered.as_deref(),
                                feed.text_delta.as_deref().unwrap_or_default(),
                            );

                            if let Some(ref snap) = updated_snap {
                                if feed.activity.is_some() || feed.session_id_discovered.is_some() {
                                    emit_cli_status_event(self, run, snap, "running", None);
                                }
                            }

                            if let Some(r) = run {
                                // Keep the newest Codex item live. The normal turn
                                // completion path will persist it exactly once.
                                if r.model_id.starts_with("cli:") && r.task_id.is_none()
                                    && r.wakeup_cause.is_none() && feed.text_delta.is_some()
                                {
                                    if let Some(text) = feed.previous_message {
                                        let at = message_started_at.take().unwrap_or_else(now);
                                        if !text.trim().is_empty()
                                            && let Err(err) = self.append_cli_progress(r, text, at).await
                                        {
                                            break LoopStop::ReadError(err);
                                        }
                                    }
                                    message_started_at.get_or_insert_with(now);
                                    if feed.replace_text {
                                        self.emit_ephemeral(
                                            r, "model.delta",
                                            json!({"step": r.steps + 1, "reset": true}),
                                        );
                                    }
                                }
                                if let Some(ref act) = feed.activity
                                    && should_mirror_activity_to_reasoning(act)
                                    && last_mirrored_activity.as_deref() != Some(act.as_str())
                                {
                                    last_mirrored_activity = Some(act.clone());
                                    self.emit_ephemeral(
                                        r,
                                        "model.reasoning",
                                        json!({
                                            "step": r.steps + 1,
                                            "text": format!("\n• [{}] {}\n", worker.name, act)
                                        }),
                                    );
                                }
                                if let Some(reason) = feed.reasoning_delta {
                                    self.emit_ephemeral(
                                        r,
                                        "model.reasoning",
                                        json!({"step": r.steps + 1, "text": reason}),
                                    );
                                }
                                if let Some(delta) = feed.text_delta {
                                    self.emit_ephemeral(
                                        r,
                                        "model.delta",
                                        json!({"step": r.steps + 1, "text": delta}),
                                    );
                                }
                            }
                        }
                        Err(e) => {
                            break LoopStop::ReadError(Fault::upstream_transport(format!(
                                "{} CLI read failed: {e}",
                                worker.name
                            )));
                        }
                    }
                }
                res = async {
                    if let Some(reader) = stderr_reader.as_mut() {
                        read_cli_line(reader, &mut stderr_buf, MAX_STDERR_CAPTURE).await
                    } else {
                        Ok(0)
                    }
                }, if stderr_open => {
                    match res {
                        Ok(0) | Err(_) => {
                            stderr_open = false;
                        }
                        Ok(_) => {
                            idle_sleep.as_mut().reset(tokio::time::Instant::now() + idle_timeout);
                            let pending = if is_agy {
                                agy_background_tasks(&String::from_utf8_lossy(&stderr_buf))
                            } else { None };
                            if let Some(count) = pending {
                                waiting_for_background = true;
                                self.cli_runtime.set_background_wait(task_id, Some(count), idle_timeout.as_secs());
                                let activity = format!("正在等待 {count} 个后台任务完成（仍受总时限约束）");
                                if let Some(snap) = self.cli_runtime.update_turn(task_id, Some(&activity), None, "") {
                                    emit_cli_status_event(self, run, &snap, "running", None);
                                }
                            } else {
                                if stderr_captured.len() < MAX_STDERR_CAPTURE {
                                    let remaining = MAX_STDERR_CAPTURE - stderr_captured.len();
                                    let take = remaining.min(stderr_buf.len());
                                    stderr_captured.extend_from_slice(&stderr_buf[..take]);
                                }
                                let _ = self.cli_runtime.update_turn(task_id, None, None, "");
                            }
                            stderr_buf.clear();
                        }
                    }
                }
                _ = heartbeat.tick() => {
                    if let Some(snap) = self.cli_runtime.snapshot_turn(task_id) {
                        emit_cli_status_event(self, run, &snap, "running", None);
                    }
                }
                _ = &mut idle_sleep, if !waiting_for_background => {
                    break LoopStop::IdleTimeout;
                }
                _ = &mut max_sleep => {
                    break LoopStop::MaxTimeout;
                }
            }
        };

        let discovered_real_sid = acc
            .session_id
            .clone()
            .filter(|sid| !is_synthetic_session_id(&worker.kind, task_id, sid));

        // The live bubble normally becomes the final reply. When the CLI
        // fails there is no record_reply, so preserve its last progress too.
        let save_interrupted = async |acc: &StreamAccumulator| {
            if worker.kind == "codex"
                && let (Some(r), Some(at), Some(text)) = (run, message_started_at, acc.final_result.as_ref())
                && !text.trim().is_empty()
                && self.append_cli_progress(r, text.clone(), at).await.is_err()
            {
                tracing::warn!("Could not save the last interrupted Codex progress message");
            }
        };
        if !matches!(stop_reason, LoopStop::Eof) {
            save_interrupted(&acc).await;
        }
        match stop_reason {
            LoopStop::Eof => {
                let status = match tokio::time::timeout(Duration::from_secs(10), child.wait()).await {
                    Ok(Ok(s)) => {
                        drop(tree);
                        s
                    }
                    Ok(Err(e)) => {
                        drop(tree);
                        save_interrupted(&acc).await;
                        let msg = format!("{} CLI wait failed: {e}", worker.name);
                        self.cleanup_failed_native_session(
                            task_id,
                            worker,
                            resumable_sid,
                            discovered_real_sid.as_deref(),
                            None,
                        )
                        .await;
                        turn_guard.finish(run, "failed", Some(&msg));
                        return Err(Fault::upstream_transport(msg));
                    }
                    Err(_) => {
                        drop(tree);
                        let _ = child.kill().await;
                        child.wait().await.map_err(|e| {
                            Fault::upstream_transport(format!("{} CLI wait failed: {e}", worker.name))
                        })?
                    }
                };

                let stderr_diag = diagnostic(&stderr_captured);
                let sid = discovered_real_sid
                    .clone()
                    .or_else(|| resumable_sid.map(str::to_owned))
                    .unwrap_or_else(|| invocation.fallback_session_id.clone());
                let failed = acc.failed(status.success());
                if failed {
                    save_interrupted(&acc).await;
                }
                let stream_err = acc.error_message.clone();
                let had_streamed_text = !acc.streamed_text.trim().is_empty();
                let output_text = acc.into_final_text();

                let incomplete = waiting_for_background && output_text.trim().is_empty();
                if failed || incomplete {
                    let detail = stream_err
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| (!stderr_diag.is_empty()).then_some(stderr_diag))
                        .or_else(|| {
                            (!output_text.trim().is_empty())
                                .then(|| output_text.chars().take(600).collect())
                        })
                        .unwrap_or_else(|| if incomplete && status.success() {
                            "后台任务尚未回传结果，CLI 已退出。请核对原会话。".to_owned()
                        } else { format!("exit status {status}") });

                    // Auto-heal stale external session when resuming produced zero output
                    if resumable_sid.is_some()
                        && !had_streamed_text
                        && is_session_not_found_error(&detail)
                    {
                        turn_guard.finish(run, "running", None);
                        return Ok(NativeAttemptOutcome::StaleSessionNotFound(detail));
                    }

                    self.cleanup_failed_native_session(
                        task_id,
                        worker,
                        resumable_sid,
                        discovered_real_sid.as_deref(),
                        None,
                    )
                    .await;
                    let msg = format!("{} ({}) failed: {}", worker.name, worker.kind, detail);
                    turn_guard.finish(run, "failed", Some(&msg));
                    return Err(Fault::upstream(msg));
                }

                let final_text = if output_text.trim().is_empty() && !stderr_diag.is_empty() {
                    stderr_diag
                } else {
                    output_text
                };

                self.finish_acp_session(task_id, &sid, &final_text).await?;
                turn_guard.finish(run, "succeeded", None);
                Ok(NativeAttemptOutcome::Success(AcpTurnOutcome {
                    external_session_id: sid,
                    resumed_existing_session: resumable_sid.is_some(),
                    output_text: final_text,
                    protocol_used: "cli".into(),
                }))
            }
            LoopStop::ReadError(mut fault) => {
                drop(tree);
                let _ = child.kill().await;
                let _ = child.wait().await;
                let diag = diagnostic(&stderr_captured);
                if !diag.is_empty() {
                    fault.message = format!("{} (stderr: {})", fault.message, diag);
                }
                self.cleanup_failed_native_session(
                    task_id,
                    worker,
                    resumable_sid,
                    discovered_real_sid.as_deref(),
                    None,
                )
                .await;
                turn_guard.finish(run, "failed", Some(&fault.message));
                Err(fault)
            }
            LoopStop::IdleTimeout | LoopStop::MaxTimeout => {
                drop(tree);
                let _ = child.kill().await;
                let _ = child.wait().await;
                let diag = diagnostic(&stderr_captured);
                let elapsed_secs = started_instant.elapsed().as_secs();
                let last_act = acc
                    .last_activity
                    .as_deref()
                    .unwrap_or("等待 CLI 输出");
                let partial = (!acc.streamed_text.trim().is_empty()).then(|| acc.streamed_text.clone());

                let name = worker.name.trim_end_matches(" CLI");
                let base = match stop_reason {
                    LoopStop::IdleTimeout => format!(
                        "{} CLI 连续 {}s 无任何输出已超时（总耗时 {}s，最后状态：{}）",
                        name,
                        idle_timeout.as_secs(),
                        elapsed_secs,
                        last_act
                    ),
                    LoopStop::MaxTimeout if waiting_for_background => format!(
                        "{name} CLI 等待后台任务时达到总时限 {}s。请核对原会话，后台工作可能仍在运行。",
                        max_timeout.as_secs()
                    ),
                    _ => format!(
                        "{} CLI 总耗时达到上限 {}s（最后状态：{}）",
                        name,
                        max_timeout.as_secs(),
                        last_act
                    ),
                };
                let msg = if diag.is_empty() {
                    base
                } else {
                    format!("{base} (stderr: {diag})")
                };

                self.cleanup_failed_native_session(
                    task_id,
                    worker,
                    resumable_sid,
                    discovered_real_sid.as_deref(),
                    partial.as_deref(),
                )
                .await;
                turn_guard.finish(run, "timed_out", Some(&msg));
                Err(Fault::upstream_transport(msg))
            }
        }
    }

    async fn cleanup_failed_native_session(
        &self,
        task_id: &str,
        worker: &AcpWorker,
        resumable_sid: Option<&str>,
        discovered_real_sid: Option<&str>,
        partial_text: Option<&str>,
    ) {
        let valid_sid = discovered_real_sid
            .or(resumable_sid)
            .filter(|sid| !is_synthetic_session_id(&worker.kind, task_id, sid));
        if let Some(sid) = valid_sid {
            let preview: Option<String> =
                partial_text.map(|t| t.chars().take(240).collect());
            let _ = sqlx::query(
                "UPDATE acp_sessions
                 SET external_session_id=?, pending_prompt_hash=NULL,
                     last_checkpoint=COALESCE(?, last_checkpoint), updated_at=?
                 WHERE task_id=?",
            )
            .bind(sid)
            .bind(preview)
            .bind(now())
            .bind(task_id)
            .execute(&self.pool)
            .await;
        } else {
            let _ = self.clear_failed_binding(task_id).await;
        }
    }

    // Keep the row that owns pending handoffs and inactive providers' threads.
    async fn clear_failed_binding(&self, task_id: &str) -> Result<()> {
        let mut tx = self.write().await?;
        sqlx::query("DELETE FROM acp_sessions WHERE task_id=?1
            AND NOT EXISTS(SELECT 1 FROM cli_reconnects WHERE task_id=?1)
            AND NOT EXISTS(SELECT 1 FROM cli_parked_threads WHERE task_id=?1)")
            .bind(task_id).execute(&mut *tx).await?;
        sqlx::query("UPDATE acp_sessions SET pending_prompt_hash=NULL, external_session_id=''
            WHERE task_id=?").bind(task_id).execute(&mut *tx).await?;
        self.commit(tx).await
    }

    async fn finish_acp_session(
        &self,
        task_id: &str,
        external_session_id: &str,
        output_text: &str,
    ) -> Result<()> {
        let preview: String = output_text.chars().take(240).collect();
        let mut tx = self.write().await?;
        sqlx::query(
            "UPDATE acp_sessions
             SET external_session_id=?, pending_prompt_hash=NULL, last_checkpoint=?, updated_at=?
             WHERE task_id=?",
        )
        .bind(external_session_id)
        .bind(preview)
        .bind(now())
        .bind(task_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM cli_reconnects WHERE task_id=?")
            .bind(task_id).execute(&mut *tx).await?;
        self.commit(tx).await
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
             worker_id=excluded.worker_id,
             project_id=excluded.project_id,
             pending_prompt_hash=excluded.pending_prompt_hash,
             updated_at=excluded.updated_at",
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

fn should_mirror_activity_to_reasoning(activity: &str) -> bool {
    !activity.starts_with("正在生成回复")
        && !activity.starts_with("正在思考")
        && !activity.starts_with("已完成执行")
}

fn is_session_not_found_error(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    (lower.contains("conversation") || lower.contains("session") || lower.contains("thread"))
        && (lower.contains("not found")
            || lower.contains("does not exist")
            || lower.contains("no such")
            || lower.contains("invalid"))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn read_only_rejects_acp_before_starting_or_resetting_session() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let store = Store::open(dunce::canonicalize(tmp.path())?).await?;
        store.change_global_permissions(serde_json::from_value(json!({"full_access":true}))?).await?;
        let worker = store.save_acp_worker(serde_json::from_value(json!({
            "kind":"gemini","name":"Fixture","command":"offline","protocol":"acp"
        }))?).await?;
        assert!(!worker.read_only_supported);
        sqlx::query("UPDATE acp_workers SET read_only_supported=1 WHERE id=?")
            .bind(&worker.id).execute(&store.pool).await?;
        assert!(!store.acp_workers().await?.iter().find(|w| w.id == worker.id).unwrap().read_only_supported);
        store.mark_acp_pending("chat:fixture", &worker, "__global__", "original", "pending").await?;
        let err = store.run_acp_turn_with_options(
            None, &worker.id, "__global__", tmp.path(), "chat:fixture", "test",
            CliTurnOptions { read_only: true, resume_after_interruption: true, ..Default::default() },
            Duration::from_secs(1),
        ).await.unwrap_err();
        assert_eq!(err.code, "invalid_request");
        assert!(err.message.contains("只读"));
        let session = store.acp_session("chat:fixture").await?.unwrap();
        assert_eq!(session.pending_prompt_hash.as_deref(), Some("pending"));
        Ok(())
    }

    #[test]
    fn only_a_positive_automatic_wait_notice_can_suspend_idle() {
        let line = "root agent idle; waiting for 1 background task(s) to finish";
        assert_eq!(agy_background_tasks(line), Some(1));
        assert_eq!(
            agy_background_tasks("\x1b[32mroot agent idle; waiting for 3 background tasks to finish\x1b[0m\r\n"),
            Some(3)
        );
        assert_eq!(agy_background_tasks(&line.replace('1', "0")), None);
        assert_eq!(agy_background_tasks(&format!("error: {line}")), None);
        assert_eq!(agy_background_tasks("root agent idle"), None);
    }

    #[tokio::test]
    async fn interrupted_pipe_read_retains_bytes_and_enforces_line_limit() {
        let (mut writer, reader) = tokio::io::duplex(64);
        let mut reader = BufReader::new(reader);
        let mut buf = vec![];
        writer.write_all(b"first").await.unwrap();
        tokio::select! {
            biased;
            _ = read_cli_line(&mut reader, &mut buf, 8) => panic!("incomplete line"),
            _ = std::future::ready(()) => {}
        }
        writer.write_all(b" part\nend").await.unwrap();
        writer.shutdown().await.unwrap();
        assert_eq!(read_cli_line(&mut reader, &mut buf, 8).await.unwrap(), 9);
        assert_eq!(buf, b"first par");
        buf.clear();
        assert_eq!(read_cli_line(&mut reader, &mut buf, 8).await.unwrap(), 2);
        assert_eq!(buf, b"t\n");
        buf.clear();
        assert_eq!(read_cli_line(&mut reader, &mut buf, 8).await.unwrap(), 3);
        assert_eq!(buf, b"end");
        buf.clear();
        assert_eq!(read_cli_line(&mut reader, &mut buf, 8).await.unwrap(), 0);
    }
}
