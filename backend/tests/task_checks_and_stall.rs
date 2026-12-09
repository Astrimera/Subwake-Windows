mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

#[cfg(windows)]
fn pass_cmd(tag: &str) -> String {
    format!("Write-Output 'PASS:{tag}'")
}

#[cfg(unix)]
fn pass_cmd(tag: &str) -> String {
    format!("printf 'PASS:%s\\n' '{tag}'")
}

/// Returns the tool call result ONLY when the trailing message in the prompt is
/// a `role == "tool"` message (i.e. right after a tool call completed in the
/// current turn, not after a newer user/notice wake message was appended).
fn trailing_chat_tool(body: &Value) -> Option<(&str, Value)> {
    let last = array(&body["messages"]).last()?;
    if last["role"] != "tool" {
        return None;
    }
    last_chat_tool(body)
}

#[tokio::test]
async fn structured_checks_with_check_id_complete_multi_module_dependencies() -> Result<()> {
    const MODULE_COUNT: usize = 6;
    #[derive(Default)]
    struct State {
        fix_ids: Vec<String>,
        verify_id: Option<String>,
        reviewed: Vec<String>,
    }
    let state = Arc::new(Mutex::new(State::default()));
    let state_for_server = state.clone();

    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let state = state_for_server.clone();
            async move {
                let sys = body["messages"][0]["content"].as_str().unwrap_or("");
                if sys.contains("execution worker") {
                    if let Some((call_id, _)) = trailing_chat_tool(&body) {
                        if call_id.starts_with("write-") {
                            let tag = call_id.strip_prefix("write-").unwrap();
                            // Execute the exact command registered for the worker's check,
                            // binding explicitly via check_id so backend verifies the real execution & exit_code.
                            let check_id = if tag == "verify" {
                                "verify-all"
                            } else {
                                "calc-reg"
                            };
                            return chat_sse(call(
                                Box::leak(format!("cmd-{tag}").into_boxed_str()),
                                "run_command",
                                json!({
                                    "command": pass_cmd(tag),
                                    "check_id": check_id
                                }),
                            ));
                        }
                        if call_id.starts_with("cmd-") {
                            let tag = call_id.strip_prefix("cmd-").unwrap();
                            return chat_sse(call(
                                Box::leak(format!("pub-{tag}").into_boxed_str()),
                                "publish_artifact",
                                json!({"path": format!("{tag}.txt")}),
                            ));
                        }
                        return chat_sse(Answer::Text("Worker completed and verified check."));
                    }
                    let user_msg = array(&body["messages"])
                        .iter()
                        .find(|m| m["role"] == "user")
                        .and_then(|m| m["content"].as_str())
                        .unwrap_or("");
                    let tag = (1..=MODULE_COUNT)
                        .find(|idx| user_msg.contains(&format!("Module {idx}")))
                        .map(|idx| format!("mod{idx}"))
                        .unwrap_or_else(|| "verify".to_owned());
                    return chat_sse(call(
                        Box::leak(format!("write-{tag}").into_boxed_str()),
                        "write_file",
                        json!({"path": format!("{tag}.txt"), "text": format!("fixed-{tag}")}),
                    ));
                }

                // Project manager orchestrates 6 parallel/queued fix workers + 1 dependent verification worker
                let mut st = state.lock().unwrap();
                if let Some((call_id, tool_out)) = trailing_chat_tool(&body) {
                    if call_id.starts_with("spawn-mod") {
                        let tid = tool_out["task"]["id"]
                            .as_str()
                            .unwrap_or_else(|| panic!("spawn-mod failed: {tool_out}"))
                            .to_owned();
                        st.fix_ids.push(tid);
                    } else if call_id == "spawn-verify" {
                        let tid = tool_out["task"]["id"]
                            .as_str()
                            .unwrap_or_else(|| panic!("spawn-verify failed: {tool_out}"))
                            .to_owned();
                        st.verify_id = Some(tid);
                        return chat_sse(Answer::Text("Dispatched 6 fixes and dependent verification."));
                    } else if call_id.starts_with("review-") {
                        let tid = tool_out["task"]["id"]
                            .as_str()
                            .unwrap_or_else(|| panic!("review_task failed: {tool_out}"))
                            .to_owned();
                        st.reviewed.push(tid);
                    }
                }
                if st.fix_ids.len() < MODULE_COUNT {
                    let idx = st.fix_ids.len() + 1;
                    return chat_sse(call(
                        Box::leak(format!("spawn-mod{idx}").into_boxed_str()),
                        "spawn_agent",
                        json!({
                            "title": format!("Module {idx} fix"),
                            "brief": format!("Fix Module {idx}"),
                            "criteria": ["Focused calculation regression tests pass"],
                            "checks": [{
                                "id": "calc-reg",
                                "label": "计算模块回归测试通过",
                                "command": pass_cmd(&format!("mod{idx}"))
                            }],
                            "artifacts": [format!("mod{idx}.txt")]
                        }),
                    ));
                }
                if st.verify_id.is_none() {
                    let deps = st.fix_ids.clone();
                    return chat_sse(call(
                        "spawn-verify",
                        "spawn_agent",
                        json!({
                            "title": "Integration verification",
                            "brief": "Run full integration verification",
                            "criteria": ["All 6 modules verified together"],
                            "checks": [{
                                "id": "verify-all",
                                "label": "全模块联调通过",
                                "command": pass_cmd("verify")
                            }],
                            "artifacts": ["verify.txt"],
                            "depends_on": deps
                        }),
                    ));
                }

                // Review any returned task whose final report has arrived in notices
                let messages = array(&body["messages"]);
                for msg in messages {
                    let text = msg["content"].as_str().unwrap_or("");
                    if let Some(pos) = text.find("任务 ") {
                        let rest = &text[pos + "任务 ".len()..];
                        let task_id = rest.split_whitespace().next().unwrap_or("");
                        let run_id = rest
                            .split("执行 ")
                            .nth(1)
                            .and_then(|s| s.split_whitespace().next())
                            .unwrap_or("");
                        if !task_id.is_empty()
                            && !run_id.is_empty()
                            && text.contains("已回报")
                            && !st.reviewed.iter().any(|r| r == task_id)
                        {
                            return chat_sse(call(
                                Box::leak(format!("review-{task_id}").into_boxed_str()),
                                "review_task",
                                json!({
                                    "task_id": task_id,
                                    "expected_run_id": run_id,
                                    "note": "Verified structured check_id evidence"
                                }),
                            ));
                        }
                    }
                }
                if let Some(vid) = &st.verify_id
                    && st.reviewed.iter().any(|r| r == vid)
                {
                    return chat_sse(Answer::Text("All 6 modules and final verification completed."));
                }
                chat_sse(Answer::Text("Waiting for remaining workers."))
            }
        }),
    ))
    .await?;

    let tmp = tempfile::tempdir()?;
    let workspace = tmp.path().join("project");
    let data = tmp.path().join("data");
    let excluded = tmp.path().join("legacy");
    for d in [&workspace, &excluded] {
        tokio::fs::create_dir_all(d).await?;
    }
    let backend = Backend::start(&data, &excluded).await?;
    let model_id = backend.add_model(&model.url, "multi", "chat_completions").await?;
    backend
        .patch("/permissions", json!({"write": "allow", "shell": "allow"}))
        .await?;
    let manager_chat = backend
        .project_chat(&workspace, json!({"model_id": model_id, "effort": "low"}))
        .await?;
    let run = backend
        .post(
            &format!("/chats/{manager_chat}/runs"),
            json!({"request_id": "req-multi-1", "input": {"text": "Fix 6 modules and verify", "files": []}}),
        )
        .await?;
    let run_id = id(&run).to_owned();
    let final_run = backend
        .poll(&format!("/runs/{run_id}"), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(final_run["state"], "succeeded");
    assert_eq!(final_run["awaiting_reports"], false);

    let tasks = backend.get("/tasks").await?;
    let list = array(&tasks["tasks"]);
    assert_eq!(list.len(), MODULE_COUNT + 1);
    for task in list {
        assert_eq!(task["state"], "completed");
        let detail = backend.get(&format!("/tasks/{}", id(task))).await?;
        assert_eq!(detail["evidence"]["missing_checks"], json!([]));
        assert!(!array(&detail["evidence"]["criteria"]).is_empty());
        assert_eq!(detail["evidence"]["check_results"][0]["status"], "passed");
        assert_eq!(
            detail["evidence"]["check_results"][0]["matched_by"],
            "check_id"
        );
    }
    let keep_alive = backend.get("/responsibilities/keep-alive").await?;
    assert_eq!(keep_alive["needed"], false);

    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn stalled_missing_evidence_wakes_supervisor_then_closes_cleanly_preserving_artifacts()
-> Result<()> {
    #[derive(Default)]
    struct State {
        fix_id: Option<String>,
        verify_id: Option<String>,
        saw_stall_notice: bool,
    }
    let state = Arc::new(Mutex::new(State::default()));
    let state_for_server = state.clone();

    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let state = state_for_server.clone();
            async move {
                let sys = body["messages"][0]["content"].as_str().unwrap_or("");
                if sys.contains("execution worker") {
                    if let Some((call_id, _)) = trailing_chat_tool(&body) {
                        if call_id == "write-fix" {
                            return chat_sse(call(
                                "pub-fix",
                                "publish_artifact",
                                json!({"path": "fix.txt"}),
                            ));
                        }
                        if call_id == "pub-fix" {
                            return chat_sse(call("mislabeled-check", "run_command",
                                json!({"command":pass_cmd("other"), "check_id":"calc-reg"})));
                        }
                        // The mismatched check must leave the required command missing.
                        return chat_sse(Answer::Text("Code edited and artifact published."));
                    }
                    return chat_sse(call(
                        "write-fix",
                        "write_file",
                        json!({"path": "fix.txt", "text": "preserved-code"}),
                    ));
                }

                let mut st = state.lock().unwrap();
                if let Some((call_id, tool_out)) = trailing_chat_tool(&body) {
                    if call_id == "spawn-fix" {
                        st.fix_id = Some(
                            tool_out["task"]["id"]
                                .as_str()
                                .unwrap_or_else(|| panic!("spawn-fix failed: {tool_out}"))
                                .to_owned(),
                        );
                    } else if call_id == "spawn-verify" {
                        st.verify_id = Some(
                            tool_out["task"]["id"]
                                .as_str()
                                .unwrap_or_else(|| panic!("spawn-verify failed: {tool_out}"))
                                .to_owned(),
                        );
                        return chat_sse(Answer::Text("Dispatched fix and dependent verification."));
                    }
                }
                if st.fix_id.is_none() {
                    return chat_sse(call(
                        "spawn-fix",
                        "spawn_agent",
                        json!({
                            "title": "Fix calculation bug",
                            "brief": "Fix calculation bug",
                            "checks": [{
                                "id": "calc-reg",
                                "label": "计算模块回归测试通过",
                                "command": "py -m unittest -v test_calculation_regressions"
                            }],
                            "artifacts": ["fix.txt"]
                        }),
                    ));
                }
                if st.verify_id.is_none() {
                    let dep = st.fix_id.clone().unwrap();
                    return chat_sse(call(
                        "spawn-verify",
                        "spawn_agent",
                        json!({
                            "title": "Downstream integration check",
                            "brief": "Runs after fix is accepted",
                            "depends_on": [dep]
                        }),
                    ));
                }
                let combined: String = array(&body["messages"])
                    .iter()
                    .filter_map(|m| m["content"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                if combined.contains("依赖阻塞提醒") && combined.contains("calc-reg") {
                    st.saw_stall_notice = true;
                    return chat_sse(Answer::Text(
                        "代码已完成修改并保留在 fix.txt，但 calc-reg 验收命令未能补齐，下游验证未启动。",
                    ));
                }
                // First wake after fix returns without evidence: supervisor ends turn without accepting fix.
                // Backend MUST detect the deadlock and wake supervisor with 依赖阻塞提醒 instead of hanging forever.
                chat_sse(Answer::Text("Fix finished; waiting for verification."))
            }
        }),
    ))
    .await?;

    let tmp = tempfile::tempdir()?;
    let workspace = tmp.path().join("project");
    let data = tmp.path().join("data");
    let excluded = tmp.path().join("legacy");
    for d in [&workspace, &excluded] {
        tokio::fs::create_dir_all(d).await?;
    }
    let backend = Backend::start(&data, &excluded).await?;
    let model_id = backend.add_model(&model.url, "stall", "chat_completions").await?;
    backend
        .patch("/permissions", json!({"write": "allow", "shell": "allow"}))
        .await?;
    let manager_chat = backend
        .project_chat(&workspace, json!({"model_id": model_id, "effort": "low"}))
        .await?;
    let run = backend
        .post(
            &format!("/chats/{manager_chat}/runs"),
            json!({"request_id": "req-stall-1", "input": {"text": "Fix bug and verify", "files": []}}),
        )
        .await?;
    let run_id = id(&run).to_owned();

    // Supervisor must terminate cleanly in succeeded (NOT deadlock in waiting_workers!)
    let final_run = backend
        .poll(&format!("/runs/{run_id}"), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(final_run["state"], "succeeded");
    assert_eq!(final_run["awaiting_reports"], false);
    assert!(
        state.lock().unwrap().saw_stall_notice,
        "supervisor must receive actionable stall diagnostic notice naming missing check calc-reg"
    );

    let (fix_id, verify_id) = {
        let st = state.lock().unwrap();
        (st.fix_id.clone().unwrap(), st.verify_id.clone().unwrap())
    };
    let fix_detail = backend.get(&format!("/tasks/{fix_id}")).await?;
    assert_eq!(fix_detail["task"]["state"], "review");
    assert_eq!(array(&fix_detail["evidence"]["artifacts"]).len(), 1);
    assert_eq!(array(&fix_detail["evidence"]["missing_checks"]).len(), 1);
    let rejected_check = &fix_detail["evidence"]["command_results"][0];
    assert!(rejected_check["error"].as_str().unwrap().contains("registered command"));
    assert!(rejected_check["exit_code"].is_null());
    assert_eq!(tokio::fs::read_to_string(workspace.join("fix.txt")).await?, "preserved-code");

    let verify_detail = backend.get(&format!("/tasks/{verify_id}")).await?;
    assert_eq!(verify_detail["task"]["state"], "cancelled");
    assert_eq!(verify_detail["task"]["run_state"], "cancelled");

    let keep_alive = backend.get("/responsibilities/keep-alive").await?;
    assert_eq!(keep_alive["needed"], false);

    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn stalled_missing_evidence_remediated_by_followup_unblocks_downstream() -> Result<()> {
    #[derive(Default)]
    struct State {
        fix_id: Option<String>,
        verify_id: Option<String>,
        followed_up: bool,
        reviewed: HashMap<String, bool>,
    }
    let state = Arc::new(Mutex::new(State::default()));
    let state_for_server = state.clone();

    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let state = state_for_server.clone();
            async move {
                let sys = body["messages"][0]["content"].as_str().unwrap_or("");
                if sys.contains("execution worker") {
                    let all_user: String = array(&body["messages"])
                        .iter()
                        .filter(|m| m["role"] == "user")
                        .filter_map(|m| m["content"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n");
                    if let Some((call_id, _)) = trailing_chat_tool(&body) {
                        if call_id == "run-missing-check" {
                            return chat_sse(Answer::Text("Ran missing calc-reg check."));
                        }
                        if call_id == "write-fix" {
                            return chat_sse(Answer::Text("Initial edit done without running check."));
                        }
                    }
                    if all_user.contains("RUN_MISSING_CHECK") {
                        return chat_sse(call(
                            "run-missing-check",
                            "run_command",
                            json!({"command": pass_cmd("remediated"), "check_id": "calc-reg"}),
                        ));
                    }
                    if all_user.contains("Downstream integration") {
                        return chat_sse(Answer::Text("Downstream verification passed."));
                    }
                    return chat_sse(call(
                        "write-fix",
                        "write_file",
                        json!({"path": "remediated.txt", "text": "ok"}),
                    ));
                }

                let mut st = state.lock().unwrap();
                if let Some((call_id, tool_out)) = trailing_chat_tool(&body) {
                    if call_id == "spawn-fix" {
                        st.fix_id = Some(
                            tool_out["task"]["id"]
                                .as_str()
                                .unwrap_or_else(|| panic!("spawn-fix failed: {tool_out}"))
                                .to_owned(),
                        );
                    } else if call_id == "spawn-verify" {
                        st.verify_id = Some(
                            tool_out["task"]["id"]
                                .as_str()
                                .unwrap_or_else(|| panic!("spawn-verify failed: {tool_out}"))
                                .to_owned(),
                        );
                        return chat_sse(Answer::Text("Dispatched fix and verification."));
                    } else if call_id == "followup-fix" {
                        st.followed_up = true;
                        return chat_sse(Answer::Text("Asked worker to run missing check."));
                    } else if call_id.starts_with("review-") {
                        let tid = tool_out["task"]["id"]
                            .as_str()
                            .unwrap_or_else(|| panic!("review_task failed: {tool_out}"))
                            .to_owned();
                        st.reviewed.insert(tid, true);
                    }
                }
                if st.fix_id.is_none() {
                    return chat_sse(call(
                        "spawn-fix",
                        "spawn_agent",
                        json!({
                            "title": "Fix task",
                            "brief": "Implement fix",
                            "checks": [{"id": "calc-reg", "label": "回归测试", "command": pass_cmd("remediated")}]
                        }),
                    ));
                }
                if st.verify_id.is_none() {
                    let dep = st.fix_id.clone().unwrap();
                    return chat_sse(call(
                        "spawn-verify",
                        "spawn_agent",
                        json!({
                            "title": "Downstream integration",
                            "brief": "Downstream integration check",
                            "depends_on": [dep]
                        }),
                    ));
                }

                let combined: String = array(&body["messages"])
                    .iter()
                    .filter_map(|m| m["content"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                // When woken by the stall diagnostic notice, send follow_up_task to remediate!
                if !st.followed_up && combined.contains("依赖阻塞提醒") {
                    let fid = st.fix_id.clone().unwrap();
                    return chat_sse(call(
                        "followup-fix",
                        "follow_up_task",
                        json!({"task_id": fid, "text": "RUN_MISSING_CHECK"}),
                    ));
                }

                // After remediation succeeds, review fix (using latest run id) and then review verify!
                if st.followed_up {
                    for msg in array(&body["messages"]).iter().rev() {
                        let text = msg["content"].as_str().unwrap_or("");
                        if let Some(pos) = text.find("任务 ") {
                            let rest = &text[pos + "任务 ".len()..];
                            let task_id = rest.split_whitespace().next().unwrap_or("");
                            let run_id = rest
                                .split("执行 ")
                                .nth(1)
                                .and_then(|s| s.split_whitespace().next())
                                .unwrap_or("");
                            if !task_id.is_empty()
                                && !run_id.is_empty()
                                && text.contains("已回报")
                                && !st.reviewed.contains_key(task_id)
                            {
                                return chat_sse(call(
                                    Box::leak(format!("review-{task_id}").into_boxed_str()),
                                    "review_task",
                                    json!({
                                        "task_id": task_id,
                                        "expected_run_id": run_id,
                                        "note": "Remediated and accepted"
                                    }),
                                ));
                            }
                        }
                    }
                }
                if let Some(vid) = &st.verify_id
                    && st.reviewed.contains_key(vid)
                {
                    return chat_sse(Answer::Text("Remediated check and completed downstream verification."));
                }
                chat_sse(Answer::Text("Waiting for worker update."))
            }
        }),
    ))
    .await?;

    let tmp = tempfile::tempdir()?;
    let workspace = tmp.path().join("project");
    let data = tmp.path().join("data");
    let excluded = tmp.path().join("legacy");
    for d in [&workspace, &excluded] {
        tokio::fs::create_dir_all(d).await?;
    }
    let backend = Backend::start(&data, &excluded).await?;
    let model_id = backend.add_model(&model.url, "heal", "chat_completions").await?;
    backend
        .patch("/permissions", json!({"write": "allow", "shell": "allow"}))
        .await?;
    let manager_chat = backend
        .project_chat(&workspace, json!({"model_id": model_id, "effort": "low"}))
        .await?;
    let run = backend
        .post(
            &format!("/chats/{manager_chat}/runs"),
            json!({"request_id": "req-heal-1", "input": {"text": "Fix and verify with remediation", "files": []}}),
        )
        .await?;
    let run_id = id(&run).to_owned();
    let final_run = backend
        .poll(&format!("/runs/{run_id}"), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(final_run["state"], "succeeded");

    let tasks = backend.get("/tasks").await?;
    let list = array(&tasks["tasks"]);
    assert_eq!(list.len(), 2);
    for task in list {
        assert_eq!(task["state"], "completed");
    }

    backend.stop().await?;
    Ok(())
}
