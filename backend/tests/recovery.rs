mod support;

use anyhow::{Result, ensure};
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

#[cfg(windows)]
const COMMAND: &str =
    "Add-Content -LiteralPath 'counter.txt' -Value 'once'; Start-Sleep -Seconds 40";
#[cfg(unix)]
const COMMAND: &str = "echo once >>counter.txt; sleep 40";

async fn approve_shell(backend: &Backend, run_id: &str) -> Result<()> {
    backend.poll(&format!("/runs/{run_id}"), |run| run["state"] == "waiting_approval").await?;
    let response = backend.get("/approvals?pending_only=true").await?;
    let card = array(&response["approvals"]).iter()
        .find(|card| card["run_id"] == run_id && card["detail"]["tool"] == "run_command")
        .ok_or_else(|| anyhow::anyhow!("missing shell approval for recovery fixture"))?;
    backend.post(&format!("/approvals/{}/resolve", id(card)), json!({"decision":"approve"})).await?;
    Ok(())
}

#[tokio::test]
async fn shell_deadline_returns_partial_output_and_resumes_the_same_run() -> Result<()> {
    #[cfg(windows)]
    let command = "Write-Output 'first batch'; Start-Sleep -Seconds 30";
    #[cfg(unix)]
    let command = "echo 'first batch'; sleep 30";
    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| async move {
            match last_chat_tool(&body) {
                None => chat_sse(call("scan", "run_command", json!({
                    "command": command, "timeout_seconds": 4
                }))),
                Some(("scan", out)) => {
                    assert_eq!(out["timed_out"], true);
                    assert_eq!(out["ok"], false);
                    assert_eq!(out["timeout_seconds"], 4);
                    assert!(out["stdout"].as_str().unwrap().contains("first batch"));
                    chat_sse(Answer::Text("Received the partial scan"))
                }
                _ => unreachable!(),
            }
        }),
    )).await?;
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("project");
    tokio::fs::create_dir(&root).await?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    backend.patch("/permissions", json!({"shell":"allow"})).await?;
    backend.put("/summary-settings", json!({"automatic":false})).await?;
    let selected = backend.add_model(&model.url, "worker", "chat_completions").await?;
    let project = backend.post("/projects", json!({"title":"Timeout test","root":root})).await?;
    let chat = backend.post("/chats", json!({"mode":"quick","project_id":id(&project),
        "settings":{"model_id":selected, "sandbox_mode":"read_only"}})).await?;
    let run = backend.post(&format!("/chats/{}/runs", id(&chat)), json!({
        "request_id":"timeout", "input":{"text":"Scan fixture"}
    })).await?;
    let url = format!("/runs/{}", id(&run));
    let finished = backend.poll(&url, |v| v["state"] == "succeeded" || v["state"] == "needs_recovery").await?;
    assert_eq!(finished["state"], "succeeded");
    assert!(array(&backend.get(&format!("{url}/recovery")).await?["calls"]).is_empty());
    backend.stop().await
}

#[tokio::test]
async fn interrupted_command_keeps_same_run_and_requires_resolution() -> Result<()> {
    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            match last_chat_tool(&body) {
                None => chat_sse(call(
                    "effect",
                    "run_command",
                    json!({"command":COMMAND,"timeout_seconds":60}),
                )),
                Some(("effect", out)) => {
                    assert_eq!(out["outcome_unknown"], true);
                    chat_sse(Answer::Text("Interrupted effect was reported"))
                }
                _ => unreachable!(),
            }
        }),
    ))
    .await?;
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("project");
    let data = tmp.path().join("subwake");
    tokio::fs::create_dir(&root).await?;
    let old = tmp.path().join("unused");
    let backend = Backend::start(&data, &old).await?;
    backend
        .patch("/permissions", json!({"shell":"allow"}))
        .await?;
    let model_id = backend
        .add_model(&model.url, "worker", "chat_completions")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let project = backend
        .post("/projects", json!({"title":"Recovery test","root":root}))
        .await?;
    let chat = backend
        .post(
            "/chats",
            json!({"mode":"quick","project_id":id(&project),
            "settings":{"model_id":model_id}}),
        )
        .await?;
    let submission = backend
        .post(
            &format!("/chats/{}/runs", id(&chat)),
            json!({
                "request_id":"interruption","input":{"text":"Run the isolated test."}
            }),
        )
        .await?;
    let run = id(&submission).to_owned();
    let counter = root.join("counter.txt");
    assert!(!counter.exists());
    approve_shell(&backend, &run).await?;
    let started = Instant::now();
    while !tokio::fs::read_to_string(&counter)
        .await
        .is_ok_and(|s| s.trim() == "once")
    {
        ensure!(
            started.elapsed() < Duration::from_secs(12),
            "test command did not begin"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let before = backend.get(&format!("/runs/{run}")).await?;
    assert_eq!(before["state"], "running");
    backend.kill().await?;
    let backend = Backend::start(&data, &old).await?;
    let recovered = backend.get(&format!("/runs/{run}")).await?;
    assert_eq!(recovered["state"], "needs_recovery");
    let listed = backend.get(&format!("/runs/{run}/recovery")).await?;
    let calls = array(&listed["calls"]);
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0]["call"]["name"], "run_command");
    backend
        .post(
            &format!("/runs/{run}/recovery"),
            json!({"call_id":id(&calls[0]),"action":"skip"}),
        )
        .await?;
    let finished = backend
        .poll(&format!("/runs/{run}"), |v| v["state"] == "succeeded")
        .await?;
    assert_eq!(id(&finished), run);
    assert_eq!(
        tokio::fs::read_to_string(counter)
            .await?
            .lines()
            .collect::<Vec<_>>(),
        vec!["once"]
    );
    backend.stop().await?;
    Ok(())
}
