mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, call, id, responses_sse};

#[tokio::test]
async fn persistent_wait_survives_restart_and_steering_restores_a_single_turn() -> Result<()> {
    for mode in ["codex", "subwake"] {
        let dir = tempfile::tempdir()?;
        let data = dir.path().join("data");
        let home = dir.path().join("home");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let captured = requests.clone();
        let server = Server::start(Router::new().route(
            "/v1/responses",
            post(move |Json(body): Json<Value>| {
                let count = {
                    let mut requests = captured.lock().unwrap();
                    requests.push(body);
                    requests.len()
                };
                async move {
                    responses_sse(match count {
                        1 => call(
                            "first",
                            "update_up_next",
                            json!({"status":"check job","result_ready":true}),
                        ),
                        2 => call("clock", "sleep", json!({"duration_ms":90000})),
                        5 => call("cancel", "sleep", json!({"duration_ms":90000})),
                        _ => Answer::Text("done"),
                    })
                }
            }),
        ))
        .await?;
        let backend = Backend::start(&data, &home).await?;
        backend
            .put("/summary-settings", json!({"automatic":false}))
            .await?;
        let model=backend.post("/models",json!({"spec":{
            "model":"gpt-6.3-astra","name":"Astra","wire":"responses","url":format!("{}/v1",server.url),
            "persistent_mode":"local","efforts":["high","persistent"],"persistent_instructions":"UNIQUE_TEST_MARKER","context_tokens":272000
        }})).await?;
        let settings = |level: &str| json!({"agent_mode":mode,"model_id":id(&model),"effort":level,"task_precision":"proactive"});
        let chat = backend
            .post(
                "/chats",
                json!({"mode":"quick","settings":settings("persistent")}),
            )
            .await?;
        let path = format!("/chats/{}", id(&chat));
        let input = |text: &str| json!({"request_id":text,"input":{"text":text}});
        let run = backend
            .post(&format!("{path}/runs"), input("start"))
            .await?;
        let url = format!("/runs/{}", id(&run));
        let rest = backend.poll(&url, |r| r["rest_until"].is_i64()).await?;
        assert_eq!(rest["state"], "queued");
        assert_eq!(rest["up_next"], "check job");
        assert_eq!(rest["result_ready"], true);
        backend.stop().await?;
        let backend = Backend::start(&data, &home).await?;
        let stale = backend
            .post(&format!("{url}/wake"), json!({"rest_until":0}))
            .await?;
        assert_eq!(stale["rest_until"], rest["rest_until"]);
        assert_eq!(requests.lock().unwrap().len(), 2);
        backend
            .post(&format!("{url}/steer"), input("STEER_MARKER"))
            .await?;
        let done = backend.poll(&url, |r| r["state"] == "succeeded").await?;
        assert!(done["rest_until"].is_null() && done["up_next"].is_null());
        backend
            .patch(&path, json!({"settings":settings("high")}))
            .await?;
        let normal = backend
            .post(&format!("{path}/runs"), input("ordinary"))
            .await?;
        backend
            .poll(&format!("/runs/{}", id(&normal)), |r| {
                r["state"] == "succeeded"
            })
            .await?;
        {
            let requests = requests.lock().unwrap();
            assert_eq!(requests.len(), 4);
            for (i, body) in requests.iter().enumerate() {
                let enabled = i < 3;
                assert_eq!(
                    body["reasoning"]["effort"],
                    if enabled { "disabled" } else { "high" }
                );
                assert_eq!(
                    body.to_string().matches("UNIQUE_TEST_MARKER").count(),
                    usize::from(enabled)
                );
                assert_eq!(
                    support::array(&body["tools"])
                        .iter()
                        .any(|t| t["name"] == "sleep"),
                    enabled
                );
            }
            let resumed = requests[2].to_string();
            assert!(resumed.contains("elapsed_ms"));
            assert_eq!(resumed.matches("STEER_MARKER").count(), 1);
        }
        backend
            .patch(&path, json!({"settings":settings("persistent")}))
            .await?;
        let last = backend.post(&format!("{path}/runs"), input("last")).await?;
        let url = format!("/runs/{}", id(&last));
        backend.poll(&url, |r| r["rest_until"].is_i64()).await?;
        backend.post(&format!("{url}/cancel"), json!({})).await?;
        let cancelled = backend.post(&format!("{url}/wake"), json!({})).await?;
        assert_eq!(cancelled["state"], "cancelled");
        assert!(cancelled["rest_until"].is_null());
        backend.stop().await?;
        assert_eq!(requests.lock().unwrap().len(), 5);
    }
    Ok(())
}
