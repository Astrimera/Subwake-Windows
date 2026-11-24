mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

#[cfg(windows)]
const CHECK: &str = "if ((Get-Content -Raw -LiteralPath 'result.txt') -cne 'standalone CodeY') { exit 1 }; Write-Output '验收通过'";
#[cfg(unix)]
const CHECK: &str = "test \"$(cat result.txt)\" = 'standalone CodeY' && printf '验收通过'";

#[tokio::test]
async fn top_delegates_to_original_chat_checks_artifact_and_reopens_without_codex() -> Result<()> {
    let target = Arc::new(Mutex::new(String::new()));
    let selected = target.clone();
    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let selected = selected.clone();
            async move { chat_sse(answer(&body, &selected.lock().unwrap())) }
        }),
    ))
    .await?;
    let tmp = tempfile::tempdir()?;
    let workspace = tmp.path().join("project");
    let state = tmp.path().join("codey-data");
    let legacy = tmp.path().join("other-harness");
    for dir in [&workspace, &legacy] {
        tokio::fs::create_dir(dir).await?;
    }
    let sentinel = legacy.join("history.jsonl");
    tokio::fs::write(&sentinel, r#"{"text":"PRIVATE_LEGACY_CONVERSATION"}"#).await?;
    let backend = Backend::start(&state, &legacy).await?;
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
    let worker = backend
        .add_model(&model.url, "worker", "chat_completions")
        .await?;
    backend
        .put(
            "/summary-settings",
            json!({"model_id":null,"automatic":false}),
        )
        .await?;
    backend.patch("/chats/top",json!({"settings":{"model_id":top,"effort":"low","permissions":{"write":"allow","shell":"ask"}}})).await?;
    let chat=backend.project_chat(&workspace,json!({"model_id":worker,"effort":"high","permissions":{"write":"allow","shell":"ask"}})).await?;
    *target.lock().unwrap() = chat.clone();
    let submission =
        json!({"request_id":"ask-1","input":{"text":"交给原来的项目对话并验收","files":[]}});
    let first = backend.post("/chats/top/runs", submission.clone()).await?;
    let first_id = id(&first).to_owned();
    assert_eq!(
        id(&backend.post("/chats/top/runs", submission).await?),
        first_id
    );
    let pending = backend
        .poll("/approvals", |v| !array(&v["approvals"]).is_empty())
        .await?;
    let approval = &pending["approvals"][0];
    assert_eq!(approval["detail"]["tool"], "run_command");
    assert_eq!(approval["chat_id"], chat);
    backend
        .post(
            &format!("/approvals/{}/resolve", id(approval)),
            json!({"decision":"approve"}),
        )
        .await?;
    let run = backend
        .poll(&format!("/runs/{first_id}"), |v| {
            v["state"] == "succeeded" || v["state"] == "failed"
        })
        .await?;
    assert_eq!(run["state"], "succeeded", "{run}");
    let tasks = backend.get("/tasks?chat_id=top").await?;
    assert_eq!(array(&tasks["tasks"]).len(), 1);
    let task = &tasks["tasks"][0];
    let task_id = id(task).to_owned();
    assert_eq!(task["state"], "completed");
    assert_eq!(task["target_chat_id"], chat);
    assert_eq!(task["result_excerpt"], "结果交付");
    assert!(
        backend
            .get("/chats/top/messages")
            .await?
            .to_string()
            .contains("结果交付")
    );
    let result = backend.get(&format!("/tasks/{task_id}")).await?;
    assert_eq!(result["runs"][0]["model_id"], worker);
    assert_eq!(result["runs"][0]["effort"], "high");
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
    assert_eq!(bytes.as_ref(), b"standalone CodeY");
    backend.stop().await?;

    let backend = Backend::start(&state, &legacy).await?;
    let new = backend.get(&format!("/tasks/{task_id}")).await?;
    assert_eq!(new["task"]["target_chat_id"], chat);
    assert_eq!(new["task"]["state"], "completed");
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

fn answer(body: &Value, target: &str) -> Answer {
    let last = last_chat_tool(body);
    if body["model"] == "boss" {
        assert_eq!(body["reasoning_effort"], "low");
        match last {
            None => call(
                "delegate",
                "delegate_task",
                json!({"target_chat_id":target,"title":"Verified artifact",
                "brief":"Write the requested file, run the registered check and publish the artifact.",
                "checks":[CHECK],"artifacts":["result.txt"]}),
            ),
            Some(("delegate", out)) => call(
                "wait",
                "wait_for_task",
                json!({"task_id":out["task"]["id"]}),
            ),
            Some(("wait", out)) => call(
                "inspect",
                "read_task_artifact",
                json!({"task_id":out["task"]["id"],
                    "file_id":out["evidence"]["artifacts"][0]["id"]}),
            ),
            Some(("inspect", out)) => {
                assert_eq!(out["text"], "standalone CodeY", "{out}");
                call(
                    "review",
                    "review_task",
                    json!({"task_id":out["task_id"],
                    "expected_run_id":out["file"]["run_id"],"note":"Command receipt and artifact inspected."}),
                )
            }
            Some(("review", out)) => {
                assert_eq!(out["ok"], true, "{out}");
                Answer::Text("验收完成")
            }
            _ => unreachable!(),
        }
    } else {
        assert_eq!(body["reasoning_effort"], "high");
        match last {
            None => call(
                "write",
                "write_file",
                json!({"path":"result.txt","text":"standalone CodeY"}),
            ),
            Some(("write", out)) => {
                assert_eq!(out["ok"], true, "{out}");
                call("check", "run_command", json!({"command":CHECK}))
            }
            Some(("check", out)) => {
                assert_eq!(out["exit_code"], 0, "{out}");
                call("publish", "publish_artifact", json!({"path":"result.txt"}))
            }
            Some(("publish", out)) => {
                assert_eq!(out["ok"], true, "{out}");
                Answer::Text("结果交付")
            }
            _ => unreachable!(),
        }
    }
}
