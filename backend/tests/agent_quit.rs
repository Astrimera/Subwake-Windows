mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::future::pending;
use std::sync::Arc;
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};
use tokio::sync::Notify;

#[tokio::test]
async fn revoking_shell_stops_an_active_run_command() -> Result<()> {
    let command = if cfg!(windows) {
        "Set-Content -LiteralPath 'ready' 'yes'; Start-Sleep -Seconds 40"
    } else {
        "printf yes > ready; sleep 40"
    };
    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| async move {
            if let Some((_, out)) = last_chat_tool(&body) {
                return chat_sse(Answer::Text(if out["ok"] == false
                    && out["error"].as_str().is_some_and(|s| s.contains("cancelled")) {
                    "Command cancellation confirmed"
                } else { "Unexpected command result" }));
            }
            chat_sse(call("hold", "run_command", json!({"command":command})))
        }),
    )).await?;
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("project");
    tokio::fs::create_dir(&root).await?;
    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("excluded")).await?;
    backend.put("/summary-settings", json!({"automatic":false})).await?;
    let model_id = backend.add_model(&model.url, "revocation", "chat_completions").await?;
    backend.patch("/permissions", json!({"shell":"allow","write":"allow"})).await?;
    let project = backend.post("/projects", json!({"title":"Revocation","root":root})).await?;
    let chat = backend.post("/chats", json!({"project_id":id(&project),"mode":"quick",
        "settings":{"model_id":model_id,"agent_mode":"subwake","sandbox_mode":"host"}})).await?;
    let run = backend.post(&format!("/chats/{}/runs", id(&chat)), json!({
        "request_id":"revoke-shell","input":{"text":"Run the fixture"}
    })).await?;
    let marker = root.join("ready");
    tokio::time::timeout(std::time::Duration::from_secs(12), async {
        while !marker.is_file() { tokio::time::sleep(std::time::Duration::from_millis(25)).await; }
    }).await?;
    backend.patch("/permissions", json!({"shell":"deny"})).await?;
    backend.poll(&format!("/runs/{}", id(&run)), |r| r["state"] == "succeeded").await?;
    let messages = backend.get(&format!("/chats/{}/messages", id(&chat))).await?;
    assert!(messages.to_string().contains("Command cancellation confirmed"), "{messages}");
    backend.stop().await
}

#[tokio::test]
async fn update_waits_for_running_agents_and_keeps_their_results() -> Result<()> {
    let release = Arc::new(Notify::new());
    let gate = release.clone();
    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move || async move {
            gate.notified().await;
            chat_sse(Answer::Text("Result before updating"))
        }),
    ))
    .await?;
    let tmp = tempfile::tempdir()?;
    let data = tmp.path().join("data");
    let home = tmp.path().join("excluded");
    let backend = Backend::start(&data, &home).await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let model_id = backend
        .add_model(&model.url, "update", "chat_completions")
        .await?;
    let run = backend
        .post(
            "/chats/top/runs",
            json!({
                "request_id":"finish-before-update","input":{"text":"Wait."},"model_id":model_id
            }),
        )
        .await?;
    let run_path = format!("/runs/{}", id(&run));
    backend.poll(&run_path, |r| r["state"] == "running").await?;
    let denied = backend
        .client
        .post(format!("{}/admin/shutdown-for-update", backend.url))
        .bearer_auth(&backend.token)
        .send()
        .await?;
    assert_eq!(denied.status(), 409);
    assert_eq!(denied.json::<Value>().await?["error"]["code"], "update_busy");
    release.notify_one();
    backend
        .poll(&run_path, |r| r["state"] == "succeeded")
        .await?;
    backend
        .post("/admin/shutdown-for-update", json!({}))
        .await?;
    backend.wait_for_exit().await?;

    let reopened = Backend::start(&data, &home).await?;
    assert_eq!(reopened.get(&run_path).await?["state"], "succeeded");
    reopened.stop().await
}

#[tokio::test]
async fn tray_quit_cancels_workers_supervisors_queues_and_approvals() -> Result<()> {
    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            if body["model"] == "approval" {
                return chat_sse(call("check", "run_command", json!({"command":"echo test"})));
            }
            let instructions = body["messages"][0]["content"].as_str().unwrap();
            if instructions.contains("execution worker") {
                return pending().await;
            }
            if last_chat_tool(&body).is_none() {
                return chat_sse(call(
                    "spawn",
                    "spawn_agent",
                    json!({"title":"Child","brief":"Wait."}),
                ));
            }
            chat_sse(Answer::Text("Waiting for the worker."))
        }),
    ))
    .await?;
    let tmp = tempfile::tempdir()?;
    let data = tmp.path().join("data");
    let home = tmp.path().join("excluded");
    let workspace = tmp.path().join("project");
    tokio::fs::create_dir(&workspace).await?;
    let backend = Backend::start(&data, &home).await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let boss_model = backend
        .add_model(&model.url, "boss", "chat_completions")
        .await?;
    let quick_model = backend
        .add_model(&model.url, "approval", "chat_completions")
        .await?;
    let boss = backend
        .post(
            "/chats/top/runs",
            json!({
                "request_id":"start","model_id":boss_model,"input":{"text":"Delegate."}
            }),
        )
        .await?;
    backend
        .poll(&format!("/runs/{}", id(&boss)), |r| {
            r["state"] == "waiting_workers"
        })
        .await?;

    let project = backend
        .post("/projects", json!({"title":"Quit test","root":workspace}))
        .await?;
    let chat = backend
        .post(
            "/chats",
            json!({"mode":"quick","project_id":id(&project),
        "settings":{"model_id":quick_model}}),
        )
        .await?;
    let submissions = format!("/chats/{}/runs", id(&chat));
    let first = backend
        .post(
            &submissions,
            json!({"request_id":"first","input":{"text":"Check."}}),
        )
        .await?;
    backend
        .poll(&format!("/runs/{}", id(&first)), |r| {
            r["state"] == "waiting_approval"
        })
        .await?;
    backend
        .post(
            &submissions,
            json!({"request_id":"second","input":{"text":"Next."}}),
        )
        .await?;
    // This worker's final report would normally create a fresh top run.
    let detached = backend.post("/chats/top/tasks",json!({
        "request_id":"unanchored","title":"Independent child","brief":"Wait.","model_id":boss_model
    })).await?;
    backend
        .poll(
            &format!("/runs/{}", detached["active_run_id"].as_str().unwrap()),
            |r| r["state"] == "running",
        )
        .await?;
    let before = backend.get("/state").await?;
    let runs = array(&before["runs"]);
    for state in ["running", "waiting_workers", "waiting_approval", "queued"] {
        assert!(
            runs.iter().any(|r| r["state"] == state),
            "missing fixture state {state}"
        );
    }
    assert_eq!(array(&before["approvals"]).len(), 1);
    backend.post("/admin/quit", json!({})).await?;
    backend.wait_for_exit().await?;
    assert!(!data.join("cancel-agents-on-quit").exists());

    let reopened = Backend::start(&data, &home).await?;
    let after = reopened.get("/state").await?;
    assert_eq!(array(&after["runs"]).len(), runs.len());
    for run in runs {
        assert_eq!(
            reopened.get(&format!("/runs/{}", id(run))).await?["state"],
            "cancelled"
        );
    }
    assert!(
        array(&after["tasks"])
            .iter()
            .all(|t| t["state"] == "cancelled")
    );
    assert!(array(&after["approvals"]).is_empty());
    assert_eq!(
        reopened.get("/responsibilities/keep-alive").await?["needed"],
        false
    );
    reopened.stop().await
}

#[tokio::test]
async fn interrupted_quit_is_completed_before_a_recoverable_run_can_restart() -> Result<()> {
    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|| pending::<axum::response::Response>()),
    ))
    .await?;
    let tmp = tempfile::tempdir()?;
    let data = tmp.path().join("data");
    let home = tmp.path().join("excluded");
    let backend = Backend::start(&data, &home).await?;
    let model_id = backend
        .add_model(&model.url, "fixture", "chat_completions")
        .await?;
    let run = backend
        .post(
            "/chats/top/runs",
            json!({
                "request_id":"interrupted-quit","input":{"text":"Wait."},"model_id":model_id
            }),
        )
        .await?;
    let path = format!("/runs/{}", id(&run));
    backend.poll(&path, |r| r["state"] == "running").await?;
    // Same durable marker an updated desktop leaves when retiring an old backend.
    tokio::fs::write(data.join("cancel-agents-on-quit"), b"").await?;
    backend.kill().await?;
    let reopened = Backend::start(&data, &home).await?;
    assert_eq!(reopened.get(&path).await?["state"], "cancelled");
    assert!(!data.join("cancel-agents-on-quit").exists());
    reopened.stop().await
}
