mod support;

use anyhow::Result;
use axum::{Json, Router, http::StatusCode, routing::post};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

const TITLE: &str = "检查 A 的桌面包与报告 7C61";
const CARDS: &str = "/commitment-deliveries";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

async fn setup(backend: &Backend, provider: &Server) -> Result<String> {
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    backend
        .put("/memory/dream-settings", json!({"enabled":false}))
        .await?;
    backend
        .put(
            "/agent-architecture",
            json!({
                "architecture":"codex","compact_after_tokens":32768,"retain_recent_tokens":8192
            }),
        )
        .await?;
    backend
        .add_model(&provider.url, "coordinator", "chat_completions")
        .await
}

async fn turn(b: &Backend, model: &str, key: &str, input: Value) -> Result<()> {
    let run = b
        .post(
            "/chats/top/runs",
            json!({
                "request_id":key,"model_id":model,"input":input
            }),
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

async fn single_card(b: &Backend) -> Result<Value> {
    let cards = b
        .poll(CARDS, |v| !array(&v["deliveries"]).is_empty())
        .await?;
    assert_eq!(array(&cards["deliveries"]).len(), 1);
    Ok(cards["deliveries"][0].clone())
}

async fn expect_conflict(b: &Backend, path: &str, body: Value) -> Result<()> {
    let response = b
        .client
        .post(format!("{}{path}", b.url))
        .bearer_auth(&b.token)
        .json(&body)
        .send()
        .await?;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    Ok(())
}

#[tokio::test]
async fn rollback_blocks_new_bookings_but_keeps_claims_queries_and_stop() -> Result<()> {
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|| async { chat_sse(Answer::Text("已收到。")) }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let data = temp.path().join("data");
    let home = temp.path().join("home");
    let b = Backend::start(&data, &home).await?;
    let model = setup(&b, &provider).await?;
    turn(
        &b,
        &model,
        "source",
        json!({"text":"先后提醒我看两份报告。"}),
    )
    .await?;
    let origin = b.get("/chats/top/inputs").await?["inputs"][0]["seq"].clone();
    let booking = json!({"request_id":"first","title":"第一份","origin_input_seq":origin,
                         "run_at_ms":now_ms()+1_500});
    let booked = b.post("/commitments", booking.clone()).await?;
    let pending = b
        .post(
            "/commitments",
            json!({"request_id":"second","origin_input_seq":origin,
                        "part_key":2,"title":"第二份","delay_minutes":60}),
        )
        .await?;
    b.stop().await?;
    let b = Backend::start_with_env(&data, &home, &[("SUBWAKE_FOLLOWUPS", "off")]).await?;
    assert!(
        array(&b.get("/capabilities").await?["features"]).contains(&json!("followups_readonly"))
    );
    assert_eq!(b.post("/commitments", booking).await?, booked);
    for kind in ["reminder", "work"] {
        let mut next = json!({"request_id":format!("extra-{kind}"),"kind":kind,
                            "origin_input_seq":origin,"part_key":3,"title":"额外安排"});
        if kind == "work" {
            next["criteria"] = json!("确认版本");
            next["required"] = json!(["desktop"]);
        } else {
            next["delay_minutes"] = json!(60);
        }
        expect_conflict(&b, "/commitments", next).await?;
    }
    let route = format!("/commitments/{}/actions", id(&pending));
    expect_conflict(
        &b,
        &route,
        json!({"action":"reschedule","request_id":"later",
        "expected_rev":1,"expected_change_seq":1,"delay_minutes":70}),
    )
    .await?;
    let stopped = b
        .post(
            &route,
            json!({"action":"stop","request_id":"stop",
        "expected_rev":1,"expected_change_seq":1}),
        )
        .await?;
    assert_eq!(stopped["state"], "closed");
    let card = single_card(&b).await?;
    assert_eq!(card["cid"], id(&booked));
    let ack = format!("{CARDS}/{}/{}/ack", id(&booked), card["change_seq"]);
    assert_eq!(b.post(&ack, json!({})).await?["ok"], true);
    assert_eq!(
        array(&b.get("/commitments?filter=history").await?["commitments"]).len(),
        2
    );
    b.stop().await
}

#[tokio::test]
async fn coordinator_schedules_then_missed_reminder_is_posted_once_locally() -> Result<()> {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let recorded = requests.clone();
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let recorded = recorded.clone();
            async move {
                let mut requests = recorded.lock().unwrap();
                requests.push(body);
                if requests.len() == 1 {
                    chat_sse(call(
                        "new-reminder",
                        "manage_commitment",
                        json!({"action":"create","title":TITLE,"delay_minutes":60}),
                    ))
                } else {
                    chat_sse(Answer::Text("已安排。"))
                }
            }
        }),
    ))
    .await?;
    let external = Arc::new(AtomicUsize::new(0));
    let sent = external.clone();
    let sink = Server::start(Router::new().route(
        "/hook",
        post(move || {
            sent.fetch_add(1, Ordering::SeqCst);
            async { StatusCode::OK }
        }),
    ))
    .await?;

    let temp = tempfile::tempdir()?;
    let data = temp.path().join("data");
    let home = temp.path().join("home");
    let b = Backend::start(&data, &home).await?;
    let model = setup(&b, &provider).await?;
    assert!(
        array(&b.get("/capabilities").await?["features"])
            .iter()
            .any(|f| f == "commitments")
    );
    b.post(
        "/im-channels",
        json!({
            "kind":"webhook","name":"local-only test sink","endpoint_url":format!("{}/hook",sink.url),
            "notify_kinds":["ask","notice","fyi"]
        }),
    )
    .await?;
    turn(
        &b,
        &model,
        "schedule",
        json!({"text":format!("一小时后提醒我{TITLE}")}),
    )
    .await?;
    let created = {
        let captured = requests.lock().unwrap();
        assert_eq!(captured.len(), 2);
        assert!(
            array(&captured[0]["tools"])
                .iter()
                .any(|t| t["function"]["name"] == "manage_commitment")
        );
        let (call_id, out) = last_chat_tool(&captured[1]).expect("creation receipt");
        assert_eq!(call_id, "new-reminder");
        assert_eq!(out["ok"], true, "{out}");
        out["commitment"].clone()
    };
    let detail = format!("/commitments/{}", id(&created));
    let actions = format!("{detail}/actions");
    let input = &b.get("/chats/top/inputs").await?["inputs"][0];
    assert_eq!(created["origin_input_seq"], input["seq"]);
    assert_eq!(created["origin_message_seq"], input["message_seq"]);
    assert_eq!(created["state"], "waiting");
    let previous = b.get("/chats/top/messages").await?["messages"].clone();
    let runs = b.get("/chats/top/runs").await?["runs"].clone();
    let notices = b.get("/notices").await?;
    assert_eq!(b.get("/responsibilities/keep-alive").await?["needed"], true);

    // Move the deadline into a short offline interval. No database or clock edits.
    let due = now_ms() + 3000;
    let move_to = json!({
        "action":"reschedule","request_id":"move","expected_rev":created["rev"],
        "expected_change_seq":created["change_seq"],"run_at_ms":due
    });
    let changed = b.post(&actions, move_to.clone()).await?;
    assert_eq!(changed["due_at"], due);
    assert_ne!(changed["rev"], created["rev"]);
    assert_eq!(b.post(&actions, move_to).await?, changed);
    assert_eq!(b.get(CARDS).await?["deliveries"], json!([]));
    b.kill().await?;
    let offline_ms = (due - now_ms()).max(0) as u64 + 20;
    tokio::time::sleep(Duration::from_millis(offline_ms)).await;

    let b = Backend::start(&data, &home).await?;
    let card = single_card(&b).await?;
    assert_eq!(card["cid"], id(&created));
    assert_eq!(card["title"], TITLE);
    assert_eq!(card["bound_rev"], changed["rev"]);
    assert_eq!(card["due_at"], due);
    assert!(card["visible_at"].as_i64().unwrap() >= due);
    assert!(card["acked_at"].is_null());
    let posted = b.get(&detail).await?;
    assert_eq!(posted["state"], "posted");
    assert_eq!(
        b.get("/commitments?filter=active").await?["commitments"],
        json!([])
    );
    assert_eq!(
        b.get("/responsibilities/keep-alive").await?["needed"],
        false
    );
    let base = format!("{CARDS}/{}/{}", id(&created), card["change_seq"]);
    let popup = format!("{base}/claim-popup");
    let (a, b2) = tokio::try_join!(b.post(&popup, json!({})), b.post(&popup, json!({})))?;
    assert_ne!(
        a["claimed"].as_bool().unwrap(),
        b2["claimed"].as_bool().unwrap()
    );
    for _ in 0..2 {
        assert_eq!(b.post(&format!("{base}/ack"), json!({})).await?["ok"], true);
    }
    assert_eq!(
        b.get("/commitment-deliveries?unread_only=true").await?["deliveries"],
        json!([])
    );
    assert_eq!(b.get(&detail).await?["change_seq"], posted["change_seq"]);
    b.stop().await?;

    // Another cold start cannot replay the card or route it through a legacy channel.
    let b = Backend::start(&data, &home).await?;
    let restored = single_card(&b).await?;
    assert_eq!(restored["seq"], card["seq"]);
    assert!(restored["acked_at"].is_number());
    assert_eq!(b.post(&popup, json!({})).await?["claimed"], false);
    let current = b.get("/chats/top/messages").await?;
    let messages = array(&current["messages"]);
    assert_eq!(messages.len(), array(&previous).len() + 1);
    assert_eq!(&messages[..messages.len() - 1], array(&previous));
    let reminder = messages.last().unwrap();
    assert_eq!(reminder["seq"], card["payload"]["coordinator_message_seq"]);
    assert_eq!(reminder["item"]["type"], "assistant");
    assert!(reminder["item"]["text"].as_str().unwrap().contains(TITLE));
    assert_eq!(b.get("/chats/top/runs").await?["runs"], runs);
    assert_eq!(b.get("/notices").await?, notices);
    b.stop().await?;
    assert_eq!(requests.lock().unwrap().len(), 2);
    assert_eq!(external.load(Ordering::SeqCst), 0);
    Ok(())
}

#[tokio::test]
async fn old_card_resolves_across_topics_but_cannot_overwrite_a_new_schedule() -> Result<()> {
    let scripted = Arc::new(Mutex::new(None::<Answer>));
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let next = scripted.clone();
    let captured = requests.clone();
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let next = next.clone();
            let captured = captured.clone();
            async move {
                captured.lock().unwrap().push(body);
                let answer = next
                    .lock()
                    .unwrap()
                    .take()
                    .unwrap_or(Answer::Text("收到。"));
                chat_sse(answer)
            }
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let b = Backend::start(&temp.path().join("data"), &temp.path().join("home")).await?;
    let model = setup(&b, &provider).await?;
    turn(
        &b,
        &model,
        "origin",
        json!({"text":format!("提醒我{TITLE}")}),
    )
    .await?;
    let inputs = b.get("/chats/top/inputs").await?;
    let create = json!({
        "request_id":"desktop-create","origin_input_seq":inputs["inputs"][0]["seq"],
        "title":TITLE,"run_at_ms":now_ms()+1000
    });
    let created = b.post("/commitments", create.clone()).await?;
    assert_eq!(b.post("/commitments", create).await?, created);
    let cid = id(&created);
    let detail = format!("/commitments/{cid}");
    let actions = format!("{detail}/actions");
    let card = single_card(&b).await?;
    let posted = b.get(&detail).await?;
    assert_eq!(posted["state"], "posted");
    let reference =
        json!({"cid":cid, "change_seq":card["change_seq"],"bound_rev":card["bound_rev"]});

    // Use real top turns so the card's source is older than 85 intervening
    // messages. The unrelated messages and replies never contain its title.
    for i in 0..43 {
        turn(
            &b,
            &model,
            &format!("topic-{i}"),
            json!({"text":format!("换个话题，介绍一下月食。第{i}问")}),
        )
        .await?;
    }
    {
        let mut history = requests.lock().unwrap();
        let recent = history.last().unwrap()["messages"].to_string();
        assert!(!recent.contains("[commitment_ref]"));
        assert!(!recent.contains(TITLE));
        history.clear();
    }

    *scripted.lock().unwrap() = Some(call(
        "renew",
        "manage_commitment",
        json!({
            "action":"snooze","id":cid,"expected_rev":posted["rev"],
            "expected_change_seq":posted["change_seq"],"delay_minutes":30
        }),
    ));
    turn(
        &b,
        &model,
        "renew",
        json!({"text":"半小时后再提醒我","commitment_ref":reference}),
    )
    .await?;
    let renewed = b.get(&detail).await?;
    for page in ["messages", "inputs"] {
        let response = b.get(&format!("/chats/top/{page}")).await?;
        let reply = array(&response[page])
            .iter()
            .find(|r| r["item"]["text"] == "半小时后再提醒我")
            .expect("reloaded user message");
        assert_eq!(reply["item"]["commitment_ref"], reference);
    }
    {
        let mut history = requests.lock().unwrap();
        assert_eq!(history.len(), 2);
        let messages = array(&history[0]["messages"]);
        let anchor = messages
            .iter()
            .position(|m| m["content"].to_string().contains("[commitment_ref]"))
            .expect("a referenced card must carry its own source");
        let block = messages[anchor]["content"].as_str().unwrap();
        assert!(block.contains(cid) && block.contains(TITLE), "{block}");
        assert!(
            messages[anchor + 1..]
                .iter()
                .any(|m| m["content"] == "半小时后再提醒我")
        );
        let (call_id, out) = last_chat_tool(&history[1]).expect("snooze result");
        assert_eq!(call_id, "renew");
        assert_eq!(out["ok"], true, "{out}");
        assert_eq!(out["commitment"]["rev"], renewed["rev"]);
        // The successful tool result carries the new revision. Updating the
        // quoted source in-place would turn this very reply into a stale edit.
        assert!(
            array(&history[1]["messages"]).starts_with(messages),
            "snoozing must not rewrite earlier turns or the current card reference"
        );
        history.clear();
    }
    assert_eq!(renewed["state"], "waiting");
    assert_ne!(renewed["rev"], posted["rev"]);
    assert_eq!(array(&b.get("/commitments").await?["commitments"]).len(), 1);

    // Even if the model copies fresh CAS values from the new schedule, its
    // request was initiated on an older card and cannot silently supersede it.
    *scripted.lock().unwrap() = Some(call(
        "blind-stop",
        "manage_commitment",
        json!({
            "action":"stop","id":cid,"expected_rev":renewed["rev"],
            "expected_change_seq":renewed["change_seq"]
        }),
    ));
    turn(
        &b,
        &model,
        "old-stop",
        json!({"text":"这一项停掉","commitment_ref":reference}),
    )
    .await?;
    {
        let mut history = requests.lock().unwrap();
        assert_eq!(history.len(), 2);
        let block = array(&history[0]["messages"])
            .iter()
            .filter_map(|m| m["content"].as_str())
            .find(|s| s.contains("[commitment_ref]"))
            .expect("stale cards must resolve to the current schedule");
        assert!(block.contains("\"stale\":true"), "{block}");
        assert!(
            block.contains(cid) && block.contains(&renewed["due_at"].to_string()),
            "{block}"
        );
        let (call_id, out) = last_chat_tool(&history[1]).expect("stale mutation receipt");
        assert_eq!(call_id, "blind-stop");
        assert_eq!(out["ok"], false, "{out}");
        history.clear();
    }
    assert_eq!(b.get(&detail).await?, renewed);
    expect_conflict(
        &b,
        &actions,
        json!({
            "request_id":"old-view","action":"stop","expected_rev":posted["rev"],
            "expected_change_seq":posted["change_seq"]
        }),
    )
    .await?;
    let closed = b
        .post(
            &actions,
            json!({
                "request_id":"confirmed-stop","action":"stop","expected_rev":renewed["rev"],
                "expected_change_seq":renewed["change_seq"]
            }),
        )
        .await?;
    assert_eq!(closed["state"], "closed");
    assert_eq!(
        b.get("/responsibilities/keep-alive").await?["needed"],
        false
    );
    turn(&b, &model, "unrelated", json!({"text":"月亮离地球多远？"})).await?;
    let messages = requests.lock().unwrap()[0]["messages"].to_string();
    assert!(!messages.contains("[commitment_ref]"));
    assert!(
        !b.get("/chats/top/messages")
            .await?
            .to_string()
            .contains("[commitment_ref]")
    );
    b.stop().await
}
