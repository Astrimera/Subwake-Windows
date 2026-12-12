//! 100% Codex-compatible Turn Loop, Wire Request Builder, `RwLock` Parallel
//! Tool Execution, Auto-Compaction, Steering Preemption, and Hooks Integration.
//!
//! Mirrors `codex-rs/core/src/session/turn.rs`, `tools/parallel.rs`, and `client.rs`.

use super::agents_md::discover_agents_md;
use super::apply_patch::apply_codex_patch;
use super::compact::{
    build_local_compacted_history, build_v2_compacted_history, local_compaction_prompt_item,
    remote_compaction_trigger_item, compaction_limits, trim_trailing_outputs_for_remote_compact,
};
use super::config::{
    CodexApprovalPolicy, CodexConfig, CodexSandboxMode, load_codex_config,
    merge_subwake_mcp_servers,
};
use super::context::{
    CodexContextState, WorldStateSnapshot, resolve_approval_policy, resolve_sandbox_mode,
};
use super::environment::{DetectedShell, detect_default_shell};
use super::mcp::CodexMcpManager;
use super::prompts::render_base_instructions;
use super::skills::{
    build_explicit_skill_injection_items, discover_skills, render_skills_catalog_fragment,
};
use super::tools::{
    CodexExecPool, build_codex_wire_tools, execute_codex_multi_agent,
    execute_codex_update_plan, execute_view_image,
    supports_parallel_tool_calls,
};
use super::truncate::{TruncationPolicy, formatted_truncate_text};
use crate::engine::Service;
use crate::error::{Fault, Result};
use crate::extensions::hooks::HookEvent;
use crate::provider::{
    self, RegistryReply,
    registry::{Wire, normalize_chatgpt_service_tier},
};
use crate::store::{CallStart, PendingCall, ToolAccess};
use crate::types::{Chat, Item, Run};
use futures::StreamExt;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

/// Persistent in-memory Codex session state held per `chat_id`.
pub struct CodexSession {
    binding: Option<String>,
    pub context: CodexContextState,
    pub mcp: CodexMcpManager,
    pub exec_pool: Arc<CodexExecPool>,
    pub shell: DetectedShell,
}

impl CodexSession {
    pub fn new(chat_id: String, base_instructions: String) -> Self {
        Self {
            binding: None,
            context: CodexContextState::new(chat_id, base_instructions),
            mcp: CodexMcpManager::default(),
            exec_pool: Arc::new(CodexExecPool::default()),
            shell: detect_default_shell(),
        }
    }
}

struct PreparedTurnContext {
    scopes: crate::extensions::roles::RoleScope,
    mcp_policy: tokio_util::sync::CancellationToken,
    cfg: CodexConfig,
    cwd: Option<PathBuf>,
    sandbox: CodexSandboxMode,
    approval: CodexApprovalPolicy,
    collaboration_mode: String,
    world_state: WorldStateSnapshot,
    skills: super::skills::DiscoveredSkills,
    truncation: TruncationPolicy,
    checkpoint_key: String,
    selected: RegistryReply,
    binding: String,
    qq_bridge_enabled: bool,
    project_chat_tools: Vec<crate::provider::Definition>,
}

impl PreparedTurnContext {
    async fn mcp_request<T>(&self, request: impl std::future::Future<Output = Result<T>>) -> Result<T> {
        tokio::select! {
            biased;
            _ = self.mcp_policy.cancelled() => Err(Fault::conflict("MCP access changed")),
            result = request => result,
        }
    }
}

impl Service {
    /// Execute a run using the 100% Codex-compatible native agent runtime.
    pub(crate) async fn codex_turn(
        self: &Arc<Self>,
        claimed: Run,
        preempt: Arc<tokio::sync::Notify>,
    ) -> Result<()> {
        let run_id = claimed.id;
        let mut doom_loop = crate::engine::context::world_state::DoomLoopGuard::default();
        let mut stop_hook_blocks = 0usize;
        let mut consecutive_continuations = 0usize;
        let mut cached_prep: Option<((String, String, i64), PreparedTurnContext)> = None;

        loop {
            let run = self.store.run(&run_id).await?;
            if run.cancel_requested {
                return self.store.cancel_live(&run_id).await;
            }
            if run.state != "running" {
                return Ok(());
            }
            let chat = self.store.chat(&run.chat_id).await?;
            let rev = self.store.codex_context_revision().await?;
            let chat_cfg_digest = crate::types::digest(
                &serde_json::to_vec(&(&chat.settings, &chat.project_id, &chat.mode))
                    .unwrap_or_default(),
            );
            let cache_key = (chat_cfg_digest, run.model_id.clone(), rev);
            let need_prepare = cached_prep
                .as_ref()
                .is_none_or(|(k, p)| *k != cache_key || p.mcp_policy.is_cancelled());
            if need_prepare {
                let fresh = self.prepare_codex_context(&run, &chat).await?;
                cached_prep = Some((cache_key, fresh));
            }
            let prep = &cached_prep.as_ref().expect("prepared context").1;
            let session_arc = self
                .codex
                .get_or_init(&chat.id, &prep.world_state.model_base_instructions)
                .await;

            // Sync Codex MCP servers (reusing live connections & cached tool catalogs)
            {
                let mut sess = session_arc.lock().await;
                if prep.mcp_policy.is_cancelled() {
                    cached_prep = None;
                    continue;
                }
                let sync = prep.mcp_request(sess.mcp.sync(&prep.cfg, &self.client, prep.cwd.as_deref(), &prep.scopes)).await;
                if prep.mcp_policy.is_cancelled() {
                    cached_prep = None;
                    continue;
                }
                sync?;
                if !sess.mcp.newly_unavailable.is_empty() {
                    let _ = self
                        .store
                        .emit_run(
                            &run,
                            "extensions.unavailable",
                            json!({"mcp_servers": sess.mcp.newly_unavailable}),
                        )
                        .await;
                }
            }

            let pending = self.store.pending_calls(&run, 24).await?;
            if !pending.is_empty() {
                if self
                    .codex_execute_tool_batch(
                        &run,
                        &chat,
                        prep,
                        &session_arc,
                        pending,
                        &mut doom_loop,
                    )
                    .await?
                {
                    return Ok(());
                }
                continue;
            }

            if run.answer_ready {
                if stop_hook_blocks < 3 {
                    let hook = self
                        .store
                        .run_hooks(
                            HookEvent::Stop,
                            None,
                            prep.cwd.as_deref(),
                            json!({
                                "chat_id": chat.id,
                                "run_id": run.id,
                                "steps": run.steps,
                                "agent_mode": "codex",
                            }),
                        )
                        .await?;
                    if hook.blocked {
                        stop_hook_blocks += 1;
                        let reason = hook
                            .reason
                            .unwrap_or_else(|| "Stop hook requested additional work".into());
                        let _ = self
                            .store
                            .append_system_notice(
                                &run,
                                format!("<system_context_update>\n[stop_hook_feedback]\n{reason}\n</system_context_update>"),
                            )
                            .await;
                        self.store.reopen_answer_for_hook(&run).await?;
                        continue;
                    }
                }
                if self.store.finish_answer(&run).await? {
                    return Ok(());
                }
                continue;
            }

            // Drain mid-turn steered user inputs before sampling
            self.store.apply_inputs(&run).await?;
            let current_run = self.store.run(&run_id).await?;
            if current_run.max_steps > 0 && current_run.steps >= current_run.max_steps {
                return Err(Fault::conflict(format!(
                    "run reached its configured step_budget of {} steps",
                    current_run.max_steps
                )));
            }

            let wire_tools = self.sync_codex_window(&current_run, &chat, prep, &session_arc).await?;

            // Sample next model turn with stream preemption support
            let preempted = {
                let notified = preempt.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                tokio::select! {
                    biased;
                    _ = notified => true,
                    res = self.codex_sample_step(&current_run, &chat, prep, &session_arc, wire_tools, &mut consecutive_continuations) => {
                        res?;
                        false
                    }
                }
            };
            if preempted {
                self.store.emit_ephemeral(
                    &current_run,
                    "model.preempted",
                    json!({"step": current_run.steps + 1, "reason": "user_steer"}),
                );
                let mut sess = session_arc.lock().await;
                sess.context.push_item(
                    json!({
                        "type": "message",
                        "role": "user",
                        "content": [{
                            "type": "input_text",
                            "text": format!("<turn_aborted>{}</turn_aborted>", super::prompts::TURN_ABORTED_BODY),
                        }],
                    }),
                    prep.truncation,
                );
            }
        }
    }

    async fn prepare_codex_context(
        &self,
        run: &Run,
        chat: &Chat,
    ) -> Result<PreparedTurnContext> {
        let mcp_policy = self.codex.mcp_policy();
        let mut selected = self
            .store
            .resolve_model(&self.client, &run.model_id)
            .await?;
        let profile = self.store.model_profile(&selected.model).await?;
        selected.model.spec.image_input =
            profile.use_if_verified("vision", selected.model.spec.image_input);
        selected.model.spec.stream = profile
            .overrides
            .get("streaming")
            .copied()
            .unwrap_or(selected.model.spec.stream);
        let binding = provider::model_binding(&selected)?;
        // Opaque compaction data must stay within its originating model and account.
        let account = selected
            .chatgpt
            .as_ref()
            .map(|a| a.row_id.as_str())
            .unwrap_or_default();
        let checkpoint_key = format!(
            "codex_window_v1:{}",
            crate::types::digest(format!("{binding}\0{account}").as_bytes(),)
        );

        let (cwd, workspace_trusted) = if let Some(pid) = &chat.project_id {
            let root = self.store.workspace(chat).await?;
            let trusted = self
                .store
                .projects()
                .await
                .ok()
                .and_then(|list| list.into_iter().find(|p| p.id == *pid))
                .is_some_and(|p| p.workspace_trusted);
            (Some(root), trusted)
        } else {
            (None, false)
        };

        let (permissions, scopes) = self.store.execution_policy(run).await?;
        let mut catalog = self.store.catalog(&chat.settings).await?;
        if chat.settings.role_id.is_none()
            && ((catalog.servers.is_empty() && chat.settings.mcp_servers.is_empty())
                || (catalog.skills.is_empty() && chat.settings.skills.is_empty()))
        {
            let installed = self.store.installed_catalog().await?;
            if catalog.servers.is_empty() && chat.settings.mcp_servers.is_empty() {
                catalog.servers = installed.servers;
            }
            if catalog.skills.is_empty() && chat.settings.skills.is_empty() {
                catalog.skills = installed.skills;
            }
        }

        let data_dir = self.store.root.clone();
        let mut cfg = tokio::task::spawn_blocking({
            let cwd = cwd.clone();
            move || load_codex_config(cwd.as_deref(), workspace_trusted, Some(data_dir.as_path()), None)
        })
        .await
        .map_err(Fault::internal)?;
        merge_subwake_mcp_servers(&mut cfg, &catalog.servers);
        cfg.mcp_servers.retain(|name, config| {
            permissions.mcp != crate::types::Decision::Deny
                && scopes.allows_server(config.subwake_server_id.as_deref().unwrap_or(name))
        });

        if let Some(project) = &chat.project_id {
            cfg.apply_project_consent(&self.store, project).await?;
        }
        let sandbox = if scopes.read_only { CodexSandboxMode::ReadOnly } else { resolve_sandbox_mode(chat, &cfg, scopes.full_access) };
        let approval = resolve_approval_policy(&cfg, &permissions, scopes.full_access);
        let collaboration_mode = chat
            .settings
            .collaboration_mode
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default")
            .to_owned();

        let model_context_window = if selected.model.spec.context_tokens > 0 {
            selected.model.spec.context_tokens
        } else {
            272_000
        };

        let extra_skill_roots: Vec<PathBuf> =
            catalog.skills.iter().map(|s| s.root.clone()).collect();
        let (agents_md, skills) = tokio::task::spawn_blocking({
            let cwd = cwd.clone();
            let cfg_clone = cfg.clone();
            move || {
                let agents = discover_agents_md(cwd.as_deref(), &cfg_clone);
                let sk = discover_skills(cwd.as_deref(), &cfg_clone, &extra_skill_roots);
                (agents, sk)
            }
        })
        .await
        .map_err(Fault::internal)?;

        let skills_catalog =
            render_skills_catalog_fragment(&skills, &cfg, model_context_window);
        let execpolicy = self.store.execpolicy().await.unwrap_or_default();
        let approved_prefixes: Vec<String> = execpolicy
            .rules
            .iter()
            .filter(|r| r.decision == crate::store::execpolicy::RuleDecision::Allow)
            .map(|r| r.prefix.join(" "))
            .collect();
        let shell = detect_default_shell();
        let network_enabled = sandbox == CodexSandboxMode::DangerFullAccess;
        // Keep Codex mode 100% pure and faithful to upstream `codex-rs`:
        // rely on the model's native server `instructions_template` + standard Codex
        // permissions / collaboration / skills / <tools> without injecting custom
        // Subwake style patches. Only append explicit non-default `task_precision`
        // (and official `persistent_instructions` on Proactive / Obsessive tiers).
        let mut subwake_dev_parts: Vec<String> = Vec::new();
        let mut project_chat_tools = Vec::new();
        if self.store.is_project_manager(&chat.id).await? {
            use crate::tools::definitions;
            project_chat_tools.extend([
                definitions::search_chats(), definitions::read_chat(),
                definitions::project_follow_up(), definitions::project_recheck(),
            ].into_iter().filter(|tool| scopes.allows(&tool.name, None, None)));
            if !project_chat_tools.is_empty() {
                subwake_dev_parts.push(crate::tools::chat::MANAGER_HINT.to_owned());
            }
        }
        if let Ok(global_intensity) = self.store.intensity_settings().await {
            let effective = global_intensity.resolve(None, None, &chat.settings);
            if effective.precision != crate::intensity::TaskPrecision::Standard {
                let precision_text = global_intensity.precision_prompt(effective.precision);
                subwake_dev_parts.push(format!(
                    "<task_precision tier=\"{}\" level=\"{}/7\">\n{}\n</task_precision>",
                    effective.precision.as_str(),
                    effective.precision.level(),
                    precision_text,
                ));
            }
            if matches!(
                effective.precision,
                crate::intensity::TaskPrecision::Proactive
                    | crate::intensity::TaskPrecision::Obsessive
            ) {
                let persistent = selected
                    .model
                    .spec
                    .persistent_instructions
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(super::prompts::DEFAULT_PERSISTENT_INSTRUCTIONS);
                subwake_dev_parts.push(persistent.to_owned());
            }
        }
        let qq_hint = crate::qq_bridge::prompt_hint_for_chat(&self.store, &chat.id).await;
        let qq_bridge_enabled = !qq_hint.is_empty();
        if qq_bridge_enabled {
            subwake_dev_parts.push(qq_hint.trim().to_owned());
        }
        if !subwake_dev_parts.is_empty() {
            let subwake_dev_block = subwake_dev_parts.join("\n\n");
            cfg.developer_instructions = Some(match cfg.developer_instructions.take() {
                Some(existing) if !existing.trim().is_empty() => {
                    format!("{}\n\n{subwake_dev_block}", existing.trim())
                }
                _ => subwake_dev_block,
            });
        }

        let world_state = WorldStateSnapshot::build(
            &selected.model.spec.model,
            &cfg,
            cwd.as_deref(),
            &shell,
            &sandbox,
            &approval,
            network_enabled,
            &approved_prefixes,
            &collaboration_mode,
            skills_catalog,
            &agents_md,
            &[],
        )
        .with_model_overrides(
            &cfg,
            selected.model.spec.base_instructions.as_deref(),
            selected.model.spec.collaboration_mode_default.as_deref(),
        );

        let truncation = if let Some(limit) = cfg.tool_output_token_limit {
            TruncationPolicy::Tokens(limit)
        } else if let Some(tokens) = selected.model.spec.truncation_tokens {
            TruncationPolicy::Tokens(tokens)
        } else if selected.model.spec.wire == Wire::Responses {
            match selected.model.spec.truncation_bytes {
                Some(bytes) if (bytes as usize) > TruncationPolicy::default().byte_budget() => {
                    TruncationPolicy::Bytes(bytes as usize)
                }
                _ => TruncationPolicy::default(),
            }
        } else if let Some(bytes) = selected.model.spec.truncation_bytes {
            TruncationPolicy::Bytes(bytes as usize)
        } else {
            TruncationPolicy::default()
        };

        Ok(PreparedTurnContext {
            mcp_policy,
            scopes,
            cfg,
            cwd,
            sandbox,
            approval,
            collaboration_mode,
            world_state,
            skills,
            truncation,
            checkpoint_key,
            selected,
            binding,
            qq_bridge_enabled,
            project_chat_tools,
        })
    }

    async fn codex_sample_step(
        &self,
        run: &Run,
        chat: &Chat,
        prep: &PreparedTurnContext,
        session_arc: &Arc<AsyncMutex<CodexSession>>,
        wire_tools: Vec<Value>,
        consecutive_continuations: &mut usize,
    ) -> Result<()> {
        let wire_input = session_arc.lock().await.context
            .build_wire_input(prep.selected.model.spec.image_input);

        let effective_effort = run
            .effort
            .as_deref()
            .or(prep.selected.model.spec.default_reasoning_level.as_deref());
        let request = build_codex_request_json(
            &prep.selected,
            effective_effort,
            chat.settings.service_tier.as_deref(),
            Some(chat.id.as_str()),
            wire_input,
            wire_tools,
            true,
        );

        let step = run.steps + 1;
        if !self.store.begin_model(run).await? {
            return Ok(());
        }
        let reply = provider::generate_raw_stream(
            &self.client,
            Some(&self.store),
            &prep.selected,
            Some(chat.id.as_str()),
            Some(run.id.as_str()),
            request,
            |delta| {
                self.store.emit_ephemeral(
                    run,
                    "model.delta",
                    json!({"step": step, "text": delta}),
                );
                std::future::ready(Ok(()))
            },
            |delta| {
                self.store.emit_ephemeral(
                    run,
                    "model.reasoning",
                    json!({"step": step, "text": delta}),
                );
                std::future::ready(Ok(()))
            },
        )
        .await?;

        // Replay only the redacted, committed history on the next iteration.
        let needs_follow_up = if reply.requests_continuation() && *consecutive_continuations < 6 {
            *consecutive_continuations += 1;
            tracing::debug!(
                run = %run.id,
                step,
                end_turn = ?reply.end_turn,
                phase = ?reply.last_phase,
                consecutive = *consecutive_continuations,
                "Continuing Codex turn after non-terminal commentary / end_turn=false response"
            );
            true
        } else {
            if !reply.calls.is_empty() {
                *consecutive_continuations = 0;
            }
            false
        };
        let usage = reply.usage;
        let assistant_item = Item::Assistant {
            text: reply.text,
            calls: reply.calls.clone(),
            provider_items: reply.provider_items,
        };
        let reply_seq = self.store
            .record_reply_with_continuation(
                run,
                &assistant_item,
                &reply.calls,
                usage.clone(),
                needs_follow_up,
            )
            .await?;
        session_arc.lock().await.context.pending_usage = reply_seq.map(|seq| (seq, usage));
        Ok(())
    }

    /// Run contiguous parallel-safe calls concurrently; persist each result before
    /// moving to the next exclusive call or yielding a parked run to the scheduler.
    async fn codex_execute_tool_batch(
        self: &Arc<Self>,
        run: &Run,
        chat: &Chat,
        prep: &PreparedTurnContext,
        session_arc: &Arc<AsyncMutex<CodexSession>>,
        pending: Vec<PendingCall>,
        doom_loop: &mut crate::engine::context::world_state::DoomLoopGuard,
    ) -> Result<bool> {
        let mut pending = pending.into_iter().peekable();
        while let Some(first) = pending.next() {
            let mut segment = vec![first];
            {
                let sess = session_arc.lock().await;
                if supports_parallel_tool_calls(&segment[0].call.name, &sess.mcp) {
                    while let Some(next) = pending.next_if(|next| supports_parallel_tool_calls(&next.call.name, &sess.mcp)) {
                        segment.push(next);
                    }
                }
            }

            // Gate in order. As soon as one call parks, the remaining calls stay pending.
            // Already authorized operations continue and commit before this drive exits.
            let parallelism = segment.len();
            let (send, received) = futures::channel::mpsc::unbounded();
            let authorize = async move {
                for call in segment {
                    // Register before authorization, including when execution is queued behind another tool.
                    let grant = (call.call.name == "exec_command")
                        .then(|| self.store.terminal_grants.begin(&chat.id, &run.id));
                    let gate = match self.codex_gate_call(run, prep, session_arc, &call).await {
                        Err(err) if err.code == "invalid_request" => GateOutcome::Immediate(
                            CodexToolOutcome::wire_text(&call, err.message, false)
                        ),
                        result => result?,
                    };
                    if matches!(gate, GateOutcome::Parked) {
                        return Ok::<bool, Fault>(true);
                    }
                    send.unbounded_send((call, gate, grant)).map_err(Fault::internal)?;
                }
                Ok(false)
            };
            let execute = async {
                let mut results = received.map(|(call, gate, grant)| async move {
                    let (result, effective) = match gate {
                        GateOutcome::Ready(args) => (self.codex_run_single_tool(run, chat, prep, session_arc, &call, args.clone(), grant).await, Some(args)),
                        GateOutcome::Immediate(outcome) => (Ok(outcome),None),
                        GateOutcome::Parked => unreachable!("parked calls are never dispatched"),
                    };
                    (call, result, effective)
                }).buffer_unordered(parallelism);
                let mut failure = None;
                while let Some((call, result, effective)) = results.next().await {
                    if let Err(err) = self.codex_finish_tool(run, prep, &call, result, effective.as_ref(), doom_loop).await {
                        failure.get_or_insert(err);
                    }
                }
                failure.map_or(Ok(()), Err)
            };
            let (parked, finished) = futures::join!(authorize, execute);
            finished?;
            if parked? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    async fn codex_finish_tool(
        &self, run: &Run, prep: &PreparedTurnContext, call: &PendingCall,
        result: Result<CodexToolOutcome>, effective: Option<&Value>,
        doom_loop: &mut crate::engine::context::world_state::DoomLoopGuard,
    ) -> Result<()> {
        let mut abort = None;
        let mut outcome = match result {
            Ok(outcome) => outcome,
            Err(error) => {
                let mut message = error.message;
                match doom_loop.observe_failure(&call.call.name, &call.call.arguments, &message) {
                    crate::engine::context::world_state::DoomLoopAction::Warn(n) => {
                        message.push_str(&format!("\n[doom_loop_warning: {n} consecutive identical failures — change approach]"));
                    }
                    crate::engine::context::world_state::DoomLoopAction::Abort(n) => {
                        abort = Some(Fault::conflict(format!("doom_loop_detected: {} failed {n} times identically", call.call.name)));
                    }
                    crate::engine::context::world_state::DoomLoopAction::Continue => {}
                }
                CodexToolOutcome::wire_text(call, message, false)
            }
        };
        if outcome.ok {
            doom_loop.observe_success();
        }
        if let Some(args) = effective {
            self.store.post_tool_hook(run, call, prep.cwd.as_deref(), args, &mut outcome.store_value, true).await;
        }
        self.store.finish_call(run, call, &outcome.store_value).await?;
        abort.map_or(Ok(()), Err)
    }

    async fn codex_gate_call(
        &self,
        run: &Run,
        prep: &PreparedTurnContext,
        session_arc: &Arc<AsyncMutex<CodexSession>>,
        call: &PendingCall,
    ) -> Result<GateOutcome> {
        let mut args: Value = serde_json::from_str(&call.call.arguments).unwrap_or_else(|_| {
            if call.call.name == "apply_patch" {
                json!({"patch": call.call.arguments})
            } else {
                json!({})
            }
        });
        if !args.is_object() {
            args = json!({});
        }

        // PreToolUse lifecycle hook
        let hook = self.store.pre_tool_hook(run, call, prep.cwd.as_deref(), &args, true).await?;
        if hook.blocked {
            let reason = hook
                .reason
                .unwrap_or_else(|| "blocked by PreToolUse hook".into());
            return Ok(GateOutcome::Immediate(CodexToolOutcome::wire_text(
                call, reason, false,
            )));
        }
        if let Some(updated) = hook.updated_input
            && updated.is_object()
        {
            args = updated;
        }

        let name = call.call.name.as_str();
        let server_id = |name: &str| prep.cfg.mcp_servers.get(name)
            .and_then(|cfg| cfg.subwake_server_id.clone()).unwrap_or_else(|| name.to_owned());
        let access = match name {
            "connect_project_mcp" => {
                let name = args["server"].as_str().unwrap_or_default();
                let Some(binding) = prep.cfg.pending_project_mcp.get(name) else {
                    return Ok(GateOutcome::Immediate(CodexToolOutcome::wire_text(call, "server is unavailable or already connected".into(), false)));
                };
                ToolAccess::Mcp(json!({"server_id":server_id(name), "server_name":name, "tool_name":"connect", "bindings":[binding]}))
            }
            "tool_search" | "list_mcp_resources" | "list_mcp_resource_templates" | "read_mcp_resource" => {
                let selected = args["server"].as_str();
                let servers: Vec<_> = if let Some(server) = selected {
                    vec![server_id(server)]
                } else {
                    prep.cfg.mcp_servers.iter().filter(|(_, cfg)| cfg.enabled)
                        .map(|(name, _)| server_id(name)).collect()
                };
                let bindings: Vec<_> = prep.cfg.mcp_servers.iter()
                    .filter(|(name,cfg)| cfg.enabled && selected.is_none_or(|s| s == name.as_str()))
                    .filter_map(|(name,_)| prep.cfg.mcp_binding(name)).collect();
                ToolAccess::Mcp(json!({"server_id": selected.map(server_id), "server_ids": servers, "bindings":bindings}))
            }
            "search_chats" | "read_chat" | "follow_up_chat" | "schedule_followup" => {
                if !prep.project_chat_tools.iter().any(|tool| tool.name == name)
                    || !self.store.is_project_manager(&run.chat_id).await?
                {
                    return Ok(GateOutcome::Immediate(CodexToolOutcome::wire_text(
                        call, "project management tool unavailable for this conversation".into(), false,
                    )));
                }
                ToolAccess::classify(name, &args, Value::Null)
            }
            "qq_bridge" => {
                if !prep.qq_bridge_enabled {
                    return Ok(GateOutcome::Immediate(CodexToolOutcome::wire_text(
                        call,
                        "qq_bridge is not enabled for this conversation".into(),
                        false,
                    )));
                }
                crate::qq_bridge::access(&args)
            }
            "exec_command" | "write_stdin" | "view_image" | "subwake_browser" | "present_files" | "apply_patch"
            | "update_plan" | "request_user_input" | "spawn_agent" | "send_input"
            | "resume_agent" | "wait_agent" | "close_agent" => {
                ToolAccess::classify(name, &args, Value::Null)
            }
            other => {
                let sess = session_arc.lock().await;
                let Some(tool) = sess.mcp.lookup(other) else {
                    return Ok(GateOutcome::Immediate(CodexToolOutcome::wire_text(call, format!("unknown Codex tool {other}"), false)));
                };
                ToolAccess::Mcp(json!({"server_id": server_id(&tool.server_name),
                    "server_name": tool.server_name, "tool_name": tool.raw_tool_name, "bindings":[prep.cfg.mcp_binding(&tool.server_name)]}))
            }
        };
        match self
            .store
            .start_codex_call(run, call, access, &args, &prep.sandbox, &prep.approval)
            .await?
        {
            CallStart::Started => Ok(GateOutcome::Ready(args)),
            CallStart::NeedsApproval => Ok(GateOutcome::Parked),
            CallStart::Denied | CallStart::Reload => {
                let msg = if call.call.name == "apply_patch" {
                    "patch rejected by policy".to_owned()
                } else {
                    format!(
                        "tool `{}` was denied by sandbox/approval policy",
                        call.call.name
                    )
                };
                Ok(GateOutcome::Immediate(CodexToolOutcome::wire_text(
                    call, msg, false,
                )))
            }
        }
    }

    async fn codex_run_single_tool(
        self: &Arc<Self>,
        run: &Run,
        chat: &Chat,
        prep: &PreparedTurnContext,
        session_arc: &Arc<AsyncMutex<CodexSession>>,
        call: &PendingCall,
        args: Value,
        terminal_grant: Option<Arc<tokio_util::sync::CancellationToken>>,
    ) -> Result<CodexToolOutcome> {
        let name = call.call.name.as_str();
        let sandbox = if matches!(name, "exec_command" | "write_stdin" | "apply_patch" | "view_image") {
            let (policy, scope) = self.store.execution_policy(run).await?;
            let live = self.store.chat(&run.chat_id).await?;
            // In Codex mode, hands-on workspace chats (`Tier::Manager` / `Quick` / `Worker`)
            // are direct coding threads just like upstream `codex-rs`; only enforce explicit
            // role allow/deny scopes and sandbox/shell policies here rather than blocking
            // `exec_command`/`apply_patch` via `Tier::Manager`.
            if !scope.allows(name, None, None) {
                return Err(Fault::invalid("tool is outside the current role's permissions"));
            }
            if matches!(name, "exec_command" | "write_stdin") && (policy.shell == crate::types::Decision::Deny || (scope.read_only && !scope.review_shell)) {
                return Err(Fault::invalid("shell access is disabled for this task"));
            }
            let wants_host = args["sandbox_permissions"].as_str() == Some("require_escalated") || args["require_escalated"].as_bool() == Some(true);
            if scope.read_only || (!scope.full_access && policy.write == crate::types::Decision::Deny) {
                CodexSandboxMode::ReadOnly
            } else if name == "exec_command" && wants_host && call.approved {
                CodexSandboxMode::DangerFullAccess
            } else if name == "exec_command" && (policy.shell == crate::types::Decision::Ask || policy.write == crate::types::Decision::Ask)
                && !scope.full_access && !call.approved
                && self.store.execpolicy().await?.readonly_candidate(args["cmd"].as_str().unwrap_or_default())
            {
                CodexSandboxMode::ReadOnly
            } else {
                resolve_sandbox_mode(&live, &prep.cfg, scope.full_access)
            }
        } else { prep.sandbox.clone() };
        let default_cwd = prep
            .cwd
            .clone()
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

        match name {
            "search_chats" | "read_chat" | "follow_up_chat" | "schedule_followup" => {
                use crate::tools::chat::{ChatAccess, project_follow_up, project_recheck};
                if matches!(name, "follow_up_chat" | "schedule_followup")
                    && let Some(previous) = self.store.prior_dispatch_output(run, call, &args).await?
                {
                    return Ok(CodexToolOutcome { ok: previous["ok"] == true, store_value: previous });
                }
                let result = match name {
                    "search_chats" => ChatAccess::ManagedProject.search(&self.store, chat, &args).await?,
                    "read_chat" => ChatAccess::ManagedProject.read_chat(&self.store, chat, &args).await?,
                    "follow_up_chat" => project_follow_up(&self.store, run, &call.id, args).await?,
                    _ => project_recheck(&self.store, run, &call.id, args).await?,
                };
                Ok(CodexToolOutcome::wire_text(call, result.to_string(), true))
            }
            "exec_command" => {
                if sandbox != CodexSandboxMode::DangerFullAccess && prep.cwd.is_none() {
                    return Err(Fault::invalid("a restricted command requires a workspace"));
                }
                let (exec_pool, shell) = {
                    let sess = session_arc.lock().await;
                    (sess.exec_pool.clone(), sess.shell.clone())
                };
                let mut args = args;
                if let Some(cmd) = args["cmd"].as_str()
                    && let std::borrow::Cow::Owned(script) =
                        crate::store::execpolicy::prepare_shell(cmd, &sandbox, call.approved)?
                {
                    args["cmd"] = Value::String(script);
                }
                let (mut text, patch_root, patch_records) = exec_pool
                    .exec_command(&args, &default_cwd, &shell, &sandbox, prep.truncation,
                        terminal_grant.ok_or_else(|| Fault::internal("missing terminal grant"))?)
                    .await?;
                if let Some(root) = patch_root {
                    if let Err(e) = self.store.record_file_edits(run, &call.id, &root, &patch_records).await {
                        text.push_str(&format!("\nEdit applied. Rewind checkpoint unavailable: {e}"));
                    }
                }
                Ok(CodexToolOutcome::wire_text(call, text, true))
            }
            "write_stdin" => {
                let exec_pool = {
                    let sess = session_arc.lock().await;
                    sess.exec_pool.clone()
                };
                let text = exec_pool.write_stdin(&args, prep.truncation, &sandbox, prep.cwd.as_deref()).await?;
                Ok(CodexToolOutcome::wire_text(call, text, true))
            }
            "apply_patch" => {
                if sandbox == CodexSandboxMode::ReadOnly { return Err(Fault::invalid("workspace is read-only")); }
                let patch = args["patch"]
                    .as_str()
                    .or_else(|| args["input"].as_str())
                    .ok_or_else(|| Fault::invalid("apply_patch requires patch text"))?;
                let _lock = self.writes.lock().await;
                let root = prep
                    .cwd
                    .as_deref()
                    .ok_or_else(|| Fault::invalid("apply_patch requires a workspace directory"))?;
                let mut outcome = apply_codex_patch(root, patch, prep.truncation)?;
                let checkpoint = match self.store.record_file_edits(run, &call.id, root, &outcome.records).await {
                    Ok(()) => json!({"available":true}),
                    Err(e) => {
                        outcome.model_output.push_str(&format!("\nEdit applied. Rewind checkpoint unavailable: {e}"));
                        json!({"available":false,"error":e.message})
                    }
                };
                let wire_item = json!({
                    "type": "custom_tool_call_output",
                    "call_id": call.call.id,
                    "output": outcome.model_output,
                });
                let store_val = json!({
                    "ok": true,
                    "checkpoint": checkpoint,
                    "summary": outcome.summary,
                    "added": outcome.added,
                    "modified": outcome.modified,
                    "deleted": outcome.deleted,
                    "__codex_wire_item": wire_item,
                });
                Ok(CodexToolOutcome {
                    store_value: store_val,
                    ok: true,
                })
            }
            "update_plan" => {
                let text = execute_codex_update_plan(
                    &self.store,
                    run,
                    &prep.collaboration_mode,
                    &args,
                )
                .await?;
                Ok(CodexToolOutcome::wire_text(call, text, true))
            }
            "view_image" => {
                let content_items = execute_view_image(
                    prep.cwd.as_deref(),
                    &args,
                    prep.selected.model.spec.image_input,
                    sandbox == CodexSandboxMode::DangerFullAccess && self.store.global_permissions().await?.full_access,
                )
                .await?;
                let wire_item = json!({
                    "type": "function_call_output",
                    "call_id": call.call.id,
                    "output": content_items,
                });
                let store_val = json!({
                    "ok": true,
                    "path": args["path"],
                    "__codex_wire_item": wire_item,
                });
                Ok(CodexToolOutcome {
                    store_value: store_val,
                    ok: true,
                })
            }
            "subwake_browser" => {
                let res = crate::browser::execute_with_media(&self.store, run, args).await?;
                let raw_json = serde_json::to_string(&res.value)
                    .unwrap_or_else(|_| "{\"ok\":true}".to_owned());
                let (compact_text, _) = formatted_truncate_text(&raw_json, prep.truncation);
                let wire_output = if let Some(data_url) = res.screenshot_data_url
                    && prep.selected.model.spec.image_input
                {
                    json!([
                        {
                            "type": "input_text",
                            "text": compact_text,
                        },
                        {
                            "type": "input_image",
                            "image_url": data_url,
                            "detail": "auto",
                        }
                    ])
                } else {
                    Value::String(compact_text)
                };
                let wire_item = json!({
                    "type": "function_call_output",
                    "call_id": call.call.id,
                    "output": wire_output,
                });
                let mut store_val = res.value;
                if let Some(obj) = store_val.as_object_mut() {
                    obj.insert("__codex_wire_item".into(), wire_item);
                }
                Ok(CodexToolOutcome {
                    store_value: store_val,
                    ok: true,
                })
            }
            "present_files" => {
                let root = prep.cwd.clone();
                let res = tokio::task::spawn_blocking(move || {
                    crate::tools::present_files::execute_sync(root.as_deref(), &args)
                })
                .await
                .map_err(Fault::internal)??;
                let ok = res.get("ok").and_then(Value::as_bool).unwrap_or(false);
                let raw_json = serde_json::to_string(&res)
                    .unwrap_or_else(|_| "{\"ok\":true}".to_owned());
                let (compact_text, _) = formatted_truncate_text(&raw_json, prep.truncation);
                let wire_item = json!({
                    "type": "function_call_output",
                    "call_id": call.call.id,
                    "output": compact_text,
                });
                let mut store_val = res;
                if let Some(obj) = store_val.as_object_mut() {
                    obj.insert("__codex_wire_item".into(), wire_item);
                }
                Ok(CodexToolOutcome {
                    store_value: store_val,
                    ok,
                })
            }
            "qq_bridge" => {
                let res = crate::qq_bridge::execute(self, run, args).await?;
                let ok = res.get("ok").and_then(Value::as_bool).unwrap_or(true);
                let raw_json = serde_json::to_string(&res)
                    .unwrap_or_else(|_| "{\"ok\":true}".to_owned());
                let (compact_text, _) = formatted_truncate_text(&raw_json, prep.truncation);
                let wire_item = json!({
                    "type": "function_call_output",
                    "call_id": call.call.id,
                    "output": compact_text,
                });
                let mut store_val = res;
                if let Some(obj) = store_val.as_object_mut() {
                    obj.insert("__codex_wire_item".into(), wire_item);
                }
                Ok(CodexToolOutcome {
                    store_value: store_val,
                    ok,
                })
            }
            "connect_project_mcp" => {
                let project = chat.project_id.as_deref().ok_or_else(|| Fault::invalid("a project is required"))?;
                let name = args["server"].as_str().unwrap_or_default();
                let binding = prep.cfg.pending_project_mcp.get(name).ok_or_else(|| Fault::conflict("MCP configuration changed"))?;
                if !call.approved { return Err(Fault::conflict("project connection requires user approval")); }
                super::mcp_consent::authorize(&self.store, project, name, binding).await?;
                Ok(CodexToolOutcome::wire_text(call, "Project MCP connection authorized.".into(), true))
            }
            "tool_search" => {
                let query = args["query"].as_str().unwrap_or_default();
                let limit = args["limit"].as_u64().map(|n| n as usize);
                let tools = {
                    let sess = session_arc.lock().await;
                    sess.mcp.search_tools_bm25(query, limit)
                };
                let wire_item = json!({
                    "type": "tool_search_output",
                    "call_id": call.call.id,
                    "status": "completed",
                    "execution": "client",
                    "tools": tools,
                });
                let store_val = json!({
                    "ok": true,
                    "query": query,
                    "matched_namespaces": wire_item["tools"].as_array().map_or(0, Vec::len),
                    "__codex_wire_item": wire_item,
                });
                Ok(CodexToolOutcome {
                    store_value: store_val,
                    ok: true,
                })
            }
            "list_mcp_resources" => {
                let server = args["server"].as_str();
                let cursor = args["cursor"].as_str();
                let res = {
                    let sess = session_arc.lock().await;
                    prep.mcp_request(sess.mcp.list_resources(server, cursor)).await?
                };
                let text = super::truncate::truncate_text(
                    &res.to_string(),
                    prep.truncation.with_serialization_allowance(),
                );
                Ok(CodexToolOutcome::wire_text(call, text, true))
            }
            "list_mcp_resource_templates" => {
                let server = args["server"].as_str();
                let cursor = args["cursor"].as_str();
                let res = {
                    let sess = session_arc.lock().await;
                    prep.mcp_request(sess.mcp.list_resource_templates(server, cursor)).await?
                };
                let text = super::truncate::truncate_text(
                    &res.to_string(),
                    prep.truncation.with_serialization_allowance(),
                );
                Ok(CodexToolOutcome::wire_text(call, text, true))
            }
            "read_mcp_resource" => {
                let server = args["server"].as_str().unwrap_or_default();
                let uri = args["uri"].as_str().unwrap_or_default();
                let res = {
                    let sess = session_arc.lock().await;
                    prep.mcp_request(sess.mcp.read_resource(server, uri)).await?
                };
                let text = super::truncate::truncate_text(
                    &res.to_string(),
                    prep.truncation.with_serialization_allowance(),
                );
                Ok(CodexToolOutcome::wire_text(call, text, true))
            }
            "spawn_agent" | "send_input" | "resume_agent" | "wait_agent" | "close_agent" => {
                let json_text =
                    execute_codex_multi_agent(self, chat, run, name, &args).await?;
                Ok(CodexToolOutcome::wire_text(call, json_text, true))
            }
            other => {
                // Dispatch to Codex MCP manager without holding the session lock across the RPC
                let prepared = {
                    let sess = session_arc.lock().await;
                    sess.mcp.prepare_call(other)
                };
                if let Some(prepared) = prepared {
                    let mcp_tool = prepared.tool.clone();
                    let (output_val, ok, tools_changed) = prep
                        .mcp_request(prepared.execute(
                            args,
                            prep.selected.model.spec.image_input,
                            prep.truncation,
                        ))
                        .await?;
                    let output_indicates_change = matches!(
                        mcp_tool.raw_tool_name.as_str(),
                        "enable_toolset" | "disable_toolset" | "toggle_toolset" | "refresh_tools"
                    ) || output_val.as_str().is_some_and(|s| {
                        let lower = s.to_ascii_lowercase();
                        lower.contains("tool list changed")
                            || lower.contains("tools/list_changed")
                    });
                    if tools_changed || output_indicates_change {
                        let mut sess = session_arc.lock().await;
                        let _ = prep
                            .mcp_request(
                                sess.mcp
                                    .refresh_server_tools(&mcp_tool.server_name, &prep.scopes),
                            )
                            .await;
                    }
                    let store_val = match output_val {
                        Value::String(text) => json!({
                            "ok": ok,
                            "server": mcp_tool.server_name,
                            "tool": mcp_tool.raw_tool_name,
                            "output": text,
                            "__codex_wire_type": "function_call_output",
                        }),
                        other_val => json!({
                            "ok": ok,
                            "server": mcp_tool.server_name,
                            "tool": mcp_tool.raw_tool_name,
                            "__codex_wire_item": {
                                "type": "function_call_output",
                                "call_id": call.call.id,
                                "output": other_val,
                            },
                        }),
                    };
                    Ok(CodexToolOutcome {
                        store_value: store_val,
                        ok,
                    })
                } else {
                    Err(Fault::invalid(format!(
                        "unknown Codex tool `{other}`"
                    )))
                }
            }
        }
    }

    async fn sync_codex_window(
        &self,
        run: &Run,
        chat: &Chat,
        prep: &PreparedTurnContext,
        session: &Arc<AsyncMutex<CodexSession>>,
    ) -> Result<Vec<Value>> {
        let model = &prep.selected.model.spec;
        let (trigger, usable) = compaction_limits(model, prep.cfg.model_auto_compact_token_limit);
        let mut world = prep.world_state.clone();
        let (mut cursor, tools) = {
            let mut sess = session.lock().await;
            world.tools_fragment = sess.mcp.render_tools_world_state_fragment();
            if sess.binding.as_deref() != Some(&prep.checkpoint_key) {
                let mut ctx =
                    CodexContextState::new(chat.id.clone(), world.model_base_instructions.clone());
                ctx.restore_window(&self.store, &prep.checkpoint_key, &world)
                    .await?;
                sess.context = ctx;
                sess.binding = Some(prep.checkpoint_key.clone());
            }
            sess.context.record_world_state(world.clone());
            let responses = model.wire == Wire::Responses;
            let tools = build_codex_wire_tools(
                &prep.cfg,
                &sess.mcp,
                responses,
                model.image_input,
                model.supports_search_tool.unwrap_or(responses),
                &prep.sandbox,
                &prep.collaboration_mode,
                chat.settings.web_search_enabled,
                chat.kind == "project" || chat.parent_id.is_none(),
                prep.qq_bridge_enabled,
                &prep.project_chat_tools,
            );
            sess.context.tool_definition_tokens =
                super::truncate::approx_tokens_from_bytes(serde_json::to_vec(&tools)?.len());
            (sess.context.synced_through_seq, tools)
        };

        // Read forward from the last durable boundary. Never skip early messages
        // just because a chat contains more than one page after a restart.
        const PAGE: i64 = 64;
        let mut latest_user = None;
        loop {
            let batch = self
                .store
                .message_range_asc(&chat.id, cursor, i64::MAX, PAGE + 1)
                .await?;
            let page = &batch[..batch.len().min(PAGE as usize)];
            let items: Vec<_> = page.iter().map(|m| m.item.clone()).collect();
            let files = self
                .store
                .context_files(&chat.id, &items, model.image_input)
                .await?;
            let (more, needs_compact) = {
                let mut sess = session.lock().await;
                let ctx = &mut sess.context;
                let mut estimate = ctx.estimated_total_tokens();
                let mut more = false;
                for (index, msg) in page.iter().enumerate() {
                    let before = ctx.items.len();
                    let at_reply = ctx
                        .pending_usage
                        .as_ref()
                        .is_some_and(|(seq, _)| *seq == msg.seq);
                    ctx.sync_from_store_messages(
                        std::slice::from_ref(msg),
                        &files,
                        &prep.binding,
                        prep.truncation,
                    );
                    if let Item::User { text, .. } = &msg.item {
                        latest_user = Some((msg.seq, text.clone()));
                    }
                    // Scale by newly appended bytes, not the size of the whole chat.
                    // Keep calls with their results across page boundaries.
                    estimate = if at_reply {
                        ctx.estimated_total_tokens()
                    } else {
                        estimate.saturating_add(super::truncate::estimate_wire_items_tokens(
                            &ctx.items[before..],
                        ))
                    };
                    more = index + 1 < batch.len();
                    if estimate >= trigger
                        && !batch
                            .get(index + 1)
                            .is_some_and(|next| matches!(next.item, Item::Tool { .. }))
                    {
                        break;
                    }
                }
                cursor = ctx.synced_through_seq;
                if !more
                    && let Some((seq, text)) = latest_user.take()
                    && seq > ctx.last_injected_user_seq
                {
                    for (_, item) in build_explicit_skill_injection_items(&text, &prep.skills) {
                        ctx.push_item(item, prep.truncation);
                    }
                    ctx.last_injected_user_seq = seq;
                }
                let inside_batch = more
                    && batch
                        .iter()
                        .find(|msg| msg.seq > cursor)
                        .is_some_and(|next| matches!(next.item, Item::Tool { .. }));
                (
                    more,
                    !inside_batch && ctx.estimated_total_tokens() >= trigger,
                )
            };
            if needs_compact {
                self.compact_codex_window(run, chat, prep, session, &world, &tools)
                    .await?;
            }
            if !more {
                break;
            }
            let current = self.store.run(&run.id).await?;
            if current.cancel_requested || current.state != "running" {
                return Err(Fault::conflict("run stopped while restoring context"));
            }
        }
        let used = session.lock().await.context.estimated_total_tokens();
        self.store.emit_ephemeral(
            run,
            "context.estimated",
            json!({
                "model_id": run.model_id, "used": used, "window": model.context_tokens,
                "trigger": trigger, "usable": usable,
            }),
        );
        Ok(tools)
    }

    async fn compact_codex_window(
        &self,
        run: &Run,
        chat: &Chat,
        prep: &PreparedTurnContext,
        session_arc: &Arc<AsyncMutex<CodexSession>>,
        world: &WorldStateSnapshot,
        tools: &[Value],
    ) -> Result<()> {
        let _ = self
            .store
            .run_hooks(
                HookEvent::PreCompact,
                None,
                prep.cwd.as_deref(),
                json!({"chat_id": chat.id, "run_id": run.id, "agent_mode": "codex"}),
            )
            .await;

        let is_responses = prep.selected.model.spec.wire == Wire::Responses;
        let supports_remote_v2 = is_responses
            && (prep.selected.is_chatgpt()
                || prep
                    .selected
                    .model
                    .spec
                    .endpoint()
                    .ok()
                    .and_then(|u| u.host_str().map(str::to_owned))
                    .is_some_and(|h| h == "api.openai.com" || h.ends_with(".openai.azure.com")));

        // 1. Try Remote Compaction V2 on OpenAI / ChatGPT Responses endpoints
        if supports_remote_v2 {
            let mut compact_input = session_arc.lock().await.context
                .build_wire_input(prep.selected.model.spec.image_input);
            let (_, usable) = compaction_limits(&prep.selected.model.spec, prep.cfg.model_auto_compact_token_limit);
            let tool_tokens = session_arc.lock().await.context.tool_definition_tokens;
            trim_trailing_outputs_for_remote_compact(&mut compact_input, usable.saturating_sub(tool_tokens));
            compact_input.push(remote_compaction_trigger_item());
            let req = build_codex_request_json(
                &prep.selected,
                run.effort.as_deref(),
                chat.settings.service_tier.as_deref(),
                Some(chat.id.as_str()),
                compact_input,
                tools.to_vec(),
                true,
            );
            if let Ok(reply) = provider::generate_raw_stream(
                &self.client,
                Some(&self.store),
                &prep.selected,
                Some(chat.id.as_str()),
                Some(run.id.as_str()),
                req,
                |_| std::future::ready(Ok(())),
                |_| std::future::ready(Ok(())),
            )
            .await
            {
                let compaction_item = reply.provider_items.iter().find_map(|p| {
                    p["items"].as_array()?.iter().find(|it| {
                        matches!(
                            it["type"].as_str(),
                            Some("compaction" | "context_compaction")
                        )
                    }).cloned()
                });
                if let Some(comp_item) = compaction_item {
                    let mut sess = session_arc.lock().await;
                    let replaced = build_v2_compacted_history(
                        &sess.context.items,
                        comp_item,
                        world,
                    );
                    sess.context.commit_window(
                        &self.store, run, &prep.checkpoint_key, "codex_remote_v2", replaced, world,
                    ).await?;
                    let _ = self
                        .store
                        .run_hooks(
                            HookEvent::PostCompact,
                            None,
                            prep.cwd.as_deref(),
                            json!({"chat_id": chat.id, "run_id": run.id, "mode": "codex_remote_v2"}),
                        )
                        .await;
                    return Ok(());
                }
            }
        }

        // 2. Local Compaction fallback (exact Codex SUMMARIZATION_PROMPT + drop-oldest retry + SUMMARY_PREFIX)
        let mut temp_ctx = {
            let sess = session_arc.lock().await;
            sess.context.clone()
        };
        let mut summary_text = String::new();
        for attempt in 0..8 {
            let mut input = temp_ctx.build_wire_input(false);
            input.push(local_compaction_prompt_item());
            let req = build_codex_request_json(
                &prep.selected,
                run.effort.as_deref(),
                chat.settings.service_tier.as_deref(),
                Some(chat.id.as_str()),
                input,
                Vec::new(),
                false,
            );
            match provider::generate_raw_stream(
                &self.client,
                Some(&self.store),
                &prep.selected,
                Some(chat.id.as_str()),
                Some(run.id.as_str()),
                req,
                |_| std::future::ready(Ok(())),
                |_| std::future::ready(Ok(())),
            )
            .await
            {
                Ok(reply) => {
                    summary_text = reply.text;
                    break;
                }
                Err(err) if attempt < 7 && temp_ctx.items.len() > 2
                    && ["context_length_exceeded", "maximum context length", "context window exceeded"]
                        .iter().any(|needle| err.message.to_ascii_lowercase().contains(needle)) => {
                    temp_ctx.remove_first_item();
                }
                Err(err) => return Err(err),
            }
        }

        if summary_text.trim().is_empty() {
            return Err(Fault::upstream("compaction returned an empty summary"));
        }
        let mut sess = session_arc.lock().await;
        let replaced =
            build_local_compacted_history(&sess.context.items, &summary_text, world);
        sess.context.commit_window(
            &self.store, run, &prep.checkpoint_key, "codex_local", replaced, world,
        ).await?;
        let _ = self
            .store
            .run_hooks(
                HookEvent::PostCompact,
                None,
                prep.cwd.as_deref(),
                json!({"chat_id": chat.id, "run_id": run.id, "mode": "codex_local"}),
            )
            .await;
        Ok(())
    }
}

enum GateOutcome {
    Ready(Value),
    Parked,
    Immediate(CodexToolOutcome),
}

struct CodexToolOutcome {
    store_value: Value,
    ok: bool,
}

impl CodexToolOutcome {
    fn wire_text(call: &PendingCall, text: String, ok: bool) -> Self {
        let out_type = if call.call.name == "apply_patch" {
            "custom_tool_call_output"
        } else {
            "function_call_output"
        };
        let store_value = json!({
            "ok": ok,
            "output": text,
            "__codex_wire_type": out_type,
        });
        Self {
            store_value,
            ok,
        }
    }
}

/// Build the exact Codex wire payload (`ResponsesApiRequest` on `Wire::Responses`,
/// or faithful Chat Completions conversion on `Wire::ChatCompletions`).
pub fn build_codex_request_json(
    selected: &RegistryReply,
    effort: Option<&str>,
    service_tier: Option<&str>,
    cache_key: Option<&str>,
    wire_input: Vec<Value>,
    wire_tools: Vec<Value>,
    parallel_tool_calls: bool,
) -> Value {
    let model = &selected.model.spec;
    let is_chatgpt = selected.is_chatgpt();
    let is_responses = model.wire == Wire::Responses;
    let stream_flag = if is_chatgpt { true } else { model.stream };

    if is_responses {
        // Exact field ordering matching `codex-rs/codex-api/src/common.rs::ResponsesApiRequest`:
        // NO top-level `instructions` field (`BaseInstructionsFragment` lives at `input[0]`).
        let mut obj = serde_json::Map::new();
        obj.insert("model".into(), json!(model.model));
        obj.insert("stream".into(), json!(stream_flag));
        if is_chatgpt
            && let Some(tier) = normalize_chatgpt_service_tier(service_tier, model)
        {
            obj.insert("service_tier".into(), json!(tier));
        }
        obj.insert("input".into(), Value::Array(wire_input));
        obj.insert("tools".into(), Value::Array(wire_tools));
        obj.insert("tool_choice".into(), json!("auto"));
        obj.insert("parallel_tool_calls".into(), json!(parallel_tool_calls));

        let is_official_openai = !is_chatgpt
            && model
                .endpoint()
                .ok()
                .and_then(|u| u.host_str().map(str::to_owned))
                .as_deref()
                == Some("api.openai.com");
        if let Some(level) = effort {
            let mut reasoning = json!({"effort": level});
            if (is_chatgpt || is_official_openai) && !matches!(level, "none" | "minimal") {
                reasoning["summary"] = json!("auto");
            }
            obj.insert("reasoning".into(), reasoning);
        }
        obj.insert("store".into(), json!(false));
        obj.insert("include".into(), json!(["reasoning.encrypted_content"]));
        if let Some(key) = cache_key.filter(|s| !s.is_empty()) {
            obj.insert("prompt_cache_key".into(), json!(key));
        }
        if is_official_openai {
            obj.insert("prompt_cache_retention".into(), json!("24h"));
        }
        if let Some(verbosity) = model.verbosity.as_deref()
            && matches!(verbosity, "low" | "medium" | "high")
        {
            obj.insert("text".into(), json!({"verbosity": verbosity}));
        }
        Value::Object(obj)
    } else {
        // Faithful Chat Completions conversion for non-Responses custom/local models.
        let mut messages = Vec::new();
        let mut pending_calls: Vec<Value> = Vec::new();
        let flush_calls = |messages: &mut Vec<Value>, pending_calls: &mut Vec<Value>| {
            if !pending_calls.is_empty() {
                messages.push(json!({
                    "role": "assistant",
                    "content": "",
                    "tool_calls": std::mem::take(pending_calls),
                }));
            }
        };
        for item in wire_input {
            match item["type"].as_str() {
                Some("function_call") => {
                    pending_calls.push(json!({
                        "id": item["call_id"],
                        "type": "function",
                        "function": {
                            "name": item["name"],
                            "arguments": item["arguments"],
                        }
                    }));
                }
                Some("custom_tool_call") => {
                    pending_calls.push(json!({
                        "id": item["call_id"],
                        "type": "function",
                        "function": {
                            "name": item["name"],
                            "arguments": json!({"input": item["input"]}).to_string(),
                        }
                    }));
                }
                Some("function_call_output" | "custom_tool_call_output") => {
                    flush_calls(&mut messages, &mut pending_calls);
                    let content = if let Some(s) = item["output"].as_str() {
                        s.to_owned()
                    } else {
                        item["output"].to_string()
                    };
                    messages.push(json!({
                        "role": "tool",
                        "tool_call_id": item["call_id"],
                        "content": content,
                    }));
                }
                _ if item.get("role").is_some() => {
                    flush_calls(&mut messages, &mut pending_calls);
                    let role = match item["role"].as_str() {
                        Some("developer") => "system",
                        Some(other) => other,
                        None => "user",
                    };
                    let text = if let Some(s) = item["content"].as_str() {
                        s.to_owned()
                    } else if let Some(arr) = item["content"].as_array() {
                        arr.iter()
                            .filter_map(|p| p["text"].as_str())
                            .collect::<Vec<_>>()
                            .join("\n\n")
                    } else {
                        String::new()
                    };
                    messages.push(json!({"role": role, "content": text}));
                }
                _ => {}
            }
        }
        flush_calls(&mut messages, &mut pending_calls);

        let cc_tools: Vec<Value> = wire_tools
            .into_iter()
            .filter(|t| t["type"] == "function")
            .map(|t| {
                json!({
                    "type": "function",
                    "function": {
                        "name": t["name"],
                        "description": t["description"],
                        "parameters": t["parameters"],
                    }
                })
            })
            .collect();
        let mut body = json!({
            "model": model.model,
            "stream": stream_flag,
            "messages": messages,
        });
        if !cc_tools.is_empty() {
            body["tools"] = Value::Array(cc_tools);
        }
        if let Some(level) = effort {
            body["reasoning_effort"] = json!(level);
        }
        body
    }
}

/// Inspect resolved Codex mode state for a chat (or workspace) via `GET /api/v1/codex/inspect`.
pub async fn inspect_codex_state(service: &Service, chat_id: Option<&str>) -> Result<Value> {
    let arch = service.store.agent_architecture().await?;
    let (chat_opt, cwd, workspace_trusted, extra_skills, extra_mcp) = if let Some(cid) = chat_id {
        let chat = service.store.chat(cid).await?;
        let cwd = if chat.project_id.is_some() {
            service.store.workspace(&chat).await.ok()
        } else {
            None
        };
        let trusted = if let Some(pid) = &chat.project_id {
            service
                .store
                .projects()
                .await
                .ok()
                .and_then(|list| list.into_iter().find(|p| p.id == *pid))
                .is_some_and(|p| p.workspace_trusted)
        } else {
            false
        };
        let mut cat = service.store.catalog(&chat.settings).await?;
        if chat.settings.role_id.is_none()
            && ((cat.servers.is_empty() && chat.settings.mcp_servers.is_empty())
                || (cat.skills.is_empty() && chat.settings.skills.is_empty()))
        {
            let installed = service.store.installed_catalog().await?;
            if cat.servers.is_empty() && chat.settings.mcp_servers.is_empty() {
                cat.servers = installed.servers;
            }
            if cat.skills.is_empty() && chat.settings.skills.is_empty() {
                cat.skills = installed.skills;
            }
        }
        let sroots: Vec<PathBuf> = cat.skills.iter().map(|s| s.root.clone()).collect();
        (Some(chat), cwd, trusted, sroots, cat.servers)
    } else {
        let installed = service.store.installed_catalog().await?;
        let sroots: Vec<PathBuf> = installed.skills.iter().map(|s| s.root.clone()).collect();
        (None, None, false, sroots, installed.servers)
    };

    let data_dir = service.store.root.clone();
    let mut cfg = tokio::task::spawn_blocking({
        let cwd = cwd.clone();
        move || load_codex_config(cwd.as_deref(), workspace_trusted, Some(data_dir.as_path()), None)
    })
    .await
    .map_err(Fault::internal)?;
    merge_subwake_mcp_servers(&mut cfg, &extra_mcp);

    let (agents_md, skills) = tokio::task::spawn_blocking({
        let cwd = cwd.clone();
        let cfg_clone = cfg.clone();
        move || {
            let a = discover_agents_md(cwd.as_deref(), &cfg_clone);
            let s = discover_skills(cwd.as_deref(), &cfg_clone, &extra_skills);
            (a, s)
        }
    })
    .await
    .map_err(Fault::internal)?;

    let effective_codex = match chat_opt.as_ref() {
        Some(chat) => service.is_codex_mode(chat).await?,
        None => arch.architecture == crate::store::agent_architecture::AgentArchitecture::Codex,
    };
    let sample_base = render_base_instructions("gpt-5.5", &cfg);

    Ok(json!({
        "global_architecture": arch.architecture,
        "effective_codex_mode": effective_codex,
        "subwake_home": cfg.subwake_home,
        "data_dir": cfg.data_dir,
        "loaded_config_layers": cfg.loaded_layers,
        "project_root": cfg.project_root,
        "project_trusted": cfg.project_trusted,
        "agents_md_sources": agents_md.sources,
        "skills_count": skills.skills.len(),
        "skills": skills.skills,
        "mcp_servers": cfg.mcp_servers.keys().collect::<Vec<_>>(),
        "update_plan_enabled": cfg.update_plan_enabled,
        "base_instructions_bytes": sample_base.len(),
    }))
}
