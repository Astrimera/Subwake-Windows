pub(crate) mod attachments;
pub(crate) mod chat;
pub(crate) mod cli_progress;
mod commitments;
pub(crate) mod definitions;
mod mcp_result;
pub(crate) mod present_files;
mod responsibilities;
mod tasks;
pub(crate) mod web;
mod workspace;

use crate::agents::Tier;
use crate::error::{Fault, Result};
use crate::extensions::{McpSet, Skill, project, roles::RoleScope};
use crate::provider::Definition;
use crate::store::{PendingCall, Store, ToolAccess};
use crate::types::{Chat, Decision, Run};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;

pub struct Tools {
    pub definitions: Vec<Definition>,
    pub instructions: String,
    pub(crate) role_context: String,
    pub unavailable: Vec<String>,
    pub(crate) full_access: bool,
    chat_access: chat::ChatAccess,
    skills: Vec<Skill>,
    mcp: McpSet,
    root: Option<PathBuf>,
}

impl Tools {
    pub async fn load(
        store: &Store,
        client: &reqwest::Client,
        chat: &Chat,
        root: Option<PathBuf>,
        assigned: bool,
        mcp_access: Decision,
        roles: &RoleScope,
    ) -> Result<Self> {
        let mut catalog = store.runtime_catalog(chat).await?;
        catalog
            .servers
            .retain(|entry| mcp_access != Decision::Deny && roles.allows_server(&entry.id));
        if let Some(project_root) = root.clone() {
            let (skills, _) = tokio::task::spawn_blocking(move || project::skills(&project_root))
                .await
                .map_err(Fault::internal)??;
            catalog.skills.extend(skills);
        }
        // Keep skill, server, and tool lists in deterministic order so prompt
        // caches do not invalidate across restarts or concurrent MCP loads.
        catalog
            .skills
            .sort_by(|a, b| a.id.cmp(&b.id).then_with(|| a.name.cmp(&b.name)));
        catalog
            .servers
            .sort_by(|a, b| a.id.cmp(&b.id).then_with(|| a.spec.name.cmp(&b.spec.name)));
        let mut instructions = String::new();
        for skill in &catalog.skills {
            instructions.push_str(&format!(
                "\n- {} [{}] {}",
                skill.name, skill.id, skill.description
            ));
        }
        for server in &catalog.servers {
            instructions.push_str(&format!("\n- MCP {} [{}]", server.spec.name, server.id));
        }
        let mut mcp = McpSet::load(store, catalog.servers, client, root.as_deref()).await;
        if mcp.has_deferred() {
            for (sid, sname, count) in mcp.deferred_summary() {
                instructions.push_str(&format!(
                    "\n- MCP deferred catalog {sname} [{sid}]: {count} tools available on demand via mcp_search_tools + mcp_call"
                ));
            }
        }
        let cli_workers = store.acp_workers().await.unwrap_or_default();
        let enabled_clis: Vec<String> = cli_workers
            .iter()
            .filter(|w| w.enabled)
            .map(|w| format!("{} ({})", w.kind, w.name))
            .collect();
        if !enabled_clis.is_empty() {
            instructions.push_str(&format!(
                "\n- External workers for explicit dispatch (`cli=...` on spawn_agent/delegate_task/follow_up_chat): {}. Use a *-desktop worker only when the user requests that desktop app. An app connection starts a separate thread per task and resumes it on follow-up. Legacy channels address their original conversation. Desktop permissions apply.",
                enabled_clis.join(", ")
            ));
        }
        let mut definitions = definitions::builtins(
            root.is_some() || roles.full_access,
            !catalog.skills.is_empty(),
            !mcp.definitions.is_empty()
                || mcp.has_deferred()
                || instructions.contains("\n- MCP "),
        );
        if mcp.has_deferred() {
            definitions.extend(definitions::deferred_mcp_tools());
        }
        if roles.full_access {
            definitions::enable_workspace_selection(&mut definitions);
        }
        let tier = Tier::of(chat);
        let chat_access = if store.is_project_manager(&chat.id).await? {
            instructions.push('\n');
            instructions.push_str(chat::MANAGER_HINT);
            definitions.retain(|d| d.name != "follow_up_chat");
            definitions.push(definitions::project_follow_up());
            chat::ChatAccess::ManagedProject
        } else if roles.full_access || chat.kind == "top" {
            chat::ChatAccess::Global
        } else {
            chat::ChatAccess::Family
        };
        if let Some(launcher) = crate::engine::restart::installed_launcher() {
            definitions.push(definitions::restart_subwake(&launcher));
        }
        definitions.push(definitions::agent_credentials());
        definitions.push(crate::browser::definition());
        if !assigned && (tier == Tier::Coordinator || chat_access == chat::ChatAccess::ManagedProject) {
            definitions.push(if tier == Tier::Coordinator {
                definitions::project_goals()
            } else {
                definitions::manager_goals()
            });
            instructions.push('\n');
            instructions.push_str(definitions::GOAL_HINT);
        } else if !assigned && crate::store::project_goals::can_handoff(chat) {
            definitions.push(definitions::project_handoff());
            instructions.push('\n');
            instructions.push_str(definitions::GOAL_HINT);
        }
        // The global full-access setting does not widen reminder ownership.
        if tier == Tier::Coordinator && chat.id == "top" && !assigned {
            definitions.push(definitions::manage_commitment());
            instructions.push_str(
                "\nFor tracked work, pass commitment={cid:id,bound_rev:rev,change_seq,dispatch_id} from manage_commitment. \
                 Distinct required slots may share the initial version. Use independent tasks with checks or artifacts. \
                 Bound reports update local cards without waking you.",
            );
        } else {
            for definition in &mut definitions {
                if matches!(definition.name.as_str(), "delegate_task" | "spawn_agent" | "start_manager" | "follow_up_task" | "follow_up_chat")
                    && let Some(fields) = definition.parameters["properties"].as_object_mut()
                {
                    fields.remove("commitment");
                }
            }
        }
        if roles.allows_tier(tier, "long_term_memory") {
            definitions.push(definitions::long_term_memory());
            if tier == Tier::Coordinator && chat.id == "top" && !assigned {
                definitions.push(definitions::manage_preference());
            }
            definitions.push(if chat_access == chat::ChatAccess::ManagedProject {
                definitions::project_recheck()
            } else if tier == Tier::Coordinator && chat.id == "top" && !assigned {
                definitions::coordinator_recheck()
            } else {
                definitions::schedule_followup()
            });
        }
        if roles.allows_tier(tier, "subwake_app") {
            definitions.push(crate::http::agent_app::definition());
            definitions.push(definitions::responsibility_proposal());
            definitions.extend(definitions::project_registration());
        }
        if cfg!(windows)
            && (roles.full_access
                || matches!(tier, Tier::Coordinator | Tier::Responsibility)
                || chat
                    .settings
                    .plugins
                    .iter()
                    .any(|id| id == crate::computer::ID))
            && roles.allows_server(crate::computer::ID)
        {
            definitions.push(crate::computer::definition());
        }
        if crate::qq_bridge::is_enabled(store).await
            && (roles.full_access
                || tier == Tier::Coordinator
                || crate::qq_bridge::chat_has_bindings(store, &chat.id).await
                || chat
                    .settings
                    .plugins
                    .iter()
                    .any(|id| id == crate::qq_bridge::ID))
            && roles.allows_server(crate::qq_bridge::ID)
        {
            definitions.push(crate::qq_bridge::definition());
        }
        definitions.append(&mut mcp.definitions);
        definitions.retain(|definition| {
            if !roles.allows_tier(tier, &definition.name)
                || (definition.name == "follow_up_chat" && tier == Tier::Manager
                    && chat_access != chat::ChatAccess::ManagedProject && !roles.full_access)
                || (definition.name == "report_to_parent" && !assigned)
            {
                return false;
            }
            let detail = mcp.approval_details(&definition.name, &Value::Null);
            let alias = tool_alias(&detail);
            roles.allows(
                &definition.name,
                alias.as_deref(),
                detail["server_id"].as_str(),
            )
        });
        definitions.sort_by(|a, b| a.name.cmp(&b.name));
        if definitions.iter().any(|d| d.name == "cli_progress") {
            instructions.push_str("\n- For a CLI progress check, use cli_progress() to find active turns, then supply task_id or chat_id for recent steps, partial public output and explicit background waits. Silence alone does not prove a hang. Verify results with task_status, read_task_artifact or read_chat. Do not poll in a loop or resend a prompt to check progress.");
        }
        let unavailable = std::mem::take(&mut mcp.unavailable);
        Ok(Self {
            full_access: roles.full_access,
            chat_access,
            definitions,
            instructions,
            unavailable,
            role_context: catalog.role_context,
            skills: catalog.skills,
            mcp,
            root,
        })
    }

    pub fn allowed(&self, call: &PendingCall) -> bool {
        self.definitions
            .iter()
            .any(|tool| tool.name == call.call.name)
    }

    pub(crate) fn uses_workspace(&self, root: &std::path::Path) -> bool {
        self.root.as_deref() == Some(root)
    }

    pub fn has_sessions(&self) -> bool {
        self.mcp.has_sessions()
    }

    pub fn access(&self, name: &str, args: &Value) -> ToolAccess {
        ToolAccess::classify(name, args, self.mcp.approval_details(name, args))
    }

    pub fn is_parallel_safe_readonly(name: &str) -> bool {
        matches!(
            name,
            "read_file"
                | "list_files"
                | "grep_files"
                | "find_files"
                | "read_project_instructions"
                | "read_chat"
                | "search_chats"
                | "search_projects"
                | "list_tasks"
                | "task_status"
                | "list_models"
                | "list_cli_workers"
                | "cli_progress"
                | "read_skill"
                | "read_attachment"
                | "read_task_artifact"
                | "present_files"
                | "mcp_search_tools"
        )
    }

    async fn task_status(&self, store: &Store, chat: &Chat, args: &Value) -> Result<Value> {
        let task = tasks::allowed_task(store, chat, required(args, "task_id")?).await?;
        let progress = if task.blocked_dependencies > 0 {
            "blocked"
        } else {
            &task.state
        };
        let mut evidence = store.task_evidence(&task.id).await?;
        let include_raw = args["include_evidence"].as_bool() == Some(true);
        if !include_raw && let Some(obj) = evidence.as_object_mut() {
            if let Some(cmds) = obj.remove("command_results") {
                let count = cmds.as_array().map_or(0, Vec::len);
                obj.insert("command_count".into(), json!(count));
            }
        }
        let visible_replies = match task.active_run_id.as_deref() {
            Some(run_id) => store.run_visible_replies_text(run_id).await.unwrap_or_default(),
            None => Vec::new(),
        };
        let mut result = json!({
            "ok": true,
            "task": task,
            "progress": progress,
            "visible_replies": visible_replies,
            "evidence": evidence,
        });
        if self.definitions.iter().any(|d| d.name == "cli_progress")
            && (task.spec.acp_worker_id.is_some() || store.cli_runtime.is_active(&task.id))
        {
            let mut observed = cli_progress::query(
                store, chat, self.chat_access, &json!({"task_id":task.id}),
            ).await?;
            if let Some(first) = observed["turns"].get_mut(0) {
                result["cli_progress"] = first.take();
            }
        }
        Ok(result)
    }

    /// Execute a side-effect-free, read-only built-in tool concurrently using `&self`.
    pub async fn execute_readonly(
        &self,
        store: &Store,
        chat: &Chat,
        call: &PendingCall,
        args: Value,
    ) -> Result<Value> {
        let name = call.call.name.as_str();
        match name {
            "list_models" => store.model_choices(&args).await,
            "list_cli_workers" => list_cli_workers_output(store).await,
            "cli_progress" => cli_progress::query(store, chat, self.chat_access, &args).await,
            "read_project_instructions" => {
                let root = self.workspace_root(store, chat, &args).await?;
                let directory = args["directory"].as_str().map(str::to_owned);
                let sections = tokio::task::spawn_blocking(move || {
                    project::instructions(&root, directory.as_deref())
                })
                .await
                .map_err(Fault::internal)??;
                Ok(json!({"ok":true,"instructions":sections}))
            }
            "search_projects" => {
                let projects = store
                    .search_projects(
                        args["query"].as_str().unwrap_or_default(),
                        if self.full_access { None } else { chat.project_id.as_deref() },
                    )
                    .await?;
                Ok(json!({"ok":true,"projects":projects}))
            }
            "search_chats" => self.chat_access.search(store, chat, &args).await,
            "read_chat" => self.chat_access.read_chat(store, chat, &args).await,
            "list_tasks" => tasks::list(store, chat, &args).await,
            "task_status" => self.task_status(store, chat, &args).await,
            "read_attachment" | "read_task_artifact" => {
                attachments::read(store, chat, name, &args).await
            }
            "present_files" => {
                let root = self.root.clone();
                tokio::task::spawn_blocking(move || {
                    present_files::execute_sync(root.as_deref(), &args)
                })
                .await
                .map_err(Fault::internal)?
            }
            "read_skill" => {
                let id = required(&args, "skill_id")?;
                let skill = self
                    .skills
                    .iter()
                    .find(|s| s.id == id)
                    .ok_or_else(|| Fault::missing("enabled skill"))?
                    .clone();
                let path = args["path"].as_str().map(str::to_owned);
                let text = tokio::task::spawn_blocking(move || skill.file(path.as_deref()))
                    .await
                    .map_err(Fault::internal)??;
                Ok(json!({"ok":true,"text":text}))
            }
            "mcp_search_tools" => Ok(self.mcp.search_deferred(
                args["server_id"].as_str(),
                args["query"].as_str().unwrap_or_default(),
                args["limit"].as_u64().unwrap_or(10) as usize,
            )),
            "list_files" | "read_file" | "grep_files" | "find_files" => {
                let root = self.workspace_root(store, chat, &args).await?;
                let action = name.to_owned();
                tokio::task::spawn_blocking(move || workspace::run_readonly(&root, &action, &args))
                    .await
                    .map_err(Fault::internal)?
            }
            _ => Err(Fault::invalid("tool is not parallel-safe read-only")),
        }
    }

    pub async fn execute(
        &mut self,
        store: &Store,
        chat: &Chat,
        run: &Run,
        call: &PendingCall,
        args: Value,
        writes: Arc<Mutex<()>>,
    ) -> Result<Value> {
        let name = call.call.name.as_str();
        match name {
            "update_plan" => store.execute_update_plan(run, &args).await,
            "long_term_memory" => store.agent_memory(run, args).await,
            "manage_project_goal" => store.change_goal(Some(run), Some(&call.id), args).await,
            "manage_preference" => store.manage_preference(run, args).await,
            "manage_commitment" => commitments::execute(store, chat, run, &call.id, args).await,
            "schedule_followup" if args.get("commitment").is_some() => {
                // Invalid work bindings must never degrade to an ordinary model wakeup.
                store.schedule_work_recheck(run, &call.id, args).await
            }
            "schedule_followup" if self.chat_access == chat::ChatAccess::ManagedProject => {
                if let Some(output) = store.prior_dispatch_output(run, call, &args).await? {
                    return Ok(output);
                }
                chat::project_recheck(store, run, &call.id, args).await
            }
            "schedule_followup" => store.schedule_followup(run, args).await,
            "agent_credentials" => store.agent_credentials(run, &call.id, args).await,
            "list_models" => store.model_choices(&args).await,
            "list_cli_workers" => list_cli_workers_output(store).await,
            "cli_progress" => cli_progress::query(store, chat, self.chat_access, &args).await,
            "read_project_instructions" => {
                let root = self.workspace_root(store, chat, &args).await?;
                let directory = args["directory"].as_str().map(str::to_owned);
                let sections = tokio::task::spawn_blocking(move || {
                    project::instructions(&root, directory.as_deref())
                })
                .await
                .map_err(Fault::internal)??;
                Ok(json!({"ok":true,"instructions":sections}))
            }
            "set_model" => {
                let run = store
                    .set_model(
                        &run.id,
                        required(&args, "model_id")?,
                        args["effort"].as_str(),
                    )
                    .await?;
                Ok(json!({"ok":true,"model_id":run.model_id,"effort":run.effort}))
            }
            "search_projects" => {
                let projects = store
                    .search_projects(
                        args["query"].as_str().unwrap_or_default(),
                        if self.full_access { None } else { chat.project_id.as_deref() },
                    )
                    .await?;
                Ok(json!({"ok":true,"projects":projects}))
            }
            "find_project_folders" => {
                let request = serde_json::from_value(args)
                    .map_err(|_| Fault::invalid("use string fields query and within"))?;
                store.find_project_folders(request, call).await
            }
            "create_project" => {
                let (project, created) = store
                    .register_project(
                        run,
                        call,
                        required(&args, "root")?.to_owned(),
                        args["title"].as_str(),
                    )
                    .await?;
                Ok(json!({"ok":true,"project":project,"created":created}))
            }
            "search_chats" => self.chat_access.search(store, chat, &args).await,
            "read_chat" => self.chat_access.read_chat(store, chat, &args).await,
            "propose_responsibility" => {
                responsibilities::propose(store, chat, run, &call.id, args).await
            }
            "delegate_task" | "spawn_agent" | "start_manager" | "follow_up_task" | "follow_up_chat" => {
                if let Some(output) = store.prior_dispatch_output(run, call, &args).await? {
                    return Ok(output);
                }
                if name == "follow_up_task" {
                    tasks::follow_up(store, run, &call.id, &args).await
                } else if name == "follow_up_chat" {
                    if self.chat_access == chat::ChatAccess::ManagedProject {
                        chat::project_follow_up(store, run, &call.id, args).await
                    } else {
                        tasks::follow_up_chat(store, run, &call.id, args).await
                    }
                } else {
                    tasks::delegate(store, run, &call.id, name, args).await
                }
            }
            "report_to_parent" => {
                store
                    .report_to_parent(
                        run,
                        &call.id,
                        args["status"].as_str().unwrap_or("progress"),
                        required(&args, "message")?,
                    )
                    .await
            }
            "list_tasks" => tasks::list(store, chat, &args).await,
            "task_status" | "wait_for_task" => self.task_status(store, chat, &args).await,
            "review_task" => {
                let task = store
                    .review_task_in_context(
                        required(&args, "task_id")?,
                        required(&args, "expected_run_id")?,
                        Some(&chat.id),
                        required(&args, "note")?,
                        Some(run),
                    )
                    .await?;
                Ok(json!({"ok":true,"task":task}))
            }
            "read_attachment" | "read_task_artifact" => {
                attachments::read(store, chat, name, &args).await
            }
            "present_files" => {
                let root = self.root.clone();
                tokio::task::spawn_blocking(move || {
                    present_files::execute_sync(root.as_deref(), &args)
                })
                .await
                .map_err(Fault::internal)?
            }
            "read_skill" => {
                let id = required(&args, "skill_id")?;
                let skill = self
                    .skills
                    .iter()
                    .find(|s| s.id == id)
                    .ok_or_else(|| Fault::missing("enabled skill"))?
                    .clone();
                let path = args["path"].as_str().map(str::to_owned);
                let text = tokio::task::spawn_blocking(move || skill.file(path.as_deref()))
                    .await
                    .map_err(Fault::internal)??;
                Ok(json!({"ok":true,"text":text}))
            }
            "mcp_search_tools" => Ok(self.mcp.search_deferred(
                args["server_id"].as_str(),
                args["query"].as_str().unwrap_or_default(),
                args["limit"].as_u64().unwrap_or(10) as usize,
            )),
            "mcp_call" => {
                let server = required(&args, "server_id")?;
                let tool = required(&args, "tool_name")?;
                let tool_args = args
                    .get("arguments")
                    .filter(|v| v.is_object())
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let output = self.mcp.call_deferred(server, tool, tool_args).await?;
                mcp_result::capture(store, run, output).await
            }
            "mcp_data" => {
                let server = required(&args, "server_id")?;
                let method = required(&args, "method")?;
                let params = args.get("params").cloned().unwrap_or(json!({}));
                let output = self.mcp.data(server, method, params).await?;
                mcp_result::capture(store, run, output).await
            }
            tool if self.mcp.contains(tool) => {
                let output = self.mcp.tool(tool, args).await?;
                mcp_result::capture(store, run, output).await
            }
            _ => {
                self.workspace_tool(store, chat, run, name, args, writes)
                    .await
            }
        }
    }
}

pub fn required<'a>(args: &'a Value, key: &str) -> Result<&'a str> {
    args[key]
        .as_str()
        .ok_or_else(|| Fault::invalid(format!("{key} must be a string")))
}

pub(crate) fn tool_alias(detail: &Value) -> Option<String> {
    let server = detail["server_name"].as_str()?;
    let tool = detail["tool_name"].as_str()?;
    Some(format!("mcp__{server}__{tool}"))
}

async fn list_cli_workers_output(store: &Store) -> Result<Value> {
    let mut workers = store.acp_workers().await?;
    for w in &mut workers {
        if w.protocol == "desktop" {
            w.command.clear();
            w.args_json = "[]".into();
        }
    }
    let detected = tokio::task::spawn_blocking(crate::acp::detect_local_cli_agents)
        .await
        .map_err(Fault::internal)?;
    let available: Vec<_> = detected.into_iter()
        .filter(|d| d.available && d.default_protocol != "desktop").collect();
    Ok(json!({
        "ok": true,
        "workers": workers,
        "detected_available": available,
        "usage": "Pass `cli` (e.g. 'claude', 'codex', 'gemini', 'antigravity'/'agy', 'opencode', 'kilo', 'qwen', 'cline', 'copilot', 'amp', 'auggie', 'droid', 'pi', 'iflow', 'crush', 'aider', 'vibe', 'kimi', 'goose', 'cursor', 'kiro') or `acp_worker_id` to spawn_agent / delegate_task / follow_up_chat."
    }))
}
