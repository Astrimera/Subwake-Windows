mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::path::Path;
use support::{Answer, Backend, Server, array, chat_sse, id};

#[tokio::test]
async fn quick_chat_and_explicit_transcript_import_work_without_a_codex_installation() -> Result<()>
{
    let temp = tempfile::tempdir()?;
    let data = temp.path().join("subwake");
    let external = temp.path().join("foreign-home");
    let sessions = external.join("sessions");
    std::fs::create_dir_all(&sessions)?;
    let source = sessions.join("rollout.jsonl");
    write_jsonl(
        &source,
        &[
            json!({"type":"session_meta","payload":{"id":"foreign-session","cwd":"F:/unregistered"}}),
            json!({"type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"FOREIGN_INSTRUCTIONS"}]}}),
            json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>FOREIGN_CONTEXT</environment_context>"}]}}),
            json!({"timestamp":"2026-09-10T01:02:03.123Z","type":"event_msg","payload":{"type":"user_message","message":"Remember QuickNonce42"}}),
            json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Remember QuickNonce42"}]}}),
            json!({"type":"response_item","payload":{"type":"function_call","name":"test_fixture","arguments":"{}","call_id":"foreign-call"}}),
            json!({"type":"event_msg","payload":{"type":"agent_message","message":"Stored QuickNonce42"}}),
            json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Stored QuickNonce42"}]}}),
        ],
    )?;
    let b = Backend::start(&data, &external).await?;
    assert_eq!(array(&b.get("/chats").await?["chats"]).len(), 1);
    assert!(array(&b.get("/chats?mode=quick").await?["chats"]).is_empty());
    let caps = b.get("/capabilities").await?;
    assert_eq!(caps["schema_version"], 26);
    assert!(array(&caps["features"]).contains(&json!("harness_chat_import")));
    let quick = b
        .post("/chats", json!({"mode":"quick","title":"Quick draft"}))
        .await?;
    assert_eq!(quick["mode"], "quick");
    assert_eq!(quick["kind"], "standalone");
    assert_eq!(
        array(&b.get("/chats?mode=workspace").await?["chats"]).len(),
        1
    );

    let mut request = json!({"files":[source],"preview":true});
    let preview = b.post("/imports/chats", request.clone()).await?;
    let entry = &preview["entries"][0];
    assert_eq!(entry["status"], "ready");
    assert_eq!(entry["format"], "codex_jsonl");
    assert_eq!(entry["message_count"], 2);
    assert!(entry["skipped_records"].as_u64().unwrap() >= 5);
    assert_eq!(array(&b.get("/chats?mode=quick").await?["chats"]).len(), 1);

    request["preview"] = json!(false);
    request["expected_digests"] = json!([entry["source_digest"]]);
    let original = std::fs::read_to_string(&source)?;
    std::fs::write(&source, original.replace("QuickNonce42", "ChangedAfterReview"))?;
    let stale = b.post("/imports/chats", request.clone()).await?;
    assert_eq!(stale["entries"][0]["status"], "changed");
    assert_eq!(array(&b.get("/chats?mode=quick").await?["chats"]).len(), 1);
    std::fs::write(&source, original)?;
    let applied = b.post("/imports/chats", request.clone()).await?;
    let chat = applied["entries"][0]["chat_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let duplicate = b.post("/imports/chats", request).await?;
    assert_eq!(duplicate["entries"][0]["status"], "already_imported");
    assert_eq!(duplicate["entries"][0]["chat_id"], chat);
    let filtered = b.get("/chats?mode=quick&search=QuickNonce42").await?;
    let row = &filtered["chats"][0];
    assert_eq!(id(row), chat);
    assert_eq!(row["unread"], 0);
    let path = format!("/chats/{chat}");
    let history = b.get(&format!("{path}/messages")).await?;
    assert_eq!(history["messages"][0]["created_at"], 1_789_002_123_123_i64);
    assert!(history["messages"][0]["run_id"].is_null());
    assert!(array(&history["messages"][1]["item"]["calls"]).is_empty());
    assert!(array(&b.get(&format!("{path}/runs")).await?["runs"]).is_empty());
    assert!(array(&b.get("/projects").await?["projects"]).is_empty());
    b.stop().await?;
    std::fs::remove_file(&source)?;

    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            let messages = body["messages"].to_string();
            assert!(messages.contains("Respond directly to the user"));
            assert!(messages.contains("Remember QuickNonce42"));
            assert!(messages.contains("Stored QuickNonce42"));
            assert!(!messages.contains("FOREIGN_INSTRUCTIONS"));
            assert!(!messages.contains("foreign-call"));
            chat_sse(Answer::Text("QuickNonce42 confirmed"))
        }),
    ))
    .await?;
    let b = Backend::start(&data, &external).await?;
    b.put("/summary-settings", json!({"automatic":false}))
        .await?;
    let model_id = b
        .add_model(&model.url, "quick-model", "chat_completions")
        .await?;
    let run = b.post(&format!("{path}/runs"), json!({
        "request_id":"continuation","model_id":model_id,"input":{"text":"Confirm the imported nonce"}
    })).await?;
    let finished = b
        .poll(&format!("/runs/{}", id(&run)), |run| {
            run["state"] == "succeeded" || run["state"] == "failed"
        })
        .await?;
    assert_eq!(finished["state"], "succeeded", "{finished}");
    let messages = b.get(&format!("{path}/messages")).await?;
    assert_eq!(
        array(&messages["messages"]).last().unwrap()["item"]["text"],
        "QuickNonce42 confirmed"
    );
    b.stop().await?;
    Ok(())
}

#[tokio::test]
async fn imports_claude_opencode_gemini_and_portable_text_with_individual_receipts() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let claude = temp.path().join("claude.jsonl");
    let opencode = temp.path().join("opencode.json");
    let opencode_current = temp.path().join("opencode-current.json");
    let gemini = temp.path().join("gemini.jsonl");
    let portable = temp.path().join("portable.json");
    let invalid = temp.path().join("invalid.json");
    write_jsonl(
        &claude,
        &[
            json!({"type":"custom-title","customTitle":"Claude fixture","sessionId":"claude"}),
            json!({"type":"user","uuid":"u","parentUuid":null,"message":{"role":"user","content":"Claude user"}}),
            json!({"type":"assistant","uuid":"old","parentUuid":"u","message":{"role":"assistant","content":[{"type":"text","text":"Discarded branch"}]}}),
            json!({"type":"assistant","uuid":"new","parentUuid":"u","message":{"role":"assistant","content":[
                {"type":"thinking","thinking":"Discarded hidden thinking"},
                {"type":"text","text":"Claude answer"},{"type":"tool_use","name":"demo","input":{"v":"foreign-tool"}}
            ]}}),
            json!({"type":"assistant","isSidechain":true,"message":{"content":[{"type":"text","text":"Discarded sidechain"}]}}),
        ],
    )?;
    std::fs::write(&opencode, json!({"info":{"id":"ses-demo","title":"OpenCode fixture"},"messages":[
        {"info":{"role":"user","time":{"created":123456789}},"parts":[{"type":"text","text":"OpenCode user"},{"type":"text","text":"Synthetic system text","synthetic":true}]},
        {"info":{"role":"assistant"},"parts":[{"type":"text","text":"OpenCode answer"},{"type":"tool","tool":"demo"}]}
    ]}).to_string())?;
    std::fs::write(&opencode_current, json!({"info":{"id":"ses-current","title":"OpenCode current"},"messages":[
        {"type":"user","text":"OpenCode current user","time":{"created":"2026-09-10T01:02:03Z"}},
        {"type":"system","text":"External internal context"},
        {"type":"assistant","content":[{"type":"text","text":"OpenCode current answer"},{"type":"reasoning","text":"Hidden"}]}
    ]}).to_string())?;
    write_jsonl(
        &gemini,
        &[
            json!({"sessionId":"gemini","projectHash":"x","summary":"Gemini fixture"}),
            json!({"id":"u","type":"user","content":[{"text":"Gemini user"}]}),
            json!({"id":"discard","type":"gemini","content":[{"text":"Discarded after rewind"}]}),
            json!({"$rewindTo":"discard"}),
            json!({"id":"g","type":"gemini","content":[{"text":"Older part"}]}),
            json!({"$patch":{"updates":[{"id":"g","content":[{"text":"Gemini answer"},{"text":"Hidden thought","thought":true}]}],"orderIds":["g"]}}),
        ],
    )?;
    std::fs::write(
        &portable,
        json!({"title":"Portable fixture","messages":[
            {"role":"system","content":"External system prompt"},
            {"role":"user","text":"Portable user"},{"role":"assistant","content":"Portable answer"}
        ]})
        .to_string(),
    )?;
    std::fs::write(&invalid, "no transcript")?;
    let b = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    let report = b
        .post(
            "/imports/chats",
            json!({"files":[claude,opencode,gemini,portable,invalid,opencode_current]}),
        )
        .await?;
    let entries = array(&report["entries"]);
    for (entry, format, name) in [
        (&entries[0], "claude_jsonl", "Claude"),
        (&entries[1], "opencode_json", "OpenCode"),
        (&entries[2], "gemini_session", "Gemini"),
        (&entries[3], "portable_json", "Portable"),
        (&entries[5], "opencode_json", "OpenCode current"),
    ] {
        assert_eq!(entry["format"], format);
        assert_eq!(entry["status"], "imported");
        assert_eq!(entry["message_count"], 2);
        let messages = b
            .get(&format!(
                "/chats/{}/messages",
                entry["chat_id"].as_str().unwrap()
            ))
            .await?;
        assert_eq!(
            messages["messages"][0]["item"]["text"],
            format!("{name} user")
        );
        assert_eq!(
            messages["messages"][1]["item"]["text"],
            format!("{name} answer")
        );
    }
    assert_eq!(entries[4]["status"], "requires_configuration");
    b.stop().await?;
    Ok(())
}

fn write_jsonl(path: &Path, rows: &[Value]) -> Result<()> {
    let text = rows
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    std::fs::write(path, text)?;
    Ok(())
}
