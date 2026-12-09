mod support;

use anyhow::Result;
use axum::{Router, http::StatusCode, routing::post};
use serde_json::json;
use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};
use support::{Answer, Backend, Server, array, chat_sse, id};

#[tokio::test]
async fn only_work_sharing_the_limited_service_backs_off() -> Result<()> {
    let limited = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|| async { (StatusCode::TOO_MANY_REQUESTS, [("retry-after", "120")]) }),
    ))
    .await?;
    let healthy = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|| async { chat_sse(Answer::Text("healthy run completed")) }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let data = temp.path().join("data");
    let backend = Backend::start(&data, &temp.path().join("excluded")).await?;
    backend
        .put("/summary-settings", json!({"automatic": false}))
        .await?;
    let service = backend
        .post(
            "/model-services",
            json!({"name": "limited", "url": format!("{}/v1", limited.url)}),
        )
        .await?;
    let path = format!("/model-services/{}/models", id(&service));
    let a = backend
        .post(
            &path,
            json!({"spec": {"wire":"chat_completions","name":"A","model":"a"}}),
        )
        .await?;
    let sibling = backend
        .post(
            &path,
            json!({"spec": {"wire":"chat_completions","name":"A2","model":"a2"}}),
        )
        .await?;
    let b = backend
        .add_model(&healthy.url, "B", "chat_completions")
        .await?;
    let mut ids = Vec::new();
    for (name, model) in [
        ("explicit", Some(id(&a))),
        ("sibling", Some(id(&sibling))),
        ("inherited", None),
        ("healthy", Some(b.as_str())),
    ] {
        let work = backend
            .post(
                "/responsibilities",
                json!({
                    "request_id": name,
                    "plan": {"title":name, "objective":"check availability", "deliverable":"report",
                             "trigger":{"kind":"interval","minutes":15}, "model_id":model}
                }),
            )
            .await?;
        ids.push(id(&work).to_owned());
    }
    let failed = backend
        .post(
            "/chats/top/runs",
            json!({
                "request_id": "ordinary-run", "model_id": id(&a), "input": {"text": "check"}
            }),
        )
        .await?;
    backend
        .poll(&format!("/runs/{}", id(&failed)), |v| {
            v["state"] == "failed"
        })
        .await?;
    let work = backend.get("/responsibilities").await?;
    for item in array(&work["items"]) {
        let limited = item["limited_until"].as_i64().is_some_and(|v| v > 0);
        assert_eq!(limited, id(item) != ids[3], "{item}");
    }

    // Advance the independent schedule and require a completed turn during the cooldown.
    let pool = SqlitePool::connect_with(
        SqliteConnectOptions::new().filename(data.join("subwake.sqlite3")),
    )
    .await?;
    sqlx::query("UPDATE responsibilities SET next_at=1 WHERE id=?")
        .bind(&ids[3])
        .execute(&pool)
        .await?;
    pool.close().await;
    backend
        .poll("/responsibilities", |v| {
            array(&v["items"])
                .iter()
                .any(|item| id(item) == ids[3] && item["runs"][0]["run_state"] == "succeeded")
        })
        .await?;
    backend.stop().await
}
