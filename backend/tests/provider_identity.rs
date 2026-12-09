mod support;

use anyhow::Result;
use axum::{Json, Router, http::HeaderMap, routing::post};
use serde_json::{Value, json};
use support::{Backend, Server, array, id, stream};

const FIXTURE_KEY: &str = "synthetic-test-value";

#[tokio::test]
async fn provider_replay_is_ordered_and_model_origin_has_explicit_credential_policy() -> Result<()>
{
    let original=Server::start(Router::new().route("/v1/responses",post(|headers:HeaderMap,Json(body):Json<Value>| async move {
        if cfg!(windows) {
            assert_eq!(headers["authorization"],format!("Bearer {FIXTURE_KEY}"));
        }
        assert_eq!(body["store"],false);
        let items=array(&body["input"]);
        let continuing=items.iter().any(|item|item["type"]=="function_call_output");
        let output=if continuing {
            let replay: Vec<_>=items.iter().filter_map(|item|item["id"].as_str()).collect();
            assert_eq!(replay,["rs_1","msg_1","rs_2","fc_1"]);
            assert_eq!(items.iter().find(|item|item["id"]=="msg_1").unwrap()["phase"],"commentary");
            vec![message("ordered replay passed")]
        } else {
            vec![
                json!({"type":"reasoning","id":"rs_1","summary":[],"encrypted_content":"sealed-1"}),
                json!({"type":"message","id":"msg_1","phase":"commentary","role":"assistant",
                      "content":[{"type":"output_text","text":"Checking available models."}]}),
                json!({"type":"reasoning","id":"rs_2","summary":[],"encrypted_content":"sealed-2"}),
                json!({"type":"function_call","id":"fc_1","call_id":"call_1","name":"list_models","arguments":"{}"}),
            ]
        };
        done(output)
    }))).await?;
    let replacement = Server::start(Router::new().route(
        "/v1/responses",
        post(|headers: HeaderMap, Json(body): Json<Value>| async move {
            assert!(!headers.contains_key("authorization"));
            assert!(!body["input"].to_string().contains("sealed-"));
            assert!(
                array(&body["input"])
                    .iter()
                    .any(|item| item["type"] == "function_call" && item["call_id"] == "call_1")
            );
            done(vec![message("canonical conversation passed")])
        }),
    ))
    .await?;
    let tmp = tempfile::tempdir()?;
    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("legacy")).await?;
    backend
        .put(
            "/summary-settings",
            json!({"automatic":false,"model_id":null}),
        )
        .await?;
    let mut spec = json!({"name":"Bindings","model":"fixture","url":format!("{}/v1",original.url),"wire":"responses"});
    let added = backend
        .post(
            "/models",
            json!({"spec":spec,"api_key":cfg!(windows).then_some(FIXTURE_KEY)}),
        )
        .await?;
    let entry = id(&added);
    assert!(
        !backend
            .get("/models")
            .await?
            .to_string()
            .contains(FIXTURE_KEY)
    );
    let first = backend
        .post(
            "/chats/top/runs",
            json!({"request_id":"first","model_id":entry,"input":{"text":"Run the check"}}),
        )
        .await?;
    let route = format!("/runs/{}", id(&first));
    assert_eq!(backend.poll(&route, done_run).await?["state"], "succeeded");

    let history = backend.get("/chats/top/messages").await?;
    assert!(!history.to_string().contains("sealed-"));
    spec["url"] = json!(format!("{}/v1", replacement.url));
    if cfg!(windows) {
        let refused = backend
            .client
            .put(format!("{}/models/{entry}", backend.url))
            .bearer_auth(&backend.token)
            .json(&json!({"spec":spec}))
            .send()
            .await?;
        assert_eq!(refused.status(), 409);
    }
    backend
        .put(
            &format!("/models/{entry}"),
            json!({"spec":spec,"clear_secret":true}),
        )
        .await?;
    let second=backend.post("/chats/top/runs",json!({"request_id":"second","model_id":entry,"input":{"text":"Continue using the updated model connection"}})).await?;
    assert_eq!(
        backend
            .poll(&format!("/runs/{}", id(&second)), done_run)
            .await?["state"],
        "succeeded"
    );
    backend.stop().await?;
    Ok(())
}

fn done_run(run: &Value) -> bool {
    matches!(run["state"].as_str(), Some("succeeded" | "failed"))
}

fn message(text: &str) -> Value {
    json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":text}]})
}

fn done(output: Vec<Value>) -> axum::response::Response {
    stream(
        vec![
            json!({"type":"response.completed","response":{"status":"completed","output":output}}),
        ],
        false,
    )
}
