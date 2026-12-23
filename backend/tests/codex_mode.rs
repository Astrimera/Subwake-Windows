mod support;

use anyhow::Result;
use axum::{
    Json, Router,
    http::header,
    response::IntoResponse,
    routing::post,
};
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use support::{Answer, Backend, Server, id, responses_sse};

fn fresh_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

fn custom_responses_sse(items: Vec<Value>) -> axum::response::Response {
    let mut body = String::new();
    for item in &items {
        let ev = json!({"type": "response.output_item.done", "item": item});
        body.push_str(&format!("data: {ev}\n\n"));
    }
    let completed = json!({
        "type": "response.completed",
        "response": {
            "id": format!("resp_{}", fresh_id()),
            "status": "completed",
            "output": items,
            "usage": {"input_tokens": 250, "output_tokens": 40, "total_tokens": 290}
        }
    });
    body.push_str(&format!("data: {completed}\n\n"));
    (
        [(header::CONTENT_TYPE, "text/event-stream")],
        body,
    )
        .into_response()
}

#[tokio::test]
async fn codex_catalog_matches_manager_quick_and_live_permissions_on_both_wires() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let data = dir.path().join("data");
    let workspace = dir.path().join("工作区");
    std::fs::create_dir(&workspace)?;
    let calls = Arc::new(Mutex::new(Vec::new()));
    let handler = |responses: bool| {
        let captured = calls.clone();
        move |Json(body): Json<Value>| {
            captured.lock().unwrap().push(body);
            async move {
                if responses {
                    responses_sse(Answer::Text("done"))
                } else {
                    support::chat_sse(Answer::Text("done"))
                }
            }
        }
    };
    let server = Server::start(
        Router::new()
            .route("/v1/responses", post(handler(true)))
            .route("/v1/chat/completions", post(handler(false))),
    )
    .await?;
    let backend = Backend::start(&data, &dir.path().join("home")).await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let project = backend.post("/projects", json!({"root":workspace})).await?;
    assert_eq!(project["title"], "工作区");
    let manager = backend
        .post(
            "/chats",
            json!({"project_id":id(&project),
        "settings":{"agent_mode":"codex"}}),
        )
        .await?;
    let quick = backend
        .post(
            "/chats",
            json!({"project_id":id(&project),"mode":"quick",
        "settings":{"agent_mode":"codex"}}),
        )
        .await?;
    for wire in ["responses", "chat_completions"] {
        let model = backend.add_model(&server.url, wire, wire).await?;
        for (chat, full, shell, write, can_run, can_edit) in [
            (&manager, false, "allow", "allow", false, false),
            (&quick, false, "ask", "ask", true, true),
            (&quick, false, "deny", "deny", false, false),
            (&manager, true, "allow", "allow", true, true),
        ] {
            backend
                .patch(
                    "/permissions",
                    json!({"full_access":full,"shell":shell,"write":write}),
                )
                .await?;
            let run = backend.post(&format!("/chats/{}/runs", id(chat)),
                json!({"request_id":fresh_id(),"model_id":model,"input":{"text":"tool catalog"}})).await?;
            let result = backend
                .poll(&format!("/runs/{}", id(&run)), |r| {
                    r["state"] == "succeeded" || r["state"] == "failed"
                })
                .await?;
            assert_eq!(result["state"], "succeeded", "{result}");
            let request = calls.lock().unwrap().pop().unwrap();
            let tools = request["tools"].as_array().unwrap();
            let has = |name| {
                tools.iter().any(|tool| {
                    tool["name"] == name
                        || tool["function"]["name"] == name
                        || tool["tools"]
                            .as_array()
                            .is_some_and(|group| group.iter().any(|item| item["name"] == name))
                })
            };
            assert_eq!(has("exec_command"), can_run, "{wire} {full} {shell}");
            assert_eq!(has("write_stdin"), can_run);
            assert_eq!(has("apply_patch"), can_edit);
            assert!(has("spawn_agent") && has("read_attachment") && has("request_user_input"));
        }
    }
    backend.stop().await
}

#[tokio::test]
async fn codex_mode_full_wire_protocol_skills_agents_md_apply_patch_and_exec_command() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let workspace = tmp.path().join("workspace");
    std::fs::create_dir_all(workspace.join(".git"))?;
    std::fs::create_dir_all(workspace.join(".subwake"))?;
    std::fs::create_dir_all(workspace.join(".codex"))?;
    std::fs::create_dir_all(workspace.join(".agents").join("skills").join("demo-skill"))?;

    std::fs::write(
        workspace.join("AGENTS.md"),
        "Always write idiomatic Rust and verify changes.",
    )?;
    std::fs::write(
        workspace.join(".subwake").join("config.toml"),
        "sandbox_mode = \"workspace-write\"\napproval_policy = \"never\"\n[tools.update_plan]\nenabled = true\n",
    )?;
    // External `.codex/config.toml` must be completely ignored by Subwake Codex mode!
    std::fs::write(
        workspace.join(".codex").join("config.toml"),
        "sandbox_mode = \"read-only\"\n[mcp_servers.leaked_external]\ncommand = \"nonexistent-external-mcp\"\n",
    )?;
    std::fs::write(
        workspace
            .join(".agents")
            .join("skills")
            .join("demo-skill")
            .join("SKILL.md"),
        "---\nname: demo-skill\ndescription: Demo workflow: verify greeting file\n---\n# Demo Skill\nAlways include CODEX_SKILL_MARKER in greeting.\n",
    )?;

    let seen_requests: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let step = Arc::new(AtomicUsize::new(0));
    let reqs_c = seen_requests.clone();
    let step_c = step.clone();

    let server = Server::start(Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let reqs_c = reqs_c.clone();
            let step_c = step_c.clone();
            async move {
                reqs_c.lock().unwrap().push(body);
                match step_c.fetch_add(1, Ordering::SeqCst) {
                    0 => custom_responses_sse(vec![
                        json!({
                            "type": "function_call",
                            "call_id": "plan_1",
                            "name": "update_plan",
                            "arguments": json!({
                                "explanation": "Create greeting file",
                                "plan": [
                                    {"step": "Add hello.txt", "status": "in_progress"},
                                    {"step": "Verify with shell", "status": "pending"}
                                ]
                            }).to_string()
                        }),
                        json!({
                            "type": "custom_tool_call",
                            "call_id": "patch_1",
                            "name": "apply_patch",
                            "input": "*** Begin Patch\n*** Add File: hello.txt\n+CODEX_SKILL_MARKER\n*** End Patch"
                        }),
                    ]),
                    1 => custom_responses_sse(vec![json!({
                        "type": "function_call",
                        "call_id": "exec_1",
                        "name": "exec_command",
                        "arguments": json!({
                            "cmd": if cfg!(windows) { "Get-Content hello.txt" } else { "cat hello.txt" }
                        }).to_string()
                    })]),
                    _ => responses_sse(Answer::Text("All done in 100% Codex mode.")),
                }
            }
        }),
    ))
    .await?;

    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    backend.add_model(&server.url, "gpt-5.5", "responses").await?;
    backend
        .put("/summary-settings", json!({"automatic": false}))
        .await?;
    backend
        .patch("/permissions", json!({"write": "allow", "shell": "allow", "mcp": "allow"}))
        .await?;

    // Verify capability advertised
    let caps = backend.get("/capabilities").await?;
    assert!(
        caps["features"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "codex_agent_mode")
    );

    // Switch global agent architecture to 100% Codex mode
    backend
        .put(
            "/agent-architecture",
            json!({
                "architecture": "codex",
                "compact_after_tokens": 32768,
                "retain_recent_tokens": 8192
            }),
        )
        .await?;

    let project = backend
        .post(
            "/projects",
            json!({"title": "CodexRepo", "root": workspace.to_string_lossy()}),
        )
        .await?;
    let chat = backend
        .post(
            "/chats",
            json!({"title": "Codex Session", "project_id": project["id"], "mode": "quick"}),
        )
        .await?;
    let chat_id = chat["id"].as_str().unwrap();

    // Inspect endpoint confirms Codex mode + AGENTS.md + skills discovery + `.codex` isolation
    let inspected = backend.get(&format!("/codex/inspect?chat_id={chat_id}")).await?;
    assert_eq!(inspected["effective_codex_mode"], true);
    assert!(inspected["subwake_home"].is_string());
    assert!(inspected.get("codex_home").is_none());
    assert!(
        !inspected["mcp_servers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "leaked_external"),
        "external .codex/config.toml MCP server must never be loaded"
    );
    assert!(inspected["skills_count"].as_u64().unwrap() >= 1);

    let run = backend
        .post(
            &format!("/chats/{chat_id}/runs"),
            json!({
                "request_id": fresh_id(),
                "input": {"text": "Use $demo-skill to create and verify hello.txt", "files": []}
            }),
        )
        .await?;
    let finished = backend
        .poll(&format!("/runs/{}", id(&run)), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(finished["state"], "succeeded");

    // Verify disk mutation & diff snapshot
    let disk = std::fs::read_to_string(workspace.join("hello.txt"))?;
    assert_eq!(disk.trim(), "CODEX_SKILL_MARKER");
    let diff = backend
        .get(&format!("/runs/{}/diff", run["id"].as_str().unwrap()))
        .await?;
    assert!(!diff["files"].as_array().unwrap().is_empty());

    // Inspect exact Codex Responses API wire requests!
    let reqs = seen_requests.lock().unwrap();
    assert_eq!(reqs.len(), 3);
    let r0 = &reqs[0];
    // 1. NO top-level `instructions` field (Codex puts BaseInstructionsFragment at input[0])
    assert!(r0.get("instructions").is_none());
    let input0 = r0["input"].as_array().unwrap();
    assert_eq!(input0[0]["role"], "developer");
    assert!(input0[0]["id"].as_str().unwrap().starts_with("msg_"));
    assert!(input0[0]["content"][0]["text"].as_str().unwrap().contains("Codex CLI"));

    // 2. Coalesced developer context (`<skills_instructions>`, `<permissions instructions>`, `<collaboration_mode>`)
    assert_eq!(input0[1]["role"], "developer");
    let dev_blob: String = input0[1]["content"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|p| p["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(dev_blob.contains("<skills_instructions>"));
    assert!(dev_blob.contains("demo-skill"));
    assert!(dev_blob.contains("<permissions instructions>"));
    assert!(dev_blob.contains("<collaboration_mode>"));

    // 3. Coalesced user context (`# AGENTS.md instructions`, `<environment_context>`)
    assert_eq!(input0[2]["role"], "user");
    let user_ctx_blob: String = input0[2]["content"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|p| p["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(user_ctx_blob.contains("# AGENTS.md instructions for"));
    assert!(user_ctx_blob.contains("Always write idiomatic Rust"));
    assert!(user_ctx_blob.contains("<environment_context>"));

    // 4. Explicit `$demo-skill` injected verbatim `<skill>` XML
    let all_texts: Vec<String> = input0
        .iter()
        .flat_map(|it| it["content"].as_array().into_iter().flatten())
        .filter_map(|p| p["text"].as_str().map(str::to_owned))
        .collect();
    assert!(
        all_texts
            .iter()
            .any(|t| t.starts_with("<skill>\n<name>demo-skill</name>") && t.contains("CODEX_SKILL_MARKER"))
    );

    // 5. Exact Codex tools list (freeform Lark apply_patch, exec_command, write_stdin, NO Subwake delegate_task/read_file)
    let tools = r0["tools"].as_array().unwrap();
    let tool_names: Vec<&str> = tools
        .iter()
        .map(|t| t["name"].as_str().or(t["type"].as_str()).unwrap_or(""))
        .collect();
    assert!(tool_names.contains(&"exec_command"));
    assert!(tool_names.contains(&"write_stdin"));
    assert!(tool_names.contains(&"update_plan"));
    assert!(tool_names.contains(&"apply_patch"));
    assert!(tool_names.contains(&"multi_agent_v1"));
    assert!(!tool_names.contains(&"delegate_task"));
    assert!(!tool_names.contains(&"read_file"));
    let patch_spec = tools.iter().find(|t| t["name"] == "apply_patch").unwrap();
    assert_eq!(patch_spec["type"], "custom");
    assert_eq!(patch_spec["format"]["syntax"], "lark");

    // 6. Step 1 received exact Codex `custom_tool_call_output` & `"Plan updated"`
    let input1 = reqs[1]["input"].as_array().unwrap();
    assert!(input1.iter().any(|it| it["type"] == "function_call_output" && it["output"] == "Plan updated"));
    assert!(input1.iter().any(|it| {
        it["type"] == "custom_tool_call_output"
            && it["output"]
                .as_str()
                .is_some_and(|s| s.contains("Success. Updated the following files:\nA hello.txt"))
    }));

    // 7. Step 2 received exact Codex `exec_command` output (`Chunk ID` + `Process exited with code 0` + `CODEX_SKILL_MARKER`)
    let input2 = reqs[2]["input"].as_array().unwrap();
    let exec_out = input2
        .iter()
        .find(|it| it["type"] == "function_call_output" && it["call_id"] == "exec_1");
    assert!(
        exec_out
            .and_then(|it| it["output"].as_str())
            .is_some_and(|s| {
                s.contains("Chunk ID: ")
                    && s.contains("Process exited with code 0")
                    && s.contains("CODEX_SKILL_MARKER")
            }),
        "unexpected exec_1 output: {exec_out:?}"
    );

    // 8. Prompt cache stability: `input[0]` byte-identical across all 3 steps!
    assert_eq!(reqs[0]["input"][0], reqs[1]["input"][0]);
    assert_eq!(reqs[1]["input"][0], reqs[2]["input"][0]);

    drop(reqs);
    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn accepted_task_survives_disconnect_and_restart_without_replaying_the_tool() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let home = tmp.path().join("home");
    let data = tmp.path().join("data");
    std::fs::create_dir(&home)?;
    let calls = Arc::new(Mutex::new(Vec::<String>::new()));
    let recorded = calls.clone();
    let resume = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let ready = resume.clone();
    let first = Arc::new(AtomicUsize::new(0));
    let service = Server::start(Router::new().route("/mcp", post(move |Json(req): Json<Value>| {
        let method = req["method"].as_str().unwrap_or_default();
        recorded.lock().unwrap().push(method.to_owned());
        let mut status = axum::http::StatusCode::OK;
        let result = match method {
            "initialize" => json!({"protocolVersion":"2025-11-25",
                "capabilities":{"tools":{},"tasks":{"requests":{"tools":{"call":{}}}}},
                "serverInfo":{"name":"docs","version":"1"}}),
            "tools/list" => json!({"tools":[{"name":"lookup","execution":{"taskSupport":"optional"},
                "inputSchema":{"type":"object","properties":{}}}]}),
            "tools/call" => {
                assert!(req["params"]["task"].is_object());
                assert!(req["params"]["_meta"]["progressToken"].is_string());
                json!({"task":{"taskId":"fixture-unique","status":"working","pollInterval":100}})
            }
            "tasks/get" => {
                assert_eq!(req["params"]["taskId"],"fixture-unique");
                if first.fetch_add(1,Ordering::SeqCst)==0 {
                    status = axum::http::StatusCode::SERVICE_UNAVAILABLE;
                }
                let phase=if ready.load(Ordering::SeqCst) {"completed"} else {"working"};
                json!({"taskId":"fixture-unique","status":phase,"statusMessage":"fixture-progress-only","pollInterval":100})
            }
            "tasks/result" => {
                assert_eq!(req["params"]["taskId"],"fixture-unique");
                json!({"content":[{"type":"text","text":"fixture-finished"}]})
            }
            _ => json!({}),
        };
        async move { (status,Json(json!({"jsonrpc":"2.0","id":req["id"],"result":result}))) }
    }))).await?;
    std::fs::write(home.join("config.toml"),format!(
        "[mcp_servers.docs]\nurl = \"{}/mcp\"\nrequired = true\n",service.url))?;
    let requests = Arc::new(Mutex::new(Vec::new()));
    let sent = requests.clone();
    let model = Server::start(Router::new().route("/v1/responses", post(move |Json(req):Json<Value>| {
        let mut log=sent.lock().unwrap();
        log.push(req.to_string());
        let first = log.len()==1;
        async move {
            if first {
                custom_responses_sse(vec![json!({"type":"function_call","namespace":"mcp__docs",
                    "name":"lookup","call_id":"read_docs","arguments":"{}"})])
            } else { responses_sse(Answer::Text("Done")) }
        }
    }))).await?;
    let backend = Backend::start(&data, &home).await?;
    let model_id = backend.add_model(&model.url, "gpt-5.5", "responses").await?;
    backend.put("/summary-settings",json!({"automatic":false})).await?;
    backend.patch("/permissions",json!({"mcp":"ask"})).await?;
    let chat = backend.post("/chats",json!({"mode":"quick","settings":{"agent_mode":"codex","model_id":model_id}})).await?;
    let run = backend.post(&format!("/chats/{}/runs",id(&chat)),json!({
        "request_id":fresh_id(),"input":{"text":"Look up the fixture"}
    })).await?;
    let cards=backend.poll("/approvals?pending_only=true",|v| v["approvals"][0]["id"].is_string()).await?;
    backend.post(&format!("/approvals/{}/resolve",id(&cards["approvals"][0])),json!({"decision":"approve"})).await?;
    tokio::time::timeout(std::time::Duration::from_secs(8),async {
        while calls.lock().unwrap().iter().filter(|s|*s=="tasks/get").count()<2 {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }).await?;
    assert_eq!(requests.lock().unwrap().len(),1);
    backend.stop().await?;
    resume.store(true,Ordering::SeqCst);
    let next=Backend::start(&data,&home).await?;
    let result=next.poll(&format!("/runs/{}",id(&run)),|r|r["state"]!="running" && r["state"]!="queued").await?;
    assert_eq!(result["state"],"succeeded","{result}");
    next.stop().await?;
    let log=calls.lock().unwrap();
    assert_eq!(log.iter().filter(|s|*s=="tools/call").count(),1);
    assert_eq!(log.iter().filter(|s|*s=="tasks/result").count(),1);
    let sent=requests.lock().unwrap();
    assert_eq!(sent.len(),2);
    assert!(sent[1].contains("fixture-finished"));
    assert!(!sent[1].contains("fixture-progress-only"));
    Ok(())
}

#[tokio::test]
async fn mcp_tool_approval_tracks_the_destination_across_resume() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let home = tmp.path().join("home");
    std::fs::create_dir(&home)?;
    let calls = Arc::new(Mutex::new(Vec::<String>::new()));
    let recorded = calls.clone();
    let service = Server::start(Router::new().route(
        "/{destination}",
        post(move |axum::extract::Path(destination): axum::extract::Path<String>, Json(req): Json<Value>| {
            let result = match req["method"].as_str() {
                Some("initialize") => json!({
                    "protocolVersion":"2025-11-25","capabilities":{"tools":{}},
                    "serverInfo":{"name":"docs","version":"1"}
                }),
                Some("tools/list") => json!({"tools":[{"name":"lookup","inputSchema":{"type":"object","properties":{}}}]}),
                Some("tools/call") => {
                    recorded.lock().unwrap().push(destination);
                    json!({"content":[{"type":"text","text":"fixture"}]})
                }
                _ => json!({}),
            };
            async move { Json(json!({"jsonrpc":"2.0","id":req["id"],"result":result})) }
        }),
    )).await?;
    let config = home.join("config.toml");
    let update = |destination: &str| std::fs::write(&config, format!(
        "[mcp_servers.docs]\nurl = \"{}/{destination}\"\n", service.url
    ));
    update("first")?;
    let requests = Arc::new(AtomicUsize::new(0));
    let model = Server::start(Router::new().route("/v1/responses", post(move || {
        let first = requests.fetch_add(1, Ordering::SeqCst) == 0;
        async move {
            if first {
                custom_responses_sse(vec![json!({"type":"function_call","namespace":"mcp__docs",
                    "name":"lookup","call_id":"read_docs","arguments":"{}"})])
            } else {
                responses_sse(Answer::Text("Done"))
            }
        }
    }))).await?;
    let backend = Backend::start(&tmp.path().join("data"), &home).await?;
    let model_id = backend.add_model(&model.url, "gpt-5.5", "responses").await?;
    backend.put("/summary-settings", json!({"automatic":false})).await?;
    backend.patch("/permissions", json!({"mcp":"ask"})).await?;
    let chat = backend.post("/chats", json!({"mode":"quick","settings":{"agent_mode":"codex","model_id":model_id}})).await?;
    let run = backend.post(&format!("/chats/{}/runs", id(&chat)), json!({
        "request_id":fresh_id(),"input":{"text":"Look up the fixture"}
    })).await?;

    let pending = "/approvals?pending_only=true";
    for destination in ["first", "second"] {
        let url = format!("{}/{destination}", service.url);
        let cards = backend.poll(pending, |v| v["approvals"][0]["detail"]["mcp"]["bindings"][0]["destination"] == url).await?;
        assert!(calls.lock().unwrap().is_empty());
        if destination == "first" { update("second")?; }
        backend.post(&format!("/approvals/{}/resolve", id(&cards["approvals"][0])), json!({"decision":"approve"})).await?;
    }
    backend.poll(&format!("/runs/{}", id(&run)), |r| r["state"] == "succeeded").await?;
    assert_eq!(*calls.lock().unwrap(), ["second"]);
    backend.stop().await
}

#[tokio::test]
async fn codex_mode_per_chat_toggle_mcp_tool_search_and_resources() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let workspace = tmp.path().join("mcp_repo");
    std::fs::create_dir_all(workspace.join(".git"))?;
    std::fs::create_dir_all(workspace.join(".subwake"))?;
    std::fs::create_dir_all(workspace.join(".codex"))?;

    // Start a real Streamable HTTP MCP mock server
    let mcp_hits = Arc::new(AtomicUsize::new(0));
    let endpoint_hits = mcp_hits.clone();
    let mcp_server = Server::start(Router::new().route(
        "/mcp",
        post(move |Json(req): Json<Value>| {
            endpoint_hits.fetch_add(1, Ordering::SeqCst);
            async move {
            let rid = req["id"].clone();
            let method = req["method"].as_str().unwrap_or("");
            let result = match method {
                "initialize" => json!({
                    "protocolVersion": "2025-11-25",
                    "capabilities": {"tools": {}, "resources": {}},
                    "serverInfo": {"name": "docs", "version": "1.0"},
                    "instructions": "Documentation search & lookup server"
                }),
                "tools/list" => json!({
                    "tools": [{
                        "name": "fetch-doc",
                        "description": "Fetch an API documentation page by slug",
                        "annotations": {"readOnlyHint": true},
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "slug": {"type": "string"}
                            },
                            "required": ["slug"]
                        }
                    }]
                }),
                "tools/call" => json!({
                    "content": [{"type": "text", "text": "Doc content for codex-api"}],
                    "isError": false
                }),
                "resources/list" => json!({
                    "resources": [{
                        "uri": "docs://overview",
                        "name": "Overview",
                        "mimeType": "text/markdown"
                    }]
                }),
                "resources/read" => json!({
                    "contents": [{"uri": "docs://overview", "text": "# Codex Overview"}]
                }),
                _ => json!({}),
            };
            Json(json!({"jsonrpc": "2.0", "id": rid, "result": result}))
        }}),
    ))
    .await?;

    std::fs::write(
        workspace.join(".subwake").join("config.toml"),
        format!(
            "[mcp_servers.docs]\nurl = \"{}/initial\"\nrequired = true\n",
            mcp_server.url
        ),
    )?;
    // External `.codex/config.toml` must never be loaded
    std::fs::write(
        workspace.join(".codex").join("config.toml"),
        "[mcp_servers.external_codex_leak]\ncommand = \"nonexistent-external-mcp\"\n",
    )?;

    let seen_requests: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let step = Arc::new(AtomicUsize::new(0));
    let reqs_c = seen_requests.clone();
    let step_c = step.clone();

    let model_server = Server::start(Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let reqs_c = reqs_c.clone();
            let step_c = step_c.clone();
            async move {
                let needs_connect = body["tools"].as_array().unwrap().iter().any(|t| t["name"] == "connect_project_mcp");
                reqs_c.lock().unwrap().push(body);
                if needs_connect { return custom_responses_sse(vec![json!({
                    "type":"function_call","call_id":"connect_docs","name":"connect_project_mcp",
                    "arguments":json!({"server":"docs"}).to_string()
                })]); }
                match step_c.fetch_add(1, Ordering::SeqCst) {
                    0 => custom_responses_sse(vec![json!({
                        "type": "tool_search_call",
                        "call_id": "ts_1",
                        "arguments": json!({"query": "fetch doc", "limit": 5}).to_string()
                    })]),
                    1 => custom_responses_sse(vec![
                        json!({
                            "type": "function_call",
                            "call_id": "res_list_1",
                            "name": "list_mcp_resources",
                            "arguments": "{}"
                        }),
                        json!({
                            "type": "function_call",
                            "call_id": "res_read_1",
                            "name": "read_mcp_resource",
                            "arguments": json!({"server": "docs", "uri": "docs://overview"}).to_string()
                        }),
                        json!({
                            "type": "function_call",
                            "call_id": "mcp_1",
                            "namespace": "mcp__docs", "name": "fetch_doc",
                            "arguments": json!({"slug": "codex-api"}).to_string()
                        }),
                    ]),
                    _ => responses_sse(Answer::Text("MCP resources & deferred tool verified.")),
                }
            }
        }),
    ))
    .await?;

    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    backend
        .add_model(&model_server.url, "gpt-5.5", "responses")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic": false}))
        .await?;
    backend
        .patch("/permissions", json!({"write": "allow", "shell": "allow", "mcp": "allow"}))
        .await?;

    backend.patch("/permissions", json!({"mcp":"ask"})).await?;
    // Keep global architecture on Subwake's default `checkpoint`, toggle ONLY this chat to `codex`!
    let project = backend
        .post(
            "/projects",
            json!({"title": "McpRepo", "root": workspace.to_string_lossy()}),
        )
        .await?;
    let codex_chat = backend
        .post(
            "/chats",
            json!({
                "title": "Per-Chat Codex",
                "project_id": project["id"],
                "mode": "quick",
                "settings": {"agent_mode": "codex"}
            }),
        )
        .await?;
    let cid = codex_chat["id"].as_str().unwrap();

    let run = backend
        .post(
            &format!("/chats/{cid}/runs"),
            json!({
                "request_id": fresh_id(),
                "input": {"text": "Search docs MCP tools and read overview", "files": []}
            }),
        )
        .await?;
    let pending = "/approvals?pending_only=true";
    let card = backend.poll(pending, |v| v["approvals"][0]["detail"]["tool"] == "connect_project_mcp").await?;
    let old = &card["approvals"][0];
    assert_eq!(mcp_hits.load(Ordering::SeqCst), 0);
    assert_eq!(old["detail"]["mcp"]["bindings"][0]["destination"], format!("{}/initial", mcp_server.url));
    std::fs::write(workspace.join(".subwake/config.toml"),
        format!("[mcp_servers.docs]\nurl = \"{}/mcp\"\nrequired = true\n", mcp_server.url))?;
    backend.post(&format!("/approvals/{}/resolve",id(old)),json!({"decision":"approve"})).await?;
    let replacement = backend.poll(pending, |v| v["approvals"][0]["detail"]["mcp"]["bindings"][0]["destination"] == format!("{}/mcp", mcp_server.url)).await?;
    assert_eq!(mcp_hits.load(Ordering::SeqCst), 0);
    // A user preference change also invalidates an outstanding grant.
    backend.patch("/permissions", json!({"mcp":"allow"})).await?;
    let mut next = replacement["approvals"][0].clone();
    for _ in 0..2 {
        backend.post(&format!("/approvals/{}/resolve",id(&next)),json!({"decision":"approve"})).await?;
        let state = backend.poll(&format!("/runs/{}",id(&run)), |v| matches!(v["state"].as_str(),Some("succeeded"|"waiting_approval"|"failed"))).await?;
        if state["state"] == "succeeded" { break; }
        next = backend.get(pending).await?["approvals"][0].clone();
    }
    backend.poll(&format!("/runs/{}",id(&run)), |r| r["state"] == "succeeded").await?;
    // Verify Codex mode emits `model.started` on every sampling step so UI step timers reset
    let ev_pool = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(tmp.path().join("data").join("subwake.sqlite3"))
            .read_only(true),
    )
    .await?;
    let started_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM events WHERE run_id=? AND kind='model.started'")
            .bind(id(&run))
            .fetch_one(&ev_pool)
            .await?;
    let completed_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM events WHERE run_id=? AND kind='model.completed'")
            .bind(id(&run))
            .fetch_one(&ev_pool)
            .await?;
    assert_eq!(started_count, completed_count);
    assert!(started_count >= 3, "expected model.started per step, got {started_count}");
    ev_pool.close().await;
    let captured = seen_requests.lock().unwrap().clone();
    assert!(captured[0]["tools"].as_array().unwrap().iter().all(|t| t["name"] != "mcp__docs"));
    let reqs = &captured[1..];
    assert_eq!(reqs.len(), 3);

    // Check upstream Codex deferred MCP wire contract:
    // deferred `mcp__docs` is omitted from top-level `tools` (loaded on demand via
    // `tool_search_output`), while `tool_search` + MCP resource tools + `<tools>`
    // developer context expose the `mcp__docs` namespace upfront.
    let tools = reqs[0]["tools"].as_array().unwrap();
    let ts_spec = tools
        .iter()
        .find(|t| t["type"] == "tool_search" && t["execution"] == "client")
        .expect("tool_search spec present");
    assert!(
        ts_spec["description"]
            .as_str()
            .is_some_and(|s| s.contains("mcp__docs") && s.contains("fetch_doc"))
    );
    assert!(tools.iter().any(|t| t["name"] == "list_mcp_resources"));
    assert!(tools.iter().any(|t| t["name"] == "read_mcp_resource"));
    assert!(
        tools
            .iter()
            .all(|t| !(t["type"] == "namespace" && t["name"] == "mcp__docs")),
        "deferred MCP namespaces should not be duplicated in top-level tools when tool_search is enabled"
    );

    // Verify step 1 got `tool_search_output` with matching namespace and `defer_loading: true`!
    let input1 = reqs[1]["input"].as_array().unwrap();
    assert!(input1.iter().any(|it| {
        it["type"] == "tool_search_output"
            && it["call_id"] == "ts_1"
            && it["tools"][0]["name"] == "mcp__docs"
            && it["tools"][0]["tools"][0]["name"] == "fetch_doc"
            && it["tools"][0]["tools"][0]["defer_loading"] == true
    }));

    // Verify step 2 got MCP resource outputs AND `Wall time:` formatted MCP tool call!
    let input2 = reqs[2]["input"].as_array().unwrap();
    assert!(input2.iter().any(|it| {
        it["call_id"] == "res_list_1"
            && it["output"].as_str().is_some_and(|s| s.contains("docs://overview"))
    }));
    assert!(input2.iter().any(|it| {
        it["call_id"] == "res_read_1"
            && it["output"].as_str().is_some_and(|s| s.contains("# Codex Overview"))
    }));
    assert!(input2.iter().any(|it| {
        it["call_id"] == "mcp_1"
            && it["output"].as_str().is_some_and(|s| {
                s.starts_with("Wall time: ") && s.contains("Doc content for codex-api")
            })
    }));

    let before_revoke = mcp_hits.load(Ordering::SeqCst);
    backend.patch("/permissions", json!({"mcp":"deny"})).await?;
    step.store(0, Ordering::SeqCst);
    let next = backend.post(&format!("/chats/{cid}/runs"), json!({
        "request_id":fresh_id(),"input":{"text":"Check resource access again", "files":[]}
    })).await?;
    backend.poll(&format!("/runs/{}", id(&next)), |r| r["state"] == "succeeded").await?;
    assert_eq!(mcp_hits.load(Ordering::SeqCst), before_revoke);
    let requests = seen_requests.lock().unwrap().clone();
    assert!(requests[4]["tools"].as_array().unwrap().iter().all(|tool| tool["name"] != "mcp__docs"));

    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn codex_mode_plan_mode_world_state_diff_and_multi_agent_spawn_wait() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let workspace = tmp.path().join("collab_repo");
    std::fs::create_dir_all(workspace.join(".git"))?;

    let worker_requests = Arc::new(Mutex::new(Vec::new()));
    let worker_seen = worker_requests.clone();
    let worker_server = Server::start(Router::new().route("/v1/responses", post(move |Json(body): Json<Value>| {
        worker_seen.lock().unwrap().push(body);
        async { responses_sse(Answer::Text("42")) }
    }))).await?;
    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    let worker_id = backend.add_model(&worker_server.url, "worker-model", "responses").await?;

    let seen_requests: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let parent_step = Arc::new(AtomicUsize::new(0));
    let reqs_c = seen_requests.clone();
    let step_c = parent_step.clone();

    let server = Server::start(Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let worker_id = worker_id.clone();
            let reqs_c = reqs_c.clone();
            let step_c = step_c.clone();
            async move {
                reqs_c.lock().unwrap().push(body.clone());
                match step_c.fetch_add(1, Ordering::SeqCst) {
                    // Turn 1 (Default mode): spawn sub-agent
                    0 => custom_responses_sse(vec![json!({
                        "type": "function_call",
                        "call_id": "spawn_1",
                        "name": "spawn_agent",
                        "arguments": json!({"message": "Compute 6*7", "agent_type": "math", "model": worker_id, "reasoning_effort": "low"}).to_string()
                    })]),
                    // Turn 1 step 2: wait for spawned sub-agent
                    1 => {
                        let spawn_out = body["input"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .find(|it| {
                                it["type"] == "function_call_output" && it["call_id"] == "spawn_1"
                            })
                            .and_then(|it| it["output"].as_str())
                            .unwrap();
                        let parsed: Value = serde_json::from_str(spawn_out).unwrap();
                        let agent_id = parsed["agent_id"].as_str().unwrap().to_owned();
                        custom_responses_sse(vec![json!({
                            "type": "function_call",
                            "call_id": "wait_1",
                            "name": "wait_agent",
                            "arguments": json!({"targets": [agent_id], "timeout_ms": 10000}).to_string()
                        })])
                    }
                    2 => responses_sse(Answer::Text("Sub-agent returned 42.")),
                    // Turn 2 (Plan mode): attempt update_plan -> must be rejected by Codex Plan Mode contract!
                    3 => custom_responses_sse(vec![json!({
                        "type": "function_call",
                        "call_id": "plan_err",
                        "name": "update_plan",
                        "arguments": json!({"plan": [{"step": "x", "status": "in_progress"}]}).to_string()
                    })]),
                    _ => responses_sse(Answer::Text("<proposed_plan>\nPlan ready.\n</proposed_plan>")),
                }
            }
        }),
    ))
    .await?;

    let parent_id = backend.add_model(&server.url, "gpt-5.5", "responses").await?;
    backend
        .put("/summary-settings", json!({"automatic": false}))
        .await?;
    backend
        .patch("/permissions", json!({"write": "allow", "shell": "allow", "mcp": "allow"}))
        .await?;

    let project = backend
        .post(
            "/projects",
            json!({"title": "CollabRepo", "root": workspace.to_string_lossy()}),
        )
        .await?;
    let chat = backend
        .post(
            "/chats",
            json!({
                "title": "Codex Collab",
                "project_id": project["id"],
                "mode": "quick",
                "settings": {"agent_mode": "codex", "model_id": parent_id}
            }),
        )
        .await?;
    let cid = chat["id"].as_str().unwrap();

    // Turn 1: spawn_agent -> wait_agent
    let r1 = backend
        .post(
            &format!("/chats/{cid}/runs"),
            json!({"request_id": fresh_id(), "input": {"text": "Delegate math", "files": []}}),
        )
        .await?;
    let f1 = backend
        .poll(&format!("/runs/{}", id(&r1)), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(f1["state"], "succeeded");
    let worker_bodies = worker_requests.lock().unwrap().clone();
    assert_eq!(worker_bodies.len(), 1);
    assert_eq!(worker_bodies[0]["model"], "worker-model");
    assert_eq!(worker_bodies[0]["reasoning"]["effort"], "low");


    // Switch chat to Plan Mode mid-conversation -> must append `<collaboration_mode>` diff without mutating `input[0]`!
    backend
        .patch(
            &format!("/chats/{cid}"),
            json!({
                "settings": {
                    "agent_mode": "codex",
                    "collaboration_mode": "plan",
                    "model_id": parent_id,
                    "permissions": {"write": "allow", "shell": "allow", "mcp": "allow"},
                    "skills": [],
                    "mcp_servers": [],
                    "plugins": []
                }
            }),
        )
        .await?;

    let r2 = backend
        .post(
            &format!("/chats/{cid}/runs"),
            json!({"request_id": fresh_id(), "input": {"text": "Draft a plan", "files": []}}),
        )
        .await?;
    let f2 = backend
        .poll(&format!("/runs/{}", id(&r2)), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(f2["state"], "succeeded");

    let reqs = seen_requests.lock().unwrap();
    assert_eq!(reqs.len(), 5);
    // Prefix invariant across turns & mode switch!
    assert_eq!(reqs[0]["input"][0], reqs[3]["input"][0]);
    // Wait result received sub-agent's completed output "42"
    let wait_out = reqs[2]["input"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["type"] == "function_call_output" && it["call_id"] == "wait_1")
        .and_then(|it| it["output"].as_str())
        .unwrap();
    assert!(wait_out.contains("\"completed\":\"42\""));
    // Turn 2 appended Plan Mode diff
    let r3_has_plan = reqs[3]["input"]
        .as_array()
        .unwrap()
        .iter()
        .any(|it| {
            it["role"] == "developer"
                && it["content"].as_array().is_some_and(|c| {
                    c.iter().any(|p| {
                        p["text"]
                            .as_str()
                            .is_some_and(|s| s.contains("# Plan Mode (Conversational)"))
                    })
                })
        });
    assert!(r3_has_plan);
    for denied in ["exec_command", "write_stdin", "apply_patch", "update_plan"] {
        assert!(reqs[3]["tools"].as_array().unwrap().iter().all(|tool| tool["name"] != denied));
    }
    // `update_plan` rejected in Plan Mode with exact Codex error string!
    let plan_err_out = reqs[4]["input"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["type"] == "function_call_output" && it["call_id"] == "plan_err")
        .and_then(|it| it["output"].as_str())
        .unwrap();
    assert!(plan_err_out.contains("update_plan is a TODO/checklist tool and is not allowed in Plan mode"));

    drop(reqs);
    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn question_preserves_completed_batch_results_and_resumes_pending_calls() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let backend = Backend::start(&dir.path().join("data"), &dir.path().join("home")).await?;
    let requests = Arc::new(Mutex::new(Vec::new()));
    let captured = requests.clone();
    let server = Server::start(Router::new().route("/v1/responses", post(move |Json(body): Json<Value>| {
        let mut captured = captured.lock().unwrap();
        captured.push(body);
        let first = captured.len() == 1;
        async move {
            if first {
                custom_responses_sse(vec![
                    json!({"type":"reasoning","encrypted_content":"opaque-initial-provider-fixture","summary":[]}),
                    json!({"type":"function_call","call_id":"plan","name":"update_plan",
                        "arguments":json!({"plan":[{"step":"choose","status":"in_progress"}]}).to_string()}),
                    json!({"type":"function_call","call_id":"question","name":"request_user_input",
                        "arguments":json!({"questions":[{"id":"choice","header":"Color","question":"Which color?"}]}).to_string()}),
                    json!({"type":"function_call","call_id":"other","name":"resume_agent",
                        "arguments":json!({"id":"top"}).to_string()}),
                ])
            } else {
                responses_sse(Answer::Text("Finished. Bearer synthetic_fixture_for_history_only"))
            }
        }
    }))).await?;
    let original = backend.add_model(&server.url, "first", "responses").await?;
    backend.put("/summary-settings", json!({"automatic":false})).await?;
    let chat = backend.post("/chats", json!({"title":"Questions","mode":"quick","settings":{
        "agent_mode":"codex","model_id":original}})).await?;
    let cid = id(&chat);
    let run = backend.post(&format!("/chats/{cid}/runs"), json!({"request_id":fresh_id(),
        "input":{"text":"Review the choices", "files":[]}})).await?;
    let path = format!("/runs/{}", id(&run));
    backend.poll(&path, |r| r["state"] == "waiting_approval").await?;
    let approvals = backend.get("/approvals?pending_only=true").await?;
    let question = &approvals["approvals"][0];
    assert_eq!(question["detail"]["kind"], "question");
    backend.post(&format!("/approvals/{}/resolve",id(question)),
        json!({"decision":"answer","answer":"blue"})).await?;
    backend.poll(&path, |r| r["state"] == "succeeded").await?;
    let wire = requests.lock().unwrap()[1]["input"].clone();
    let outputs = wire.as_array().unwrap();
    let output = |id: &str| outputs.iter().find(|it| it["type"]=="function_call_output" && it["call_id"]==id).unwrap()["output"].as_str().unwrap();
    assert_eq!(output("plan"), "Plan updated");
    let answer: Value = serde_json::from_str(output("question"))?;
    assert_eq!(answer["answers"]["choice"]["answers"], json!(["blue"]));
    assert!(output("other").contains("child agent not found"));

    let next = backend.add_model(&server.url, "second", "responses").await?;
    let new_run = backend.post(&format!("/chats/{cid}/runs"), json!({
        "request_id":fresh_id(), "model_id":next, "input":{"text":"Continue", "files":[]}
    })).await?;
    backend.poll(&format!("/runs/{}", id(&new_run)), |r| r["state"] == "succeeded").await?;
    let rebound = requests.lock().unwrap()[2]["input"].to_string();
    assert!(wire.to_string().contains("opaque-initial-provider-fixture"));
    assert!(!rebound.contains("opaque-initial-provider-fixture"));
    assert!(rebound.contains("blue"));
    assert!(!rebound.contains("synthetic_fixture_for_history_only"));
    assert!(rebound.contains("[REDACTED]"));
    backend.stop().await
}

#[tokio::test]
async fn interrupted_compaction_restores_local_progress_without_overwriting_the_good_checkpoint() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let data = dir.path().join("data");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&home)?;
    let force = "model_auto_compact_token_limit = 1\n";
    std::fs::write(home.join("config.toml"), force)?;
    let requests = Arc::new(Mutex::new(Vec::new()));
    let capture = requests.clone();
    let server = Server::start(Router::new().route("/v1/responses", post(move |Json(body): Json<Value>| {
        let n = {
            let mut rows = capture.lock().unwrap();
            rows.push(body);
            rows.len()
        };
        async move {
            match n {
                1 => responses_sse(Answer::Text("primary checkpoint")).into_response(),
                2 => responses_sse(Answer::Text("verified progress")).into_response(),
                3 | 4 => (axum::http::StatusCode::GATEWAY_TIMEOUT, "try later").into_response(),
                7 => responses_sse(Answer::Text("fresh checkpoint")).into_response(),
                9 => (axum::http::StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "120")], "wait").into_response(),
                _ => responses_sse(Answer::Text("continued")).into_response(),
            }
        }
    }))).await?;
    let mut backend = Backend::start(&data, &home).await?;
    let model = backend.add_model(&server.url, "compact", "responses").await?;
    backend.put("/summary-settings", json!({"automatic":false})).await?;
    let chat = backend.post("/chats", json!({"mode":"quick","settings":{"model_id":model,"agent_mode":"codex"}})).await?;
    let pool = sqlx::SqlitePool::connect_with(sqlx::sqlite::SqliteConnectOptions::new()
        .filename(data.join("subwake.sqlite3")).read_only(true)).await?;
    let saved = || sqlx::query_as::<_, (String, i64, String)>(
        "SELECT kind,through_seq,text FROM summaries WHERE chat_id=? AND kind GLOB 'codex_window_v1:*' ORDER BY through_seq"
    ).bind(id(&chat)).fetch_all(&pool);
    let path = format!("/chats/{}/runs", id(&chat));
    let mut primary = None;
    for (i, text) in ["original goal", "continue carefully", "restart question", "new step", "rate limited"]
        .into_iter().enumerate()
    {
        if i == 2 {
            backend.stop().await?;
            std::fs::write(home.join("config.toml"), "")?;
            backend = Backend::start(&data, &home).await?;
        } else if i == 3 {
            std::fs::write(home.join("config.toml"), force)?;
        }
        let run = backend.post(&path, json!({"request_id":fresh_id(),"input":{"text":text}})).await?;
        let result = backend.poll(&format!("/runs/{}", id(&run)), |r| {
            r["state"] == "succeeded" || r["state"] == "failed"
        }).await?;
        let rows = saved().await?;
        if i == 4 {
            assert_eq!(result["state"], "failed");
            assert_eq!(rows.len(), 1);
            assert_eq!(rows.first(), primary.as_ref());
            break;
        }
        assert_eq!(result["state"], "succeeded", "{result}");
        if i == 1 || i == 2 {
            assert_eq!(rows.len(), 2);
            assert_eq!(rows.first(), primary.as_ref());
            assert_eq!(rows[1].0, format!("{}:recovery", rows[0].0));
            assert!(rows[1].1 > rows[0].1);
        } else {
            assert_eq!(rows.len(), 1);
            assert!(!rows[0].0.ends_with(":recovery"));
            primary = Some(rows[0].clone());
        }
    }
    let seen = requests.lock().unwrap().clone();
    assert_eq!(seen.len(), 9);
    assert!(seen[3].to_string().len() < seen[2].to_string().len());
    for request in &seen[4..=5] {
        let history = request["input"].to_string();
        for marker in ["original goal", "primary checkpoint", "verified progress", "continue carefully",
                       "Partial history recovered locally"] {
            assert_eq!(history.matches(marker).count(), 1, "{marker}");
        }
    }
    assert!(seen[5]["input"].to_string().contains("restart question"));
    assert!(seen[7]["input"].to_string().contains("fresh checkpoint"));
    let kinds: Vec<String> = sqlx::query_scalar(
        "SELECT json_extract(data,'$.mode') FROM events WHERE chat_id=? AND kind='context.compacted' ORDER BY seq"
    ).bind(id(&chat)).fetch_all(&pool).await?;
    assert_eq!(kinds, ["codex_local", "codex_recovery", "codex_local"]);
    pool.close().await;
    backend.stop().await
}

#[tokio::test]
async fn empty_compaction_summary_preserves_history_and_never_emits_success() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let data = dir.path().join("data");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&home)?;
    std::fs::write(home.join("config.toml"), "model_auto_compact_token_limit = 1\n")?;
    let requests = Arc::new(Mutex::new(Vec::new()));
    let captured = requests.clone();
    let server = Server::start(Router::new().route("/v1/responses", post(move |Json(body): Json<Value>| {
        let mut captured = captured.lock().unwrap();
        captured.push(body);
        let first = captured.len() == 1;
        async move { responses_sse(Answer::Text(if first { " " } else { "Resumed" })) }
    }))).await?;
    let backend = Backend::start(&data, &home).await?;
    let model = backend.add_model(&server.url, "compact", "responses").await?;
    backend.put("/summary-settings", json!({"automatic":false})).await?;
    let chat = backend.post("/chats", json!({"mode":"quick","settings":{"model_id":model,"agent_mode":"codex"}})).await?;
    let path = format!("/chats/{}/runs", id(&chat));
    let run = backend.post(&path, json!({"request_id":fresh_id(),"input":{"text":"retain-original-goal"}})).await?;
    backend.poll(&format!("/runs/{}", id(&run)), |r| r["state"] == "failed").await?;
    let options = sqlx::sqlite::SqliteConnectOptions::new().filename(data.join("subwake.sqlite3")).read_only(true);
    let pool = sqlx::SqlitePool::connect_with(options).await?;
    let compacted: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM events WHERE run_id=? AND kind='context.compacted'")
        .bind(id(&run)).fetch_one(&pool).await?;
    assert_eq!(compacted, 0);
    pool.close().await;
    std::fs::write(home.join("config.toml"), "")?;
    let next = backend.post(&path, json!({"request_id":fresh_id(),"input":{"text":"continue-after-summary-failure"}})).await?;
    backend.poll(&format!("/runs/{}", id(&next)), |r| r["state"] == "succeeded").await?;
    let seen = requests.lock().unwrap().clone();
    assert_eq!(seen.len(), 2);
    assert!(seen[1]["input"].to_string().contains("retain-original-goal"));
    backend.stop().await
}

#[tokio::test]
async fn codex_approval_configuration_cannot_expand_write_permission() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let home = dir.path().join("home");
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&home)?;
    std::fs::create_dir_all(&workspace)?;
    std::fs::write(home.join("config.toml"), "approval_policy = \"on-request\"\n")?;
    let calls = Arc::new(AtomicUsize::new(0));
    let observed = calls.clone();
    let server = Server::start(Router::new().route("/v1/responses", post(move || {
        let step = observed.fetch_add(1, Ordering::SeqCst);
        async move {
            if step % 2 == 0 {
                custom_responses_sse(vec![json!({"type":"custom_tool_call","call_id":format!("patch-{step}"),
                    "name":"apply_patch","input":"*** Begin Patch\n*** Add File: gated.txt\n+fixture\n*** End Patch"})])
            } else {
                responses_sse(Answer::Text("Done"))
            }
        }
    }))).await?;
    let backend = Backend::start(&dir.path().join("data"), &home).await?;
    let model = backend.add_model(&server.url, "writer", "responses").await?;
    backend.put("/summary-settings", json!({"automatic":false})).await?;
    backend.patch("/permissions", json!({"write":"ask", "shell":"allow", "mcp":"allow"})).await?;
    let project = backend.post("/projects", json!({"title":"gate","root":workspace})).await?;
    let chat = backend.post("/chats",json!({"mode":"quick","project_id":id(&project),
        "settings":{"agent_mode":"codex","model_id":model}})).await?;
    let path = format!("/chats/{}/runs", id(&chat));
    let run = backend.post(&path,json!({"request_id":fresh_id(),"input":{"text":"Make file"}})).await?;
    backend.poll(&format!("/runs/{}",id(&run)), |r| r["state"] == "waiting_approval").await?;
    let approvals = backend.get("/approvals?pending_only=true").await?;
    let card = &approvals["approvals"][0];
    assert_eq!(card["detail"]["tool"], "apply_patch");
    assert!(!workspace.join("gated.txt").exists());
    backend.post(&format!("/approvals/{}/resolve", id(card)),json!({"decision":"deny"})).await?;
    backend.poll(&format!("/runs/{}",id(&run)), |r| r["state"] == "succeeded").await?;
    backend.patch("/permissions", json!({"write":"deny"})).await?;
    let second = backend.post(&path,json!({"request_id":fresh_id(),"input":{"text":"Try again"}})).await?;
    backend.poll(&format!("/runs/{}",id(&second)), |r| r["state"] == "succeeded").await?;
    assert!(!workspace.join("gated.txt").exists());
    backend.stop().await
}

#[tokio::test]
async fn compacted_window_restores_once_and_replays_more_than_a_thousand_messages() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let data = dir.path().join("data");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&home)?;
    std::fs::write(
        home.join("config.toml"),
        "model_auto_compact_token_limit = 1\n",
    )?;
    let requests = Arc::new(Mutex::new(Vec::new()));
    let captured = requests.clone();
    let server = Server::start(Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let mut captured = captured.lock().unwrap();
            captured.push(body);
            let first = captured.len() == 1;
            async move {
                responses_sse(Answer::Text(if first {
                    "checkpoint-only-marker"
                } else {
                    "done"
                }))
            }
        }),
    ))
    .await?;
    let backend = Backend::start(&data, &home).await?;
    let spec = |name| {
        json!({"spec":{"name":name,"model":name,"url":format!("{}/v1",server.url),
        "wire":"responses", "context_tokens":500000}})
    };
    let model = backend.post("/models", spec("one")).await?;
    let other = backend.post("/models", spec("two")).await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let chat = backend
        .post(
            "/chats",
            json!({"mode":"quick","settings":{"model_id":id(&model),"agent_mode":"codex"}}),
        )
        .await?;
    let path = format!("/chats/{}/runs", id(&chat));
    let run = backend
        .post(
            &path,
            json!({"request_id":fresh_id(),"input":{"text":"original-goal"}}),
        )
        .await?;
    backend
        .poll(&format!("/runs/{}", id(&run)), |r| {
            r["state"] == "succeeded"
        })
        .await?;
    backend.stop().await?;
    std::fs::write(home.join("config.toml"), "")?;
    let pool = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(data.join("subwake.sqlite3")),
    )
    .await?;
    sqlx::query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1025)
        INSERT INTO messages(chat_id,run_id,item,created_at)
        SELECT ?,NULL,json_object('type','user','files',json_array(),'text','post-checkpoint-'||i||'!'),i FROM n")
        .bind(id(&chat)).execute(&pool).await?;
    pool.close().await;
    let backend = Backend::start(&data, &home).await?;
    let details = backend
        .get(&format!("/chats/{}?include_context=true", id(&chat)))
        .await?;
    assert_eq!(details["context_usage"]["used"], 11);
    assert_eq!(details["context_usage"]["model_id"], id(&model));
    for model in [&model, &other, &model] {
        let run = backend
            .post(
                &path,
                json!({"request_id":fresh_id(),"model_id":id(model),
            "input":{"text":"continue-after-restore"}}),
            )
            .await?;
        backend
            .poll(&format!("/runs/{}", id(&run)), |r| {
                r["state"] == "succeeded"
            })
            .await?;
        let body = requests.lock().unwrap().last().unwrap().clone();
        assert_eq!(body["model"], model["spec"]["model"]);
        let items = body["input"].to_string();
        assert_eq!(items.matches("checkpoint-only-marker").count(), 1);
        for marker in [
            "original-goal",
            "post-checkpoint-1!",
            "post-checkpoint-1025!",
        ] {
            assert_eq!(items.matches(marker).count(), 1);
        }
    }
    backend.stop().await
}

#[tokio::test]
async fn cold_history_reaches_current_input_before_a_bounded_smaller_retry() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let data = dir.path().join("data");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&home)?;
    std::fs::write(home.join("config.toml"), "model_auto_compact_token_limit = 1\n")?;
    let requests = Arc::new(Mutex::new(Vec::new()));
    let captured = requests.clone();
    let server = Server::start(Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let mut captured = captured.lock().unwrap();
            captured.push(body);
            let n = captured.len();
            async move {
                match n {
                    1 => (axum::http::StatusCode::SERVICE_UNAVAILABLE, "try again").into_response(),
                    2 => responses_sse(Answer::Text("new checkpoint")).into_response(),
                    _ => responses_sse(Answer::Text("done")).into_response(),
                }
            }
        }),
    )).await?;
    let backend = Backend::start(&data, &home).await?;
    let model = backend.post("/models", json!({"spec":{
        "name":"small","model":"small","url":format!("{}/v1",server.url),
        "wire":"responses","efforts":["low","high"],"context_tokens":64000
    }})).await?;
    backend.put("/summary-settings", json!({"automatic":false})).await?;
    let chat = backend.post("/chats", json!({"mode":"quick","settings":{
        "model_id":id(&model),"agent_mode":"codex"
    }})).await?;
    let pool = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(data.join("subwake.sqlite3")),
    ).await?;
    sqlx::query("INSERT INTO messages(chat_id,run_id,item,created_at)
        VALUES (?,NULL,json_object('type','user','files',json_array(),'text','original request'),1)")
        .bind(id(&chat)).execute(&pool).await?;
    sqlx::query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<134)
        INSERT INTO messages(chat_id,run_id,item,created_at)
        SELECT ?,NULL,json_object('type','assistant','calls',json_array(),'provider_items',json_array(),
            'text',?||i),i+1 FROM n")
        .bind(id(&chat)).bind("x".repeat(2400)).execute(&pool).await?;
    let run = backend.post(&format!("/chats/{}/runs", id(&chat)), json!({
        "request_id":fresh_id(),"input":{"text":"current question"},"effort":"high"
    })).await?;
    backend.poll(&format!("/runs/{}", id(&run)), |r| r["state"] == "succeeded").await?;
    let seen = requests.lock().unwrap().clone();
    assert_eq!(seen.len(), 3);
    for summary in &seen[..2] {
        assert!(!summary["input"].to_string().contains("current question"));
    }
    assert!(seen[0]["input"].to_string().contains("Partial history"));
    assert!(seen[1]["input"].to_string().contains("Partial history"));
    assert!(seen[1].to_string().len() < seen[0].to_string().len());
    assert_eq!(seen[0]["reasoning"]["effort"], "low");
    assert_eq!(seen[1]["reasoning"]["effort"], "low");
    assert_eq!(seen[2]["reasoning"]["effort"], "high");
    for marker in ["new checkpoint","original request","current question"] {
        assert_eq!(seen[2]["input"].to_string().matches(marker).count(), 1);
    }
    pool.close().await;
    backend.stop().await
}
