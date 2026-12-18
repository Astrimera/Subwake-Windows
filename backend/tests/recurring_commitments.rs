mod support;

use anyhow::Result;
use axum::{Json, Router, http::StatusCode, routing::post};
use serde_json::{Value, json};
use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};
use std::{
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

const WORK: &str = "/responsibilities";
const CARDS: &str = "/commitment-deliveries";

struct Fixture {
    _provider: Server,
    _sink: Server,
    sent: Arc<AtomicUsize>,
    requests: Arc<Mutex<Vec<Value>>>,
    model: String,
}

impl Fixture {
    async fn start(b: &Backend, answers: &'static [&'static str]) -> Result<Self> {
        Self::script(b, move |n| {
            Answer::Text(answers.get(n).copied().unwrap_or("unexpected request"))
        })
        .await
    }

    async fn script(
        b: &Backend,
        reply: impl Fn(usize) -> Answer + Copy + Send + Sync + 'static,
    ) -> Result<Self> {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let received = requests.clone();
        let provider = Server::start(Router::new().route(
            "/v1/chat/completions",
            post(move |Json(body): Json<Value>| {
                let received = received.clone();
                async move {
                    let mut inputs = received.lock().unwrap();
                    let answer = reply(inputs.len());
                    inputs.push(body);
                    chat_sse(answer)
                }
            }),
        ))
        .await?;
        let sent = Arc::new(AtomicUsize::new(0));
        let counter = sent.clone();
        let sink = Server::start(Router::new().route(
            "/hook",
            post(move || {
                counter.fetch_add(1, Ordering::SeqCst);
                async { StatusCode::OK }
            }),
        ))
        .await?;
        b.put("/summary-settings", json!({"automatic":false}))
            .await?;
        b.put("/memory/dream-settings", json!({"enabled":false}))
            .await?;
        b.post(
            "/im-channels",
            json!({
                "kind":"webhook", "name":"recurring test", "endpoint_url":format!("{}/hook",sink.url),
                "notify_kinds":["ask","notice","fyi"]
            }),
        )
        .await?;
        let model = b
            .add_model(&provider.url, "recurring", "chat_completions")
            .await?;
        Ok(Self {
            _provider: provider,
            _sink: sink,
            sent,
            requests,
            model,
        })
    }

    fn new_work(&self) -> Value {
        json!({
            "request_id":"confirm-on-desktop",
            "plan":{
                "title":"桌面包进展 274C", "objective":"查看 Windows 包的状态。",
                "deliverable":"按要求报告变更。", "model_id":self.model,
                "trigger":{"kind":"interval","minutes":60}
            }
        })
    }

    fn check(&self, turns: usize) {
        assert_eq!(self.requests.lock().unwrap().len(), turns);
        assert_eq!(self.sent.load(Ordering::SeqCst), 0);
    }
}

#[tokio::test]
async fn local_cycle_blocks_secondary_alerts_and_asks_on_desktop_only() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let b = Backend::start(&temp.path().join("data"), &temp.path().join("home")).await?;
    let fixture = Fixture::script(&b, |n| match n {
        0 => call("update", "ask_user", json!({"mode":"fyi","text":"进行中"})),
        1 => call(
            "alert",
            "ask_user",
            json!({"mode":"notice","text":"需要确认"}),
        ),
        2 => call(
            "pick",
            "ask_user",
            json!({"mode":"ask","text":"核对哪个版本？"}),
        ),
        3 => call(
            "format",
            "ask_user",
            json!({"mode":"ask","text":"需要哪种报告？"}),
        ),
        _ => Answer::Text("已记录选择。"),
    })
    .await?;
    let mut request = fixture.new_work();
    request["local_delivery"] = json!("changes");
    let created = b.post(WORK, request).await?;
    let before = b.get("/chats/top/messages").await?["messages"].clone();
    let notices = b.get("/notices").await?;
    let receipt = b
        .post(
            &format!("{WORK}/{}/runs", id(&created)),
            json!({"request_id":"local-question"}),
        )
        .await?;
    let run_id = receipt["run_id"].as_str().unwrap();
    let path = format!("/runs/{run_id}");
    b.poll(&path, |v| v["state"] == "waiting_approval").await?;
    let pending = b.get("/approvals?pending_only=true").await?;
    let question = array(&pending["approvals"])
        .iter()
        .find(|card| card["run_id"] == run_id)
        .expect("desktop approval");
    assert_eq!(question["detail"]["question"], "核对哪个版本？");
    assert_eq!(binding(&b, &created).await?["state"], "needs_user");
    {
        let requests = fixture.requests.lock().unwrap();
        for (i, expected) in [(1, "update"), (2, "alert")] {
            let (key, output) = last_chat_tool(&requests[i]).unwrap();
            assert_eq!(key, expected);
            assert_eq!(output["local_only"], true, "{output}");
            assert_eq!(output["ok"], false);
        }
    }
    b.post(
        &format!("/approvals/{}/resolve", id(question)),
        json!({"decision":"answer","answer":"Windows 版"}),
    )
    .await?;
    b.poll(&path, |v| v["state"] == "waiting_approval").await?;
    let another = b.get("/approvals?pending_only=true").await?;
    let next = array(&another["approvals"])
        .iter()
        .find(|card| card["run_id"] == run_id)
        .expect("second desktop approval");
    b.post(
        &format!("/approvals/{}/resolve", id(next)),
        json!({"decision":"answer","answer":"简版"}),
    )
    .await?;
    b.poll(&path, |v| v["state"] == "succeeded").await?;
    let cards = b.get(CARDS).await?["deliveries"].clone();
    assert_eq!(array(&cards).len(), 3);
    assert_eq!(cards[0]["payload"]["outcome"], "needs_user");
    assert_eq!(cards[0]["payload"]["approval_id"], id(question));
    assert_eq!(cards[1]["payload"]["approval_id"], id(next));
    assert_eq!(cards[1]["payload"]["summary"], "需要哪种报告？");
    assert_eq!(cards[2]["payload"]["outcome"], "reported");
    assert_eq!(b.get("/notices").await?, notices);
    assert_eq!(b.get("/chats/top/messages").await?["messages"], before);
    // Reconnect after completion. Desktop must still know not to show a
    // second popup for either the approval or the run's ordinary completion.
    let events = b.replay_successful_run(run_id).await?;
    let approvals = events.iter().filter(|e| e["kind"] == "approval.requested");
    assert_eq!(approvals.clone().count(), 2);
    for event in approvals {
        assert_eq!(event["data"]["local_delivery"], true);
    }
    assert_eq!(events.last().unwrap()["data"]["local_delivery"], true);
    b.stop().await?;
    fixture.check(5);
    Ok(())
}

#[tokio::test]
async fn app_tool_cannot_confirm_a_recurring_plan_on_behalf_of_the_user() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let b = Backend::start(&temp.path().join("data"), &temp.path().join("home")).await?;
    let fixture = Fixture::script(&b, |n| match n {
        0 => call(
            "create",
            "subwake_app",
            json!({
                "action":"responsibility.create",
                "body":{"request_id":"model-only","local_delivery":"each",
                    "plan":{"title":"情况核实","objective":"核实情况","deliverable":"按期报告",
                            "trigger":{"kind":"interval","minutes":60}}}
            }),
        ),
        _ => Answer::Text("等待桌面确认。"),
    })
    .await?;
    b.patch("/permissions", json!({"write":"allow","shell":"allow"}))
        .await?;
    let receipt = b
        .post(
            "/chats/top/runs",
            json!({
                "request_id":"draft","model_id":fixture.model,
                "input":{"text":"拟一个每小时核实一次的计划"}
            }),
        )
        .await?;
    let finished = b
        .poll(&format!("/runs/{}", id(&receipt)), |r| {
            matches!(
                r["state"].as_str(),
                Some("succeeded" | "failed" | "waiting_approval")
            )
        })
        .await?;
    assert_eq!(finished["state"], "succeeded", "{finished}");
    let rejected = last_chat_tool(&fixture.requests.lock().unwrap()[1])
        .unwrap()
        .1;
    assert_eq!(rejected["ok"], false, "{rejected}");
    assert!(
        rejected.to_string().contains("desktop confirmation"),
        "{rejected}"
    );
    assert!(array(&b.get(WORK).await?["items"]).is_empty());
    assert!(array(&b.get("/commitments").await?["commitments"]).is_empty());
    b.stop().await?;
    fixture.check(2);
    Ok(())
}

#[tokio::test]
async fn stable_fact_survives_rewording_and_recurs_after_recovery() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let b = Backend::start(&temp.path().join("data"), &temp.path().join("home")).await?;
    let fixture = Fixture::start(
        &b,
        &[
            "[STATE:17.fail] Windows 17 失败。",
            "[STATE:17.fail] 第 17 版未通过。",
            "[STATE:17.ok] 故障已恢复。",
            "[STATE:17.fail] 再次失败。",
        ],
    )
    .await?;
    let mut request = fixture.new_work();
    request["local_delivery"] = json!("changes");
    let item = b.post(WORK, request).await?;
    let path = format!("{WORK}/{}", id(&item));
    for (n, count) in [1, 1, 2, 3].iter().enumerate() {
        run(&b, &path, "runs", &format!("cycle-{n}")).await?;
        let rows = b.get(CARDS).await?;
        assert_eq!(array(&rows["deliveries"]).len(), *count, "{rows}");
        assert!(!rows.to_string().contains("[STATE:"));
    }
    let before = binding(&b, &item).await?;
    b.delete(&path).await?;
    assert!(array(&b.get(CARDS).await?["deliveries"]).is_empty());
    let removed = b.get(&format!("/commitments/{}", id(&before))).await?;
    assert_eq!(removed["state"], "closed");
    assert_eq!(removed["source_removed"], true);
    assert!(!removed.to_string().contains("再次失败"));
    b.stop().await?;
    fixture.check(4);
    Ok(())
}

async fn run(b: &Backend, path: &str, action: &str, key: &str) -> Result<Value> {
    let receipt = b
        .post(&format!("{path}/{action}"), json!({"request_id":key}))
        .await?;
    let run_id = receipt["run_id"].as_str().expect("expected submitted run");
    let finished = b
        .poll(&format!("/runs/{run_id}"), |row| {
            matches!(
                row["state"].as_str(),
                Some("succeeded" | "failed" | "cancelled" | "waiting_approval")
            )
        })
        .await?;
    assert_eq!(finished["state"], "succeeded", "{finished}");
    Ok(receipt)
}

async fn binding(b: &Backend, responsibility: &Value) -> Result<Value> {
    let rows = b.get("/commitments").await?;
    let all = array(&rows["commitments"]);
    assert_eq!(all.len(), 1, "{rows}");
    assert_eq!(all[0]["kind"], "recurring");
    assert_eq!(all[0]["responsibility_id"], responsibility["id"]);
    Ok(all[0].clone())
}

#[tokio::test]
async fn only_confirmed_recurring_work_uses_the_local_delivery_route() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let b = Backend::start(&temp.path().join("data"), &temp.path().join("home")).await?;
    let fixture = Fixture::start(
        &b,
        &[
            "Original route 54B1",
            "Preview only",
            "Windows build 22 failed.",
            "Windows build 22 failed.",
            "[SILENT] no changes",
            "Windows build 22 failed.",
            "Windows build 23 passed.",
        ],
    )
    .await?;
    let legacy = b.post(WORK, fixture.new_work()).await?;
    let path = format!("{WORK}/{}", id(&legacy));
    run(&b, &path, "runs", "legacy").await?;
    let before = b.get("/chats/top/messages").await?["messages"].clone();
    assert!(before.to_string().contains("Original route 54B1"));
    assert_eq!(b.get("/commitments").await?["commitments"], json!([]));
    assert_eq!(b.get(CARDS).await?["deliveries"], json!([]));
    let notices = b.get("/notices").await?;

    let confirmed = b
        .put(
            &path,
            json!({"revision":legacy["revision"],"local_delivery":"changes"}),
        )
        .await?;
    assert_eq!(b.get(WORK).await?["items"][0]["local_delivery"], "changes");
    let item = binding(&b, &confirmed).await?;
    run(&b, &path, "trial", "preview").await?;
    assert_eq!(b.get(CARDS).await?["deliveries"], json!([]));

    let first = run(&b, &path, "runs", "first").await?;
    let card = b.get(CARDS).await?["deliveries"][0].clone();
    assert_eq!(card["cid"], item["id"]);
    assert_eq!(card["kind"], "recurring");
    assert!(
        card["payload"]["summary"]
            .as_str()
            .unwrap()
            .contains("Windows build 22 failed.")
    );
    let repeat = run(&b, &path, "runs", "first").await?;
    assert_eq!(repeat["run_id"], first["run_id"]);
    run(&b, &path, "runs", "same-result").await?;
    run(&b, &path, "runs", "silent").await?;
    run(&b, &path, "runs", "still-same").await?;
    assert_eq!(b.get(CARDS).await?["deliveries"], json!([card]));

    run(&b, &path, "runs", "changed").await?;
    let cards = b.get(CARDS).await?["deliveries"].clone();
    assert_eq!(array(&cards).len(), 2);
    assert_eq!(cards[1]["cid"], item["id"]);
    assert!(
        cards[1]["payload"]["summary"]
            .as_str()
            .unwrap()
            .contains("Windows build 23 passed.")
    );
    assert_ne!(
        cards[1]["payload"]["cycle_key"],
        card["payload"]["cycle_key"]
    );
    assert_ne!(cards[1]["change_seq"], card["change_seq"]);
    let ack = format!("{CARDS}/{}/{}/ack", id(&item), card["change_seq"]);
    for _ in 0..2 {
        b.post(&ack, json!({})).await?;
    }
    let unread = b.get(&format!("{CARDS}?unread_only=true")).await?;
    assert_eq!(unread["deliveries"], json!([cards[1]]));
    assert_eq!(b.get("/chats/top/messages").await?["messages"], before);
    assert_eq!(b.get("/notices").await?, notices);
    b.stop().await?;
    fixture.check(7);
    Ok(())
}

async fn miss_three_slots(data: &Path, work_id: &str) -> Result<()> {
    // Move only the isolated scheduler's next slot while the process is down.
    // The test uses an hourly plan. The next three slots are already due.
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as i64;
    let pool = SqlitePool::connect_with(
        SqliteConnectOptions::new().filename(data.join("subwake.sqlite3")),
    )
    .await?;
    let n = sqlx::query("UPDATE responsibilities SET next_at=? WHERE id=?")
        .bind(now - 125 * 60_000)
        .bind(work_id)
        .execute(&pool)
        .await?;
    assert_eq!(n.rows_affected(), 1);
    pool.close().await;
    Ok(())
}

#[tokio::test]
async fn each_cycle_delivers_even_when_silent_and_restart_coalesces_missed_slots() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let data = temp.path().join("data");
    let home = temp.path().join("home");
    let b = Backend::start(&data, &home).await?;
    let fixture = Fixture::start(&b, &["[SILENT] 无变化", "[SILENT] 无变化"]).await?;
    let mut request = fixture.new_work();
    request["local_delivery"] = json!("each");
    let created = b.post(WORK, request.clone()).await?;
    assert_eq!(b.post(WORK, request).await?["id"], created["id"]);
    let item = binding(&b, &created).await?;
    let path = format!("{WORK}/{}", id(&created));
    let before = b.get("/chats/top/messages").await?["messages"].clone();
    let notices = b.get("/notices").await?;
    let first = run(&b, &path, "runs", "manual").await?;
    let first_card = b.get(CARDS).await?["deliveries"][0].clone();
    assert_eq!(first_card["cid"], item["id"]);
    let paused = b
        .put(&path, json!({"revision":created["revision"],"paused":true}))
        .await?;
    assert_eq!(paused["local_delivery"], "each");
    assert!(paused["next_at"].is_null());
    assert_eq!(binding(&b, &created).await?["state"], "paused");
    assert_eq!(
        b.get("/responsibilities/keep-alive").await?["needed"],
        false
    );
    b.stop().await?;

    let b = Backend::start(&data, &home).await?;
    assert_eq!(b.get(WORK).await?["items"][0]["paused"], true);
    assert_eq!(
        b.get(CARDS).await?["deliveries"][0]["seq"],
        first_card["seq"]
    );
    let resumed = b
        .put(&path, json!({"revision":paused["revision"],"paused":false}))
        .await?;
    assert!(resumed["next_at"].is_number());
    assert_eq!(resumed["local_delivery"], "each");
    assert_eq!(binding(&b, &created).await?["id"], item["id"]);
    b.kill().await?;
    fixture.check(1);
    miss_three_slots(&data, id(&created)).await?;

    let b = Backend::start(&data, &home).await?;
    let state = b
        .poll(WORK, |v| {
            let run = &v["items"][0]["runs"][0];
            run["cause"] == "schedule" && run["run_state"] == "succeeded"
        })
        .await?;
    let current = &state["items"][0];
    assert_eq!(array(&current["runs"]).len(), 2);
    assert_ne!(current["runs"][0]["run_id"], first["run_id"]);
    assert_eq!(current["runs"][1]["run_id"], first["run_id"]);
    let delivered = b.get(CARDS).await?["deliveries"].clone();
    assert_eq!(array(&delivered).len(), 2, "{delivered}");
    assert_eq!(delivered[1]["cid"], item["id"]);
    assert_ne!(delivered[1]["seq"], first_card["seq"]);
    assert_eq!(delivered[1]["payload"]["missed"], 2);
    assert_ne!(
        delivered[1]["payload"]["cycle_key"],
        first_card["payload"]["cycle_key"]
    );
    b.stop().await?;

    let b = Backend::start(&data, &home).await?;
    assert_eq!(b.get(CARDS).await?["deliveries"], delivered);
    assert_eq!(array(&b.get(WORK).await?["items"][0]["runs"]).len(), 2);
    assert_eq!(b.get("/chats/top/messages").await?["messages"], before);
    assert_eq!(b.get("/notices").await?, notices);
    b.stop().await?;
    fixture.check(2);
    Ok(())
}

#[tokio::test]
async fn quoting_an_older_cycle_and_stopping_its_local_tracking_leave_the_schedule_intact()
-> Result<()> {
    let temp = tempfile::tempdir()?;
    let b = Backend::start(&temp.path().join("data"), &temp.path().join("home")).await?;
    let fixture = Fixture::start(
        &b,
        &[
            "First observation",
            "New observation",
            "已查询。",
            "No longer tracked",
            "Legacy route resumed",
        ],
    )
    .await?;
    b.put(
        "/agent-architecture",
        json!({
            "architecture":"codex","compact_after_tokens":32768,"retain_recent_tokens":8192
        }),
    )
    .await?;
    let mut request = fixture.new_work();
    request["local_delivery"] = json!("each");
    let confirmed = b.post(WORK, request).await?;
    let path = format!("{WORK}/{}", id(&confirmed));
    run(&b, &path, "runs", "one").await?;
    let old = b.get(CARDS).await?["deliveries"][0].clone();
    run(&b, &path, "runs", "two").await?;
    let item = binding(&b, &confirmed).await?;
    assert_ne!(item["change_seq"], old["change_seq"]);
    let reference = json!({
        "cid":old["cid"],"bound_rev":old["bound_rev"],"change_seq":old["change_seq"]
    });
    let quote = b
        .post(
            "/chats/top/runs",
            json!({
                "request_id":"quote-cycle","model_id":fixture.model,
                "input":{"text":"这件事现在怎么样了？","commitment_ref":reference}
            }),
        )
        .await?;
    b.poll(&format!("/runs/{}", id(&quote)), |v| {
        v["state"] == "succeeded"
    })
    .await?;
    {
        let history = fixture.requests.lock().unwrap();
        let block = array(&history[2]["messages"])
            .iter()
            .filter_map(|m| m["content"].as_str())
            .find(|s| s.contains("[commitment_ref]"))
            .expect("desktop-confirmed responsibilities need no fabricated top user message");
        assert!(block.contains(id(&item)), "{block}");
        assert!(block.contains("New observation"), "{block}");
        assert!(block.contains("\"stale\":true"), "{block}");
    }

    let stop = format!("/commitments/{}/actions", id(&item));
    let action = json!({
        "action":"stop","request_id":"stop-following",
        "expected_rev":item["rev"],"expected_change_seq":item["change_seq"]
    });
    let closed = b.post(&stop, action.clone()).await?;
    assert_eq!(closed["state"], "closed");
    assert_eq!(b.post(&stop, action).await?, closed);
    let changed = b.get(WORK).await?["items"][0].clone();
    assert_eq!(changed["local_delivery"], "stopped");
    assert_eq!(changed["paused"], false);
    assert_eq!(changed["next_at"], confirmed["next_at"]);
    let cards = b.get(CARDS).await?["deliveries"].clone();
    let before = b.get("/chats/top/messages").await?["messages"].clone();
    run(&b, &path, "runs", "detached").await?;
    assert_eq!(b.get(CARDS).await?["deliveries"], cards);
    assert_eq!(b.get("/chats/top/messages").await?["messages"], before);
    b.put(
        &path,
        json!({"revision":changed["revision"],"local_delivery":"off"}),
    )
    .await?;
    run(&b, &path, "runs", "legacy-again").await?;
    assert!(
        b.get("/chats/top/messages").await?["messages"]
            .to_string()
            .contains("Legacy route resumed")
    );
    assert_eq!(b.get(CARDS).await?["deliveries"], cards);
    b.stop().await?;
    fixture.check(5);
    Ok(())
}
