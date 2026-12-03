#[path = "task_flow/model.rs"]
mod model;
mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use support::{Backend, Server, array, chat_sse, id, last_chat_tool};
use tokio::sync::Notify;

#[cfg(windows)]
const CHECK: &str = "if ((Get-Content -Raw -LiteralPath 'result.txt') -cne 'standalone Subwake') { exit 1 }; Write-Output '验收通过'";
#[cfg(unix)]
const CHECK: &str = "test \"$(cat result.txt)\" = 'standalone Subwake' && printf '验收通过'";
const APPROVAL_NOTE: &str = "执行已暂停，需要批准工具调用。";
const WORKER_UPDATE: &str = "文件已写入，接下来跑验收。";
const WORKER_RESULT: &str = "结果交付";
const MANAGER_RESULT: &str = "项目验收完成";
const TOP_RESULT: &str = "已核验交付。";

#[tokio::test]
async fn global_approval_and_results_wake_the_full_chain_after_restart() -> Result<()> {
    let ids = Arc::new(Mutex::new((String::new(), String::new())));
    let selected = ids.clone();
    let worker_called = Arc::new(Notify::new());
    let release_worker = Arc::new(Notify::new());
    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post({
            let worker_called = worker_called.clone();
            let release_worker = release_worker.clone();
            move |Json(body): Json<Value>| {
                let selected = selected.clone();
                let worker_called = worker_called.clone();
                let release_worker = release_worker.clone();
                async move {
                    if body["model"] == "worker" && last_chat_tool(&body).is_none() {
                        worker_called.notify_one();
                        release_worker.notified().await;
                    }
                    let (manager_chat, worker_model) = &*selected.lock().unwrap();
                    chat_sse(model::answer(&body, manager_chat, worker_model))
                }
            }
        }),
    ))
    .await?;
    let tmp = tempfile::tempdir()?;
    let workspace = tmp.path().join("project");
    let state = tmp.path().join("subwake-data");
    let legacy = tmp.path().join("other-harness");
    for dir in [&workspace, &legacy] {
        tokio::fs::create_dir(dir).await?;
    }
    let sentinel = legacy.join("history.jsonl");
    tokio::fs::write(&sentinel, r#"{"text":"PRIVATE_LEGACY_CONVERSATION"}"#).await?;
    let backend = Backend::start_with_workers(&state, &legacy, &[], 1).await?;
    let unauthenticated = backend
        .client
        .get(format!("{}/health", backend.url))
        .send()
        .await?;
    assert_eq!(unauthenticated.status(), 401);
    let browser = backend
        .client
        .get(format!("{}/health", backend.url))
        .bearer_auth(&backend.token)
        .header("origin", "https://example.invalid")
        .send()
        .await?;
    assert_eq!(browser.status(), 401);

    let top = backend
        .add_model(&model.url, "boss", "chat_completions")
        .await?;
    let manager = backend
        .add_model(&model.url, "manager", "chat_completions")
        .await?;
    let worker = backend
        .add_model(&model.url, "worker", "chat_completions")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    backend
        .patch("/permissions", json!({"write":"allow"}))
        .await?;
    backend
        .patch(
            "/chats/top",
            json!({"settings":{"model_id":top,"effort":"low"}}),
        )
        .await?;
    let chat = backend
        .project_chat(&workspace, json!({"model_id":manager,"effort":"low"}))
        .await?;
    *ids.lock().unwrap() = (chat.clone(), worker.clone());
    let first = json!({"request_id":"ask-1","input":{"text":"交给原项目对话并验收"}});
    let run_id = id(&backend.post("/chats/top/runs", first.clone()).await?).to_owned();
    let run_path = format!("/runs/{run_id}");
    assert_eq!(id(&backend.post("/chats/top/runs", first).await?), run_id);

    tokio::time::timeout(Duration::from_secs(10), worker_called.notified()).await?;
    backend
        .poll(&run_path, |v| v["awaiting_reports"] == true)
        .await?;
    let unrelated = backend
        .post(
            "/chats/top/runs",
            json!({"request_id":"interrupt","input":{"text":"插一句，收到就回复"}}),
        )
        .await?;
    backend
        .poll(&format!("/runs/{}", id(&unrelated)), |v| {
            v["state"] == "succeeded"
        })
        .await?;
    // The manager's dispatch notice can briefly wake the original run independently.
    backend.poll(&run_path, |v| v["state"] == "waiting_workers" && v["awaiting_reports"] == true).await?;
    release_worker.notify_one();

    let pending = backend
        .poll("/approvals", |v| !array(&v["approvals"]).is_empty())
        .await?;
    let approval = &pending["approvals"][0];
    assert_eq!(approval["detail"]["tool"], "run_command");
    assert_ne!(approval["chat_id"], chat);
    let worker_chat = approval["chat_id"].as_str().unwrap();
    let execution = backend.get(&format!("/chats/{worker_chat}")).await?;
    assert_eq!(execution["kind"], "agent");
    assert_eq!(execution["parent_id"], chat);
    assert_eq!(execution["settings"]["permissions"]["shell"], "ask");
    let manager_list = backend.get("/tasks?chat_id=top").await?;
    let manager_task = &manager_list["tasks"][0];
    let manager_task_path = format!("/tasks/{}", id(manager_task));
    let worker_task_id = approval["task_id"].as_str().unwrap();
    let child_path = format!("/tasks/{worker_task_id}");
    let worker_task = backend.get(&child_path).await?;
    assert_eq!(manager_task["target_chat_id"], chat);
    assert_eq!(manager_task["supervisor_run_id"], run_id);
    assert_eq!(worker_task["task"]["parent_task_id"], manager_task["id"]);
    assert_eq!(
        worker_task["task"]["supervisor_run_id"],
        manager_task["active_run_id"]
    );

    let notes = backend
        .poll("/chats/top/messages", |v| {
            contains_text(v, "assistant", APPROVAL_NOTE)
        })
        .await?;
    assert!(contains_text(&notes, "notice", APPROVAL_NOTE));
    assert_eq!(
        backend.get("/responsibilities/keep-alive").await?["needed"],
        true
    );
    let parent_messages = backend.get(&format!("/chats/{chat}/messages")).await?;
    assert!(contains_text(&parent_messages, "notice", WORKER_UPDATE));
    assert!(contains_text(&parent_messages, "notice", id(approval)));
    backend
        .poll(&run_path, |v| {
            v["state"] == "waiting_workers" && v["awaiting_reports"] == true
        })
        .await?;

    backend.kill().await?;

    let backend = Backend::start_with_workers(&state, &legacy, &[], 1).await?;
    assert_eq!(backend.get(&run_path).await?["state"], "waiting_workers");
    assert_eq!(
        backend.get("/permissions").await?["permissions"]["write"],
        "allow"
    );
    let policy = backend
        .patch("/permissions", json!({"shell":"allow"}))
        .await?;
    assert_eq!(
        policy["permissions"],
        json!({"write":"allow","shell":"allow","mcp":"ask"})
    );
    assert_eq!(backend.get("/state").await?["global_permissions"], policy);
    assert_eq!(backend.get("/approvals").await?["approvals"], json!([]));
    let run = backend
        .poll(&run_path, |v| {
            v["state"] == "succeeded" || v["state"] == "failed"
        })
        .await?;
    assert_eq!(run["state"], "succeeded", "{run}");
    assert_eq!(run["awaiting_reports"], false);

    let result = backend.get(&manager_task_path).await?;
    assert_eq!(result["task"]["state"], "completed");
    assert_eq!(result["task"]["result_excerpt"], MANAGER_RESULT);
    let child = backend.get(&child_path).await?;
    assert_eq!(child["task"]["state"], "completed");
    assert_eq!(child["task"]["result_excerpt"], WORKER_RESULT);
    assert_eq!(child["runs"][0]["model_id"], worker);
    assert_eq!(child["runs"][0]["effort"], "high");
    assert_eq!(
        result["evidence"]["accepted_worker_tasks"],
        json!([worker_task_id])
    );
    assert_eq!(result["evidence"]["passed_commands"], json!([CHECK]));
    assert!(
        result["evidence"]["command_results"][0]["stdout"]
            .as_str()
            .unwrap()
            .contains("验收通过")
    );
    let file = id(&result["evidence"]["artifacts"][0]);
    let bytes = backend
        .client
        .get(format!("{}/files/{file}/content", backend.url))
        .bearer_auth(&backend.token)
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
    assert_eq!(bytes.as_ref(), b"standalone Subwake");
    let notes = backend.get("/chats/top/messages").await?;
    assert!(contains_text(&notes, "assistant", TOP_RESULT));
    let final_receipts = backend.get("/chats/top/inputs").await?;
    let final_count = array(&final_receipts["inputs"])
        .iter()
        .filter(|receipt| {
            receipt["item"]["type"] == "notice"
                && receipt["item"]["text"]
                    .as_str()
                    .is_some_and(|text| text.contains(MANAGER_RESULT))
                && receipt["user_authored"] == false
                && receipt["state"] == "applied"
        })
        .count();
    assert_eq!(final_count, 1);
    assert_eq!(
        backend.get("/responsibilities/keep-alive").await?["needed"],
        false
    );

    let results = backend
        .get("/chats?search=PRIVATE_LEGACY_CONVERSATION")
        .await?;
    assert_eq!(results["chats"], json!([]));
    assert_eq!(
        tokio::fs::read_to_string(sentinel).await?,
        r#"{"text":"PRIVATE_LEGACY_CONVERSATION"}"#
    );
    backend.stop().await?;
    Ok(())
}

fn contains_text(response: &Value, kind: &str, expected: &str) -> bool {
    array(&response["messages"]).iter().any(|message| {
        message["item"]["type"] == kind
            && message["item"]["text"]
                .as_str()
                .is_some_and(|text| text.contains(expected))
    })
}
