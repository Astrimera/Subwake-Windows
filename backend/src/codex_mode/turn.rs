//! 100% Codex-compatible Turn Loop, Wire Request Builder, `RwLock` Parallel
//! Tool Execution, Auto-Compaction, Steering Preemption, and Hooks Integration.
//!
//! Mirrors `codex-rs/core/src/session/turn.rs`, `tools/parallel.rs`, and `client.rs`.

use super::agents_md::discover_agents_md;
use super::apply_patch::apply_codex_patch;
use super::compact::{
    build_local_compacted_history, build_recovered_history, build_v2_compacted_history, local_compaction_prompt_item,
    HistoryBudget, check_fit, framed_tokens,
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
use super::skills::{discover_skills, render_skills_catalog_fragment};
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
    pub(super) fn invalidate_history(&mut self) {
        self.binding = None;
        self.context = CodexContextState::new(self.context.thread_id.clone(), String::new());
    }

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
    permissions: crate::types::Permissions,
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
    configured_binding: String,
    binding: String,
    qq_bridge_enabled: bool,
    classify_qq: bool,
    tools_enabled: bool,
    project_chat_tools: Vec<crate::provider::Definition>,
}

impl PreparedTurnContext {
    /// Only filter known static restrictions here. The execution gate still
    /// checks the live policy, hook arguments, terminal grants and approvals.
    fn allows_builtin(&self, chat: &Chat, name: &str) -> bool {
        use crate::types::Decision;
        let Some(role_tool) = self.scopes.codex_role_tool(chat, name) else {
            return false;
        };
        if !self.scopes.allows(role_tool, None, None) {
            return false;
        }
        let decision = match name {
            "exec_command" => self.permissions.shell,
            // Polling an existing terminal does not require approval to send input.
            "write_stdin" => return self.permissions.shell != Decision::Deny,
            "apply_patch" => self.permissions.write,
            _ => return true,
        };
        decision != Decision::Deny
            && !(decision == Decision::Ask && self.approval == CodexApprovalPolicy::Never)
    }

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
            if run.cancel_requested || self.store.revoked_goal_worker(&run).await? {
                return self.store.cancel_live(&run_id).await;
            }
            if run.state != "running" {
                return Ok(());
            }
            let chat = self.store.chat(&run.chat_id).await?;
            let rev = self.store.codex_context_revision().await?;
            let chat_cfg_digest = crate::types::digest(
                &serde_json::to_vec(&(&chat.settings, &chat.project_id, &chat.mode, &run.effort))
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
            if prep.tools_enabled {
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
                if !prep.tools_enabled || !self.store.capabilities(&run.model_id).await?.tools_enabled() {
                    return Err(Fault::invalid("tools are disabled for this model"));
                }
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
            let appended = self.store.apply_inputs(&run).await?;
            let current_run = self.store.run(&run_id).await?;
            if current_run.max_steps > 0 && current_run.steps >= current_run.max_steps {
                return Err(Fault::conflict(format!(
                    "run reached its configured step_budget of {} steps",
                    current_run.max_steps
                )));
            }

            if current_run.model_id != prep.selected.model.id || current_run.effort != run.effort {
                cached_prep = None;
                continue;
            }
            if !need_prepare && prep.selected.is_chatgpt() {
                self.store.check_plan_run(&current_run.id).await?;
            }
            // The first user input and steering may become visible after
            // preparation. Rebuild the binding and tools before sampling.
            if appended && prep.selected.model.spec.wire == Wire::ChatCompletions
                && prep.selected.model.spec.is_astra63() {
                let mut spec = prep.selected.model.spec.clone();
                provider::multimodal::adapt(&self.store, &current_run, &mut spec).await?;
                if spec.wire != prep.selected.model.spec.wire {
                    cached_prep = None;
                    continue;
                }
            }
            let profile = self.store.capabilities(&current_run.model_id).await?;
            if profile.binding != prep.configured_binding || profile.tools_enabled() != prep.tools_enabled {
                cached_prep = None;
                continue;
            }
            if self.store.apply_known_effort(&current_run, &prep.selected.model, &profile).await? {
                continue;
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
            .resolve_run_model(&self.client, run)
            .await?;
        let profile = self.store.model_profile(&selected.model).await?;
        let tools_enabled = profile.tools_enabled();
        selected.model.spec.image_input =
            profile.use_if_verified("vision", selected.model.spec.image_input);
        selected.model.spec.stream = profile
            .overrides
            .get("streaming")
            .copied()
            .unwrap_or(selected.model.spec.stream);
        provider::multimodal::adapt(&self.store, run, &mut selected.model.spec).await?;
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
        let catalog = self.store.runtime_catalog(chat).await?;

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
        let (mut agents_md, skills) = tokio::task::spawn_blocking({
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
        // Keep the model's base prompt intact. Role instructions belong to
        // the developer layer so role changes are tracked with other settings.
        let mut subwake_dev_parts: Vec<String> = Vec::new();
        let mut project_chat_tools = Vec::new();
        if tools_enabled && self.store.is_project_manager(&chat.id).await? {
            use crate::tools::definitions;
            if !scopes.allows_tier(crate::agents::Tier::of(chat), "exec_command") {
                subwake_dev_parts.push(
                    "This project manager has no direct shell or patch access. Use the available project tools to inspect progress. Delegate hands-on work to a worker when permitted.".to_owned(),
                );
            }
            project_chat_tools.extend([
                definitions::search_chats(), definitions::read_chat(), definitions::cli_progress(),
                definitions::project_follow_up(), definitions::project_recheck(), definitions::manager_goals(),
            ].into_iter().filter(|tool| scopes.allows(&tool.name, None, None)));
            if !project_chat_tools.is_empty() {
                subwake_dev_parts.push(crate::tools::chat::MANAGER_HINT.to_owned());
            }
        } else if tools_enabled && run.task_id.is_none() && crate::store::project_goals::can_handoff(chat)
            && scopes.allows("manage_project_goal", None, None) {
            project_chat_tools.push(crate::tools::definitions::project_handoff());
        }
        if project_chat_tools.iter().any(|tool| tool.name=="manage_project_goal") {
            subwake_dev_parts.push(crate::tools::definitions::GOAL_HINT.to_owned());
        }
        super::directives::append(
            &mut subwake_dev_parts,
            &self.store,
            chat,
            run,
            tools_enabled && scopes.codex_role_tool(chat, "spawn_agent")
                .is_some_and(|tool| scopes.allows(tool, None, None)),
        )
        .await?;
        let qq_hint = crate::qq_bridge::prompt_hint_for_chat(&self.store, &chat.id).await;
        let qq_bridge_enabled = tools_enabled && !qq_hint.is_empty();
        let classify_qq = chat.id == "top" && !qq_hint.is_empty();
        if qq_bridge_enabled {
            subwake_dev_parts.push(qq_hint.trim().to_owned());
        }
        let manual_injection = self
            .store
            .prompt_injection_settings()
            .await
            .unwrap_or_default()
            .resolve_for_chat(chat.settings.prompt_injection.as_ref());
        if !manual_injection.developer.is_empty() {
            subwake_dev_parts.push(manual_injection.developer);
        }
        if !manual_injection.agents_md.is_empty() {
            if agents_md.combined_text.trim().is_empty() {
                agents_md.combined_text = manual_injection.agents_md;
            } else {
                agents_md.combined_text = format!(
                    "{}\n\n{}",
                    agents_md.combined_text.trim_end(),
                    manual_injection.agents_md
                );
            }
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

        let mut world_state = WorldStateSnapshot::build(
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

        world_state.role_context = catalog.role_context;

        if selected.model.spec.context_tokens <= 32_768
            && cfg.base_instructions.is_none()
            && selected.model.spec.base_instructions.as_deref().is_none_or(|s| s.trim().is_empty())
        {
            world_state.model_base_instructions = super::prompts::small_window_base(&cfg);
        }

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
            permissions,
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
            configured_binding: profile.binding,
            binding,
            qq_bridge_enabled,
            classify_qq,
            tools_enabled,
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
        let history_key = chat.history_cache_key();
        let mut wire_input = session_arc.lock().await.context
            .build_wire_input(prep.selected.model.spec.image_input);
        super::media::resolve(&self.store, &chat.id, &mut wire_input).await?;

        // Project mode instructions onto this request only. They are never
        // replayed as old chat messages or copied into a compacted checkpoint.
        if crate::store::persistent::active(run) {
            let can_sleep = wire_tools.iter().any(|t| t["name"] == "sleep");
            let text = crate::store::persistent::instructions(&prep.selected.model.spec, can_sleep);
            let at = usize::from(wire_input.first().is_some_and(|item| item["role"] == "developer"));
            wire_input.insert(at, json!({"type":"message","role":"developer",
                "content":[{"type":"input_text","text":text}]}));
        }
        // Keep the format next to the live input even after compaction or a
        // worker wake-up. It must never become part of the saved transcript.
        let classify_qq = prep.classify_qq;
        if classify_qq {
            let at = wire_input.iter().rposition(|v| v["role"] == "user").unwrap_or(wire_input.len());
            wire_input.insert(at, json!({"type":"message","role":"developer",
                "content":[{"type":"input_text","text":crate::qq_bridge::notice::REMINDER}]}));
        }
        let effective_effort = run
            .effort
            .as_deref()
            .or(prep.selected.model.spec.default_reasoning_level.as_deref());
        let request = build_codex_request_json(
            &prep.selected,
            effective_effort,
            chat.settings.service_tier.as_deref(),
            Some(history_key.as_str()),
            wire_input,
            wire_tools,
            true,
        );

        let (_, available) = compaction_limits(&prep.selected.model.spec, prep.cfg.model_auto_compact_token_limit);
        let estimate = request_tokens(&request);
        check_fit(estimate, available)?;
        let _reservation = self.store.reserve_usage(run, false).await?;
        let step = run.steps + 1;
        if !self.store.begin_model(run).await? {
            return Ok(());
        }
        let notice_stream = std::sync::Mutex::new(crate::qq_bridge::notice::Stream::default());
        let mut reply = match provider::generate_raw_stream_with_reset(
            &self.client,
            Some(&self.store),
            &prep.selected,
            Some(history_key.as_str()),
            Some(run.id.as_str()),
            request,
            |delta| {
                let delta = if classify_qq {
                    let Some(chunk) = notice_stream.lock().unwrap_or_else(|e| e.into_inner()).push(delta)
                    else { return std::future::ready(Ok(())); };
                    chunk
                } else {
                    delta
                };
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
            || *notice_stream.lock().unwrap_or_else(|e| e.into_inner()) = Default::default(),
        )
        .await {
            Ok(reply) => reply,
            Err(error) => {
                if self.store.retry_rejected_effort(run, &prep.selected, &prep.configured_binding, &error).await? {
                    return Ok(());
                }
                return Err(error);
            }
        };

        if !reply.calls.is_empty()
            && (!prep.tools_enabled || !self.store.capabilities(&run.model_id).await?.tools_enabled())
        {
            return Err(Fault::upstream("model returned tool calls when tools were disabled"));
        }
        // Replay only the redacted, committed history on the next iteration.
        let notice = classify_qq.then(|| crate::qq_bridge::notice::extract(&mut reply.text)).flatten();
        let needs_follow_up = reply.count_continuation(consecutive_continuations);
        if needs_follow_up {
            tracing::debug!(run = %run.id, step, consecutive = *consecutive_continuations,
                "Continuing Codex turn without a final answer");
        }
        let usage = reply.usage;
        let assistant_item = Item::Assistant {
            text: reply.text,
            calls: reply.calls.clone(),
            provider_items: reply.provider_items,
        };
        let reply_seq = self.store
            .record_classified_reply(
                run,
                &assistant_item,
                &reply.calls,
                usage.clone(),
                needs_follow_up,
                notice,
            )
            .await?;
        session_arc.lock().await.context.pending_usage = reply_seq.map(|seq| (seq, usage));
        provider::check_continuation_limit(*consecutive_continuations)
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
            name if crate::store::persistent::is_control(name) => {
                if !prep.tools_enabled || !crate::store::persistent::active(run) || self.store.is_goal_worker(run).await? {
                    return Ok(GateOutcome::Immediate(CodexToolOutcome::wire_text(
                        call, "Persistent mode is not active for this run".into(), false)));
                }
                ToolAccess::Ordinary
            }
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
            "search_chats" | "read_chat" | "cli_progress" | "follow_up_chat" | "schedule_followup" | "manage_project_goal" => {
                if !prep.project_chat_tools.iter().any(|tool| tool.name == name)
                    || (name != "manage_project_goal" && !self.store.is_project_manager(&run.chat_id).await?)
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
            "exec_command" | "write_stdin" | "view_image" | "read_attachment" | "read_history" | "subwake_browser" | "present_files" | "apply_patch"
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
            CallStart::Started | CallStart::Supervised if crate::store::persistent::is_control(name) => {
                match self.store.persistent_control(run, call, &args).await? {
                    None => Ok(GateOutcome::Parked),
                    Some(output) => {
                        let mut outcome = CodexToolOutcome::wire_text(call, output.to_string(), true);
                        self.store.post_tool_hook(run, call, prep.cwd.as_deref(), &args, &mut outcome.store_value, true).await;
                        Ok(GateOutcome::Immediate(outcome))
                    }
                }
            }
            CallStart::Started | CallStart::Supervised => Ok(GateOutcome::Ready(args)),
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
        let mut host_approval = None;
        let sandbox = if matches!(name, "exec_command" | "write_stdin" | "apply_patch" | "view_image") {
            let (policy, scope) = self.store.execution_policy(run).await?;
            let live = self.store.chat(&run.chat_id).await?;
            if scope.codex_role_tool(&live, name).is_none() || !scope.allows(name, None, None) {
                return Err(Fault::invalid("tool is outside the current role's permissions"));
            }
            if matches!(name, "exec_command" | "write_stdin") && (policy.shell == crate::types::Decision::Deny || (scope.read_only && !scope.review_shell)) {
                return Err(Fault::invalid("shell access is disabled for this task"));
            }
            let wants_host = args["sandbox_permissions"].as_str() == Some("require_escalated") || args["require_escalated"].as_bool() == Some(true);
            if scope.read_only || (!scope.full_access && policy.write == crate::types::Decision::Deny) {
                CodexSandboxMode::ReadOnly
            } else if name == "exec_command" && wants_host && call.approved {
                let baseline = resolve_sandbox_mode(&live, &prep.cfg, scope.full_access);
                if baseline != CodexSandboxMode::DangerFullAccess {
                    host_approval = Some(super::tools::HostApproval::new(baseline, prep.cwd.as_deref())?);
                }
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
            "search_chats" | "read_chat" | "cli_progress" | "follow_up_chat" | "schedule_followup" | "manage_project_goal" => {
                use crate::tools::chat::{ChatAccess, project_follow_up, project_recheck};
                if matches!(name, "follow_up_chat" | "schedule_followup")
                    && let Some(previous) = self.store.prior_dispatch_output(run, call, &args).await?
                {
                    return Ok(CodexToolOutcome { ok: previous["ok"] == true, store_value: previous });
                }
                let result = match name {
                    "search_chats" => ChatAccess::ManagedProject.search(&self.store, chat, &args).await?,
                    "manage_project_goal" => self.store.change_goal(Some(run), Some(&call.id), args).await?,
                    "read_chat" => ChatAccess::ManagedProject.read_chat(&self.store, chat, &args).await?,
                    "cli_progress" => crate::tools::cli_progress::query(&self.store, chat, ChatAccess::ManagedProject, &args).await?,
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
                    .exec_command(&args, &default_cwd, &shell, &sandbox, host_approval, prep.truncation,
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
            "read_history" => {
                let value = super::history::read_tool(&self.store, &chat.id, &args).await?;
                Ok(CodexToolOutcome::wire_text(call, value.to_string(), true))
            }
            "read_attachment" => {
                let value = crate::tools::attachments::read(&self.store, chat, name, &args).await?;
                Ok(CodexToolOutcome::wire_text(call, value.to_string(), true))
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
                let mut store_val = res.value;
                if let Some(obj) = store_val.as_object_mut() {
                    obj.insert("__codex_text".into(), Value::String(compact_text));
                    if let Some(size) = res.last_capture_bytes
                        && prep.selected.model.spec.image_input
                    {
                        obj.insert("__codex_capture_bytes".into(), json!(size));
                    }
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
                if name == "spawn_agent"
                    && let Some(previous) = self.store.prior_dispatch_output(run, call, &args).await?
                {
                    return Ok(CodexToolOutcome { ok: previous["ok"] == true, store_value: previous });
                }
                let json_text =
                    execute_codex_multi_agent(self, chat, run, &call.id, name, &args).await?;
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
                            &self.store, run, &call.id, args,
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
        let goal_worker = self.store.is_goal_worker(run).await?;
        let (mut cursor, tools) = {
            let mut sess = session.lock().await;
            if prep.tools_enabled {
                world.tools_fragment = sess.mcp.render_tools_world_state_fragment();
            }
            if sess.binding.as_deref() != Some(&prep.checkpoint_key) {
                let mut ctx =
                    CodexContextState::new(chat.id.clone(), world.model_base_instructions.clone());
                let restored = ctx.restore_window(&self.store, &prep.checkpoint_key, &world).await?;
                self.store.emit_ephemeral(run, "context.restoring", json!({
                    "checkpoint":restored, "through_seq":ctx.synced_through_seq,
                    "window":ctx.window_number,
                }));
                tracing::info!(checkpoint = restored, through_seq = ctx.synced_through_seq,
                    window = ctx.window_number, "Codex context restore");
                sess.context = ctx;
                sess.binding = Some(prep.checkpoint_key.clone());
            }
            sess.context.set_image_support(model.image_input);
            sess.context.record_world_state(world.clone());
            let responses = model.wire == Wire::Responses;
            let mut tools = if prep.tools_enabled {
                build_codex_wire_tools(
                    &prep.cfg,
                    &sess.mcp,
                    responses,
                    model.image_input,
                    // The plan API accepts local MCP namespaces, not deferred tool_search.
                    !prep.selected.is_chatgpt() && model.supports_search_tool.unwrap_or(responses),
                    &prep.sandbox,
                    &prep.collaboration_mode,
                    chat.settings.web_search_enabled,
                    chat.kind == "project" || chat.parent_id.is_none(),
                    prep.qq_bridge_enabled,
                    &prep.project_chat_tools,
                    |name| prep.allows_builtin(chat, name) && (!goal_worker || crate::store::project_goals::worker_tool(name)),
                )
            } else {
                Vec::new()
            };
            if prep.tools_enabled && crate::store::persistent::active(run) && !goal_worker {
                for control in crate::store::persistent::controls() {
                    if prep.allows_builtin(chat, &control.name) {
                        tools.push(json!({"type":"function","name":control.name,
                            "description":control.description,"parameters":control.parameters,"strict":false}));
                    }
                }
            }
            if model.context_tokens <= 32_768 {
                super::compact::shorten_tool_help(&mut tools);
            }
            sess.context.tool_definition_tokens =
                super::truncate::approx_tokens_from_bytes(serde_json::to_vec(&tools)?.len());
            if crate::store::persistent::active(run) {
                let mode_bytes = crate::store::persistent::instructions(model, true).len();
                sess.context.tool_definition_tokens += super::truncate::approx_tokens_from_bytes(mode_bytes + 100);
            }
            (sess.context.synced_through_seq, tools)
        };

        // Read forward from the last durable boundary. Never skip early messages
        // just because a chat contains more than one page after a restart.
        // Reserve a full recent tail and the entire current run (including
        // steers). A cold start must reach the current question before spending
        // any model calls on earlier pages, even with a forced low threshold.
        let archive_through: Option<i64> = sqlx::query_scalar(
            "SELECT m.seq FROM messages m LEFT JOIN runs r ON r.id=m.run_id
             WHERE m.chat_id=? AND m.seq>? AND COALESCE(r.silent,0)=0
               AND m.seq<COALESCE((SELECT MIN(seq) FROM messages WHERE chat_id=? AND seq>? AND run_id=?),9223372036854775807)
             ORDER BY m.seq DESC LIMIT 1 OFFSET 48"
        ).bind(&chat.id).bind(cursor).bind(&chat.id).bind(cursor).bind(&run.id)
            .fetch_optional(&self.store.pool).await?;
        let archive_through = archive_through.unwrap_or(0);
        let archive_limit = trigger.max(usable * 3 / 4);
        const PAGE: i64 = 64;
        loop {
            let batch = self
                .store
                .message_range_asc(&chat.id, cursor, i64::MAX, PAGE + 1)
                .await?;
            let page = &batch[..batch.len().min(PAGE as usize)];
            let reports = super::context::report_messages(&self.store, &chat.id, page).await?;
            // Tool images are resolved from the final, normalized history, not
            // each SQL page (page boundaries change across restart/compaction).
            let items: Vec<_> = page.iter()
                .filter(|m| matches!(m.item, Item::User { .. }))
                .map(|m| m.item.clone())
                .collect();
            let files = self
                .store
                .context_files(&chat.id, &items, model.image_input)
                .await?;
            let (more, archive, needs_compact) = {
                let mut sess = session.lock().await;
                let ctx = &mut sess.context;
                let mut estimate = ctx.estimated_total_tokens();
                let mut more = false;
                let page_start = ctx.items.len();
                for (index, msg) in page.iter().enumerate() {
                    let before = ctx.items.len();
                    let at_reply = ctx
                        .pending_usage
                        .as_ref()
                        .is_some_and(|(seq, _)| *seq == msg.seq);
                    ctx.sync_with_reports(
                        std::slice::from_ref(msg),
                        &files,
                        &prep.binding,
                        prep.truncation,
                        &reports,
                    );
                    if msg.seq <= archive_through && let Item::Tool { output, .. } = &msg.item {
                        for wire in &mut ctx.items[before..] {
                            super::history::shorten_output(wire, 768, Some((msg.seq, output["ok"].as_bool())));
                        }
                    }
                    // Scale by newly appended bytes, not the size of the whole chat.
                    // Keep calls with their results across page boundaries.
                    estimate = if at_reply {
                        ctx.estimated_total_tokens()
                    } else {
                        estimate.saturating_add(ctx.estimate_items(&ctx.items[before..]))
                    };
                    more = index + 1 < batch.len();
                    if msg.seq <= archive_through && estimate >= archive_limit
                        && !batch
                            .get(index + 1)
                            .is_some_and(|next| matches!(next.item, Item::Tool { .. }))
                    {
                        break;
                    }
                }
                if ctx.items[page_start..].iter().any(|item| item["output"].is_array()) {
                    let sampled = ctx.last_server_item_count;
                    let released = super::media::limit_tool_images(&mut ctx.items, sampled);
                    ctx.release_sampled_images(released);
                }
                cursor = ctx.synced_through_seq;
                if !more {
                    ctx.inject_run_skills(&self.store, run, &prep.skills).await?;
                }
                let inside_batch = more
                    && batch
                        .iter()
                        .find(|msg| msg.seq > cursor)
                        .is_some_and(|next| matches!(next.item, Item::Tool { .. }));
                let needs_compact = |ctx: &CodexContextState| {
                    ctx.estimated_total_tokens() >= trigger
                        || framed_tokens(&ctx.build_wire_input(model.image_input))
                            + ctx.tool_definition_tokens + 16 > usable
                };
                let mut compact = !more && needs_compact(ctx);
                let sampled = ctx.last_server_item_count;
                if compact && model.image_input && sampled > 0 {
                    let estimated = ctx.estimated_total_tokens();
                    let released = super::media::release_older_captures(
                        &mut ctx.items, sampled, estimated,
                    );
                    ctx.release_sampled_images(released);
                    if released > 0 {
                        compact = needs_compact(ctx);
                    }
                }
                (
                    more,
                    more && !inside_batch && cursor <= archive_through
                        && ctx.estimated_total_tokens() >= archive_limit,
                    compact,
                )
            };
            if archive {
                let mut sess = session.lock().await;
                let ctx = &mut sess.context;
                let fixed = world.model_base_instructions.len().div_ceil(4) + ctx.tool_definition_tokens
                    + framed_tokens(&world.render_initial_context_items()) + 96;
                let budget = HistoryBudget { tokens: usable.saturating_sub(fixed) / 2, protected: 0 };
                let replaced = build_recovered_history(&ctx.items, ctx.portable_summary.as_deref(), &world, budget)?;
                ctx.commit_window(&self.store, run, chat.history_revision, &prep.checkpoint_key, "codex_history", replaced, &world).await?;
                self.store.emit_ephemeral(run, "context.restoring", json!({
                    "checkpoint":"history", "through_seq":cursor, "window":ctx.window_number,
                }));
            } else if needs_compact {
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

    #[allow(clippy::too_many_arguments)]
    async fn request_compaction(
        &self, run: &Run, prep: &PreparedTurnContext, cache_key: &str,
        request: Value, attempt: usize, mode: &str, deadline: tokio::time::Instant,
    ) -> Result<provider::Reply> {
        let current = self.store.run(&run.id).await?;
        if current.cancel_requested || current.state != "running" {
            return Err(Fault::conflict("run stopped during compaction"));
        }
        let started = tokio::time::Instant::now();
        let bytes = serde_json::to_vec(&request)?.len();
        let estimated = request_tokens(&request);
        let _reservation = self.store.reserve_usage(run, false).await?;
        self.store.emit_ephemeral(run, "context.compacting", json!({
            "attempt":attempt,"mode":mode,"bytes":bytes,"estimated_tokens":estimated
        }));
        let result = tokio::time::timeout_at(
            deadline.min(started + std::time::Duration::from_secs(75)),
            provider::generate_compaction(&self.client, &self.store, &prep.selected, cache_key, &run.id, request),
        ).await.unwrap_or_else(|_| Err(compaction_deadline_error(prep.selected.is_chatgpt())));
        let usage = result.as_ref().ok().map(|reply| &reply.usage);
        if let Some(usage) = usage {
            self.store.account_helper(run, "codex_compaction", usage).await;
        }
        tracing::info!(
            mode, attempt, bytes, estimated, elapsed_ms = started.elapsed().as_millis() as u64,
            input_tokens = usage.and_then(|v| v["input_tokens"].as_u64().or_else(|| v["prompt_tokens"].as_u64())),
            output_tokens = usage.and_then(|v| v["output_tokens"].as_u64().or_else(|| v["completion_tokens"].as_u64())),
            error = result.as_ref().err().map(|e| e.code), "Context compaction request"
        );
        result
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
        let model = &prep.selected.model.spec;
        let (_, usable) = compaction_limits(model, prep.cfg.model_auto_compact_token_limit);
        let history_key = chat.history_cache_key();
        let mut temp_ctx = session_arc.lock().await.context.clone();
        let (protected, unsampled): (i64, i64) = sqlx::query_as(
            "SELECT count(*), count(*) FILTER (WHERE seq > COALESCE((
                SELECT MAX(seq) FROM messages WHERE chat_id=?1 AND run_id=?2 AND seq<=?3
                AND json_extract(item,'$.type')='assistant'),0))
             FROM messages WHERE chat_id=?1 AND run_id=?2 AND seq<=?3 AND json_extract(item,'$.type')='user'"
        )
        .bind(&chat.id)
        .bind(&run.id)
        .bind(temp_ctx.synced_through_seq)
        .fetch_one(&self.store.pool)
        .await?;
        let initial = world.render_initial_context_items();
        let fixed = (world.model_base_instructions.len() + 1).div_ceil(4)
            + temp_ctx.tool_definition_tokens + framed_tokens(&initial) + 96;
        let mut budget = HistoryBudget { tokens: usable.saturating_sub(fixed), protected: protected as usize };
        let required = budget.required(&temp_ctx.items);
        check_fit(fixed + required, usable)?;
        // With only the user's current input there is no history to compress.
        // Honour explicit compaction thresholds, including a forced checkpoint.
        if temp_ctx.items.len() <= initial.len() + budget.protected
            && prep.cfg.model_auto_compact_token_limit.is_none() && model.auto_compact_tokens.is_none()
        {
            return Ok(());
        }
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
            && !prep.selected.is_chatgpt()
            && prep
                .selected
                .model
                .spec
                .endpoint()
                .ok()
                .and_then(|u| u.host_str().map(str::to_owned))
                .is_some_and(|h| h == "api.openai.com" || h.ends_with(".openai.azure.com"));

        let profile = self.store.capabilities(&run.model_id).await?;
        let effort = ["low", "minimal", "medium", "none"].into_iter()
            .find(|level| model.efforts.iter().any(|e| e == level)
                && profile.permits_effort(level) && profile.rejection(model.wire, level).is_none());
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(150);
        let mut attempts = 0;
        let pending = budget.hold_pending(&mut temp_ctx.items, unsampled as usize)?;
        let prefix_len = temp_ctx.items.len();
        // Remote compaction can preserve provider-native state on compatible endpoints.
        if supports_remote_v2 {
            let mut compact_input = temp_ctx.build_wire_input(model.image_input);
            trim_trailing_outputs_for_remote_compact(&mut compact_input, usable.saturating_sub(temp_ctx.tool_definition_tokens));
            super::media::resolve(&self.store, &chat.id, &mut compact_input).await?;
            compact_input.push(remote_compaction_trigger_item());
            let req = build_codex_request_json(
                &prep.selected, effort, chat.settings.service_tier.as_deref(),
                Some(history_key.as_str()), compact_input, tools.to_vec(), true,
            );
            let remote = if request_tokens(&req) <= usable {
                attempts += 1;
                match self.request_compaction(run, prep, &history_key, req, attempts, "remote", deadline).await {
                    Ok(reply) => Some(reply),
                    Err(err) if err.code == "usage_paused" || err.is_rate_limited() || err.retry_after_ms().is_some()
                        || err.code == "conflict" || err.message.contains("401")
                        || err.message.contains("403") => return Err(err),
                    Err(_) => None,
                }
            } else { None };
            if let Some(reply) = remote {
                let compaction_item = reply.provider_items.iter().find_map(|p| {
                    p["items"].as_array()?.iter().find(|it| {
                        matches!(
                            it["type"].as_str(),
                            Some("compaction" | "context_compaction")
                        )
                    }).cloned()
                });
                if let Some(comp_item) = compaction_item
                    && let Ok(mut replaced) = build_v2_compacted_history(&temp_ctx.items, comp_item, world, budget)
                {
                    replaced.extend(pending);
                    let mut sess = session_arc.lock().await;
                    sess.context.commit_window(
                            &self.store, run, chat.history_revision, &prep.checkpoint_key, "codex_remote_v2", replaced, world,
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

        // Only the summarizer's scratch copy is reduced. Do not mutate the
        // live context, protected user inputs or cursor on failure.
        super::prompts::prepare_local_summary_base(
            &mut temp_ctx.frozen_base_instructions, &prep.cfg, &model.model,
            model.base_instructions.as_deref(),
        );
        for item in &mut temp_ctx.items {
            super::history::shorten_output(item, 512, None);
        }
        let mut scratch = budget;
        let mut target = usable.min(64_000);
        let mut previous_bytes = None;
        let summary_text = loop {
            let mut input = temp_ctx.build_wire_input(false);
            input.push(local_compaction_prompt_item());
            let req = build_codex_request_json(
                &prep.selected, effort, chat.settings.service_tier.as_deref(),
                Some(history_key.as_str()), input, Vec::new(), false,
            );
            let needed = request_tokens(&req);
            if needed > target {
                if scratch.trim_summary(&mut temp_ctx.items, needed - target) { continue; }
                // A pinned previous summary may itself exceed the soft budget.
                // Never evict it, and never retry with an unchanged request.
                check_fit(needed, usable)?;
            }
            let bytes = serde_json::to_vec(&req)?.len();
            if previous_bytes.is_some_and(|last| bytes >= last) || tokio::time::Instant::now() >= deadline {
                break None;
            }
            attempts += 1;
            match self.request_compaction(run, prep, &history_key, req, attempts, "local", deadline).await {
                Ok(reply) if !reply.text.trim().is_empty() => break Some(reply.text),
                Ok(_) => return Err(Fault::upstream("compaction returned an empty summary")),
                Err(err) if recoverable_compaction_error(&err) => {
                    if previous_bytes.is_some() || tokio::time::Instant::now() >= deadline {
                        break None;
                    }
                    previous_bytes = Some(bytes);
                    target = needed / 2;
                }
                Err(err) => return Err(err),
            }
        };

        let mut sess = session_arc.lock().await;
        let ctx = &sess.context;
        let prior = &ctx.items[..prefix_len];
        let (mode, key, mut replaced) = if let Some(summary) = summary_text {
            ("codex_local", prep.checkpoint_key.clone(),
             build_local_compacted_history(prior, &summary, world, budget)?)
        } else {
            // The retry input may have lost entire exchanges. Recover only from
            // the intact window, and keep the last model checkpoint alongside it.
            tracing::warn!(attempts, checkpoint = ctx.window_number, through_seq = ctx.synced_through_seq,
                "Using local history after interrupted Codex compaction");
            ("codex_recovery", format!("{}:recovery", prep.checkpoint_key),
             build_recovered_history(prior, ctx.portable_summary.as_deref(), world, budget)?)
        };
        replaced.extend(pending);
        sess.context.commit_window(
            &self.store, run, chat.history_revision, &key, mode, replaced, world,
        ).await?;
        drop(sess);
        let _ = self
            .store
            .run_hooks(
                HookEvent::PostCompact,
                None,
                prep.cwd.as_deref(),
                json!({"chat_id": chat.id, "run_id": run.id, "mode": mode}),
            )
            .await;
        Ok(())
    }
}

fn compaction_deadline_error(is_chatgpt: bool) -> Fault {
    // This deadline can fire after the HTTP stream started, preempting the
    // provider's longer idle timeout. Don't replay an unconfirmed plan turn.
    if is_chatgpt {
        provider::uncertain_response("ChatGPT context compaction deadline exceeded")
    } else {
        Fault::upstream_transport("context compaction deadline exceeded")
    }
}

fn recoverable_compaction_error(error: &Fault) -> bool {
    if error.is_rate_limited() || error.retry_after_ms().is_some() || error.code != "provider_error" {
        return false;
    }
    let message = error.message.to_ascii_lowercase();
    if message.contains("http 401") || message.contains("http 403") {
        return false;
    }
    error.is_transient_transport() || [
        "context_length_exceeded", "maximum context length", "context window exceeded",
        "request entity too large", "payload too large", "http 413",
    ].iter().any(|needle| message.contains(needle))
}

fn request_tokens(request: &Value) -> usize {
    let items = request["input"].as_array().or_else(|| request["messages"].as_array());
    let tools = request["tools"].as_array().map_or(0, |tools| framed_tokens(tools));
    items.map_or(0, |items| framed_tokens(items)) + tools + 16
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
    let mut wire_input = wire_input;
    super::history::align_tools(
        &mut wire_input,
        is_responses && !is_chatgpt && model.supports_search_tool.unwrap_or(true),
    );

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
        // Chat replay metadata is local to the chat adapter, never a Responses field.
        for item in &mut wire_input {
            if let Some(fields) = item.as_object_mut() {
                fields.remove("reasoning_content");
                fields.remove("_subwake_chat_text");
                fields.remove("_subwake_gemini");
            }
        }
        obj.insert("input".into(), Value::Array(wire_input));
        if is_chatgpt || !wire_tools.is_empty() {
            obj.insert("tools".into(), Value::Array(wire_tools));
            obj.insert("tool_choice".into(), json!("auto"));
            obj.insert("parallel_tool_calls".into(), json!(parallel_tool_calls));
        }

        let is_official_openai = !is_chatgpt
            && model
                .endpoint()
                .ok()
                .and_then(|u| u.host_str().map(str::to_owned))
                .as_deref()
                == Some("api.openai.com");
        if let Some(level) = effort {
            let mut reasoning = json!({"effort": crate::store::persistent::responses_effort(model.canonical_effort(level))});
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
        let mut body = Value::Object(obj);
        provider::multimodal::finalize(model, effort, &mut body);
        body
    } else {
        // Faithful Chat Completions conversion for non-Responses custom/local models.
        let mut messages = Vec::new();
        let mut tool_images = super::chat_media::ToolImages::default();
        let mut pending: Option<Value> = None;
        let flush_calls = |messages: &mut Vec<Value>, pending: &mut Option<Value>| {
            if let Some(message) = pending.take() {
                messages.push(message);
            }
        };
        for mut item in wire_input {
            match item["type"].as_str() {
                Some("function_call" | "custom_tool_call") => {
                    tool_images.flush(&mut messages);
                    let assistant = pending.get_or_insert_with(|| {
                        let text = item["_subwake_chat_text"].as_str().unwrap_or_default();
                        let mut message = json!({"role":"assistant","content":text,"tool_calls":[]});
                        if model.wire == Wire::Gemini && let Some(raw) = item.get("_subwake_gemini") {
                            message["_subwake_gemini"] = raw.clone();
                        }
                        if let Some(reasoning) = item["reasoning_content"].as_str() {
                            message["reasoning_content"] = json!(reasoning);
                        }
                        message
                    });
                    let arguments = if item["type"] == "custom_tool_call" {
                        Value::String(json!({"input": item["input"]}).to_string())
                    } else {
                        item["arguments"].clone()
                    };
                    assistant["tool_calls"].as_array_mut().unwrap().push(json!({
                        "id": item["call_id"],
                        "type": "function",
                        "function": {
                            "name": item["name"],
                            "arguments": arguments,
                        }
                    }));
                }
                Some("function_call_output" | "custom_tool_call_output") => {
                    flush_calls(&mut messages, &mut pending);
                    let output = item["output"].take();
                    let content = tool_images.output(&item["call_id"], output, model.image_input);
                    let mut msg = json!({"role":"tool", "tool_call_id":item["call_id"]});
                    msg["content"] = Value::String(content);
                    messages.push(msg);
                }
                _ if item.get("role").is_some() => {
                    flush_calls(&mut messages, &mut pending);
                    tool_images.flush(&mut messages);
                    let role = match item["role"].as_str() {
                        Some("developer") => "system",
                        Some(other) => other,
                        None => "user",
                    };
                    if role == "user"
                        && item["content"].as_array().is_some_and(|p| p.iter().any(|part| super::chat_media::is_image(part) || provider::multimodal::is_reference(part)))
                    {
                        if let Value::Array(parts) = item["content"].take() {
                            let mut message = json!({"role":"user"});
                            message["content"] = Value::Array(super::chat_media::user_parts(parts, model.image_input));
                            messages.push(message);
                        }
                        continue;
                    }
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
                    let mut message = json!({"role":role, "content":text});
                    if role == "assistant" && model.wire == Wire::Gemini
                        && let Some(raw) = item.get("_subwake_gemini")
                    {
                        message["_subwake_gemini"] = raw.clone();
                    }
                    if role == "assistant" && let Some(reasoning) = item["reasoning_content"].as_str() {
                        message["reasoning_content"] = json!(reasoning);
                    }
                    messages.push(message);
                }
                _ => {}
            }
        }
        flush_calls(&mut messages, &mut pending);
        tool_images.flush(&mut messages);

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
        });
        body["messages"] = Value::Array(messages);
        if !cc_tools.is_empty() {
            body["tools"] = Value::Array(cc_tools);
        }
        provider::chat_options(&mut body, model, effort);
        body
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_recovery_only_handles_transient_failures_and_size_limits() {
        for error in [
            compaction_deadline_error(false),
            Fault::upstream_transport("timed out waiting for HTTP response headers"),
            Fault::upstream("model service returned HTTP 413"),
            Fault::upstream("context_length_exceeded"),
        ] {
            assert!(recoverable_compaction_error(&error));
        }
        for error in [
            compaction_deadline_error(true),
            Fault::upstream_transport_with_retry_after("try again", Some(2000)),
            Fault::rate_limited("too many requests", None),
            Fault::upstream_transport("model service returned HTTP 403"),
            Fault::upstream("model service returned HTTP 401"),
            Fault::upstream("empty summary"),
            Fault::conflict("run stopped during compaction"),
            Fault::invalid("payload too large"),
        ] {
            assert!(!recoverable_compaction_error(&error));
        }
    }

    fn request(items: Vec<Value>, wire: Wire) -> Value {
        request_with_images(items, wire, false)
    }

    fn request_with_images(items: Vec<Value>, wire: Wire, images: bool) -> Value {
        let selected = RegistryReply {
            model: provider::registry::Model {
                id: "fixture".into(),
                key_epoch: "fixture".into(),
                encrypted_key: false,
                service_id: None,
                spec: serde_json::from_value(json!({
                    "name":"test", "model":"fixture","url":"https://example.test/v1","wire":wire,
                    "image_input":images
                })).unwrap(),
            },
            secret: None,
            chatgpt: None,
        };
        build_codex_request_json(&selected, None, None, None, items, vec![], false)
    }

    #[test]
    fn chat_completions_keeps_media_out_of_text_and_after_parallel_results() {
        let items = vec![
            json!({"type":"function_call","name":"read","call_id":"c","arguments":"{}"}),
            json!({"type":"function_call","name":"read","call_id":"d","arguments":"{}"}),
            json!({"type":"function_call_output","call_id":"c","output":[
                {"type":"input_text","text":"captured"},
                {"type":"input_image","image_url":"data:image/png;base64,AA==","detail":"low"}
            ]}),
            json!({"type":"function_call_output","call_id":"d","output":[
                {"type":"image_url","image_url":{"url":"data:image/png;base64,AQ==","detail":"high"}}
            ]}),
            json!({"type":"message","role":"user","content":"continue"}),
        ];
        let body = request_with_images(items.clone(), Wire::ChatCompletions, true);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 5);
        assert_eq!(messages[0]["tool_calls"].as_array().unwrap().len(), 2);
        assert_eq!(messages[1]["content"], "captured");
        assert_eq!(messages[2]["tool_call_id"], "d");
        assert!(!messages[2].to_string().contains("base64"));
        assert_eq!(messages[3]["role"], "user");
        assert_eq!(messages[3]["content"][1]["image_url"]["detail"], "low");
        assert_eq!(messages[3]["content"][3]["image_url"]["detail"], "high");
        assert_eq!(messages[4]["content"], "continue");
        assert_eq!(body.to_string().matches("base64").count(), 2);
        let plain = request(items, Wire::ChatCompletions);
        assert!(!plain.to_string().contains("base64"));
        assert_eq!(plain["messages"].as_array().unwrap().len(), 4);
    }

    #[test]
    fn chat_completions_request_replays_reasoning_content() {
        let items = vec![
            json!({"type":"message","role":"assistant","content":"first","reasoning_content":"plain"}),
            json!({"type":"custom_tool_call","name":"apply_patch","call_id":"c","input":"data",
                "reasoning_content":"batch","_subwake_chat_text":"checking"}),
            json!({"type":"function_call","name":"read","call_id":"f","arguments":"{}"}),
            json!({"type":"custom_tool_call_output","call_id":"c","output":"ok"}),
            json!({"type":"function_call_output","call_id":"f","output":"ok"}),
            json!({"type":"function_call","name":"read","call_id":"next","arguments":"{}"}),
            json!({"type":"function_call_output","call_id":"next","output":"done"}),
        ];
        let body = request(items.clone(), Wire::ChatCompletions);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 6);
        assert_eq!(messages[0]["reasoning_content"], "plain");
        assert_eq!(messages[1]["reasoning_content"], "batch");
        assert_eq!(messages[1]["content"], "checking");
        assert_eq!(messages[1]["tool_calls"].as_array().unwrap().len(), 2);
        assert!(messages[2..].iter().all(|m| m.get("reasoning_content").is_none()));
        assert!(!body.to_string().contains("_subwake_chat_text"));
        let responses = request(items, Wire::Responses);
        assert!(!responses.to_string().contains("reasoning_content"));
        assert!(!responses.to_string().contains("_subwake_chat_text"));
    }

    #[test]
    fn local_compaction_never_leaves_a_partial_reasoning_batch() {
        let mut items = vec![
            json!({"type":"function_call","call_id":"a","reasoning_content":"fixture"}),
            json!({"type":"function_call","call_id":"b"}),
            json!({"type":"function_call_output","call_id":"a"}),
            json!({"type":"function_call_output","call_id":"b"}),
            json!({"type":"message","role":"user","content":"next"}),
        ];
        let mut budget = HistoryBudget { tokens: 100, protected: 0 };
        assert!(budget.trim_summary(&mut items, 1));
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["content"], "next");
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
        let cat = service.store.runtime_catalog(&chat).await?;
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
