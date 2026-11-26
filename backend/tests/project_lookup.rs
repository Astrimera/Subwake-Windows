mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

const WORKER_REPLY: &str = "Read the fixture from the registered workspace.";
const DONE: &str = "Verified the empty workspace through a worker.";

#[tokio::test]
async fn coordinator_finds_and_dispatches_to_registered_projects_without_chats() -> Result<()> {
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move { chat_sse(answer(&body)) }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("bare-workspace");
    tokio::fs::create_dir(&root).await?;
    tokio::fs::write(root.join("fixture.txt"), "expected workspace content").await?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    backend
        .add_model(&provider.url, "fixture", "chat_completions")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let project = backend
        .post("/projects", json!({"title":"Empty project","root":root}))
        .await?;
    let chats = backend.get("/chats?project=bare-workspace").await?;
    assert!(array(&chats["chats"]).is_empty());

    for folder in ["other-one", "other-two"] {
        let dir = temp.path().join(folder);
        tokio::fs::create_dir(&dir).await?;
        backend
            .post("/projects", json!({"title":"Shared project","root":dir}))
            .await?;
    }
    let ambiguous = backend
        .client
        .post(format!("{}/chats/top/tasks", backend.url))
        .bearer_auth(&backend.token)
        .json(
            &json!({"request_id":"ambiguous","project_id":"Shared project",
            "title":"Check","brief":"Read the workspace"}),
        )
        .send()
        .await?;
    assert_eq!(ambiguous.status(), 409);

    let run = backend
        .post(
            "/chats/top/runs",
            json!({"request_id":"dispatch",
        "input":{"text":"Find bare-workspace and read the fixture"}}),
        )
        .await?;
    let finished = backend
        .poll(&format!("/runs/{}", id(&run)), |v| {
            v["state"] == "failed" || v["state"] == "succeeded"
        })
        .await?;
    assert_eq!(finished["state"], "succeeded", "{finished}");
    let tasks = backend.get("/tasks?chat_id=top").await?;
    assert_eq!(array(&tasks["tasks"]).len(), 1);
    let task = &tasks["tasks"][0];
    assert_eq!(task["spec"]["project_id"], id(&project));
    assert_eq!(task["result_excerpt"], WORKER_REPLY);
    let worker = backend
        .get(&format!(
            "/chats/{}",
            task["target_chat_id"].as_str().unwrap()
        ))
        .await?;
    assert_eq!(worker["kind"], "agent");
    assert_eq!(worker["project_id"], id(&project));
    let replies = backend.get("/chats/top/messages").await?;
    assert!(
        array(&replies["messages"])
            .iter()
            .any(|entry| entry["item"]["text"] == DONE)
    );
    backend.stop().await?;
    Ok(())
}

fn answer(body: &Value) -> Answer {
    let messages = array(&body["messages"]);
    let instructions = messages[0]["content"].as_str().unwrap();
    let available = |name: &str| {
        array(&body["tools"])
            .iter()
            .any(|tool| tool["function"]["name"] == name)
    };
    if instructions.contains("execution worker") {
        assert!(!available("search_projects"));
        assert!(available("read_file"));
        return match last_chat_tool(body) {
            None => call("read", "read_file", json!({"path":"fixture.txt"})),
            Some(("read", result)) => {
                assert_eq!(result["lines"][0], "expected workspace content", "{result}");
                Answer::Text(WORKER_REPLY)
            }
            other => panic!("unexpected worker request: {other:?}"),
        };
    }
    assert!(instructions.contains("Global Coordinator"));
    assert!(available("search_projects"));
    let last = messages.last().unwrap();
    if last["role"] == "user" {
        if last["content"].as_str().unwrap().contains(WORKER_REPLY) {
            return Answer::Text(DONE);
        }
        return call(
            "find-project",
            "search_projects",
            json!({"query":"BARE-WORKSPACE"}),
        );
    }
    match last_chat_tool(body) {
        Some(("find-project", result)) => {
            assert_eq!(array(&result["projects"]).len(), 1, "{result}");
            assert_eq!(result["projects"][0]["title"], "Empty project");
            call(
                "spawn",
                "spawn_agent",
                json!({"title":"Read fixture","brief":"Read fixture.txt",
                "project_id":"bare-workspace"}),
            )
        }
        Some(("spawn", result)) => {
            assert_eq!(result["ok"], true, "{result}");
            Answer::Text("Sent to the worker.")
        }
        other => panic!("unexpected coordinator request: {other:?}"),
    }
}
