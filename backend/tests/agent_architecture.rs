mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use support::{Answer, Backend, Server, array, call, chat_sse, id, responses_sse};
use tokio::sync::Notify;

const OLD_DETAIL: &str = "Original exact requirement: preserve the blue fixture.";
const LIVE_INPUT: &str = "Change the architecture during this run.";
const CHECKPOINT: &str = "Fixture checkpoint: preserve the blue fixture.";

fn settings(architecture: &str) -> Value {
    json!({
        "architecture": architecture,
        "compact_after_tokens": 4096,
        "retain_recent_tokens": 2048,
    })
}

async fn submit(backend: &Backend, request_id: &str, text: &str) -> Result<Value> {
    backend
        .post(
            "/chats/top/runs",
            json!({"request_id":request_id,"input":{"text":text}}),
        )
        .await
}

async fn finish(backend: &Backend, run: &Value) -> Result<()> {
    let result = backend
        .poll(&format!("/runs/{}", id(run)), |value| {
            matches!(value["state"].as_str(), Some("succeeded" | "failed"))
        })
        .await?;
    assert_eq!(result["state"], "succeeded", "{result}");
    Ok(())
}

#[derive(Default)]
struct Captured {
    requests: Mutex<Vec<Value>>,
    started: Notify,
    release: Notify,
}

fn is_compactor(instructions: &Value) -> bool {
    instructions.as_str().is_some_and(|text| {
        text.starts_with("Summarize the earlier Subwake conversation into a context checkpoint.")
    })
}

#[tokio::test]
async fn architecture_switch_replaces_live_context_and_survives_restart() -> Result<()> {
    let captured = Arc::new(Captured::default());
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post({
            let captured = captured.clone();
            move |Json(body): Json<Value>| {
                let captured = captured.clone();
                async move {
                    let messages = array(&body["messages"]);
                    let compact = is_compactor(&messages[0]["content"]);
                    let live = messages.last().unwrap()["content"] == LIVE_INPUT;
                    captured.requests.lock().unwrap().push(body);
                    if compact {
                        chat_sse(Answer::Text(CHECKPOINT))
                    } else if live {
                        captured.started.notify_one();
                        captured.release.notified().await;
                        chat_sse(call("live-tool", "list_models", json!({})))
                    } else {
                        chat_sse(Answer::Text("Fixture finished."))
                    }
                }
            }
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let data = temp.path().join("data");
    let unused = temp.path().join("unused");
    let backend = Backend::start(&data, &unused).await?;
    backend
        .add_model(&provider.url, "checkpoint-fixture", "chat_completions")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    assert_eq!(
        backend.get("/agent-architecture").await?,
        json!({"architecture":"checkpoint","compact_after_tokens":32768,"retain_recent_tokens":8192})
    );
    let rolling = settings("rolling_history");
    backend.put("/agent-architecture", rolling.clone()).await?;
    let mut invalid = settings("checkpoint");
    invalid["retain_recent_tokens"] = json!(4096);
    assert!(backend.put("/agent-architecture", invalid).await.is_err());
    assert_eq!(backend.get("/agent-architecture").await?, rolling);
    let old_text = format!("{OLD_DETAIL}\n{}", "fixture ".repeat(1_800));
    finish(&backend, &submit(&backend, "old", &old_text).await?).await?;

    let live_run = submit(&backend, "live", LIVE_INPUT).await?;
    tokio::time::timeout(Duration::from_secs(8), captured.started.notified()).await?;
    let checkpoint = settings("checkpoint");
    backend
        .put("/agent-architecture", checkpoint.clone())
        .await?;
    captured.release.notify_one();
    finish(&backend, &live_run).await?;

    {
        let requests = captured.requests.lock().unwrap();
        assert_eq!(requests.len(), 4);
        assert!(requests[1].to_string().contains(OLD_DETAIL));
        let compactor = &requests[2];
        assert!(is_compactor(&compactor["messages"][0]["content"]));
        assert!(compactor["tools"].is_null());
        assert!(compactor.to_string().contains(OLD_DETAIL));
        let after = &requests[3];
        let rendered = after.to_string();
        assert!(rendered.contains(CHECKPOINT));
        assert!(rendered.contains(LIVE_INPUT));
        assert!(!rendered.contains(OLD_DETAIL));
        assert!(after["messages"].to_string().len() < requests[1]["messages"].to_string().len());
        let messages = array(&after["messages"]);
        let exchange = messages.windows(2).find(|pair| {
            pair[0]["tool_calls"][0]["id"] == "live-tool" && pair[1]["tool_call_id"] == "live-tool"
        });
        assert!(
            exchange.is_some(),
            "recent tool exchange must remain intact"
        );
    }

    let transcript = backend.get("/chats/top/messages").await?;
    assert!(
        array(&transcript["messages"])
            .iter()
            .any(|message| message["item"]["text"] == old_text)
    );
    backend.stop().await?;
    let backend = Backend::start(&data, &unused).await?;
    assert_eq!(backend.get("/agent-architecture").await?, checkpoint);
    finish(
        &backend,
        &submit(&backend, "resumed", "Continue after restart.").await?,
    )
    .await?;
    backend.put("/agent-architecture", rolling).await?;
    finish(
        &backend,
        &submit(&backend, "legacy", "Continue using rolling history.").await?,
    )
    .await?;
    {
        let requests = captured.requests.lock().unwrap();
        assert_eq!(requests.len(), 6);
        assert!(requests[4].to_string().contains(CHECKPOINT));
        assert!(!requests[4].to_string().contains(OLD_DETAIL));
        assert!(requests[5].to_string().contains(OLD_DETAIL));
        assert!(!requests[5].to_string().contains(CHECKPOINT));
    }
    backend.put("/agent-architecture", checkpoint).await?;
    let earlier = format!("New older detail\n{}", "fixture ".repeat(1_000));
    let recent = format!("New recent detail\n{}", "fixture ".repeat(1_000));
    finish(&backend, &submit(&backend, "growth-1", &earlier).await?).await?;
    finish(&backend, &submit(&backend, "growth-2", &recent).await?).await?;
    {
        let requests = captured.requests.lock().unwrap();
        assert_eq!(requests.len(), 9);
        assert!(is_compactor(&requests[7]["messages"][0]["content"]));
        assert!(requests[7].to_string().contains(CHECKPOINT));
        assert!(requests[7].to_string().contains("New older detail"));
        let continued = requests[8].to_string();
        assert!(continued.contains(CHECKPOINT));
        assert!(continued.contains("New recent detail"));
        assert!(!continued.contains("New older detail"));
    }
    backend.stop().await?;
    Ok(())
}

fn is_anchor(instructions: &Value) -> bool {
    instructions
        .as_str()
        .is_some_and(|text| text.starts_with("Update Subwake's context ledger."))
}

const LEDGER_REPLY: &str = "## Objective\n- Preserve the blue fixture\n## Next step\n- Continue the fixture run\n## Hard constraints\n- \"preserve the blue fixture\"\n## Failed attempts\n- none\n## Open questions\n- none\n";

#[tokio::test]
async fn ledger_anchors_in_the_background_without_blocking_the_turn() -> Result<()> {
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let provider = Server::start(Router::new().route(
        "/v1/responses",
        post({
            let requests = requests.clone();
            move |Json(body): Json<Value>| {
                let anchor = is_anchor(&body["instructions"]);
                requests.lock().unwrap().push(body);
                async move {
                    responses_sse(Answer::Text(if anchor {
                        LEDGER_REPLY
                    } else {
                        "Fixture finished."
                    }))
                }
            }
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    backend
        .add_model(&provider.url, "responses-fixture", "responses")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let ledger = settings("ledger");
    backend.put("/agent-architecture", ledger.clone()).await?;
    assert_eq!(backend.get("/agent-architecture").await?, ledger);

    let old_text = format!("{OLD_DETAIL}\n{}", "fixture ".repeat(1_800));
    finish(&backend, &submit(&backend, "first", &old_text).await?).await?;
    finish(
        &backend,
        &submit(&backend, "second", "Trigger anchoring.").await?,
    )
    .await?;
    // The turn does not wait for the anchoring model.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let anchored = requests
            .lock()
            .unwrap()
            .iter()
            .any(|body| is_anchor(&body["instructions"]));
        if anchored {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "anchoring never ran");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(Duration::from_millis(800)).await;
    finish(
        &backend,
        &submit(&backend, "third", "Continue with the ledger.").await?,
    )
    .await?;
    {
        let requests = requests.lock().unwrap();
        let main: Vec<&Value> = requests
            .iter()
            .filter(|body| !is_anchor(&body["instructions"]))
            .collect();
        assert_eq!(main.len(), 3);
        // Before the card lands, the second turn still sees the full record.
        assert!(main[1].to_string().contains(&"fixture ".repeat(1_000)));
        let anchor = requests
            .iter()
            .find(|body| is_anchor(&body["instructions"]))
            .unwrap();
        assert!(anchor["tools"].as_array().is_none_or(Vec::is_empty));
        assert!(anchor.to_string().contains(OLD_DETAIL));
        let continued = main[2].to_string();
        assert!(continued.contains("Subwake context ledger."));
        assert!(continued.contains("Preserve the blue fixture"));
        assert!(continued.contains("Continue the fixture run"));
        // The verbatim request excerpt survives, the bulk does not.
        assert!(continued.contains(OLD_DETAIL));
        assert!(!continued.contains(&"fixture ".repeat(1_000)));
        assert!(continued.contains("Continue with the ledger."));
        assert!(main[2]["input"].to_string().len() < main[1]["input"].to_string().len());
        // Requests carry a stable cache routing key.
        assert!(main.iter().all(|body| body["prompt_cache_key"] == "top"));
    }
    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn failed_compaction_preserves_context_and_defers_retry() -> Result<()> {
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let provider = Server::start(Router::new().route(
        "/v1/responses",
        post({
            let requests = requests.clone();
            move |Json(body): Json<Value>| {
                let compact = is_compactor(&body["instructions"]);
                requests.lock().unwrap().push(body);
                async move {
                    responses_sse(Answer::Text(if compact { "" } else { "Fixture finished." }))
                }
            }
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    backend
        .add_model(&provider.url, "responses-fixture", "responses")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    backend
        .put("/agent-architecture", settings("checkpoint"))
        .await?;
    let old_text = format!("{OLD_DETAIL}\n{}", "fixture ".repeat(1_800));
    finish(&backend, &submit(&backend, "first", &old_text).await?).await?;
    finish(
        &backend,
        &submit(&backend, "second", "Trigger compaction.").await?,
    )
    .await?;
    finish(
        &backend,
        &submit(&backend, "third", "Continue despite the auxiliary failure.").await?,
    )
    .await?;
    {
        let requests = requests.lock().unwrap();
        let main: Vec<&Value> = requests
            .iter()
            .filter(|request| !is_compactor(&request["instructions"]))
            .collect();
        let compactor_count = requests
            .iter()
            .filter(|request| is_compactor(&request["instructions"]))
            .count();
        assert_eq!(main.len(), 3);
        assert!(
            compactor_count >= 1,
            "second turn should attempt compaction at least once"
        );
        let second_main_idx = requests
            .iter()
            .enumerate()
            .filter(|(_, request)| !is_compactor(&request["instructions"]))
            .nth(1)
            .map(|(idx, _)| idx)
            .expect("second main request");
        assert!(
            requests[second_main_idx + 1..]
                .iter()
                .all(|request| !is_compactor(&request["instructions"])),
            "third turn must defer compaction after the second-turn failure"
        );
        for request in [main[1], main[2]] {
            let rendered = request.to_string();
            assert!(rendered.contains(OLD_DETAIL));
            assert!(!rendered.contains("context checkpoint through message"));
        }
    }
    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn switching_while_the_compactor_is_running_rejects_the_stale_checkpoint() -> Result<()> {
    let captured = Arc::new(Captured::default());
    let first_compaction = Arc::new(AtomicBool::new(true));
    let provider = Server::start(Router::new().route(
        "/v1/responses",
        post({
            let captured = captured.clone();
            move |Json(body): Json<Value>| {
                let compact = is_compactor(&body["instructions"]);
                let wait = compact && first_compaction.swap(false, Ordering::Relaxed);
                captured.requests.lock().unwrap().push(body);
                let captured = captured.clone();
                async move {
                    if wait {
                        captured.started.notify_one();
                        captured.release.notified().await;
                    }
                    responses_sse(Answer::Text(if compact {
                        CHECKPOINT
                    } else {
                        "Fixture finished."
                    }))
                }
            }
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    backend
        .add_model(&provider.url, "responses-fixture", "responses")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let checkpoint = settings("checkpoint");
    backend
        .put("/agent-architecture", checkpoint.clone())
        .await?;
    let old_text = format!("{OLD_DETAIL}\n{}", "fixture ".repeat(1_800));
    finish(&backend, &submit(&backend, "first", &old_text).await?).await?;

    let switching = submit(&backend, "second", "Trigger compaction.").await?;
    tokio::time::timeout(Duration::from_secs(8), captured.started.notified()).await?;
    backend
        .put("/agent-architecture", settings("rolling_history"))
        .await?;
    captured.release.notify_one();
    finish(&backend, &switching).await?;
    backend.put("/agent-architecture", checkpoint).await?;
    finish(
        &backend,
        &submit(&backend, "third", "Try compaction again.").await?,
    )
    .await?;
    {
        let requests = captured.requests.lock().unwrap();
        assert_eq!(requests.len(), 5);
        assert!(is_compactor(&requests[1]["instructions"]));
        assert!(requests[2].to_string().contains(OLD_DETAIL));
        assert!(!requests[2].to_string().contains(CHECKPOINT));
        assert!(is_compactor(&requests[3]["instructions"]));
        assert!(requests[4].to_string().contains(CHECKPOINT));
        assert!(!requests[4].to_string().contains(OLD_DETAIL));
    }
    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn ledger_masks_older_tool_outputs_before_anchoring_and_recalls_via_read_chat() -> Result<()> {
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post({
            let requests = requests.clone();
            move |Json(body): Json<Value>| {
                requests.lock().unwrap().push(body.clone());
                let messages = array(&body["messages"]);
                let last = messages.last().unwrap();
                let answer = if last["role"] == "user" {
                    let content = last["content"].as_str().unwrap_or_default();
                    if content.starts_with("READ_PASS_") {
                        let id = match content {
                            "READ_PASS_1" => "rf-1",
                            "READ_PASS_2" => "rf-2",
                            "READ_PASS_3" => "rf-3",
                            _ => "rf-4",
                        };
                        call(id, "read_file", json!({"path":"log.txt","start_line":1,"line_count":400}))
                    } else if content == "RECALL_MASKED" {
                        // Find the first masked tool output and extract its message_seq.
                        let seq = messages
                            .iter()
                            .filter(|m| m["role"] == "tool")
                            .find_map(|m| {
                                let text = m["content"].as_str()?;
                                let parsed: Value = serde_json::from_str(text).ok()?;
                                if parsed["context_masked"] != true {
                                    return None;
                                }
                                let hint = parsed["recall"].as_str()?;
                                let after = hint.split("message_seq=").nth(1)?;
                                after.split_whitespace().next()?.parse::<i64>().ok()
                            })
                            .expect("expected a masked tool output with message_seq recall handle");
                        call(
                            "recall-1",
                            "read_chat",
                            json!({"message_seq": seq, "pattern": "NEEDLE_MARKER_42"}),
                        )
                    } else {
                        Answer::Text("Done.")
                    }
                } else {
                    Answer::Text("Step complete.")
                };
                async move { chat_sse(answer) }
            }
        }),
    ))
    .await?;

    let temp = tempfile::tempdir()?;
    let proj = temp.path().join("proj");
    std::fs::create_dir_all(&proj)?;
    let mut lines: Vec<String> = (1..=320)
        .map(|i| format!("line {i:03}: padding payload content for context test"))
        .collect();
    lines[149] = "line 150: NEEDLE_MARKER_42 hidden in the middle of the file".into();
    lines[319] = "line 320: FINAL_TAIL_LINE at end of file".into();
    std::fs::write(proj.join("log.txt"), lines.join("\n"))?;

    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    backend
        .add_model(&provider.url, "chat-fixture", "chat_completions")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    backend
        .put(
            "/agent-architecture",
            json!({
                "architecture": "ledger",
                "compact_after_tokens": 6000,
                "retain_recent_tokens": 1024,
            }),
        )
        .await?;
    let chat_id = backend.project_chat(&proj, json!({})).await?;

    let send = |req: &str, text: &str| {
        let backend = &backend;
        let chat_id = chat_id.clone();
        let req = req.to_owned();
        let text = text.to_owned();
        async move {
            let run = backend
                .post(
                    &format!("/chats/{chat_id}/runs"),
                    json!({"request_id": req, "input": {"text": text}}),
                )
                .await?;
            finish(backend, &run).await
        }
    };

    send("p1", "READ_PASS_1").await?;
    send("p2", "READ_PASS_2").await?;
    send("p3", "READ_PASS_3").await?;
    send("p4", "READ_PASS_4").await?;
    send("p5", "RECALL_MASKED").await?;

    let captured = requests.lock().unwrap();
    // Reversible masking alone kept usage under anchor_trigger: zero LLM anchoring calls.
    assert!(
        captured
            .iter()
            .all(|body| !is_anchor(&body["messages"][0]["content"])),
        "expected masking to avoid LLM anchoring"
    );
    // Stage 1 digest kept the tail and sha256 while bounding size.
    let digest_req = captured
        .iter()
        .find(|body| body.to_string().contains("context_digest"))
        .expect("expected offloaded tool digest");
    assert!(digest_req.to_string().contains("FINAL_TAIL_LINE"));
    assert!(digest_req.to_string().contains("sha256"));
    // Stage 2 masked older tool output while preserving recall handle and sha256.
    let recall_req = captured
        .iter()
        .find(|body| body.to_string().contains("context_masked"))
        .expect("expected masked older tool output");
    assert!(recall_req.to_string().contains("read_chat message_seq="));
    // read_chat(pattern=...) recovered the exact needle from the masked transcript record.
    let (recall_id, recall_output) =
        support::last_chat_tool(captured.last().unwrap()).expect("expected read_chat tool output");
    assert_eq!(recall_id, "recall-1");
    assert_eq!(recall_output["matches"], 1, "{recall_output}");
    assert!(
        recall_output["text"]
            .as_str()
            .unwrap_or_default()
            .contains("NEEDLE_MARKER_42"),
        "{recall_output}"
    );

    backend.stop().await?;
    Ok(())
}
