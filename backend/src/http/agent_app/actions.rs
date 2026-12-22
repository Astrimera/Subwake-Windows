use serde_json::{Value, json};

pub(super) struct Action {
    pub name: &'static str,
    pub method: &'static str,
    pub path: &'static str,
    pub mcp: bool,
    help: &'static str,
}

// For install and probe actions the optional final marker uses the MCP permission.
macro_rules! a {
    ($name:literal, $method:literal, $path:literal, $help:literal) => {
        Action {
            name: $name,
            method: $method,
            path: $path,
            help: $help,
            mcp: false,
        }
    };
    ($name:literal, $method:literal, $path:literal, $help:literal, mcp) => {
        Action {
            name: $name,
            method: $method,
            path: $path,
            help: $help,
            mcp: true,
        }
    };
}

pub(super) const GROUPS: &[(&str, &str, &[Action])] = &[
    (
        "cli",
        "Manage external coding CLI & ACP workers (register custom paths, edit, enable/disable, probe, sync detected local CLIs, run direct CLI turns).",
        &[
            a!(
                "cli.list",
                "GET",
                "acp-workers",
                "List registered external CLI/ACP workers and locally detected market CLIs (Claude Code, Codex, Gemini, Antigravity agy, OpenCode, Aider, etc.)."
            ),
            a!(
                "cli.create",
                "POST",
                "acp-workers",
                "Register an external CLI/ACP worker. Body {name, kind, command?, args?, protocol?, model?, env?, enabled?}. Supports all market kinds (claude, codex, gemini, antigravity, opencode, kilo, qwen, cline, copilot, amp, auggie, droid, pi, iflow, crush, aider, vibe, kimi, goose, cursor, kiro, roocode, openhands, custom) and manual absolute executable paths in command."
            ),
            a!(
                "cli.update",
                "PUT",
                "acp-workers/{id}",
                "Update a registered CLI worker by id. Body {name?, kind?, command?, args?, protocol?, model?, env?, enabled?}."
            ),
            a!(
                "cli.remove",
                "DELETE",
                "acp-workers/{id}",
                "Delete a registered external CLI/ACP worker by id."
            ),
            a!(
                "cli.probe",
                "POST",
                "acp-workers/{id}/probe",
                "Probe a registered CLI worker's availability, binary path, version, and effective protocol."
            ),
            a!(
                "cli.sync_detected",
                "POST",
                "acp-workers/sync-detected",
                "Auto-scan standard local CLI paths and register every installed coding CLI not yet connected."
            ),
            a!(
                "cli.run",
                "POST",
                "acp-workers/{id}/run",
                "Execute a direct one-shot CLI/ACP turn on a project. Body {project_id, prompt, task_id?, timeout_seconds?, resume_after_interruption?, read_only?, model_override?}."
            ),
        ],
    ),
    (
        "extensions",
        "Install, inspect, configure, and control Skills, Plugins, MCP servers (with OAuth), Agent Roles, QQ Bridge, and Computer Use Ultra.",
        &[
            a!(
                "extensions",
                "GET",
                "extensions",
                "List installed Skills, plugins and MCP servers."
            ),
            a!(
                "extension.install_skill",
                "POST",
                "extensions/skills",
                "Register a local Skill. Body {directory} with an absolute path."
            ),
            a!(
                "extension.import_skills",
                "POST",
                "extensions/skills/import",
                "Import one Skill or a directory of Skills. Body {path, preview?}. Use preview to inspect packages."
            ),
            a!(
                "extension.read_skill",
                "GET",
                "extensions/skills/{id}/document",
                "Read a Skill by id. Query {project?}."
            ),
            a!(
                "extension.install_plugin",
                "POST",
                "extensions/plugins",
                "Inspect a local plugin with body {directory, preview:true}. Review the components, then install with {directory, preview:false, expected_digest} using the returned preview_digest. If contents change, preview them again.",
                mcp
            ),
            a!(
                "extension.add_mcp",
                "POST",
                "extensions/mcp_servers",
                "Body {name, transport}. For stdio use {type:'stdio',command,args?,env?,cwd?}; for Streamable HTTP use {type:'http',url,bearer_env?,headers_env?,oauth?}.",
                mcp
            ),
            a!(
                "extension.import_mcp",
                "POST",
                "extensions/mcp_servers/import",
                "Import a local MCP config using body {file,format?,preview?}. Use an absolute path.",
                mcp
            ),
            a!(
                "extension.probe_mcp",
                "POST",
                "extensions/mcp_servers/{id}/probe",
                "Test an MCP connection and list its tools.",
                mcp
            ),
            a!(
                "extension.mcp_auth",
                "GET",
                "extensions/mcp_servers/{id}/oauth",
                "Inspect MCP OAuth status."
            ),
            a!(
                "extension.connect_mcp",
                "POST",
                "extensions/mcp_servers/{id}/oauth/start",
                "Start authorization. Use the returned URL for interactive consent when required.",
                mcp
            ),
            a!(
                "extension.disconnect_mcp",
                "DELETE",
                "extensions/mcp_servers/{id}/oauth",
                "Disconnect MCP OAuth.",
                mcp
            ),
            a!(
                "extension.remove_skill",
                "DELETE",
                "extensions/skills/{id}",
                "Remove an unused Skill."
            ),
            a!(
                "extension.remove_plugin",
                "DELETE",
                "extensions/plugins/{id}",
                "Remove an unused plugin.",
                mcp
            ),
            a!(
                "extension.remove_mcp",
                "DELETE",
                "extensions/mcp_servers/{id}",
                "Remove an unused MCP server.",
                mcp
            ),
            a!(
                "extension.qq_status",
                "GET",
                "extensions/qq-bridge/status",
                "Read QQ Bridge status, connection state, recent inbox/outbox, and config summary."
            ),
            a!(
                "extension.qq_config",
                "PUT",
                "extensions/qq-bridge/config",
                "Update QQ Bridge settings. Body {enabled?, auto_start?, auto_launch_napcat?, forward_approvals?, sync_all_replies?, qq_account?, allowed_users?, onebot_url?, listen_port?, napcat_dir?, send_roots?, onebot_token?, event_secret?, regenerate_secrets?, max_attachments?}. The legacy max_attachment_mb value of 0 means no Subwake file size limit."
            ),
            a!(
                "extension.qq_control",
                "POST",
                "extensions/qq-bridge/control",
                "Control QQ Bridge runtime. Body {action, password?, path?, user_id?, text?, outgoing_id?, overwrite?, fresh?}."
            ),
            a!(
                "extension.qq_import",
                "POST",
                "extensions/qq-bridge/import",
                "Import existing NapCat / QQ Bridge configuration. Body {path?}."
            ),
            a!(
                "extension.qq_bindings",
                "GET",
                "extensions/qq-bridge/bindings",
                "List per-chat / Project Manager QQ bindings and bindable chats. Query {chat_id?}."
            ),
            a!(
                "extension.qq_binding_upsert",
                "PUT",
                "extensions/qq-bridge/bindings",
                "Link a QQ number to a specific Project Manager / project chat. Body {qq_user, chat_id, label?, forward_approvals?, sync_all_replies?}."
            ),
            a!(
                "extension.qq_binding_delete",
                "DELETE",
                "extensions/qq-bridge/bindings/{qq_user}",
                "Unlink a QQ number from its bound Project Manager / project chat."
            ),
            a!(
                "extension.computer_status",
                "GET",
                "extensions/computer-use-ultra/session",
                "Read Computer Use Ultra background desktop session status and window policy."
            ),
            a!(
                "extension.computer_control",
                "POST",
                "extensions/computer-use-ultra/session",
                "Control Computer Use Ultra session. Body {action:'start'|'stop'|'pause'|'resume'|'update_policy', allow_foreground_fallback?, allowed_window_ids?}."
            ),
            a!(
                "extension.computer_windows",
                "GET",
                "extensions/computer-use-ultra/windows",
                "List host desktop windows visible to Computer Use Ultra."
            ),
            a!(
                "extension.computer_preview",
                "POST",
                "extensions/computer-use-ultra/preview",
                "Capture a preview thumbnail of a host desktop window. Body {window_id}."
            ),
            a!("roles", "GET", "roles", "List roles."),
            a!(
                "role.import",
                "POST",
                "roles/import",
                "Import a local agent role document."
            ),
            a!(
                "role.remove",
                "DELETE",
                "roles/{id}",
                "Remove a role by id."
            ),
        ],
    ),
    (
        "chats",
        "Inspect and manage projects, conversations, inputs, runs, summaries, plans, file rewind checkpoints, chat forks, and chat/legacy imports.",
        &[
            a!(
                "projects",
                "GET",
                "projects",
                "List registered projects. To register one, use create_project."
            ),
            a!(
                "project.context",
                "GET",
                "projects/{id}/context",
                "Read the project context, instructions and local Skills."
            ),
            a!(
                "chats",
                "GET",
                "chats",
                "Browse chats. Query {search?,project?,archived?,scope?,mode?,limit?,cursor?}."
            ),
            a!(
                "chat.create",
                "POST",
                "chats",
                "Open a conversation. Body {title?, project_id?, mode?, settings?}. Use regular delegation tools for project work."
            ),
            a!(
                "chat",
                "GET",
                "chats/{id}",
                "Read a chat and its current settings."
            ),
            a!(
                "chat.update",
                "PATCH",
                "chats/{id}",
                "Body {title?,pinned?,archived?,read_through?,settings?}. To enable extensions or change a chat's CLI/agent_mode, read the chat and preserve existing settings while updating skills, plugins, mcp_servers, acp_worker_id, or agent_mode."
            ),
            a!(
                "chat.messages",
                "GET",
                "chats/{id}/messages",
                "Read chat messages. Query {before?,limit?,include_detail?}."
            ),
            a!(
                "chat.inputs",
                "GET",
                "chats/{id}/inputs",
                "Read submitted user inputs for a chat. Query {before?,limit?}."
            ),
            a!(
                "chat.runs",
                "GET",
                "chats/{id}/runs",
                "List runs for a chat."
            ),
            a!(
                "chat.submit",
                "POST",
                "chats/{id}/runs",
                "Submit a new run directly into another chat by id. Body {request_id, input:{text, files?}, model_id?, effort?}. Keep input.text to 1-2 short natural human sentences stating the goal—no negative disclaimer clauses, no repeated specs, and no model/runtime meta-chatter."
            ),
            a!(
                "chat.summary",
                "GET",
                "chats/{id}/summary",
                "Read summary status."
            ),
            a!(
                "chat.refresh_summary",
                "POST",
                "chats/{id}/summary",
                "Refresh the chat summary."
            ),
            a!(
                "chat.checkpoints",
                "GET",
                "chats/{id}/checkpoints",
                "List file-snapshot rewind checkpoints recorded for a chat."
            ),
            a!(
                "chat.rewind",
                "POST",
                "chats/{id}/rewind",
                "Rewind another chat (and optionally its workspace files) to a checkpoint. Body {target_message_seq, mode?:'both'|'conversation'|'code'}."
            ),
            a!(
                "chat.fork",
                "POST",
                "chats/{id}/fork",
                "Fork a chat into a new branch conversation. Body {at_message_seq?, title?}."
            ),
            a!(
                "chat.plan",
                "GET",
                "chats/{id}/plan",
                "Read the structured multi-step execution plan checklist for a chat."
            ),
            a!(
                "chat.import",
                "POST",
                "imports/chats",
                "Import chats explicitly from a file for a supported harness."
            ),
            a!(
                "imports.legacy",
                "POST",
                "imports/legacy",
                "Import legacy Subwake data."
            ),
        ],
    ),
    (
        "work",
        "Control desktop state, permissions, intensity/orchestration/coordinator settings, runs (steer/diff/cancel/model/recovery), tasks (findings/worktree/continue), approvals, and recurring responsibilities.",
        &[
            a!(
                "state",
                "GET",
                "state",
                "Read a desktop state snapshot. Select top-level fields to keep the response small."
            ),
            a!(
                "permissions",
                "GET",
                "permissions",
                "Read the current user-controlled global permission policy."
            ),
            a!(
                "permissions.update",
                "PATCH",
                "permissions",
                "Update global tool permissions with {write?,shell?,mcp?,full_access?}. Decisions are ask, allow or deny. Full access is a separate boolean for every agent tier. In managed mode, changing these settings requires user confirmation."
            ),
            a!(
                "intensity.settings",
                "GET",
                "intensity-settings",
                "Read default prompt-driven model_intensity & task_precision settings and tier prompt catalog."
            ),
            a!(
                "intensity.update",
                "PUT",
                "intensity-settings",
                "Update default model_intensity (ultra_low|low|value|balanced|strong|flagship|max), default_task_precision (rapid|quick|standard|thorough|meticulous|proactive|obsessive), or prompt overrides."
            ),
            a!(
                "orchestration.settings",
                "GET",
                "orchestration-settings",
                "Read multi-model orchestration role bindings (lead/advisor/worker/reviewer/browser_research), two-tier review gate settings, ask-first checklist, and rules."
            ),
            a!(
                "orchestration.update",
                "PUT",
                "orchestration-settings",
                "Update multi-model orchestration settings: enabled, roles, review_gate (max_rounds, default_effort, high_risk_effort, high_risk_patterns, blocking_categories), ask_first_checklist, global_rules, role_rules."
            ),
            a!(
                "coordinator.profile",
                "GET",
                "coordinator-profile",
                "Read the user's custom Global Coordinator name and revision."
            ),
            a!(
                "coordinator.rename",
                "PUT",
                "coordinator-profile",
                "Update the custom Global Coordinator name. Body {name} (1-32 characters)."
            ),
            a!("run", "GET", "runs/{id}", "Inspect a run."),
            a!(
                "run.steer",
                "POST",
                "runs/{id}/steer",
                "Steer or preempt another active run mid-execution. Body {request_id, input:{text, files?}, interrupt?}."
            ),
            a!(
                "run.diff",
                "GET",
                "runs/{id}/diff",
                "Read the file/git diff recorded for a run."
            ),
            a!(
                "run.cancel",
                "POST",
                "runs/{id}/cancel",
                "Cancel another Subwake run."
            ),
            a!(
                "run.model",
                "PATCH",
                "runs/{id}/model",
                "Change the model for a run. Body {model_id,effort?}."
            ),
            a!(
                "run.recovery",
                "GET",
                "runs/{id}/recovery",
                "Inspect run recovery state."
            ),
            a!(
                "run.resolve_recovery",
                "POST",
                "runs/{id}/recovery",
                "Resolve the recovery of a suspended call. Body {call_id,action}. Use its recovery record to choose. The user confirms the change."
            ),
            a!(
                "tasks",
                "GET",
                "tasks",
                "List tasks with query {chat_id?,state?,cursor?,limit?}."
            ),
            a!(
                "task",
                "GET",
                "tasks/{id}",
                "Read a task and its recorded activity."
            ),
            a!(
                "task.findings",
                "GET",
                "tasks/{id}/findings",
                "Read structured code review findings recorded for a task."
            ),
            a!(
                "task.worktree",
                "GET",
                "tasks/{id}/worktree",
                "Inspect isolated git worktree status and branch metadata for a task."
            ),
            a!(
                "task.worktree_cleanup",
                "POST",
                "tasks/{id}/worktree/cleanup",
                "Clean up a task's isolated git worktree. Body {delete_branch?}."
            ),
            a!(
                "task.continue",
                "POST",
                "tasks/{id}/continue",
                "Continue an existing task with a new submission. Body {request_id, input:{text, files?}, model_id?, effort?}."
            ),
            a!(
                "approvals",
                "GET",
                "approvals",
                "Read approvals for reporting or monitoring. The user resolves these in the desktop."
            ),
            a!(
                "responsibilities",
                "GET",
                "responsibilities",
                "List recurring responsibilities."
            ),
            a!(
                "responsibility.create",
                "POST",
                "responsibilities",
                "Use propose_responsibility in the global conversation to schedule requested work. This generic create action is desktop-only."
            ),
            a!(
                "responsibility.update",
                "PUT",
                "responsibilities/{id}",
                "Pause an existing responsibility with {revision,paused:true}. Plan changes, notification changes and resuming require desktop confirmation."
            ),
            a!(
                "responsibility.remove",
                "DELETE",
                "responsibilities/{id}",
                "Delete an existing recurring responsibility by id."
            ),
            a!(
                "responsibility.health",
                "GET",
                "responsibilities/keep-alive",
                "Inspect the recurring-work service."
            ),
            a!(
                "responsibility.run",
                "POST",
                "responsibilities/{id}/runs",
                "Run an existing responsibility immediately. Body {request_id}."
            ),
            a!(
                "responsibility.trial",
                "POST",
                "responsibilities/{id}/trial",
                "Run a trial execution of an existing responsibility. Body {request_id}."
            ),
            a!(
                "responsibility.replay",
                "POST",
                "responsibilities/{id}/runs/{seq}/replay",
                "Replay a historical responsibility run. Pass id, seq (run sequence integer), and body {request_id}."
            ),
            a!(
                "responsibility.rotate_webhook",
                "POST",
                "responsibilities/{id}/webhook-secret",
                "Rotate the webhook secret for a responsibility and return its webhook_path."
            ),
            a!(
                "responsibility.note",
                "POST",
                "responsibilities/{id}/notes",
                "Append a responsibility adjustment. Body {request_id,text,expires_at?}."
            ),
            a!(
                "responsibility.save_skill",
                "POST",
                "responsibilities/{id}/skill",
                "Save a Skill from a verified responsibility run. Body {run_id,name,description,instructions}."
            ),
        ],
    ),
    (
        "memory",
        "Manage work memories, personal episodic memories, sleep-time dream consolidation settings, and manual memory consolidation/reconciliation.",
        &[
            a!(
                "memory",
                "GET",
                "work-memories",
                "Browse work memory. Query {chat_id?}. Use long_term_memory for targeted recall and editing your own durable notes."
            ),
            a!(
                "memory.add",
                "POST",
                "work-memories",
                "Create a work note. Body {request_id, memory:{kind, text, source, scope_chat_id?, project_id?, responsibility_id?, expires_at?}}. For requested user preferences use manage_preference."
            ),
            a!(
                "memory.update",
                "PUT",
                "work-memories/{id}",
                "Update a work note by id. Supply its current expected_revision with the edited fields. For requested preference changes use manage_preference."
            ),
            a!(
                "memory.remove",
                "DELETE",
                "work-memories/{id}",
                "Remove a work note by id. Query {expected_revision}. Use manage_preference to forget a requested preference."
            ),
            a!(
                "memory.episodes",
                "GET",
                "memory/episodes",
                "Read personal episodic memories, dream settings, and memory health counts. Query {chat_id?, limit?}."
            ),
            a!(
                "memory.episode_update",
                "PATCH",
                "memory/episodes/{id}",
                "Update a personal episode by id. Body {topic?, entities?, summary?, status?}."
            ),
            a!(
                "memory.episode_remove",
                "DELETE",
                "memory/episodes/{id}",
                "Delete a personal episode by id."
            ),
            a!(
                "memory.dream_settings",
                "GET",
                "memory/dream-settings",
                "Read sleep-time dream memory consolidation settings."
            ),
            a!(
                "memory.dream_update",
                "PUT",
                "memory/dream-settings",
                "Update sleep-time dream consolidation settings. Body {enabled?, idle_minutes?}."
            ),
            a!(
                "memory.consolidate",
                "POST",
                "memory/consolidate",
                "Run personal memory dream consolidation immediately."
            ),
            a!(
                "memory.reconcile",
                "POST",
                "memory/reconcile",
                "Reconcile personal memory and FTS indexes immediately."
            ),
        ],
    ),
    (
        "system",
        "Inspect health/capabilities/Codex runtime, configure agent architecture, shell execpolicy, lifecycle & project hooks, IM notification channels, wakeups, notices, and persistent terminals.",
        &[
            a!(
                "system.health",
                "GET",
                "health",
                "Check Subwake backend health, API version, and backend version."
            ),
            a!(
                "system.capabilities",
                "GET",
                "capabilities",
                "Read all enabled backend features, schema version, and supported import formats."
            ),
            a!(
                "system.codex_inspect",
                "GET",
                "codex/inspect",
                "Inspect live Codex runtime configuration and state. Query {chat_id?}."
            ),
            a!(
                "system.agent_architecture",
                "GET",
                "agent-architecture",
                "Read global agent architecture settings (checkpoint | rolling_history | ledger | codex, compact_after_tokens, retain_recent_tokens)."
            ),
            a!(
                "system.agent_architecture_update",
                "PUT",
                "agent-architecture",
                "Update global agent architecture. Body {architecture:'checkpoint'|'rolling_history'|'ledger'|'codex', compact_after_tokens, retain_recent_tokens}."
            ),
            a!(
                "system.execpolicy",
                "GET",
                "execpolicy",
                "Read declarative shell command execution policy (auto_allow_readonly and prefix allow/ask/deny rules)."
            ),
            a!(
                "system.execpolicy_update",
                "PUT",
                "execpolicy",
                "Update shell execution policy. Body {auto_allow_readonly, rules:[{prefix:[...], decision:'allow'|'ask'|'deny', note?}]}. Requires user confirmation in managed mode."
            ),
            a!(
                "system.hooks",
                "GET",
                "hooks",
                "Read global lifecycle hook settings."
            ),
            a!(
                "system.hooks_update",
                "PUT",
                "hooks",
                "Update global lifecycle hook settings. Requires user confirmation in managed mode."
            ),
            a!(
                "system.project_hooks",
                "GET",
                "projects/{id}/hooks",
                "Inspect project-defined hooks trust status and pending revision by project id."
            ),
            a!(
                "system.project_hooks_grant",
                "PUT",
                "projects/{id}/hooks",
                "Grant trust to a project's hooks revision. Body {revision}. Requires user confirmation in managed mode."
            ),
            a!(
                "system.project_hooks_revoke",
                "DELETE",
                "projects/{id}/hooks",
                "Revoke trust for a project's hooks."
            ),
            a!(
                "system.wakeups",
                "GET",
                "wakeups",
                "Read delegation and background wakeup audit log. Query {limit?}."
            ),
            a!(
                "system.notices",
                "GET",
                "notices",
                "Read agent notices and status alerts. Query {unread_only?, limit?}."
            ),
            a!(
                "system.notice_ack",
                "POST",
                "notices/{id}/ack",
                "Acknowledge a notice by id."
            ),
            a!(
                "system.terminals",
                "GET",
                "terminals",
                "List active persistent background terminal sessions. Query {chat_id?}."
            ),
            a!(
                "system.terminal_kill",
                "POST",
                "terminals/{id}/kill",
                "Terminate an active persistent terminal session by id. Body {chat_id}."
            ),
            a!(
                "im.channels",
                "GET",
                "im-channels",
                "List configured external IM notification channels (Feishu, DingTalk, WeCom, Slack, Discord, Webhook)."
            ),
            a!(
                "im.create",
                "POST",
                "im-channels",
                "Create an IM notification channel. Body {kind:'feishu'|'dingtalk'|'wecom'|'slack'|'discord'|'webhook', name, enabled?, endpoint_url?, secret?, notify_kinds?}."
            ),
            a!(
                "im.update",
                "PUT",
                "im-channels/{id}",
                "Update an IM notification channel by id. Body {kind, name, enabled?, endpoint_url?, secret?, clear_secret?, notify_kinds?}."
            ),
            a!(
                "im.remove",
                "DELETE",
                "im-channels/{id}",
                "Delete an IM notification channel by id."
            ),
            a!(
                "im.test",
                "POST",
                "im-channels/{id}/test",
                "Send a test notification card to an IM channel by id."
            ),
        ],
    ),
    (
        "models",
        "Manage models, capability probes/overrides, model ordering preferences, provider services, summary settings, and ChatGPT multi-account connections.",
        &[
            a!("models", "GET", "models", "List models and settings."),
            a!(
                "model.create",
                "POST",
                "models",
                "Add a model using a ModelInput object. For authenticated providers, pass service_id from model.services. Users configure credentials in Models and Connections."
            ),
            a!(
                "model.update",
                "PUT",
                "models/{id}",
                "Update a model using a ModelInput object. Omit all credential fields. Use a saved service_id to select another connection."
            ),
            a!(
                "model.remove",
                "DELETE",
                "models/{id}",
                "Remove a custom model."
            ),
            a!(
                "model.probe",
                "POST",
                "models/{id}/probe",
                "Run a short connection test."
            ),
            a!(
                "model.capabilities",
                "GET",
                "models/{id}/capabilities",
                "Read model capabilities and overrides."
            ),
            a!(
                "model.override",
                "PUT",
                "models/{id}/capabilities",
                "Update model capability overrides."
            ),
            a!(
                "model.probe_capabilities",
                "POST",
                "models/{id}/capabilities/probe",
                "Run live capability probes (vision, tools, reasoning, etc.) on a model."
            ),
            a!(
                "model.preferences",
                "GET",
                "model-preferences",
                "Read model visibility and ordering preferences."
            ),
            a!(
                "model.set_preferences",
                "PUT",
                "model-preferences",
                "Update the object returned from model.preferences."
            ),
            a!(
                "model.services",
                "GET",
                "model-services",
                "List saved provider connections."
            ),
            a!(
                "model.add_service",
                "POST",
                "model-services",
                "Add a credential-free provider with {name,url}. Users configure provider credentials in Models and Connections."
            ),
            a!(
                "model.update_service",
                "PUT",
                "model-services/{id}",
                "Rename a provider connection with {name,url} and its existing URL. Saved credentials are preserved."
            ),
            a!(
                "model.remove_service",
                "DELETE",
                "model-services/{id}",
                "Remove a custom provider connection."
            ),
            a!(
                "model.discover",
                "GET",
                "model-services/{id}/discover",
                "List models reported by a provider."
            ),
            a!(
                "model.link",
                "POST",
                "model-services/{id}/models",
                "Pass the saved provider id from model.services and body {spec}. The model uses the saved connection's endpoint and credentials."
            ),
            a!(
                "summary.settings",
                "GET",
                "summary-settings",
                "Read summary settings."
            ),
            a!(
                "summary.update",
                "PUT",
                "summary-settings",
                "Update the settings returned by summary.settings."
            ),
            a!(
                "connection.chatgpt",
                "GET",
                "auth/chatgpt",
                "Read ChatGPT sign-in status and saved multi-account list."
            ),
            a!(
                "connection.start_login",
                "POST",
                "auth/chatgpt/login/start",
                "Start an interactive sign-in."
            ),
            a!(
                "connection.cancel_login",
                "POST",
                "auth/chatgpt/login/cancel",
                "Cancel pending sign-in."
            ),
            a!(
                "connection.import_codex",
                "POST",
                "auth/chatgpt/import-codex",
                "Import ChatGPT OAuth session from local Codex auth.json. Body {path?, sync_models?}."
            ),
            a!(
                "connection.disconnect",
                "DELETE",
                "auth/chatgpt",
                "Disconnect the current ChatGPT account."
            ),
            a!(
                "connection.sync_models",
                "POST",
                "auth/chatgpt/models/sync",
                "Refresh ChatGPT model catalog."
            ),
            a!(
                "connection.quota",
                "GET",
                "auth/chatgpt/quota",
                "Refresh ChatGPT quota."
            ),
            a!(
                "connection.activate_account",
                "POST",
                "auth/chatgpt/accounts/{id}/activate",
                "Switch active ChatGPT account by account id."
            ),
            a!(
                "connection.account_quota",
                "POST",
                "auth/chatgpt/accounts/{id}/quota",
                "Refresh quota for a specific ChatGPT account by id."
            ),
            a!(
                "connection.remove_account",
                "DELETE",
                "auth/chatgpt/accounts/{id}",
                "Remove a saved ChatGPT account by id."
            ),
        ],
    ),
    (
        "files",
        "Inspect chat attachments, register local workspace files for display, and read/edit SVG files.",
        &[
            a!(
                "chat.files",
                "GET",
                "chats/{id}/files",
                "List attachments in a chat."
            ),
            a!(
                "chat.register_file",
                "POST",
                "chats/{id}/workspace-file",
                "Register a local workspace file for display. Body {path}."
            ),
            a!(
                "file",
                "GET",
                "files/{id}",
                "Read an attachment record by id."
            ),
            a!(
                "file.svg",
                "GET",
                "files/{id}/svg",
                "Read an SVG and its revision."
            ),
            a!(
                "file.save_svg",
                "PUT",
                "files/{id}/svg",
                "Save SVG with optimistic concurrency. Body {revision,text}."
            ),
        ],
    ),
];

pub(super) fn get(name: &str) -> Option<&'static Action> {
    GROUPS
        .iter()
        .flat_map(|(_, _, actions)| *actions)
        .find(|action| action.name == name)
}

fn describe_action(action: &Action) -> Value {
    let mut obj = json!({
        "action": action.name,
        "method": action.method,
        "requires_id": action.path.contains("{id}"),
        "usage": action.help,
    });
    if action.path.contains("{seq}") {
        obj["requires_seq"] = json!(true);
    }
    obj
}

pub(super) fn describe(group: Option<&str>) -> Value {
    if group == Some("all") {
        return json!({
            "ok": true,
            "groups": GROUPS.iter().map(|(name, summary, actions)| json!({
                "group": name,
                "summary": summary,
                "actions": actions.iter().map(describe_action).collect::<Vec<_>>()
            })).collect::<Vec<_>>()
        });
    }
    if let Some(name) = group
        && let Some((_, summary, actions)) = GROUPS.iter().find(|(group, _, _)| *group == name)
    {
        return json!({
            "ok": true,
            "group": name,
            "summary": summary,
            "actions": actions.iter().map(describe_action).collect::<Vec<_>>()
        });
    }
    json!({
        "ok": true,
        "groups": GROUPS.iter().map(|(name, _, _)| *name).collect::<Vec<_>>(),
        "group_descriptions": GROUPS
            .iter()
            .map(|(name, summary, actions)| ((*name).to_string(), json!({"summary": summary, "action_count": actions.len()})))
            .collect::<serde_json::Map<String, Value>>(),
        "hint": "Call describe with group='<name>' (or group='all') to inspect actions and arguments."
    })
}
