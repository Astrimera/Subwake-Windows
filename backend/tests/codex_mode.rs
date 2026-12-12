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

#[tokio::test]
async fn codex_subagent_routes_avoid_known_failures_and_switch_once_in_place() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let backend = Backend::start(&dir.path().join("data"), &dir.path().join("home")).await?;
    backend.put("/summary-settings", json!({"automatic":false})).await?;
    let rejected = Arc::new(AtomicUsize::new(0));
    let rejected_calls = rejected.clone();
    let repaired = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let provider_repaired = repaired.clone();
    let failing = Server::start(Router::new().route("/v1/responses", post(move |Json(body): Json<Value>| {
        let repaired = provider_repaired.load(Ordering::SeqCst);
        if !repaired { rejected_calls.fetch_add(1, Ordering::SeqCst); }
        async move {
            if !repaired {
                return axum::http::StatusCode::PAYMENT_REQUIRED.into_response();
            }
            if body["input"].to_string().contains("hit-quota") {
                return (axum::http::StatusCode::TOO_MANY_REQUESTS,
                    [("retry-after", "60")], "test quota").into_response();
            }
            if body["input"].to_string().contains("fail-after-tool") {
                if body["input"].as_array().unwrap().iter().any(|item| item["call_id"] == "fixture-plan" && item["type"] == "function_call_output") {
                    return axum::http::StatusCode::FORBIDDEN.into_response();
                }
                return custom_responses_sse(vec![json!({
                    "type":"function_call", "call_id":"fixture-plan", "name":"update_plan",
                    "arguments":json!({"plan":[{"step":"test","status":"completed"}]}).to_string()
                })]);
            }
            responses_sse(Answer::Text("primary recovered"))
        }
    }))).await?;
    let working = Server::start(Router::new().route("/v1/responses", post(|| async {
        responses_sse(Answer::Text("backup completed"))
    }))).await?;
    let primary = backend.add_model(&failing.url, "primary-worker", "responses").await?;
    let backup = backend.add_model(&working.url, "backup-worker", "responses").await?;
    let route = primary.clone();
    let coordinator = Server::start(Router::new().route("/v1/responses", post(move |Json(body): Json<Value>| {
        let route = route.clone();
        async move {
            let input = body["input"].as_array().unwrap();
            if input.iter().any(|item| item["type"] == "function_call_output") {
                return responses_sse(Answer::Text("dispatch checked"));
            }
            let last = input.iter().rev().find(|item| item["role"] == "user").unwrap();
            let last = last.to_string();
            let exact = last.contains("locked-route");
            let message = if last.contains("after-tool") { "fail-after-tool" }
                else if last.contains("quota-route") { "hit-quota" }
                else { "fixture task" };
            custom_responses_sse(vec![json!({
                "type":"function_call", "call_id":fresh_id(), "name":"spawn_agent",
                "arguments":json!({"message":message,"model":route,"reasoning_effort":"low",
                    "model_constraint": if exact { "exact_route" } else { "preferred" }}).to_string()
            })])
        }
    }))).await?;
    let parent = backend.post("/models", json!({"spec":{
        "name":"coordinator","model":"coordinator","url":format!("{}/v1",coordinator.url),
        "wire":"responses","input_price":10,"output_price":10
    }})).await?;

    for (index, prompt) in ["first-route", "second-route", "locked-route", "recovered-route",
        "after-tool", "after-403", "quota-route", "after-quota"].into_iter().enumerate() {
        if matches!(index, 3 | 6) {
            repaired.store(true, Ordering::SeqCst);
            assert_eq!(backend.post(&format!("/models/{primary}/probe"), json!({})).await?["ok"], true);
        }
        let chat = backend.post("/chats", json!({"mode":"quick","settings":{
            "agent_mode":"codex","model_id":id(&parent),"model_intensity":"balanced"
        }})).await?;
        let chat_id = id(&chat);
        let run = backend.post(&format!("/chats/{chat_id}/runs"), json!({
            "request_id":fresh_id(),"input":{"text":prompt}
        })).await?;
        backend.poll(&format!("/runs/{}",id(&run)), |run| run["state"] == "succeeded").await?;
        let messages = backend.get(&format!("/chats/{chat_id}/messages")).await?;
        let output = messages["messages"].as_array().unwrap().iter()
            .map(|message| &message["item"])
            .find(|item| item["type"] == "tool" && item["name"] == "spawn_agent")
            .map(|item| &item["output"]).unwrap();
        if index == 2 {
            assert_eq!(output["ok"], false);
            assert!(output["output"].as_str().unwrap().contains("HTTP 402"));
        } else {
            let dispatch: Value = serde_json::from_str(output["output"].as_str().unwrap())?;
            let initial = if matches!(index, 1 | 5 | 7) { &backup } else { &primary };
            let final_model = if matches!(index, 0 | 1 | 5 | 6 | 7) { &backup } else { &primary };
            assert_eq!(dispatch["model_id"].as_str(), Some(initial.as_str()));
            let child = dispatch["agent_id"].as_str().unwrap();
            let runs = backend.poll(&format!("/chats/{child}/runs"), |response| {
                response["runs"][0]["state"] == if index == 4 { "failed" } else { "succeeded" }
            }).await?;
            assert_eq!(runs["runs"].as_array().unwrap().len(), 1);
            assert_eq!(runs["runs"][0]["model_id"].as_str(), Some(final_model.as_str()));
            if index == 4 {
                assert!(runs["runs"][0]["error"].as_str().unwrap().contains("HTTP 403"));
                assert_eq!(runs["runs"][0]["steps"], 1);
            }
        }
        assert_eq!(rejected.load(Ordering::SeqCst), 1, "{prompt}");
    }
    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn codex_all_intensities_report_recent_route_failures_and_recovery() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
    let captured = seen.clone();
    let server = Server::start(Router::new().route("/v1/responses", post(move |Json(body): Json<Value>| {
        captured.lock().unwrap().push(body);
        async { responses_sse(Answer::Text("ok")) }
    }))).await?;
    let fail = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let route_flag = fail.clone();
    let route = Server::start(Router::new().route("/v1/responses", post(move |Json(_): Json<Value>| {
        let failing = route_flag.load(Ordering::SeqCst);
        async move {
            if failing { axum::http::StatusCode::PAYMENT_REQUIRED.into_response() }
            else { responses_sse(Answer::Text("recovered")) }
        }
    }))).await?;
    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    backend.put("/summary-settings", json!({"automatic":false})).await?;
    let main = backend.add_model(&server.url, "ordinary", "responses").await?;
    let bad = backend.add_model(&route.url, "billing-failure", "responses").await?;
    let shared = backend.post("/chats", json!({"mode":"quick", "settings":{
        "agent_mode":"codex", "model_id":main, "model_intensity":"balanced"}})).await?;
    let shared_id = id(&shared);
    let run = backend.post(&format!("/chats/{shared_id}/runs"), json!({
        "request_id":fresh_id(), "input":{"text":"before failure"}})).await?;
    backend.poll(&format!("/runs/{}",id(&run)), |r| r["state"] == "succeeded").await?;
    let prior = seen.lock().unwrap().last().unwrap().clone();
    let bad_chat = backend.post("/chats", json!({"mode":"quick", "settings":{
        "agent_mode":"codex", "model_id":bad}})).await?;
    let bad_id = id(&bad_chat);
    let run = backend.post(&format!("/chats/{bad_id}/runs"), json!({
        "request_id":fresh_id(), "input":{"text":"probe"}})).await?;
    let failed = backend.poll(&format!("/runs/{}",id(&run)), |r| r["state"] == "failed").await?;
    assert!(failed["error"].as_str().unwrap_or("").contains("402"));
    let run = backend.post(&format!("/chats/{shared_id}/runs"), json!({
        "request_id":fresh_id(), "input":{"text":"after failure"}})).await?;
    backend.poll(&format!("/runs/{}",id(&run)), |r| r["state"] == "succeeded").await?;
    let after = seen.lock().unwrap().last().unwrap().clone();
    assert_eq!(prior["input"][0], after["input"][0]);
    assert_eq!(prior["input"][1], after["input"][1]);
    assert!(after["input"].to_string().contains("Recent route failures"));

    let tiers = ["ultra_low", "low", "value", "balanced", "strong", "flagship", "max"];
    for (index, tier) in tiers.iter().enumerate() {
        let chat = backend.post("/chats", json!({"mode":"quick", "settings":{
            "agent_mode":"codex", "model_id":main, "model_intensity":tier}})).await?;
        let run = backend.post(&format!("/chats/{}/runs",id(&chat)), json!({
            "request_id":fresh_id(), "input":{"text":"probe"}})).await?;
        backend.poll(&format!("/runs/{}",id(&run)), |r| r["state"] == "succeeded").await?;
        let context = seen.lock().unwrap().last().unwrap()["input"].to_string();
        assert!(context.contains(&format!("Model intensity: {tier} ({}/7)", index+1)), "{tier}: {context}");
        assert!(context.contains("Recent route failures") && context.contains(&bad) && context.contains("HTTP 402"), "{tier}");
        assert!(context.contains("honor an explicit user request"));
        if *tier != "balanced" { assert!(!context.contains("For this tier use a lightweight model")); }
    }
    fail.store(false, Ordering::SeqCst);
    let run = backend.post(&format!("/chats/{bad_id}/runs"), json!({
        "request_id":fresh_id(), "input":{"text":"retry after repair"}})).await?;
    backend.poll(&format!("/runs/{}",id(&run)), |r| r["state"] == "succeeded").await?;
    let chat = backend.post("/chats", json!({"mode":"quick", "settings":{
        "agent_mode":"codex", "model_id":main, "model_intensity":"balanced"}})).await?;
    let run = backend.post(&format!("/chats/{}/runs",id(&chat)), json!({
        "request_id":fresh_id(), "input":{"text":"probe again"}})).await?;
    backend.poll(&format!("/runs/{}",id(&run)), |r| r["state"] == "succeeded").await?;
    let context = seen.lock().unwrap().last().unwrap()["input"].to_string();
    assert!(!context.contains("Recent route failures"), "successful retry clears the warning");
    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn codex_chat_completions_replays_reasoning_with_tool_results() -> Result<()> {
    use base64::Engine;
    use sqlx::{Connection, sqlite::{SqliteConnectOptions, SqliteConnection}};

    // This valid PNG Base64 includes a synthetic substring that resembles an API key.
    const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAFnZwQWcAAKIAQQQQQQQQQQQQQQQQQQQQ////JmO9mAAAAAxJREFUeJxjYGBgAAAABAAB9hc4VQAAAABJRU5ErkJggg==";
    let dir = tempfile::tempdir()?;
    let workspace = dir.path().join("project");
    std::fs::create_dir(&workspace)?;
    std::fs::write(workspace.join("fixture.png"), base64::engine::general_purpose::STANDARD.decode(PNG)?)?;
    let image_url = format!("data:image/png;base64,{PNG}");
    let data = dir.path().join("data");
    let home = dir.path().join("home");
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = requests.clone();
    let router = Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let step = observed.fetch_add(1, Ordering::SeqCst);
            let image_url = image_url.clone();
            async move {
                let messages = body["messages"].as_array().unwrap();
                let has_tool_exchange = messages.windows(2).any(|pair| {
                    pair[0]["role"] == "assistant"
                        && pair[0]["reasoning_content"] == "tool reasoning"
                        && pair[0]["tool_calls"][0]["id"] == "call_image"
                        && pair[1]["role"] == "tool"
                        && pair[1]["tool_call_id"] == "call_image"
                        && pair[1]["content"][0]["type"] == "image_url"
                        && pair[1]["content"][0]["image_url"]["url"] == image_url
                });
                let has_previous_answer = messages.iter().any(|message| {
                    message["role"] == "assistant"
                        && message["content"] == "Plan saved."
                        && message["reasoning_content"] == "final reasoning"
                });
                let replaced_broken_image = messages.iter().any(|message| {
                    message["role"] == "tool"
                        && message["tool_call_id"] == "call_image"
                        && message["content"][1]["type"] == "text"
                        && message["content"][1]["text"].as_str().is_some_and(|text| {
                            text.contains("stored image is invalid")
                        })
                });
                let thin_reply = messages.iter().find(|message| {
                    message["role"] == "assistant" && message["tool_calls"][0]["id"] == "call_no_thought"
                });
                let thin_tool_finished = messages.iter().any(|message| {
                    message["role"] == "tool" && message["tool_call_id"] == "call_no_thought"
                });
                let (delta, finish_reason) = match step {
                    0 if body["reasoning_effort"] == "high" => (
                        json!({
                            "reasoning_content": "tool reasoning",
                            "tool_calls": [{
                                "index": 0,
                                "id": "call_image",
                                "type": "function",
                                "function": {
                                    "name": "view_image",
                                    "arguments": json!({"path": "fixture.png"}).to_string()
                                }
                            }]
                        }),
                        "tool_calls",
                    ),
                    1 if has_tool_exchange => (
                        json!({"content": "Plan saved.", "reasoning_content": "final reasoning"}),
                        "stop",
                    ),
                    2 if has_tool_exchange && has_previous_answer && replaced_broken_image => (
                        json!({"content":"Continuing without a reasoning block.","tool_calls":[{
                            "index":0,"id":"call_no_thought","type":"function",
                            "function":{"name":"update_plan","arguments":json!({
                                "plan":[{"step":"Verify a reasoning-less reply","status":"completed"}]
                            }).to_string()}
                        }]}),
                        "tool_calls",
                    ),
                    3 if thin_tool_finished && thin_reply.is_some_and(|m| m["reasoning_content"] == "")
                        && body["reasoning_effort"] == "high" =>
                    {
                        return (
                            axum::http::StatusCode::BAD_REQUEST,
                            Json(json!({"error":{
                                "message":"The reasoning_content in the thinking mode must be passed back to the API."
                            }})),
                        ).into_response();
                    }
                    4 if thin_tool_finished && thin_reply.is_some_and(|m| m.get("reasoning_content").is_none())
                        && body["reasoning_effort"] == "none" && body["thinking"]["type"] == "disabled" =>
                    {
                        (json!({"content":"The interrupted request recovered."}), "stop")
                    }
                    5 if body["reasoning_effort"] == "high" && body["thinking"]["type"] != "disabled" => {
                        (json!({"content":"Thinking is enabled on the next request."}), "stop")
                    }
                    _ => return (
                        axum::http::StatusCode::BAD_REQUEST,
                        "Missing reasoning_content or valid tool image in assistant history",
                    ).into_response(),
                };
                support::stream(
                    vec![json!({"choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}]})],
                    true,
                )
            }
        }),
    );
    let server = Server::start(router).await?;
    let backend = Backend::start(&data, &home).await?;
    backend.put("/summary-settings", json!({"automatic": false})).await?;
    let model = backend.post("/models", json!({"spec": {
        "name": "DeepSeek Flash", "model": "deepseek-flash",
        "url": format!("{}/v1", server.url), "wire": "chat_completions", "efforts": ["high"],
        "image_input": true
    }})).await?;
    let chat = backend.project_chat(&workspace, json!({
        "agent_mode": "codex", "model_id": id(&model), "effort": "high"
    })).await?;
    let runs = format!("/chats/{chat}/runs");
    let mut backend = backend;
    for (index, prompt) in ["Update the plan.", "Continue after restart.", "Continue with thinking."]
        .into_iter().enumerate()
    {
        if index == 1 {
            backend.stop().await?;
            // Simulate an additional image damaged by an older backend in the
            // same saved tool result. The original image must still be replayed.
            let mut db = SqliteConnection::connect_with(
                &SqliteConnectOptions::new().filename(data.join("subwake.sqlite3")),
            ).await?;
            let (message_seq, item): (i64, String) = sqlx::query_as(
                "SELECT seq, item FROM messages
                 WHERE json_extract(item, '$.type') = 'tool'
                   AND json_extract(item, '$.name') = 'view_image'",
            ).fetch_one(&mut db).await?;
            let mut item: Value = serde_json::from_str(&item)?;
            item["output"]["__codex_wire_item"]["output"].as_array_mut().unwrap().push(json!({
                "type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgo[REDACTED]="
            }));
            sqlx::query("UPDATE messages SET item=? WHERE seq=?")
                .bind(item.to_string()).bind(message_seq).execute(&mut db).await?;
            db.close().await?;
            backend = Backend::start(&data, &home).await?;
        }
        let run = backend.post(&runs, json!({
            "request_id": fresh_id(), "input": {"text": prompt}
        })).await?;
        let run = backend.poll(&format!("/runs/{}", id(&run)), |run| {
            matches!(run["state"].as_str(), Some("succeeded" | "failed"))
        }).await?;
        assert_eq!(run["state"], "succeeded", "{run}");
    }
    assert_eq!(requests.load(Ordering::SeqCst), 6);
    backend.stop().await?;
    Ok(())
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
    assert!(input2.iter().any(|it| {
        it["type"] == "function_call_output"
            && it["call_id"] == "exec_1"
            && it["output"].as_str().is_some_and(|s| {
                s.contains("Chunk ID: ")
                    && s.contains("Process exited with code 0")
                    && s.contains("CODEX_SKILL_MARKER")
            })
    }));

    // 8. Prompt cache stability: `input[0]` byte-identical across all 3 steps!
    assert_eq!(reqs[0]["input"][0], reqs[1]["input"][0]);
    assert_eq!(reqs[1]["input"][0], reqs[2]["input"][0]);

    drop(reqs);
    backend.stop().await?;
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

    // Check MCP namespace + resource tools + tool_search spec
    let tools = reqs[0]["tools"].as_array().unwrap();
    assert!(tools.iter().any(|t| t["type"] == "tool_search" && t["execution"] == "client"));
    assert!(tools.iter().any(|t| t["name"] == "list_mcp_resources"));
    assert!(tools.iter().any(|t| t["name"] == "read_mcp_resource"));
    let ns_spec = tools
        .iter()
        .find(|t| t["type"] == "namespace" && t["name"] == "mcp__docs")
        .unwrap();
    assert_eq!(ns_spec["tools"][0]["name"], "fetch_doc");
    assert_eq!(ns_spec["tools"][0]["defer_loading"], true);

    // Verify step 1 got `tool_search_output` with matching namespace!
    let input1 = reqs[1]["input"].as_array().unwrap();
    assert!(input1.iter().any(|it| {
        it["type"] == "tool_search_output"
            && it["call_id"] == "ts_1"
            && it["tools"][0]["name"] == "mcp__docs"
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
    let premium_id = backend.add_model(&worker_server.url, "gpt-6.2-astra", "responses").await?;

    let seen_requests: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let parent_step = Arc::new(AtomicUsize::new(0));
    let reqs_c = seen_requests.clone();
    let step_c = parent_step.clone();

    let server = Server::start(Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let worker_id = worker_id.clone();
            let premium_id = premium_id.clone();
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
                    }), json!({
                        "type": "function_call", "call_id": "spawn_2", "name": "spawn_agent",
                        "arguments": json!({"message": "Check a bounded task", "agent_type": "check", "model": worker_id, "reasoning_effort": "low"}).to_string()
                    }), json!({
                        "type": "function_call", "call_id": "spawn_3", "name": "spawn_agent",
                        "arguments": json!({"message": "Explicit premium review", "agent_type": "review", "model": premium_id, "reasoning_effort": "high"}).to_string()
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
            json!({"request_id": fresh_id(), "input": {"text": "Delegate math and a bounded check; explicitly use Astra for a separate review", "files": []}}),
        )
        .await?;
    let f1 = backend
        .poll(&format!("/runs/{}", id(&r1)), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(f1["state"], "succeeded");
    for _ in 0..100 {
        if worker_requests.lock().unwrap().len() == 3 { break; }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let worker_bodies = worker_requests.lock().unwrap().clone();
    assert_eq!(worker_bodies.len(), 3);
    assert_eq!(worker_bodies.iter().filter(|body| body["model"] == "worker-model" && body["reasoning"]["effort"] == "low").count(), 2);
    assert_eq!(worker_bodies.iter().filter(|body| body["model"] == "gpt-6.2-astra" && body["reasoning"]["effort"] == "high").count(), 1);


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

    backend.put("/intensity-settings", json!({"default_model_intensity": "strong"})).await?;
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
    let first_context = reqs[0]["input"].to_string();
    assert!(first_context.contains("Model intensity: balanced (4/7)"));
    assert!(first_context.contains("independently match the subtask"));
    assert!(first_context.contains("worker-model"));
    assert_eq!(reqs[0]["input"][0], reqs[1]["input"][0]);
    assert_eq!(reqs[0]["input"][1], reqs[1]["input"][1]);
    assert!(reqs[3]["input"].to_string().contains("Model intensity: strong (5/7)"));
    // Prefix invariant across turns & mode switch!
    assert_eq!(reqs[0]["input"][0], reqs[3]["input"][0]);
    assert_eq!(reqs[0]["input"][1], reqs[3]["input"][1]);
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
