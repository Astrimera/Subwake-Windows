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

async fn fixture_run(b: &Backend, chat: &Value, body: Value) -> Result<Value> {
    let run = b.post(&format!("/chats/{}/runs", id(chat)), body).await?;
    b.poll(&format!("/runs/{}", id(&run)), finished).await
}

#[tokio::test]
async fn text_only_turns_omit_tools_and_reject_unsolicited_calls_in_both_engines() -> Result<()> {
    let handler = |Json(body): Json<Value>| async move {
        let chat = body["messages"].is_array();
        let level = if chat { &body["reasoning_effort"] } else { &body["reasoning"]["effort"] };
        if ["tools", "tool_choice", "parallel_tool_calls"].iter().any(|key| body.get(*key).is_some())
            || !matches!(level.as_str(), Some("high" | "low"))
            || (chat && body["stream_options"] != json!({"include_usage":true}))
            || (!chat && body.get("stream_options").is_some())
        {
            return (axum::http::StatusCode::BAD_REQUEST, "unexpected wire fields").into_response();
        }
        if level == "low" {
            let call = support::call("unsolicited", "list_files", json!({}));
            return if chat { chat_sse(call) } else { support::responses_sse(call) };
        }
        if chat {
            stream(vec![
                json!({"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}),
                json!({"choices":[],"usage":{"prompt_tokens":71,"completion_tokens":8}}),
            ], true)
        } else {
            support::responses_sse(Answer::Text("ok"))
        }
    };
    let server = Server::start(Router::new()
        .route("/v1/chat/completions", post(handler))
        .route("/v1/responses", post(handler))).await?;
    let dir = tempfile::tempdir()?;
    let b = Backend::start(&dir.path().join("data"), &dir.path().join("home")).await?;
    b.put("/summary-settings", json!({"automatic":false})).await?;
    for wire in ["chat_completions", "responses"] {
        let model = b.post("/models", json!({"spec":{
            "name":wire,"model":wire,"wire":wire,"url":format!("{}/v1",server.url),
            "efforts":["low","high"],"default_reasoning_level":"high"
        }})).await?;
        b.put(&format!("/models/{}/capabilities", id(&model)), json!({"overrides":{"tools":false}})).await?;
        for mode in ["subwake", "codex"] {
            let chat = b.post("/chats", json!({"mode":"quick","settings":{
                "model_id":id(&model),"agent_mode":mode
            }})).await?;
            let result = fixture_run(&b, &chat, json!({"request_id":"default","input":{"text":"hi"}})).await?;
            assert_eq!(result["state"], "succeeded", "{mode} {wire} {result}");
            if wire == "chat_completions" {
                let events = b.replay_successful_run(id(&result)).await?;
                assert!(events.iter().any(|e| e["kind"] == "model.completed"
                    && e["data"]["usage"]["prompt_tokens"] == 71));
            }
            let denied = fixture_run(&b, &chat, json!({
                "request_id":"override","effort":"low","input":{"text":"hello"},"step_budget":1
            })).await?;
            assert_eq!(denied["state"], "failed", "{mode} {wire} {denied}");
            assert_eq!(denied["steps"], 0);
            assert!(denied["error"].as_str().unwrap_or_default().contains("tools were disabled"), "{denied}");
        }
    }
    b.stop().await
}

#[tokio::test]
async fn stream_usage_negotiates_once_per_binding_and_preserves_the_prompt() -> Result<()> {
    use std::sync::{Arc, Mutex};
    let calls = Arc::new(Mutex::new(Vec::new()));
    let seen = calls.clone();
    let server = Server::start(Router::new().route("/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let unrelated = body["model"] == "strict";
            let usage = body["stream_options"]["include_usage"] == true;
            seen.lock().unwrap().push(body);
            async move {
                if usage {
                    let param = if unrelated { "temperature" } else { "stream_options.include_usage" };
                    (axum::http::StatusCode::BAD_REQUEST, Json(json!({"error":{
                        "message":"parameter not available","code":"unsupported_parameter","param":param
                    }}))).into_response()
                } else {
                    chat_sse(Answer::Text("ok"))
                }
            }
        }))).await?;
    let dir = tempfile::tempdir()?;
    let b = Backend::start(&dir.path().join("data"), &dir.path().join("home")).await?;
    b.put("/summary-settings", json!({"automatic":false})).await?;
    for name in ["legacy", "strict"] {
        let model = b.add_model(&server.url, name, "chat_completions").await?;
        for mode in ["codex", "subwake"] {
            let chat = b.post("/chats", json!({"mode":"quick","settings":{
                "model_id":model,"agent_mode":mode
            }})).await?;
            let result = fixture_run(&b, &chat, json!({"request_id":"test","input":{"text":"hello"}})).await?;
            assert_eq!(result["state"], if name == "legacy" { "succeeded" } else { "failed" }, "{result}");
        }
    }
    {
        let mut sent = calls.lock().unwrap();
        assert_eq!(sent.len(), 5);
        assert_eq!(sent[0].as_object_mut().unwrap().remove("stream_options"), Some(json!({"include_usage":true})));
        assert_eq!(sent[0], sent[1]);
        assert!(sent[2].get("stream_options").is_none());
        assert!(sent[3..].iter().all(|body| body["stream_options"]["include_usage"] == true));
    }
    b.stop().await
}

#[tokio::test]
async fn temporary_responses_rejections_keep_the_upstream_error_and_leave_chat_usable() -> Result<()> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
    let calls = Arc::new(AtomicUsize::new(0));
    let seen = calls.clone();
    let server = Server::start(Router::new()
        .route("/v1/chat/completions", post(|| async { chat_sse(Answer::Text("ok")) }))
        .route("/v1/responses", post(move || {
            seen.fetch_add(1, Ordering::Relaxed);
            async {
                (axum::http::StatusCode::BAD_REQUEST, Json(json!({"error":{
                    "param":"reasoning.effort","code":"unsupported_value","message":"fixture effort rejected"
                }})))
            }
        }))).await?;
    let dir = tempfile::tempdir()?;
    let b = Backend::start(&dir.path().join("data"), &dir.path().join("home")).await?;
    b.put("/summary-settings", json!({"automatic":false})).await?;
    for mode in ["subwake", "codex"] {
        let model = b.post("/models", json!({"spec":{
            "name":mode,"model":"gpt-6.3-astra","wire":"chat_completions",
            "url":format!("{}/v1/chat/completions",server.url),"efforts":["high"]
        }})).await?;
        let settings = json!({"mode":"quick","settings":{"model_id":id(&model),"agent_mode":mode}});
        let chat = b.post("/chats", settings.clone()).await?;
        let audio = b.post(&format!("/chats/{}/files",id(&chat)), json!({
            "name":"sample.wav","data_base64":STANDARD.encode(b"RIFF1234WAVE synthetic sample")
        })).await?;
        for (effort, files) in [("persistent", vec![]), ("high", vec![id(&audio)])] {
            let result = fixture_run(&b, &chat, json!({
                "request_id":effort,"effort":effort,"input":{"text":"test","files":files}
            })).await?;
            assert_eq!(result["state"], "failed", "{result}");
            assert!(result["error"].as_str().unwrap_or_default().contains("fixture effort rejected"), "{result}");
        }
        let repeat = fixture_run(&b, &chat, json!({
            "request_id":"repeat","effort":"high","input":{"text":"retry","files":[id(&audio)]}
        })).await?;
        assert_eq!(repeat["state"], "failed");
        let text_chat = b.post("/chats", settings).await?;
        let text = fixture_run(&b, &text_chat, json!({
            "request_id":"text","effort":"high","input":{"text":"test"}
        })).await?;
        assert_eq!(text["state"], "succeeded", "{text}");
    }
    assert_eq!(calls.load(Ordering::Relaxed), 4);
    b.stop().await
}

#[tokio::test]
async fn rejected_effort_retries_only_the_current_run_on_the_same_model() -> Result<()> {
    use std::sync::{Arc, Mutex};
    use tokio::sync::Notify;
    let seen = Arc::new(Mutex::new(Vec::new()));
    let (arrived, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let calls = seen.clone();
    let (ready, gate) = (arrived.clone(), release.clone());
    let provider = Server::start(Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let (ready, gate) = (ready.clone(), gate.clone());
            let n = {
                let mut calls = calls.lock().unwrap();
                calls.push((body["model"].clone(), body["reasoning"]["effort"].clone()));
                calls.len()
            };
            async move {
                if body["reasoning"]["effort"] != "ultra" {
                    return support::responses_sse(Answer::Text("ok"));
                }
                if n == 7 {
                    ready.notify_one();
                    gate.notified().await;
                }
                let message =
                    "Invalid value: 'ultra'. Supported values are: 'low', 'high', and 'max'.";
                if n == 4 {
                    return stream(
                        vec![json!({"type":"response.failed","response":{"error":{
                            "code":"invalid_enum_value","param":"reasoning.effort","message":message
                        }}})],
                        false,
                    );
                }
                (
                    axum::http::StatusCode::BAD_REQUEST,
                    Json(json!({"detail":format!(
                        "[ReasoningEffortParam] [reasoning.effort] [invalid_enum_value] {message}"
                    )})),
                )
                    .into_response()
            }
        }),
    ))
    .await?;
    let dir = tempfile::tempdir()?;
    let b = Backend::start(&dir.path().join("data"), &dir.path().join("home")).await?;
    b.put("/summary-settings", json!({"automatic":false}))
        .await?;
    let model = b.post("/models", json!({"spec":{
        "name":"Effort fixture","model":"fixture","wire":"responses","url":format!("{}/v1",provider.url),
        "efforts":["high","max","ultra"],"context_tokens":500000
    }})).await?;
    for (index, mode) in ["subwake", "codex", "codex", "subwake"].iter().enumerate() {
        let chat = b
            .post(
                "/chats",
                json!({"mode":"quick","settings":{
                    "model_id":id(&model),"agent_mode":mode,"effort":"ultra"
                }}),
            )
            .await?;
        let path = format!("/chats/{}", id(&chat));
        if index >= 1 {
            // Explicit override exercises a fresh provider rejection, including
            // the SSE error and concurrent model-switch paths below.
            b.put(
                &format!("/models/{}/capabilities", id(&model)),
                json!({"overrides":{"effort:ultra":true, "effort:max":index != 2}}),
            )
            .await?;
        }
        let run = b.post(&format!("{path}/runs"),json!({
            "request_id":format!("reject-{index}"),"input":{"text":"fixture"},"step_budget":1
        })).await?;
        let run_path = format!("/runs/{}", id(&run));
        if index == 3 {
            tokio::time::timeout(std::time::Duration::from_secs(8), arrived.notified()).await?;
            b.patch(
                &format!("{run_path}/model"),
                json!({"model_id":id(&model),"effort":"high"}),
            )
            .await?;
            release.notify_one();
        }
        let result = b
            .poll(&run_path, |r| {
                r["state"] == "succeeded" || r["state"] == "failed"
            })
            .await?;
        assert_eq!(result["model_id"], id(&model));
        assert_eq!(b.get(&path).await?["settings"]["effort"], "ultra");
        if index == 2 {
            assert_eq!(result["state"], "failed");
            assert_eq!(result["effort"], "ultra");
            assert_eq!(result["steps"], 0);
            continue;
        }
        assert_eq!(result["state"], "succeeded", "{result}");
        assert_eq!(result["effort"], if index == 3 { "high" } else { "max" });
        assert_eq!(result["steps"], 1);
        let events = b.replay_successful_run(id(&run)).await?;
        assert_eq!(
            events
                .iter()
                .filter(|e| e["kind"] == "run.model_selected"
                    && e["data"]["fallback_from"] == "ultra"
                    && e["data"]["effort"] == "max")
                .count(),
            usize::from(index != 3)
        );
        if index == 0 {
            let again = b.post(&format!("{path}/runs"),json!({
                "request_id":"second-without-reprobe","input":{"text":"follow up"},"step_budget":1
            })).await?;
            let next = b.poll(&format!("/runs/{}",id(&again)), |r|r["state"]=="succeeded").await?;
            assert_eq!(next["effort"], "max");
            assert_eq!(b.get(&path).await?["settings"]["effort"], "ultra");
        }
    }
    let expected = ["ultra", "max", "max", "ultra", "max", "ultra", "ultra", "high"]
        .map(|level| (json!("fixture"), json!(level)));
    assert_eq!(*seen.lock().unwrap(), expected);
    b.stop().await
}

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
                assert!(messages.to_string().contains("Retain historical-nonce-X39 for the user's follow-up."));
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
    // The initial provider must fit the uncompressed transcript plus the
    // coordinator's tool catalog. Only the replacement should force compaction.
    let previous = b.post("/models", json!({"spec":{
        "name":"previous","model":"previous","wire":"chat_completions",
        "url":format!("{}/v1", old.url),"context_tokens":131072
    }})).await?;
    let old_id = id(&previous);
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
    assert_eq!(first["state"], "succeeded", "{first}");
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
