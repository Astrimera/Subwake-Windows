use crate::provider::Definition;
use serde_json::{Value, json};

fn def(name: &str, description: &str, properties: Value, required: &[&str]) -> Definition {
    Definition {
        name: name.into(),
        description: description.into(),
        parameters: json!({"type":"object","additionalProperties":false,"properties":properties,"required":required}),
    }
}

pub fn builtins(workspace: bool, skills: bool, mcp: bool) -> Vec<Definition> {
    let string = json!({"type":"string"});
    let optional_string = json!({"type":["string","null"]});
    let number = json!({"type":"integer"});
    let names = json!({"type":"array","items":{"type":"string"}});
    let task = json!({"title":string,"brief":string,"target_chat_id":optional_string,"project_id":optional_string,
        "model_id":optional_string,"effort":optional_string,"role_id":optional_string,"required_capabilities":names,"checks":names,"artifacts":names,"depends_on":names});
    let mut list = vec![
        def(
            "list_models",
            "List configured models in saved preference order with tested capabilities. Optionally require capabilities such as vision or tools.",
            json!({"requires":names}),
            &[],
        ),
        def(
            "set_model",
            "Select the configured model and effort for subsequent inference steps of this run.",
            json!({"model_id":string,"effort":optional_string}),
            &["model_id"],
        ),
        def(
            "search_chats",
            "Find CodeY chats by project, title, or message text.",
            json!({"project":optional_string,"search":string,"cursor":string,"archived":{"type":"boolean"}}),
            &[],
        ),
        def(
            "read_chat",
            "Read recent messages or a page before before_seq. Use message_seq and offset to read the exact text or tool output from one authorized message.",
            json!({"chat_id":string,"before_seq":number,"message_seq":number,"offset":number}),
            &[],
        ),
        def(
            "delegate_task",
            "Create a durable task in an existing CodeY chat or a new child chat. Specify precise requirements and proof.",
            task.clone(),
            &["title", "brief"],
        ),
        def(
            "spawn_agent",
            "Create a child CodeY chat with separate context and assign a task. You can select model and effort.",
            task,
            &["title", "brief"],
        ),
        def(
            "list_tasks",
            "List accessible CodeY tasks by state or chat. Continue with next_cursor.",
            json!({"chat_id":string,"state":string,"cursor":string}),
            &[],
        ),
        def(
            "task_status",
            "Read task and actual command/file evidence.",
            json!({"task_id":string}),
            &["task_id"],
        ),
        def(
            "wait_for_task",
            "Suspend until the delegated task returns or needs review. A blocked task returns its prerequisites for action first.",
            json!({"task_id":string}),
            &["task_id"],
        ),
        def(
            "review_task",
            "Accept a returned task after inspecting its evidence. The backend verifies required checks and files.",
            json!({"task_id":string,"expected_run_id":string,"note":string}),
            &["task_id", "expected_run_id", "note"],
        ),
        def(
            "follow_up_task",
            "Add requirements to the active run, or start another run in the same task and target chat.",
            json!({"task_id":string,"text":string,"model_id":optional_string,"effort":optional_string}),
            &["task_id", "text"],
        ),
        def(
            "ask_user",
            "Pause and ask the user a question that affects execution.",
            json!({"question":string}),
            &["question"],
        ),
        def(
            "read_task_artifact",
            "Read an immutable file published in a run of an accessible task; paginate UTF-8 text with next_offset.",
            json!({"task_id":string,"file_id":string,"offset":number,"max_bytes":number}),
            &["task_id", "file_id"],
        ),
        def(
            "read_attachment",
            "Read a text attachment or fetch its metadata by file ID in this chat.",
            json!({"file_id":string,"offset":number,"max_bytes":number}),
            &["file_id"],
        ),
    ];
    if workspace {
        list.extend([
            def("read_project_instructions","Read root-to-directory AGENTS.md instructions before working in a nested directory.",
                json!({"directory":optional_string}),&[]),
            def("list_files","List workspace directory entries using a relative path. Omit path for the project root.",
                json!({"path":optional_string}),&[]),
            def("read_file","Read UTF-8 text by line number and return its SHA-256.",
                json!({"path":string,"start_line":number,"line_count":number}),&["path"]),
            def("write_file","Create a new UTF-8 file or replace an existing file when expected_sha256 matches.",
                json!({"path":string,"text":string,"expected_sha256":optional_string}),&["path","text"]),
            def("run_command","Run a command from the project root in PowerShell (Windows) or sh. Use the exact required check command for evidence.",
                json!({"command":string,"timeout_seconds":number}),&["command"]),
            def("publish_artifact","Publish an immutable snapshot of a workspace file as output. Use a relative path.",
                json!({"path":string}),&["path"]),
        ]);
    }
    if skills {
        list.push(def(
            "read_skill",
            "Read SKILL.md or a file relative to an enabled skill's directory.",
            json!({"skill_id":string,"path":optional_string}),
            &["skill_id"],
        ));
    }
    if mcp {
        list.push(def("mcp_data","Read resources or prompts from an enabled MCP server.",
            json!({"server_id":string,"method":{"enum":["resources/list","resources/read","resources/templates/list","prompts/list","prompts/get"]},
                "params":{"type":"object"}}),&["server_id","method"]));
    }
    list
}
