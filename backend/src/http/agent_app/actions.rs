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

const GROUPS: &[(&str, &[Action])] = &[
    (
        "extensions",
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
                "Body {title?,pinned?,archived?,read_through?,settings?}. To enable extensions, read the chat and preserve existing settings while updating skills, plugins, or mcp_servers with ids."
            ),
            a!(
                "chat.messages",
                "GET",
                "chats/{id}/messages",
                "Read chat messages. Query {before?,limit?}."
            ),
            a!(
                "chat.runs",
                "GET",
                "chats/{id}/runs",
                "List runs for a chat."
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
                "chat.import",
                "POST",
                "imports/chats",
                "Import chats explicitly from a file for a supported harness."
            ),
        ],
    ),
    (
        "work",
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
                "approvals",
                "GET",
                "approvals",
                "Read approvals for reporting or monitoring. The user resolves these in the desktop."
            ),
            a!(
                "responsibilities",
                "GET",
                "responsibilities",
                "List recurring responsibilities. Use propose_responsibility to request a new recurring arrangement."
            ),
            a!(
                "responsibility.update",
                "PUT",
                "responsibilities/{id}",
                "Update an existing responsibility. Body {revision, plan?, paused?}."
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
                "Run an existing responsibility. Body {request_id}."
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
            a!(
                "memory",
                "GET",
                "work-memories",
                "Browse work memory. Query {chat_id?}. Use long_term_memory for targeted recall and editing your own durable notes."
            ),
            a!(
                "memory.remove",
                "DELETE",
                "work-memories/{id}",
                "Remove the specified memory from Subwake."
            ),
        ],
    ),
    (
        "models",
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
                "Read ChatGPT sign-in status."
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
        ],
    ),
    (
        "files",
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
        .flat_map(|(_, actions)| *actions)
        .find(|action| action.name == name)
}

pub(super) fn describe(group: Option<&str>) -> Value {
    if let Some(name) = group
        && let Some((_, actions)) = GROUPS.iter().find(|(group, _)| *group == name)
    {
        return json!({"ok":true,"group":name,"actions":actions.iter().map(|action| json!({
            "action":action.name,"requires_id":action.path.contains("{id}"),"usage":action.help
        })).collect::<Vec<_>>()});
    }
    json!({"ok":true,"groups":GROUPS.iter().map(|(name, _)| name).collect::<Vec<_>>()})
}
