use super::{CARDS, Result, TestApp, array, call, id, json, last_chat_tool, now_ms, slot};

#[tokio::test]
async fn scheduled_verified_read_consumes_one_file_without_another_turn() -> Result<()> {
    let app = TestApp::start().await?;
    let item = app.check(None, now_ms() + 3_600_000).await?;
    let report = app.manifest("report", "v1.2.3").await?;
    let at = now_ms() + 2500;
    let reference = json!({
        "cid":id(&item),"bound_rev":item["rev"],"change_seq":item["change_seq"]
    });
    let args = json!({
        "reason":"定时核对报告和桌面包。", "run_at_ms":at,
        "commitment":{
            "cid":id(&item),"bound_rev":item["rev"],"change_seq":item["change_seq"],
            "dispatch_id":"report","file_id":report
        }
    });
    let requests = app
        .turn(
            "schedule-read",
            json!({
                "text":"稍后核对这份报告，版本不一致再提示。","files":[report],
                "commitment_ref":reference
            }),
            vec![call("schedule", "schedule_followup", args)],
        )
        .await?;
    let schema = array(&requests[0]["tools"])
        .iter()
        .find(|t| t["function"]["name"] == "schedule_followup")
        .expect("top followup tool");
    assert!(schema["function"]["parameters"]["properties"]["commitment"].is_object());
    let (_, receipt) = last_chat_tool(&requests[1]).expect("check receipt");
    assert_eq!(receipt["ok"], true, "{receipt}");
    assert_eq!(receipt["local_only"], true);
    assert_eq!(receipt["due_at"], at);
    // Booking a read is visible through its tool receipt. The quote remains
    // a snapshot of the user's request until a real change arrives.
    assert!(
        array(&requests[1]["messages"]).starts_with(array(&requests[0]["messages"])),
        "booking the read rewrote the current turn's input"
    );

    let b = &app.backend;
    let before = b.get("/chats/top/runs").await?["runs"].clone();
    let messages = b.get("/chats/top/messages").await?["messages"].clone();
    let route = format!("/commitments/{}", id(&item));
    let verified = b.poll(&route, |c| c["state"] == "done").await?;
    let proof = slot(&verified, "report");
    assert_eq!(proof["version"], "v1.2.3");
    assert_eq!(proof["evidence_id"], report);
    assert!(proof["observed_at"].as_i64().unwrap() >= at);
    assert!(verified["next_check_at"].is_null());
    assert!(app.script.lock().unwrap().requests.is_empty());
    assert_eq!(b.get("/chats/top/runs").await?["runs"], before);
    assert_eq!(b.get("/chats/top/messages").await?["messages"], messages);
    assert_eq!(b.get(CARDS).await?["deliveries"], json!([]));
    app.backend.stop().await
}
