mod support;

use anyhow::Result;
use axum::{Json, Router, http::header, response::IntoResponse, routing::post};
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use support::{Answer, Backend, Server, array, call, chat_sse, id, responses_sse};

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
            "usage": {"input_tokens": 300, "output_tokens": 60, "total_tokens": 360}
        }
    });
    body.push_str(&format!("data: {completed}\n\n"));
    ([(header::CONTENT_TYPE, "text/event-stream")], body).into_response()
}

#[tokio::test]
async fn coordinator_stays_coordinator_in_codex_mode_reads_visible_replies_and_reuses_same_project_chat() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let workspace = tmp.path().join("project_repo");
    std::fs::create_dir_all(workspace.join(".git"))?;

    let top_requests: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let codex_requests: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let top_step = Arc::new(AtomicUsize::new(0));
    let codex_step = Arc::new(AtomicUsize::new(0));
    let project_id_slot: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
    let codex_model_slot: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
    let captured_chat_id: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
    let captured_task_id: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));

    // Coordinator model (Chat Completions wire so we can distinguish top vs Codex project chat cleanly)
    let top_reqs_c = top_requests.clone();
    let top_step_c = top_step.clone();
    let pid_c = project_id_slot.clone();
    let cmid_c = codex_model_slot.clone();
    let cid_c = captured_chat_id.clone();
    let tid_c = captured_task_id.clone();
    let coordinator_server = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let top_reqs_c = top_reqs_c.clone();
            let top_step_c = top_step_c.clone();
            let pid_c = pid_c.clone();
            let cmid_c = cmid_c.clone();
            let cid_c = cid_c.clone();
            let tid_c = tid_c.clone();
            async move {
                top_reqs_c.lock().unwrap().push(body.clone());
                let tools = array(&body["tools"]);
                let has = |name: &str| tools.iter().any(|t| t["function"]["name"] == name);
                // Top stays Coordinator even under global Codex architecture!
                assert!(has("follow_up_chat"), "Coordinator must have follow_up_chat");
                assert!(has("read_chat"), "Coordinator must have read_chat");
                assert!(has("start_manager"), "Coordinator must keep start_manager");
                assert!(has("subwake_app"), "Coordinator must keep subwake_app");

                let messages = array(&body["messages"]);
                let last = messages.last().unwrap();
                let answer = match top_step_c.fetch_add(1, Ordering::SeqCst) {
                    // 0: User asks Coordinator to handle work in the project -> use follow_up_chat
                    0 => {
                        let pid = pid_c.lock().unwrap().clone();
                        let cmid = cmid_c.lock().unwrap().clone();
                        call(
                            "fc_1",
                            "follow_up_chat",
                            json!({
                                "project_id": pid,
                                "model_id": cmid,
                                "text": "把报告里的安全问题全部修掉并回报进展。"
                            }),
                        )
                    }
                    // 1: After follow_up_chat returns, end turn and wait for automatic wakeup
                    1 => {
                        let out: Value = serde_json::from_str(last["content"].as_str().unwrap()).unwrap();
                        assert_eq!(out["ok"], true, "{out}");
                        assert_eq!(out["reused_chat"], false);
                        *cid_c.lock().unwrap() = out["chat_id"].as_str().unwrap().to_owned();
                        *tid_c.lock().unwrap() = out["task_id"].as_str().unwrap().to_owned();
                        Answer::Text("已交由项目常驻助手处理，有进展我立刻跟进。")
                    }
                    // 2: Woken automatically by visible replies report! Verify ALL visible progress boxes arrived
                    // without raw tool output, then call read_chat to verify human-visible view.
                    2 => {
                        let report = last["content"].as_str().unwrap();
                        assert!(report.contains("PROGRESS_BOX_1"), "missing progress box 1: {report}");
                        assert!(report.contains("PROGRESS_BOX_2"), "missing progress box 2: {report}");
                        assert!(report.contains("FINAL_BOX_3"), "missing final box 3: {report}");
                        assert!(!report.contains("SECRET_RAW_TOOL_PAYLOAD"), "raw tool output leaked into report!");
                        let cid = cid_c.lock().unwrap().clone();
                        call("rc_1", "read_chat", json!({"chat_id": cid}))
                    }
                    // 3: Inspect read_chat output (only human-visible messages, zero empty assistant / tool rows),
                    // then follow up in the EXACT SAME chat using follow_up_chat!
                    3 => {
                        let out: Value = serde_json::from_str(last["content"].as_str().unwrap()).unwrap();
                        assert_eq!(out["ok"], true, "{out}");
                        let msgs = array(&out["messages"]);
                        assert!(
                            msgs.iter().all(|m| {
                                let role = m["item"]["role"].as_str().unwrap_or("");
                                let txt = m["item"]["text"].as_str().unwrap_or("").trim();
                                matches!(role, "user" | "assistant") && !txt.is_empty()
                            }),
                            "read_chat must return ONLY non-empty human-visible user/assistant replies: {out}"
                        );
                        let joined = out.to_string();
                        assert!(joined.contains("PROGRESS_BOX_1"));
                        assert!(joined.contains("PROGRESS_BOX_2"));
                        assert!(joined.contains("FINAL_BOX_3"));
                        assert!(!joined.contains("SECRET_RAW_TOOL_PAYLOAD"));

                        let cid = cid_c.lock().unwrap().clone();
                        call(
                            "fc_2",
                            "follow_up_chat",
                            json!({
                                "chat_id": cid,
                                "text": "很好，再补一份简短的发布说明。"
                            }),
                        )
                    }
                    // 4: Verify second follow_up_chat reused the EXACT SAME chat and task!
                    4 => {
                        let out: Value = serde_json::from_str(last["content"].as_str().unwrap()).unwrap();
                        assert_eq!(out["ok"], true, "{out}");
                        assert_eq!(out["reused_chat"], true);
                        assert_eq!(out["chat_id"].as_str().unwrap(), cid_c.lock().unwrap().as_str());
                        assert_eq!(out["task_id"].as_str().unwrap(), tid_c.lock().unwrap().as_str());
                        Answer::Text("已继续在同一对话里要求补充发布说明。")
                    }
                    // 5: Woken after second turn completes -> summarize for the user!
                    _ => {
                        let report = last["content"].as_str().unwrap();
                        assert!(report.contains("RELEASE_NOTE_DONE"), "missing second turn reply: {report}");
                        Answer::Text("全部修复及发布说明均已在同一项目对话中跟进完成。")
                    }
                };
                chat_sse(answer)
            }
        }),
    ))
    .await?;

    // Project assistant model (Responses API -> executes in 100% Codex mode!)
    let codex_reqs_c = codex_requests.clone();
    let codex_step_c = codex_step.clone();
    let codex_server = Server::start(Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let codex_reqs_c = codex_reqs_c.clone();
            let codex_step_c = codex_step_c.clone();
            async move {
                codex_reqs_c.lock().unwrap().push(body.clone());
                let tools = array(&body["tools"]);
                let is_subagent = !tools.iter().any(|t| t["name"] == "multi_agent_v1");
                if is_subagent {
                    // Sub-agent spawned by the Codex project chat!
                    return responses_sse(Answer::Text("SUBAGENT_CHECK_OK"));
                }
                match codex_step_c.fetch_add(1, Ordering::SeqCst) {
                    // Turn 1 Step 1: visible progress box 1 + apply_patch + spawn_agent (parallel sub-agent!)
                    0 => custom_responses_sse(vec![
                        json!({
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "PROGRESS_BOX_1: 我会按报告逐项修复问题，同时派一个子代理核查依赖。"}]
                        }),
                        json!({
                            "type": "custom_tool_call",
                            "call_id": "patch_fix",
                            "name": "apply_patch",
                            "input": "*** Begin Patch\n*** Add File: fix.txt\n+SECRET_RAW_TOOL_PAYLOAD_LINE\n*** End Patch"
                        }),
                        json!({
                            "type": "function_call",
                            "call_id": "sub_1",
                            "name": "spawn_agent",
                            "arguments": json!({"message": "Check dependencies", "agent_type": "audit"}).to_string()
                        }),
                    ]),
                    // Turn 1 Step 2: empty-text tool call (must be hidden from read_chat & reports!)
                    1 => custom_responses_sse(vec![json!({
                        "type": "function_call",
                        "call_id": "plan_quiet",
                        "name": "update_plan",
                        "arguments": json!({"plan": [{"step": "verify SECRET_RAW_TOOL_PAYLOAD", "status": "completed"}]}).to_string()
                    })]),
                    // Turn 1 Step 3: visible progress box 2 + update_plan
                    2 => custom_responses_sse(vec![
                        json!({
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "PROGRESS_BOX_2: 核心源码修复已写入并核对完成。"}]
                        }),
                        json!({
                            "type": "function_call",
                            "call_id": "plan_2",
                            "name": "update_plan",
                            "arguments": json!({"plan": [{"step": "done", "status": "completed"}]}).to_string()
                        }),
                    ]),
                    // Turn 1 Step 4: final answer box 3 (no tool calls)
                    3 => responses_sse(Answer::Text("FINAL_BOX_3: 全部问题已修完，随时可以继续。")),
                    // Turn 2 Step 1 (continued in SAME persistent chat!): verify prior conversation is present
                    _ => {
                        let input_str = body["input"].to_string();
                        assert!(input_str.contains("PROGRESS_BOX_1"), "second turn must retain prior chat context");
                        assert!(input_str.contains("发布说明"), "second turn must receive Coordinator follow-up");
                        responses_sse(Answer::Text("RELEASE_NOTE_DONE: 已在同一对话补完发布说明。"))
                    }
                }
            }
        }),
    ))
    .await?;

    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    let boss_model = backend
        .add_model(&coordinator_server.url, "coordinator-model", "chat_completions")
        .await?;
    let codex_model = backend
        .add_model(&codex_server.url, "codex-worker-model", "responses")
        .await?;
    backend.put("/summary-settings", json!({"automatic": false})).await?;
    backend
        .patch("/permissions", json!({"write": "allow", "shell": "allow", "mcp": "allow"}))
        .await?;
    // Pin coordinator model on `top` (without setting agent_mode) and switch GLOBAL architecture to `codex`!
    backend
        .patch("/chats/top", json!({"settings": {"model_id": boss_model}}))
        .await?;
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
            json!({"title": "SafetyApp", "root": workspace.to_string_lossy()}),
        )
        .await?;
    let pid = id(&project).to_owned();
    *project_id_slot.lock().unwrap() = pid.clone();
    *codex_model_slot.lock().unwrap() = codex_model;

    let run = backend
        .post(
            "/chats/top/runs",
            json!({"request_id": fresh_id(), "input": {"text": "帮我跟进 SafetyApp 修掉安全问题"}}),
        )
        .await?;
    let finished = backend
        .poll(&format!("/runs/{}", id(&run)), |r| {
            matches!(r["state"].as_str(), Some("succeeded" | "failed"))
        })
        .await?;
    assert_eq!(finished["state"], "succeeded", "{finished}");

    // Verify ONLY ONE persistent project chat exists in SafetyApp (not 2!), plus the 1 sub-agent spawned by Codex!
    let chats = backend.get(&format!("/chats?project={pid}")).await?;
    let project_chats: Vec<&Value> = array(&chats["chats"])
        .iter()
        .filter(|c| c["kind"] == "project")
        .collect();
    assert_eq!(
        project_chats.len(),
        1,
        "Coordinator must reuse ONE persistent project chat across follow-ups: {chats}"
    );
    assert_eq!(project_chats[0]["mode"], "quick");

    // Verify the file edit actually landed on disk from the hands-on Codex project chat!
    let fixed = std::fs::read_to_string(workspace.join("fix.txt"))?;
    assert!(fixed.contains("SECRET_RAW_TOOL_PAYLOAD_LINE"));

    // Verify lightweight task auto-completed without forced review_task
    let tid = captured_task_id.lock().unwrap().clone();
    let task_detail = backend.get(&format!("/tasks/{tid}")).await?;
    assert_eq!(task_detail["task"]["state"], "completed");

    backend.stop().await?;
    Ok(())
}
