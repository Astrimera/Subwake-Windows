use super::{APPROVAL_NOTE, CHECK, MANAGER_RESULT, TOP_RESULT, WORKER_RESULT, WORKER_UPDATE};
use crate::support::{Answer, array, call, last_chat_tool};
use serde_json::{Value, json};

pub(super) fn answer(body: &Value, manager_chat: &str, worker_model: &str) -> Answer {
    let messages = array(&body["messages"]);
    let last = messages.last().expect("latest message");
    let tools = array(&body["tools"]);
    let available = |name: &str| tools.iter().any(|tool| tool["function"]["name"] == name);
    let instructions = messages[0]["content"].as_str().expect("system prompt");
    let model = body["model"].as_str().unwrap();
    if model == "worker" {
        assert!(instructions.contains("execution worker"));
        assert!(!available("spawn_agent") && !available("ask_user"));
        assert!(available("write_file") && available("report_to_parent"));
        assert_eq!(body["reasoning_effort"], "high");
        return worker(body);
    }

    assert!(available("search_chats") && available("read_chat") && available("follow_up_chat"));
    assert!(!available("write_file") && !available("run_command"));
    assert!(available("spawn_agent") && available("follow_up_task"));
    let (sent, checked, accepted, final_text) = if model == "boss" {
        assert!(instructions.contains("Global Coordinator") && available("start_manager"));
        assert_eq!(body["reasoning_effort"], "low");
        (
            "delegate",
            "manager-status",
            "accept-manager",
            MANAGER_RESULT,
        )
    } else {
        assert_eq!(model, "manager");
        assert!(instructions.contains("workstream manager") && !available("start_manager"));
        ("spawn", "worker-status", "accept-worker", WORKER_RESULT)
    };

    match last["role"].as_str() {
        Some("user") => {
            let text = last["content"].as_str().unwrap();
            if text.starts_with("任务 ") && model == "manager" {
                call(
                    "spawn",
                    "spawn_agent",
                    json!({"title":"Verify the artifact","brief":"Write, check and publish result.txt.",
                        "model_id":worker_model,"effort":"high","checks":[CHECK],"artifacts":["result.txt"]}),
                )
            } else if text == "交给原项目对话并验收" {
                call(
                    "delegate",
                    "delegate_task",
                    json!({"target_chat_id":manager_chat,"title":"Verified artifact",
                        "brief":"Have a worker write and check result.txt. Verify the result.",
                        "checks":[CHECK],"artifacts":["result.txt"]}),
                )
            } else if text == "插一句，收到就回复" {
                Answer::Text("收到了。")
            } else if text.contains(final_text) {
                let assigned = tool_output(messages, sent);
                call(
                    checked,
                    "task_status",
                    json!({"task_id":assigned["task"]["id"]}),
                )
            } else if text.contains(APPROVAL_NOTE) {
                Answer::Text(APPROVAL_NOTE)
            } else {
                assert!(text.contains("下属回报"), "{text}");
                Answer::Text("已收到进展。")
            }
        }
        Some("tool") => {
            let id = last["tool_call_id"].as_str().unwrap();
            let out: Value = serde_json::from_str(last["content"].as_str().unwrap()).unwrap();
            assert_eq!(out["ok"], true, "{id}: {out}");
            if id == sent {
                Answer::Text("已安排，等验收结果。")
            } else if id == checked {
                assert_eq!(out["task"]["state"], "review", "{out}");
                assert_eq!(out["evidence"]["passed_commands"], json!([CHECK]));
                assert_eq!(out["evidence"]["artifacts"][0]["path"], "result.txt");
                call(
                    accepted,
                    "review_task",
                    json!({"task_id":out["task"]["id"],
                    "expected_run_id":out["task"]["active_run_id"],"note":"Verified command and artifact receipts."}),
                )
            } else {
                assert_eq!(id, accepted);
                Answer::Text(if model == "boss" {
                    TOP_RESULT
                } else {
                    MANAGER_RESULT
                })
            }
        }
        _ => panic!("unexpected last message: {last}"),
    }
}

fn worker(body: &Value) -> Answer {
    match last_chat_tool(body) {
        None => call(
            "write",
            "write_file",
            json!({"path":"result.txt","text":"standalone Subwake"}),
        ),
        Some(("write", out)) => {
            assert_eq!(out["ok"], true, "{out}");
            call(
                "progress",
                "report_to_parent",
                json!({"message":WORKER_UPDATE}),
            )
        }
        Some(("progress", out)) => {
            assert_eq!(out["ok"], true, "{out}");
            call("check", "run_command", json!({"command":CHECK}))
        }
        Some(("check", out)) => {
            assert_eq!(out["exit_code"], 0, "{out}");
            call("publish", "publish_artifact", json!({"path":"result.txt"}))
        }
        Some(("publish", out)) => {
            assert_eq!(out["ok"], true, "{out}");
            Answer::Text(WORKER_RESULT)
        }
        other => panic!("unexpected worker state: {other:?}"),
    }
}

fn tool_output(messages: &[Value], id: &str) -> Value {
    let message = messages
        .iter()
        .find(|message| message["tool_call_id"] == id)
        .unwrap_or_else(|| panic!("missing output for {id}"));
    serde_json::from_str(message["content"].as_str().unwrap()).unwrap()
}
