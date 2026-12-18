//! Exercise the coordinator through HTTP. Only the model is scripted. Both
//! manifests go through real file uploads, tool reads and stored receipts.
mod support;

#[path = "commitments_work/dispatch.rs"]
mod dispatch;
#[path = "commitments_work/recheck.rs"]
mod recheck;

use anyhow::Result;
use axum::{Json, Router, http::StatusCode, routing::post};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

const TITLE: &str = "Windows 桌面包和测试报告 WIN-612";
const CARDS: &str = "/commitment-deliveries";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

#[derive(Default)]
struct Script {
    steps: VecDeque<Answer>,
    requests: Vec<Value>,
    current: Value,
    previous_check: Value,
    local_completion: bool,
}

impl Script {
    fn answer(&mut self, body: Value) -> Answer {
        // The script learns the ID and version only from the same model-visible
        // tool receipt a real provider would get. Never read or edit SQLite here.
        if !self.requests.is_empty()
            && let Some((_, receipt)) = last_chat_tool(&body)
            && receipt["commitment"].is_object()
        {
            self.current = receipt["commitment"].clone();
        }
        self.requests.push(body);
        let Some(mut answer) = self.steps.pop_front() else {
            return Answer::Text("已记录本次检查。");
        };
        if let Answer::Call(key, name, args) = &mut answer
            && name == "manage_commitment"
            && matches!(args["action"].as_str(), Some("verify" | "accept"))
        {
            if *key == "retry-report" {
                *args = self.previous_check.clone();
            } else {
                args["id"] = self.current["id"].clone();
                args["expected_rev"] = self.current["rev"].clone();
                args["expected_change_seq"] = self.current["change_seq"].clone();
                self.previous_check = args.clone();
            }
        }
        answer
    }
}

struct TestApp {
    backend: Backend,
    model: String,
    script: Arc<Mutex<Script>>,
    _provider: Server,
    dir: tempfile::TempDir,
}

impl TestApp {
    async fn start() -> Result<Self> {
        let script = Arc::new(Mutex::new(Script::default()));
        let handler = script.clone();
        let provider = Server::start(Router::new().route(
            "/v1/chat/completions",
            post(move |Json(body): Json<Value>| {
                let answer = handler.lock().unwrap().answer(body);
                async move { chat_sse(answer) }
            }),
        ))
        .await?;
        let dir = tempfile::tempdir()?;
        let backend = Backend::start(&dir.path().join("data"), &dir.path().join("home")).await?;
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
        let model = backend
            .add_model(&provider.url, "coordinator", "chat_completions")
            .await?;
        assert!(
            array(&backend.get("/capabilities").await?["features"])
                .iter()
                .any(|name| name == "work_commitments")
        );
        Ok(Self {
            backend,
            model,
            script,
            _provider: provider,
            dir,
        })
    }

    async fn manifest(&self, slot: &str, version: &str) -> Result<String> {
        let text = json!({"artifact":slot,"version":version}).to_string();
        let file = self
            .backend
            .post(
                "/chats/top/files",
                json!({
                    "name":format!("{slot}.json"),"data_base64":STANDARD.encode(text)
                }),
            )
            .await?;
        Ok(id(&file).to_owned())
    }

    async fn turn(&self, key: &str, input: Value, steps: Vec<Answer>) -> Result<Vec<Value>> {
        let count = steps.len();
        *self.script.lock().unwrap() = Script {
            steps: steps.into(),
            ..Default::default()
        };
        let run = self
            .backend
            .post(
                "/chats/top/runs",
                json!({
                    "model_id":self.model,"request_id":key,"input":input
                }),
            )
            .await?;
        let done = self
            .backend
            .poll(&format!("/runs/{}", id(&run)), |r| {
                !matches!(r["state"].as_str(), Some("queued" | "running"))
            })
            .await?;
        assert_eq!(done["state"], "succeeded", "{done}");
        let replay = self.backend.replay_successful_run(id(&run)).await?;
        let mut script = self.script.lock().unwrap();
        script.local_completion = replay.last().unwrap()["data"]["local_delivery"] == true;
        assert_eq!(script.requests.len(), count + 1);
        Ok(std::mem::take(&mut script.requests))
    }

    async fn check(&self, report: Option<&str>, until: i64) -> Result<Value> {
        let desktop = self.manifest("desktop", "v1.2.3").await?;
        let mut files = vec![desktop.clone()];
        let mut steps = vec![
            call(
                "work",
                "manage_commitment",
                json!({
                    "action":"create","kind":"work","title":TITLE,
                    "criteria":"核对桌面包与测试报告的版本是否相同。",
                    "criteria_mode":"same_version","notify_policy":"exceptions",
                    "valid_until":until,"required":["desktop","report"]
                }),
            ),
            call(
                "read-desktop",
                "read_attachment",
                json!({"file_id":desktop}),
            ),
            call(
                "check-desktop",
                "manage_commitment",
                json!({
                    "action":"verify","dispatch_id":"desktop","call_id":"read-desktop"
                }),
            ),
        ];
        if let Some(version) = report {
            let file = self.manifest("report", version).await?;
            steps.extend([
                call("read-report", "read_attachment", json!({"file_id":file})),
                call(
                    "check-report",
                    "manage_commitment",
                    json!({
                        "action":"verify","dispatch_id":"report","call_id":"read-report"
                    }),
                ),
                call(
                    "retry-report",
                    "manage_commitment",
                    json!({"action":"verify"}),
                ),
            ]);
            files.push(file);
        }
        let requests = self
            .turn(
                "inspect",
                json!({
                    "text":"等桌面包和报告都到后核对版本，有问题再通知我。","files":files
                }),
                steps,
            )
            .await?;
        let receipt = |index: usize| {
            let (key, out) = last_chat_tool(&requests[index]).unwrap();
            assert_eq!(out["ok"], true, "{key}: {out}");
            out["commitment"].clone()
        };
        let created = receipt(1);
        assert_eq!(created["kind"], "work");
        assert_eq!(created["sealed"], true);
        assert_eq!(created["required_count"], 2);
        let first = receipt(3);
        assert_eq!(first["state"], "waiting");
        assert_eq!(slot(&first, "desktop")["version"], "v1.2.3");
        assert!(slot(&first, "report")["evidence_id"].is_null());
        let result = if let Some(version) = report {
            let checked = receipt(5);
            assert_eq!(slot(&checked, "report")["version"], version);
            assert_ne!(
                slot(&checked, "report")["evidence_id"],
                slot(&checked, "desktop")["evidence_id"]
            );
            let replayed = receipt(6);
            assert_eq!(replayed["change_seq"], checked["change_seq"]);
            checked
        } else {
            first
        };
        let detail = self
            .backend
            .get(&format!("/commitments/{}", id(&created)))
            .await?;
        assert_eq!(detail["change_seq"], result["change_seq"]);
        assert_eq!(detail["state"], result["state"]);
        Ok(detail)
    }
}

fn slot<'a>(item: &'a Value, name: &str) -> &'a Value {
    array(&item["dispatches"])
        .iter()
        .find(|row| row["dispatch_id"] == name)
        .unwrap_or_else(|| panic!("no dispatch {name}: {item}"))
}

#[tokio::test]
async fn matching_manifests_finish_silently_and_remain_searchable() -> Result<()> {
    let app = TestApp::start().await?;
    let item = app.check(Some("v1.2.3"), now_ms() + 3_600_000).await?;
    assert!(!app.script.lock().unwrap().local_completion);
    let b = &app.backend;
    assert_eq!(item["state"], "done");
    for name in ["desktop", "report"] {
        let entry = slot(&item, name);
        assert!(entry["evidence_file_id"].is_string(), "{entry}");
        assert!(
            entry["evidence_id"].is_string() && entry["observed_at"].is_number(),
            "{entry}"
        );
    }
    assert_eq!(b.get(CARDS).await?["deliveries"], json!([]));
    assert_eq!(
        b.get("/commitments?kind=work&filter=active").await?["commitments"],
        json!([])
    );
    let history = b
        .get("/commitments?kind=work&filter=history&q=WIN-612")
        .await?;
    assert_eq!(array(&history["commitments"]).len(), 1);
    assert_eq!(history["commitments"][0]["id"], id(&item));
    assert_eq!(
        b.get("/commitments?kind=work&q=other-987").await?["commitments"],
        json!([])
    );
    app.backend.stop().await
}

#[tokio::test]
async fn later_report_completes_the_quoted_work_after_a_cold_start() -> Result<()> {
    let mut app = TestApp::start().await?;
    let item = app.check(None, now_ms() + 3_600_000).await?;
    app.backend.stop().await?;
    app.backend =
        Backend::start(&app.dir.path().join("data"), &app.dir.path().join("home")).await?;
    let report = app.manifest("report", "v1.2.3").await?;
    let reference = json!({
        "cid":id(&item),"bound_rev":item["rev"],"change_seq":item["change_seq"]
    });
    let steps = vec![
        call(
            "reload",
            "manage_commitment",
            json!({"action":"get","id":id(&item)}),
        ),
        call("read-late", "read_attachment", json!({"file_id":report})),
        call(
            "verify-late",
            "manage_commitment",
            json!({
                "action":"verify","dispatch_id":"report","call_id":"read-late"
            }),
        ),
    ];
    let requests = app
        .turn(
            "late-report",
            json!({"text":"报告出来了，继续核对。","files":[report],"commitment_ref":reference}),
            steps,
        )
        .await?;
    let focus = array(&requests[0]["messages"])
        .iter()
        .filter_map(|m| m["content"].as_str())
        .find(|s| s.contains("[commitment_ref]"))
        .expect("missing current reference");
    assert!(
        focus.contains(id(&item)) && focus.contains("\"stale\":false"),
        "{focus}"
    );
    assert!(
        focus.contains("\"missing\":[\"report\"]") && focus.contains("v1.2.3"),
        "{focus}"
    );
    let checked = last_chat_tool(&requests[3]).unwrap().1;
    assert_eq!(checked["ok"], true, "{checked}");
    // The new fact belongs to the tool reply, not to an edit of the
    // preceding user input. A later turn can load the updated state.
    for next in &requests[1..] {
        let (step, _) = last_chat_tool(next).unwrap();
        let messages = array(&next["messages"]);
        for (index, original) in array(&requests[0]["messages"]).iter().enumerate() {
            assert_eq!(
                messages.get(index),
                Some(original),
                "step {step} changed the prompt prefix at message {index}"
            );
        }
    }
    let done = &checked["commitment"];
    assert_eq!(id(done), id(&item));
    assert_eq!(done["rev"], item["rev"]);
    assert_eq!(done["state"], "done");
    assert_eq!(
        slot(done, "desktop")["evidence_id"],
        slot(&item, "desktop")["evidence_id"]
    );
    assert_eq!(app.backend.get(CARDS).await?["deliveries"], json!([]));
    app.backend.stop().await
}

#[tokio::test]
async fn mismatched_versions_post_once_and_a_revised_scope_rejects_old_card_writes() -> Result<()> {
    let app = TestApp::start().await?;
    let item = app.check(Some("v1.2.4"), now_ms() + 3_600_000).await?;
    assert!(app.script.lock().unwrap().local_completion);
    assert_eq!(item["state"], "needs_user");
    let b = &app.backend;
    let cards = b.get(CARDS).await?;
    assert_eq!(array(&cards["deliveries"]).len(), 1);
    let card = &cards["deliveries"][0];
    assert_eq!(card["kind"], "work");
    assert_eq!(card["cid"], id(&item));
    assert!(card["acked_at"].is_null());
    assert_eq!(card["payload"]["outcome"], "mismatch");
    let summary = card["payload"]["summary"].as_str().unwrap();
    assert!(
        summary.contains("v1.2.3") && summary.contains("v1.2.4"),
        "{summary}"
    );
    let detail = format!("/commitments/{}", id(&item));
    let actions = format!("{detail}/actions");
    let revision = json!({
        "request_id":"windows-only","action":"revise",
        "expected_rev":item["rev"],"expected_change_seq":item["change_seq"],
        "title":"只核对 Windows 版本","criteria":"仅核对 Windows 安装包和测试报告",
        "criteria_mode":"same_version","notify_policy":"exceptions",
        "valid_until":now_ms()+3_600_000,"required":["desktop","report"]
    });
    let next = b.post(&actions, revision.clone()).await?;
    assert_eq!(b.post(&actions, revision).await?, next);
    assert_ne!(next["rev"], item["rev"]);
    for name in ["desktop", "report"] {
        assert!(slot(&next, name)["evidence_id"].is_null());
    }
    // The incoming quote is old. Copying today's CAS fields into the
    // model's write must not authorize it to overwrite the new scope.
    let old = json!({
        "cid":card["cid"],"bound_rev":card["bound_rev"],"change_seq":card["change_seq"]
    });
    let stop = json!({
        "action":"stop","id":id(&next),"expected_rev":next["rev"],"expected_change_seq":next["change_seq"]
    });
    let requests = app
        .turn(
            "old-card",
            json!({"text":"取消这个","commitment_ref":old}),
            vec![call("stale", "manage_commitment", stop)],
        )
        .await?;
    assert!(
        array(&requests[0]["messages"]).iter().any(|m| m["content"]
            .as_str()
            .is_some_and(|s| s.contains("[commitment_ref]")
                && s.contains(id(&next))
                && s.contains("\"stale\":true")))
    );
    assert_eq!(last_chat_tool(&requests[1]).unwrap().1["ok"], false);
    assert!(!app.script.lock().unwrap().local_completion);
    let stale = b
        .client
        .post(format!("{}{actions}", b.url))
        .bearer_auth(&b.token)
        .json(
            &json!({"request_id":"old-stop","action":"stop","expected_rev":item["rev"],
            "expected_change_seq":item["change_seq"]}),
        )
        .send()
        .await?;
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    assert_eq!(b.get(&detail).await?["change_seq"], next["change_seq"]);
    assert_eq!(array(&b.get(CARDS).await?["deliveries"]).len(), 1);
    app.backend.stop().await
}

#[tokio::test]
async fn user_accept_requires_an_actual_read_and_an_explicit_desktop_decision() -> Result<()> {
    let app = TestApp::start().await?;
    let file = app.manifest("desktop", "v2.3.4").await?;
    let steps = vec![
        call(
            "new",
            "manage_commitment",
            json!({
                "action":"create","kind":"work","title":"检查桌面包",
                "criteria":"读完桌面包版本后请我核对。",
                "criteria_mode":"user_accept","required":["desktop"]
            }),
        ),
        // A plausible-looking ID without a receipt cannot stand in for a read.
        call(
            "forged",
            "manage_commitment",
            json!({
                "action":"verify","dispatch_id":"desktop","call_id":"read-not-executed"
            }),
        ),
        call("read", "read_attachment", json!({"file_id":file})),
        call(
            "verify",
            "manage_commitment",
            json!({
                "action":"verify","dispatch_id":"desktop","call_id":"read"
            }),
        ),
        call(
            "self-approve",
            "manage_commitment",
            json!({"action":"accept"}),
        ),
    ];
    let requests = app
        .turn(
            "user-accept",
            json!({"text":"核对桌面包版本，最后让我验收。","files":[file]}),
            steps,
        )
        .await?;
    let result = |i: usize| last_chat_tool(&requests[i]).unwrap().1;
    assert_eq!(result(1)["ok"], true, "{}", result(1));
    assert_eq!(result(2)["ok"], false, "{}", result(2));
    let verified = result(4);
    assert!(app.script.lock().unwrap().local_completion);
    assert_eq!(verified["ok"], true, "{verified}");
    let item = &verified["commitment"];
    assert_eq!(item["state"], "needs_user");
    assert_eq!(result(5)["ok"], false);
    let b = &app.backend;
    let detail = format!("/commitments/{}", id(item));
    let cards = b.get(CARDS).await?;
    assert_eq!(array(&cards["deliveries"]).len(), 1);
    let card = &cards["deliveries"][0];
    let ack = format!("{CARDS}/{}/{}/ack", id(item), card["change_seq"]);
    b.post(&ack, json!({})).await?;
    assert_eq!(b.get(&detail).await?["state"], "needs_user");
    let actions = format!("{detail}/actions");
    let accept = json!({
        "action":"accept","request_id":"desktop-accept",
        "expected_rev":item["rev"],"expected_change_seq":item["change_seq"]
    });
    let done = b.post(&actions, accept.clone()).await?;
    assert_eq!(done["state"], "done");
    assert_eq!(b.post(&actions, accept).await?, done);
    assert_eq!(b.get(&detail).await?["state"], "done");
    assert_eq!(array(&b.get(CARDS).await?["deliveries"]).len(), 1);
    app.backend.stop().await
}

#[tokio::test]
async fn overdue_work_identifies_the_missing_report_once_after_restart() -> Result<()> {
    let mut app = TestApp::start().await?;
    let due = now_ms() + 5000;
    let item = app.check(None, due).await?;
    assert_eq!(app.backend.get(CARDS).await?["deliveries"], json!([]));
    assert_eq!(
        app.backend.get("/responsibilities/keep-alive").await?["needed"],
        true
    );
    let messages = app.backend.get("/chats/top/messages").await?["messages"].clone();
    let notices = app.backend.get("/notices").await?;
    app.backend.kill().await?;
    tokio::time::sleep(Duration::from_millis((due - now_ms()).max(0) as u64 + 10)).await;
    let data = app.dir.path().join("data");
    let home = app.dir.path().join("home");
    app.backend = Backend::start(&data, &home).await?;
    let cards = app
        .backend
        .poll(CARDS, |v| !array(&v["deliveries"]).is_empty())
        .await?;
    assert_eq!(array(&cards["deliveries"]).len(), 1);
    let card = &cards["deliveries"][0];
    assert_eq!(card["cid"], id(&item));
    assert_eq!(card["kind"], "work");
    assert!(card["payload"].to_string().contains("report"), "{card}");
    let state = app
        .backend
        .get(&format!("/commitments/{}", id(&item)))
        .await?;
    assert_eq!(state["state"], "expired");
    app.backend.stop().await?;
    let restored = Backend::start(&data, &home).await?;
    assert_eq!(restored.get(CARDS).await?, cards);
    assert_eq!(
        restored.get("/chats/top/messages").await?["messages"],
        messages
    );
    assert_eq!(restored.get("/notices").await?, notices);
    assert_eq!(
        restored.get("/responsibilities/keep-alive").await?["needed"],
        false
    );
    restored.stop().await?;
    assert!(app.script.lock().unwrap().requests.is_empty());
    Ok(())
}
