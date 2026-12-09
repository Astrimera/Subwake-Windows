mod support;

use anyhow::Result;
use axum::{
    Json, Router,
    http::HeaderMap,
    response::IntoResponse,
    routing::{get, post},
};
use serde_json::{Value, json};
use support::{Answer, Backend, Server, array, chat_sse, id, stream};

const KEY: &str = "synthetic-service-key";

#[tokio::test]
async fn discovers_models_probes_real_wire_capabilities_and_routes_required_tasks() -> Result<()> {
    let provider=Server::start(Router::new()
        .route("/v1/models",get(|headers:HeaderMap|async move {
            check_key(&headers);
            Json(json!({"data":[{"id":"vision-model"},{"id":"vision-model"},{"id":"other-model"}]}))
        }))
        .route("/v1/chat/completions",post(|headers:HeaderMap,Json(body):Json<Value>|async move{
            check_key(&headers);
            model_reply(&body)
        }))).await?;
    let temp = tempfile::tempdir()?;
    let b = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    b.put(
        "/summary-settings",
        json!({"model_id":null,"automatic":false}),
    )
    .await?;
    let service = b
        .post(
            "/model-services",
            json!({"name":"Fixture","url":format!("{}/v1/chat/completions",provider.url),
        "api_key":cfg!(windows).then_some(KEY)}),
        )
        .await?;
    assert!(!service.to_string().contains(KEY));
    let path = format!("/model-services/{}/discover", id(&service));
    let discovered = b.get(&path).await?;
    assert_eq!(discovered["models"].as_array().unwrap().len(), 2);
    let register = format!("/model-services/{}/models", id(&service));
    let other=b.post(&register,json!({"spec":{"wire":"chat_completions","name":"Other","model":"other-model","stream":false}})).await?;
    let model_input = json!({"spec":{"wire":"chat_completions","name":"Vision","model":"vision-model","stream":false,
        "efforts":["high"]}});
    let model = b.post(&register, model_input.clone()).await?;
    assert_eq!(b.post(&register, model_input).await?["id"], model["id"]);
    assert_eq!(model["service_id"], id(&service));
    assert_eq!(
        b.get(&path).await?["models"][0]["registered_model_ids"],
        json!([id(&model)])
    );
    let caps = b
        .post(
            &format!("/models/{}/capabilities/probe", id(&model)),
            json!({}),
        )
        .await?;
    for key in ["text", "streaming", "tools", "vision", "effort:high"] {
        assert_eq!(caps["checks"][key]["status"], "verified", "{caps}");
    }
    let ch = b
        .post("/chats", json!({"settings":{"model_id":id(&other)}}))
        .await?;
    let task=b.post("/chats/top/tasks",json!({"request_id":"vision-provider","target_chat_id":id(&ch),"title":"Requires images",
        "brief":"Carry out the example","required_capabilities":["vision"]})).await?;
    let active = task["active_run_id"].as_str().unwrap();
    assert_eq!(
        b.get(&format!("/runs/{active}")).await?["model_id"],
        id(&model)
    );

    let path = format!("/models/{}/capabilities", id(&model));
    let override_input =
        json!({"overrides":{"vision":false,"streaming":false,"effort:high":false}});
    let updated = b.put(&path, override_input).await?;
    assert_eq!(updated["overrides"]["vision"], false);
    assert_eq!(
        b.get(&path).await?["checks"]["vision"]["status"],
        "verified"
    );
    let rejected = b
        .client
        .post(format!("{}/chats/top/tasks", b.url))
        .bearer_auth(&b.token)
        .json(
            &json!({"request_id":"disabled","target_chat_id":id(&ch),"title":"Now unavailable",
            "brief":"No eligible provider","required_capabilities":["vision"]}),
        )
        .send()
        .await?;
    assert_eq!(rejected.status(), 409);
    let rejected = b
        .client
        .post(format!("{}/chats/top/runs", b.url))
        .bearer_auth(&b.token)
        .json(
            &json!({"request_id":"disabled-effort","model_id":id(&model),"effort":"high",
            "input":{"text":"Use the disabled effort"}}),
        )
        .send()
        .await?;
    assert_eq!(rejected.status(), 400);
    b.stop().await?;
    Ok(())
}

#[tokio::test]
async fn saved_priorities_survive_restart_and_route_eligible_subtasks() -> Result<()> {
    async fn routed(b: &Backend, source: &str, key: &str, extra: Value) -> Result<String> {
        let mut body = json!({"request_id":key,"title":key,"brief":"Reply briefly."});
        body.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let task = b.post(&format!("/chats/{source}/tasks"), body).await?;
        let run = b
            .poll(
                &format!("/runs/{}", task["active_run_id"].as_str().unwrap()),
                finished,
            )
            .await?;
        assert_eq!(run["state"], "succeeded", "{run}");
        Ok(run["model_id"].as_str().unwrap().to_owned())
    }

    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|| async { chat_sse(Answer::Text("test reply")) }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let data = temp.path().join("data");
    let home = temp.path().join("unused");
    let b = Backend::start(&data, &home).await?;
    let first = b
        .add_model(&provider.url, "first", "chat_completions")
        .await?;
    let second = b
        .add_model(&provider.url, "second", "chat_completions")
        .await?;
    let empty = json!({"preferences":[null,null,null,null,null]});
    assert_eq!(b.get("/model-preferences").await?, empty);
    let choices = json!({"preferences":[null,second,null,first,null]});
    assert_eq!(b.put("/model-preferences", choices.clone()).await?, choices);
    for invalid in [
        json!([first, null, first, null, null]),
        json!([null, null, null, null, "missing"]),
        json!([first]),
        json!([null, null, null, null, null, null]),
    ] {
        let response = b
            .client
            .put(format!("{}/model-preferences", b.url))
            .bearer_auth(&b.token)
            .json(&json!({"preferences":invalid}))
            .send()
            .await?;
        assert!(response.status().is_client_error());
        assert_eq!(b.get("/model-preferences").await?, choices);
    }
    b.stop().await?;
    let b = Backend::start(&data, &home).await?;
    assert_eq!(
        b.get("/state").await?["model_preferences"],
        choices["preferences"]
    );

    let parent = b
        .post("/chats", json!({"settings":{"model_id":first}}))
        .await?;
    let source = id(&parent);
    assert_eq!(routed(&b, source, "ranked", json!({})).await?, second);
    assert_eq!(
        routed(&b, source, "explicit", json!({"model_id":first})).await?,
        first
    );
    let pinned = b
        .post("/chats", json!({"settings":{"model_id":first}}))
        .await?;
    b.patch("/chats/top", json!({"settings":{"model_id":first}}))
        .await?;
    assert_eq!(
        routed(&b, "top", "target", json!({"target_chat_id":id(&pinned)})).await?,
        first
    );
    b.put(
        &format!("/models/{first}/capabilities"),
        json!({"overrides":{"vision":true}}),
    )
    .await?;
    assert_eq!(
        routed(
            &b,
            source,
            "capable",
            json!({"required_capabilities":["vision"]})
        )
        .await?,
        first
    );

    b.delete(&format!("/models/{second}")).await?;
    assert_eq!(
        b.get("/model-preferences").await?["preferences"],
        json!([null, null, null, first, null])
    );
    assert_eq!(b.put("/model-preferences", empty.clone()).await?, empty);
    assert_eq!(
        b.get("/state").await?["model_preferences"],
        empty["preferences"]
    );
    b.stop().await?;
    Ok(())
}

#[tokio::test]
async fn switches_and_compacts_with_selected_provider_after_old_provider_disappears() -> Result<()>
{
    let old = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|| async { chat_sse(Answer::Text("recorded earlier work")) }),
    ))
    .await?;
    let new = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            let messages = &body["messages"];
            assert_eq!(body["model"], "small-window");
            assert!(
                messages.to_string().contains("historical-nonce-X39"),
                "{messages}"
            );
            if messages[0]["content"]
                .as_str()
                .unwrap()
                .contains("Summarize the earlier Subwake conversation")
            {
                chat_sse(Answer::Text(
                    "Retain historical-nonce-X39 for the user's follow-up.",
                ))
            } else {
                assert!(messages.to_string().contains("confirm the nonce"));
                chat_sse(Answer::Text("historical-nonce-X39 retained"))
            }
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let b = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    b.put(
        "/summary-settings",
        json!({"model_id":null,"automatic":false}),
    )
    .await?;
    let old_id = b
        .add_model(&old.url, "previous", "chat_completions")
        .await?;
    let new_id = b
        .post(
            "/models",
            json!({"spec":{"name":"Small","model":"small-window","wire":"chat_completions",
        "url":format!("{}/v1",new.url),"context_tokens":2048}}),
        )
        .await?;
    let first=b.post("/chats/top/runs",json!({"request_id":"first","model_id":old_id,"input":{
        "text":format!("historical-nonce-X39. {}", "Text from the earlier work. ".repeat(850))
    }})).await?;
    let first = b.poll(&format!("/runs/{}", id(&first)), finished).await?;
    assert_eq!(first["state"], "succeeded");
    drop(old);
    let second = b
        .post(
            "/chats/top/runs",
            json!({"request_id":"switch","model_id":id(&new_id),
        "input":{"text":"confirm the nonce"}}),
        )
        .await?;
    let second = b.poll(&format!("/runs/{}", id(&second)), finished).await?;
    assert_eq!(second["state"], "succeeded", "{second}");
    assert!(
        b.get("/chats/top/messages")
            .await?
            .to_string()
            .contains("historical-nonce-X39 retained")
    );
    b.stop().await?;
    Ok(())
}

#[tokio::test]
async fn capability_overrides_before_probe_succeed() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let b = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    let model = b
        .post(
            "/models",
            json!({"spec":{"name":"Unprobed","model":"unprobed-1","wire":"chat_completions",
                "url":"http://127.0.0.1:8800/v1","context_tokens":32768,"efforts":["low","high"]}}),
        )
        .await?;
    let model_id = id(&model);
    let updated = b
        .put(
            &format!("/models/{model_id}/capabilities"),
            json!({"overrides":{"tools":true,"effort:low":false}}),
        )
        .await?;
    assert_eq!(updated["overrides"]["tools"], true);
    assert_eq!(updated["overrides"]["effort:low"], false);
    assert_eq!(updated["checks"], json!({}));
    let read_back = b.get(&format!("/models/{model_id}/capabilities")).await?;
    assert_eq!(read_back["overrides"]["tools"], true);
    assert_eq!(read_back["overrides"]["effort:low"], false);
    b.stop().await?;
    Ok(())
}

fn check_key(headers: &HeaderMap) {
    if cfg!(windows) {
        assert_eq!(
            headers["authorization"].to_str().unwrap(),
            format!("Bearer {KEY}")
        );
    }
}

fn finished(run: &Value) -> bool {
    matches!(run["state"].as_str(), Some("succeeded" | "failed"))
}

fn model_reply(body: &Value) -> axum::response::Response {
    let messages = array(&body["messages"]);
    let last = messages.last().unwrap();
    let message = if last["role"] == "tool" {
        let tool: Value = serde_json::from_str(last["content"].as_str().unwrap()).unwrap();
        json!({"content":tool["token"]})
    } else if let Some(prompt) = last["content"]
        .as_str()
        .filter(|text| text.contains("Call subwake_echo_probe once"))
    {
        let value = prompt.split('\'').nth(1).unwrap();
        json!({"content":null,"tool_calls":[{"id":"call_probe","type":"function","function":{
            "name":"subwake_echo_probe","arguments":json!({"value":value}).to_string()
        }}]})
    } else if last["content"].is_array() {
        let names: Vec<_> = array(&last["content"])
            .iter()
            .filter_map(|v| v["image_url"]["url"].as_str())
            .map(|url| {
                [
                    ("GN4y", "RED"),
                    ("GPgOS", "GREEN"),
                    ("GMQl", "BLUE"),
                    ("O3NQQ", "YELLOW"),
                ]
                .into_iter()
                .find(|(prefix, _)| url.contains(prefix))
                .unwrap()
                .1
            })
            .collect();
        assert_eq!(names.len(), 2);
        json!({"content":names.join(" ")})
    } else {
        let prompt = last["content"].as_str().unwrap();
        let marker = prompt
            .split_once("nothing else: ")
            .map_or("completed", |(_, marker)| marker);
        json!({"content":marker})
    };
    let reason = if message["tool_calls"].is_array() {
        "tool_calls"
    } else {
        "stop"
    };
    if body["stream"] == true {
        stream(
            vec![json!({"choices":[{"delta":message,"finish_reason":reason}]})],
            true,
        )
    } else {
        Json(json!({"choices":[{"message":message,"finish_reason":reason}]})).into_response()
    }
}
