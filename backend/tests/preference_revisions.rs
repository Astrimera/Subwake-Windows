mod support;

use anyhow::Result;
use axum::{Json, Router, http::StatusCode, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

const MARKER: &str = "language-fixture-9754";

async fn turn(b: &Backend, model: &str, key: &str, text: &str) -> Result<()> {
    let run = b
        .post(
            "/chats/top/runs",
            json!({"request_id":key,"model_id":model,"input":{"text":text}}),
        )
        .await?;
    let result = b
        .poll(&format!("/runs/{}", id(&run)), |r| {
            matches!(
                r["state"].as_str(),
                Some("succeeded" | "failed" | "cancelled" | "waiting_approval")
            )
        })
        .await?;
    assert_eq!(result["state"], "succeeded", "{result}");
    Ok(())
}

#[tokio::test]
async fn direct_preference_is_sourced_and_forgetting_refreshes_the_live_prompt() -> Result<()> {
    let captured = Arc::new(Mutex::new(Vec::new()));
    let log = captured.clone();
    let server = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let log = log.clone();
            async move {
                let mut requests = log.lock().unwrap();
                requests.push(body);
                let answer = match requests.len() {
                    1 => call(
                        "save",
                        "manage_preference",
                        json!({
                            "action":"set","key":"language",
                            "text":format!("默认使用简洁中文 {MARKER}")
                        }),
                    ),
                    4 => call(
                        "remove",
                        "manage_preference",
                        json!({"action":"forget","key":"language"}),
                    ),
                    _ => Answer::Text("收到。"),
                };
                chat_sse(answer)
            }
        }),
    ))
    .await?;
    let tmp = tempfile::tempdir()?;
    let b = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    b.put("/summary-settings", json!({"automatic":false}))
        .await?;
    b.put("/memory/dream-settings", json!({"enabled":false}))
        .await?;
    b.put(
        "/agent-architecture",
        json!({"architecture":"codex","compact_after_tokens":32768,"retain_recent_tokens":8192}),
    )
    .await?;
    let model = b
        .add_model(&server.url, "fixture", "chat_completions")
        .await?;
    let original = "以后都用简洁中文，请记为默认语言偏好。";
    turn(&b, &model, "set", original).await?;
    let entries = b.get("/work-memories").await?;
    assert_eq!(array(&entries["items"]).len(), 1);
    let saved = &entries["items"][0];
    assert_eq!(saved["agent_key"], "language");
    assert_eq!(saved["authority"], "direct");
    assert!(saved["text"].as_str().unwrap().contains(MARKER));
    let source = b.get("/chats/top/inputs").await?;
    assert!(saved["source_message_seq"].is_i64());
    assert_eq!(
        saved["source_message_seq"],
        source["inputs"][0]["message_seq"]
    );
    {
        let requests = captured.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert!(
            array(&requests[0]["tools"])
                .iter()
                .any(|t| t["function"]["name"] == "manage_preference")
        );
        let (call_id, receipt) = last_chat_tool(&requests[1]).expect("save receipt");
        assert_eq!(call_id, "save");
        assert_eq!(receipt["ok"], true, "{receipt}");
        assert_eq!(receipt["id"], saved["id"]);
        assert_eq!(receipt["revision"], saved["revision"]);
    }

    turn(&b, &model, "once", "只在这次用英文回复。").await?;
    assert_eq!(b.get("/work-memories").await?, entries);
    turn(&b, &model, "forget", "请忘记之前保存的语言偏好。").await?;
    assert_eq!(b.get("/work-memories").await?["items"], json!([]));
    assert_eq!(
        b.get("/work-memories?chat_id=top").await?["items"],
        json!([])
    );
    turn(&b, &model, "next", "我的默认语言偏好是什么？").await?;
    {
        let requests = captured.lock().unwrap();
        assert_eq!(requests.len(), 6);
        for request in &requests[2..4] {
            let system = request["messages"][0]["content"].as_str().unwrap();
            assert!(system.contains("<user_profile") && system.contains(MARKER));
        }
        let (call_id, receipt) = last_chat_tool(&requests[4]).expect("forget receipt");
        assert_eq!(call_id, "remove");
        assert_eq!(receipt["ok"], true, "{receipt}");
        assert_eq!(receipt["id"], saved["id"]);
        // Only the derived memory carries MARKER. Original user messages are
        // still in history, including on the very next step after forgetting.
        for request in &requests[4..] {
            let history = request["messages"].to_string();
            assert!(history.contains(original));
            assert!(
                !history.contains(MARKER),
                "stale preference sent after forgetting"
            );
        }
    }
    b.stop().await
}

#[tokio::test]
async fn manual_edit_and_forget_reject_a_stale_revision() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let b = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    let created = b
        .post(
            "/work-memories",
            json!({
                "request_id":"initial",
                "memory":{"kind":"preference","text":"默认详细解释。","source":"User"}
            }),
        )
        .await?;
    let path = format!("/work-memories/{}", id(&created));
    let initial = created["revision"].as_i64().unwrap();
    let mut edit = json!({
        "kind":"preference","text":"默认简短说明。",
        "source":"User","expected_revision":initial
    });
    let updated = b.put(&path, edit.clone()).await?;
    assert_eq!(updated["authority"], "manual");
    assert_eq!(updated["revision"], initial + 1);
    assert_eq!(updated["text"], edit["text"]);
    edit["text"] = json!("过时的修改");
    let url = format!("{}{path}", b.url);
    for request in [
        b.client.put(&url).json(&edit),
        b.client
            .delete(format!("{url}?expected_revision={initial}")),
    ] {
        let response = request.bearer_auth(&b.token).send().await?;
        assert_eq!(response.status(), StatusCode::CONFLICT);
    }
    assert_eq!(b.get("/work-memories").await?["items"], json!([updated]));
    b.delete(&format!("{path}?expected_revision={}", initial + 1))
        .await?;
    assert_eq!(b.get("/work-memories").await?["items"], json!([]));
    b.stop().await
}
