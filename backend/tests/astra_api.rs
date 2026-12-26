mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, chat_sse, id, responses_sse, stream};

async fn run(b: &Backend, chat: &str, body: Value) -> Result<Value> {
    let run = b.post(&format!("/chats/{chat}/runs"), body).await?;
    let done = b
        .poll(&format!("/runs/{}", id(&run)), |r| {
            matches!(
                r["state"].as_str(),
                Some("failed" | "succeeded" | "cancelled")
            )
        })
        .await?;
    assert_eq!(done["state"], "succeeded", "{done}");
    Ok(done)
}

#[tokio::test]
async fn default_is_durable_and_distinct_from_model_ranking_and_explicit_choices() -> Result<()> {
    let server = Server::start(Router::new().route(
        "/v1/responses",
        post(|| async { responses_sse(Answer::Text("ok")) }),
    ))
    .await?;
    let dir = tempfile::tempdir()?;
    let (data, home) = (dir.path().join("data"), dir.path().join("home"));
    let b = Backend::start(&data, &home).await?;
    b.put("/summary-settings", json!({"automatic":false}))
        .await?;
    let first = b.add_model(&server.url, "first", "responses").await?;
    let second = b.add_model(&server.url, "second", "responses").await?;
    let prefs = json!({"preferences":[first,null,null,null,null]});
    b.put("/model-preferences", prefs.clone()).await?;
    let endpoint = "/model-preferences/default";
    assert!(
        b.put(endpoint, json!({"model_id":"not-present"}))
            .await
            .is_err()
    );
    assert!(b.put(endpoint, json!({})).await.is_err());
    b.put(endpoint, json!({"model_id":second})).await?;
    b.stop().await?;
    let b = Backend::start(&data, &home).await?;
    assert_eq!(b.get("/state").await?["default_model_id"], second);
    assert_eq!(b.get("/model-preferences").await?, prefs);
    let chat = b.post("/chats", json!({"mode":"quick"})).await?;
    let msg = |rid: &str| json!({"request_id":rid,"input":{"text":"test"}});
    assert_eq!(run(&b, id(&chat), msg("auto")).await?["model_id"], second);
    let mut direct = msg("explicit");
    direct["model_id"] = json!(first);
    assert_eq!(run(&b, id(&chat), direct).await?["model_id"], first);
    let pinned = b
        .post(
            "/chats",
            json!({"mode":"quick","settings":{"model_id":first}}),
        )
        .await?;
    assert_eq!(run(&b, id(&pinned), msg("pin")).await?["model_id"], first);
    b.put(endpoint, json!({"model_id":null})).await?;
    assert!(b.get("/state").await?["default_model_id"].is_null());
    b.put(endpoint, json!({"model_id":second})).await?;
    b.delete(&format!("/models/{second}")).await?;
    assert!(b.get("/state").await?["default_model_id"].is_null());
    assert_eq!(
        run(&b, id(&chat), msg("fallback")).await?["model_id"],
        first
    );
    b.stop().await
}

#[tokio::test]
async fn astra_native_clock_and_ordered_stateless_replay_work_in_both_modes() -> Result<()> {
    for mode in ["codex", "subwake"] {
        let captured = Arc::new(Mutex::new(Vec::new()));
        let seen = captured.clone();
        let history = json!([
            {"type":"reasoning_deadline","id":"rd_1","deadline":"2026-12-30T12:00:00Z","reason":"activated"},
            {"type":"current_time_reminder","id":"ct_1","current_time":"2026-12-29T12:00:00Z"},
            {"type":"clock_call","id":"clk_1","call_id":"clock_1"},
            {"type":"clock_call_output","call_id":"clock_1","output":"2026-12-29T12:01:00Z"},
            {"type":"reasoning","id":"r_1","encrypted_content":"opaque-history","summary":[]},
            {"type":"message","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"Checking."}]},
            {"type":"function_call","call_id":"time","name":"current_time","arguments":"{}"}
        ]);
        let previous = history.clone();
        let server=Server::start(Router::new().route("/v1/responses",post(move |Json(body):Json<Value>| {
            let first = {let mut seen=seen.lock().unwrap(); seen.push(body); seen.len()==1};
            let output=previous.clone();
            async move {
                if first {stream(vec![json!({"type":"response.completed","response":{"status":"completed","output":output,
                    "usage":{"input_tokens":10,"output_tokens":4}}})],false)}
                else {responses_sse(Answer::Text("Done."))}
            }
        }))).await?;
        let dir = tempfile::tempdir()?;
        let b = Backend::start(&dir.path().join("data"), &dir.path().join("home")).await?;
        b.put("/summary-settings", json!({"automatic":false}))
            .await?;
        let model=b.post("/models",json!({"spec":{
            "name":"Astra","model":"gpt-6.3-astra","wire":"responses","url":format!("{}/v1",server.url),
            "efforts":["high","max","ultra"]
        }})).await?;
        assert_eq!(
            model["spec"]["efforts"],
            json!(["high", "max", "persistent"])
        );
        assert_eq!(model["spec"]["context_tokens"], 272000);
        assert_eq!(model["spec"]["image_input"], true);
        let chat = b
            .post(
                "/chats",
                json!({"mode":"quick","settings":{"agent_mode":mode,"model_id":id(&model)}}),
            )
            .await?;
        run(
            &b,
            id(&chat),
            json!({"request_id":"clock","effort":"persistent","input":{"text":"Read the time."}}),
        )
        .await?;
        let requests = captured.lock().unwrap().clone();
        assert_eq!(requests.len(), 2);
        for body in &requests {
            assert_eq!(
                body["reasoning"],
                json!({"experimental":{"persistent":{"deadline":"24h"}}})
            );
            assert_eq!(body["store"], false);
            assert!(array(&body["include"]).contains(&json!("reasoning.encrypted_content")));
            assert_eq!(
                array(&body["tools"])
                    .iter()
                    .filter(|t| t["type"] == "clock")
                    .count(),
                1
            );
        }
        let replay = array(&requests[1]["input"]);
        let at = replay
            .iter()
            .position(|m| m["type"] == "reasoning_deadline")
            .expect("deadline replayed");
        for (i, item) in array(&history).iter().enumerate() {
            for (k, v) in item.as_object().unwrap() {
                assert_eq!(&replay[at + i][k], v, "{mode} replay field {k} in item {i}");
            }
        }
        assert!(
            replay
                .iter()
                .any(|it| it["type"] == "function_call_output" && it["call_id"] == "time")
        );
        let transcript = b.get(&format!("/chats/{}/messages", id(&chat))).await?;
        assert!(!transcript.to_string().contains("opaque-history"));
        b.stop().await?;
    }
    Ok(())
}

#[tokio::test]
async fn relay_switches_only_for_user_media_or_persistent_and_forgets_deleted_media() -> Result<()>
{
    let requests = Arc::new(Mutex::new(Vec::new()));
    let chat_calls = requests.clone();
    let responses_calls = requests.clone();
    let server = Server::start(
        Router::new()
            .route(
                "/v1/chat/completions",
                post(move |Json(body): Json<Value>| {
                    chat_calls.lock().unwrap().push(body);
                    async { chat_sse(Answer::Text("Chat.")) }
                }),
            )
            .route(
                "/v1/responses",
                post(move |Json(body): Json<Value>| {
                    responses_calls.lock().unwrap().push(body);
                    async { responses_sse(Answer::Text("Responses.")) }
                }),
            ),
    )
    .await?;
    let dir = tempfile::tempdir()?;
    let b = Backend::start(&dir.path().join("data"), &dir.path().join("home")).await?;
    b.put("/summary-settings", json!({"automatic":false}))
        .await?;
    let model=b.post("/models",json!({"spec":{
        "name":"Astra relay","model":"gpt-6.3-astra","wire":"chat_completions",
        "url":format!("{}/v1/chat/completions",server.url),"efforts":["high","ultra"],"image_input":false
    }})).await?;
    assert_eq!(model["spec"]["image_input"], false);
    let audio = STANDARD.encode(b"RIFF1234WAVE synthetic sample");
    let video = STANDARD.encode(b"0000ftypisom synthetic sample");
    for mode in ["subwake", "codex"] {
        requests.lock().unwrap().clear();
        let chat = b
            .post(
                "/chats",
                json!({"mode":"quick","settings":{"agent_mode":mode,"model_id":id(&model)}}),
            )
            .await?;
        let chat = id(&chat);
        let attach = format!("/chats/{chat}/files");
        let a = b
            .post(&attach, json!({"name":"beeps.wav","data_base64":audio}))
            .await?;
        let v = b
            .post(&attach, json!({"name":"colors.mp4","data_base64":video}))
            .await?;
        assert_eq!(a["media_type"], "audio/wav");
        assert_eq!(v["media_type"], "video/mp4");
        let ordinary = run(
            &b,
            chat,
            json!({"request_id":"regular","effort":"ultra","input":{"text":"hi"}}),
        )
        .await?;
        assert_eq!(ordinary["effort"], "max");
        run(
            &b,
            chat,
            json!({"request_id":"local","effort":"persistent","input":{"text":"test local time"}}),
        )
        .await?;
        run(&b,chat,json!({"request_id":"av","effort":"high","input":{"text":"check the clips","files":[id(&a),id(&v)]}})).await?;
        {
            let calls = requests.lock().unwrap();
            assert_eq!(calls.len(), 3);
            assert!(calls[0]["messages"].is_array());
            assert_eq!(calls[0]["reasoning_effort"], "max");
            assert_eq!(calls[1]["reasoning"]["effort"], "disabled");
            assert!(
                array(&calls[1]["tools"])
                    .iter()
                    .any(|t| t["name"] == "sleep")
            );
            assert!(
                !array(&calls[1]["tools"])
                    .iter()
                    .any(|t| t["type"] == "clock")
            );
            let media = &calls[2];
            assert_eq!(
                media["reasoning"]["effort"],
                "high",
                "engine={mode} keys={:?}, cc_effort={} attachments={}",
                media.as_object().unwrap().keys().collect::<Vec<_>>(),
                media["reasoning_effort"],
                media.to_string().contains("beeps.wav")
            );
            assert!(
                array(&media["tools"])
                    .iter()
                    .any(|t| t["type"] == "video_read" && t["execution"] == "server")
            );
            let parts = array(&media["input"])
                .iter()
                .filter(|m| m["role"] == "user")
                .flat_map(|m| array(&m["content"]))
                .collect::<Vec<_>>();
            assert!(parts.iter().any(|p| p["type"] == "input_audio"
                && p["audio_url"] == format!("data:audio/wav;base64,{audio}")));
            assert!(parts.iter().any(|p| p["type"] == "input_video_reference"
                && p["video_url"] == format!("data:video/mp4;base64,{video}")));
            assert!(!media.to_string().contains("_subwake_media"));
        }
        let messages = format!("/chats/{chat}/messages");
        let rows = b.get(&messages).await?;
        assert!(!rows.to_string().contains(&audio));
        let rows = array(&rows["messages"]);
        let first = rows[rows.len() - 2]["seq"].clone();
        let last = rows.last().unwrap()["seq"].clone();
        let rev = b.get(&format!("{messages}/undo")).await?;
        let mut delete = json!({"history_revision":rev["history_revision"],"range":{"between":{"start":{"message":first},"end":{"message":last}}}});
        let url = format!("{messages}/delete");
        let preview = b.post(&url, delete.clone()).await?;
        delete["confirmation"] = preview["confirmation"].clone();
        b.post(&url, delete).await?;
        run(
            &b,
            chat,
            json!({"request_id":"normal","effort":"high","input":{"text":"after delete"}}),
        )
        .await?;
        assert!(
            requests.lock().unwrap()[3]["messages"].is_array(),
            "chat wire restored"
        );
    }
    b.stop().await
}

#[tokio::test]
async fn automatic_clock_negotiation_is_bounded_and_respects_an_explicit_native_choice()
-> Result<()> {
    use axum::{http::StatusCode, response::IntoResponse};
    let calls = Arc::new(Mutex::new(Vec::new()));
    let captured = calls.clone();
    let server = Server::start(Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let hosted = array(&body["tools"]).iter().any(|t| t["type"] == "clock");
            captured.lock().unwrap().push(body);
            async move {
                if hosted {
                    (
                        StatusCode::BAD_REQUEST,
                        Json(json!({"error":{"message":"Upstream rejected the request: Unsupported tool type: clock (request id: QA00123)"}})),
                    )
                        .into_response()
                } else {
                    responses_sse(Answer::Text("ok")).into_response()
                }
            }
        }),
    ))
    .await?;
    let dir = tempfile::tempdir()?;
    let b = Backend::start(&dir.path().join("data"), &dir.path().join("home")).await?;
    b.put("/summary-settings", json!({"automatic":false}))
        .await?;
    let mut spec = json!({
        "name":"Astra","model":"gpt-6.3-astra","wire":"responses",
        "url":format!("{}/v1",server.url),"efforts":["max"]
    });
    let model = b.post("/models", json!({"spec":spec})).await?;
    let chat = b
        .post(
            "/chats",
            json!({"mode":"quick","settings":{"agent_mode":"codex","model_id":id(&model)}}),
        )
        .await?;
    let request = |key: &str| json!({"request_id":key,"effort":"persistent","input":{"text":"Look at the clock."}});
    run(&b, id(&chat), request("first")).await?;
    run(&b, id(&chat), request("next")).await?;
    {
        let sent = calls.lock().unwrap();
        assert_eq!(sent.len(), 3);
        assert_eq!(sent[0]["input"], sent[1]["input"]);
        assert_eq!(
            sent[0]["reasoning"]["experimental"]["persistent"]["deadline"],
            "24h"
        );
        for body in &sent[1..] {
            assert_eq!(body["reasoning"], json!({"effort":"disabled"}));
            let tools = array(&body["tools"]);
            assert!(tools.iter().all(|t| t["type"] != "clock"));
            assert!(tools.iter().any(|t| t["name"] == "current_time"));
        }
    }
    spec["persistent_mode"] = json!("native");
    spec["name"] = json!("Explicit native");
    let second = b.post("/models", json!({"spec":spec})).await?;
    let chat = b
        .post(
            "/chats",
            json!({"mode":"quick","settings":{"agent_mode":"codex","model_id":id(&second)}}),
        )
        .await?;
    let item = b
        .post(&format!("/chats/{}/runs", id(&chat)), request("native"))
        .await?;
    let done = b
        .poll(&format!("/runs/{}", id(&item)), |r| {
            matches!(
                r["state"].as_str(),
                Some("failed" | "succeeded" | "cancelled")
            )
        })
        .await?;
    assert_eq!(done["state"], "failed", "{done}");
    assert_eq!(calls.lock().unwrap().len(), 4);
    b.stop().await
}
