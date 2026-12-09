mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, chat_sse, id};

#[tokio::test]
async fn installer_seed_sets_coordinator_name_everywhere_and_injects_identity() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let data_dir = dir.path().join("data");
    let home_dir = dir.path().join("home");
    std::fs::create_dir_all(&data_dir)?;
    std::fs::create_dir_all(&home_dir)?;

    // Simulate installer writing coordinator-profile.json before first startup.
    std::fs::write(
        data_dir.join("coordinator-profile.json"),
        serde_json::to_vec(&json!({
            "name": "阿醒",
            "coordinator_name": "阿醒",
            "configured_at": 1_700_000_000_000i64,
            "source": "installer"
        }))?,
    )?;

    let seen_prompts: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_prompts_srv = seen_prompts.clone();
    let model_server = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let prompts = seen_prompts_srv.clone();
            async move {
                if let Some(sys) = body["messages"][0]["content"].as_str() {
                    prompts.lock().unwrap().push(sys.to_owned());
                }
                chat_sse(Answer::Text("你好，我是阿醒，已收到你的消息。"))
            }
        }),
    ))
    .await?;

    let backend = Backend::start(&data_dir, &home_dir).await?;

    // 1. Capabilities + /state + /coordinator-profile + top chat title all reflect custom name
    let caps = backend.get("/capabilities").await?;
    assert!(
        array(&caps["features"])
            .iter()
            .any(|v| v.as_str() == Some("coordinator_profile"))
    );

    let state = backend.get("/state").await?;
    assert_eq!(state["coordinator_name"].as_str(), Some("阿醒"));
    assert_eq!(state["coordinator_profile"]["name"].as_str(), Some("阿醒"));
    let top_chat = array(&state["chats"])
        .iter()
        .find(|c| c["id"].as_str() == Some("top"))
        .expect("top chat in /state");
    assert_eq!(top_chat["title"].as_str(), Some("阿醒"));

    let profile = backend.get("/coordinator-profile").await?;
    assert_eq!(profile["name"].as_str(), Some("阿醒"));

    // 2. Register a model and send a turn to top coordinator; verify <coordinator_identity> injection
    let model_id = backend
        .add_model(&model_server.url, "mock-coord", "chat_completions")
        .await?;

    let submitted = backend
        .post(
            "/chats/top/runs",
            json!({
                "request_id": "req-identity-1",
                "model_id": model_id,
                "input": { "text": "你是谁？", "files": [] }
            }),
        )
        .await?;
    let run_id = id(&submitted).to_owned();
    let final_run = backend
        .poll(&format!("/runs/{run_id}"), |r| {
            matches!(
                r["state"].as_str(),
                Some("succeeded" | "failed" | "cancelled")
            )
        })
        .await?;
    assert_eq!(final_run["state"].as_str(), Some("succeeded"));

    let prompts = seen_prompts.lock().unwrap().clone();
    assert!(!prompts.is_empty(), "expected at least one coordinator LLM call");
    assert!(prompts[0].contains("<coordinator_identity>"));
    assert!(prompts[0].contains("阿醒"));

    // 3. Reject invalid coordinator names (empty / control chars / > 32 chars)
    for bad in ["   ", "bad\nname", &"字".repeat(33)] {
        let resp = backend
            .client
            .put(format!("{}/coordinator-profile", backend.url))
            .bearer_auth(&backend.token)
            .json(&json!({ "name": bad }))
            .send()
            .await?;
        assert_eq!(
            resp.status(),
            reqwest::StatusCode::BAD_REQUEST,
            "expected 400 for invalid name {bad:?}"
        );
    }

    // 4. Rename via PUT /coordinator-profile updates DB, top chat title, and on-disk seed file
    let renamed = backend
        .put("/coordinator-profile", json!({ "name": "小舟" }))
        .await?;
    assert_eq!(renamed["name"].as_str(), Some("小舟"));
    assert!(renamed["revision"].as_i64().unwrap_or(0) >= 1);

    let top_after = backend.get("/chats/top").await?;
    assert_eq!(top_after["title"].as_str(), Some("小舟"));

    let disk_seed: Value =
        serde_json::from_slice(&std::fs::read(data_dir.join("coordinator-profile.json"))?)?;
    assert_eq!(disk_seed["name"].as_str(), Some("小舟"));

    Ok(())
}

#[tokio::test]
async fn reinstall_with_newer_seed_overrides_existing_coordinator_name() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let data_dir = dir.path().join("data");
    let home_dir = dir.path().join("home");
    std::fs::create_dir_all(&data_dir)?;
    std::fs::create_dir_all(&home_dir)?;

    {
        let backend = Backend::start_with_env(
            &data_dir,
            &home_dir,
            &[
                ("SUBWAKE_COORDINATOR_NAME", "星海"),
                ("SUBWAKE_COORDINATOR_CONFIGURED_AT", "1000"),
            ],
        )
        .await?;
        let state = backend.get("/state").await?;
        assert_eq!(state["coordinator_name"].as_str(), Some("星海"));
        let top = backend.get("/chats/top").await?;
        assert_eq!(top["title"].as_str(), Some("星海"));

        backend.stop().await?;
    }

    // Simulate re-running the installer with a new coordinator name & newer timestamp
    std::fs::write(
        data_dir.join("coordinator-profile.json"),
        serde_json::to_vec(&json!({
            "name": "启明",
            "coordinator_name": "启明",
            "configured_at": 9_999_999_999_999i64,
            "source": "installer"
        }))?,
    )?;

    let backend = Backend::start(&data_dir, &home_dir).await?;
    let state = backend.get("/state").await?;
    assert_eq!(state["coordinator_name"].as_str(), Some("启明"));
    let top = backend.get("/chats/top").await?;
    assert_eq!(top["title"].as_str(), Some("启明"));

    Ok(())
}
