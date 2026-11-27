mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use support::{Answer, Backend, Server, call, chat_sse, id};

#[tokio::test]
async fn a_run_finishes_beyond_the_old_step_limit() -> Result<()> {
    let calls = Arc::new(AtomicUsize::new(0));
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post({
            let calls = calls.clone();
            move |Json(_): Json<Value>| {
                let step = calls.fetch_add(1, Ordering::Relaxed);
                async move {
                    chat_sse(if step < 97 {
                        call("models", "list_models", json!({}))
                    } else {
                        Answer::Text("The fixture run finished.")
                    })
                }
            }
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    backend
        .add_model(&provider.url, "fixture", "chat_completions")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let run = backend
        .post(
            "/chats/top/runs",
            json!({"request_id":"long-run","max_steps":1,
        "input":{"text":"Finish the isolated long-run fixture."}}),
        )
        .await?;
    let result = backend
        .poll(&format!("/runs/{}", id(&run)), |run| {
            matches!(run["state"].as_str(), Some("succeeded" | "failed"))
        })
        .await?;
    assert_eq!(result["state"], "succeeded", "{result}");
    assert_eq!(result["steps"], 98);
    assert_eq!(result["max_steps"], 0);
    backend.stop().await?;
    Ok(())
}
