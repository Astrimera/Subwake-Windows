//! Coordinator memory regressions using real HTTP requests and an isolated store.
mod support;

use anyhow::Result;
use axum::{Json, Router, http::StatusCode, response::Response, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use support::{Answer, Backend, Server, array, call, id, responses_sse, stream};
use tokio::sync::Notify;

async fn configure(b: &Backend, server: &Server) -> Result<String> {
    b.put("/summary-settings", json!({"automatic":false}))
        .await?;
    b.put("/memory/dream-settings", json!({"enabled":false}))
        .await?;
    b.put(
        "/agent-architecture",
        json!({"architecture":"codex","compact_after_tokens":32768,"retain_recent_tokens":8192}),
    )
    .await?;
    b.add_model(&server.url, "fixture", "responses").await
}

async fn turn(b: &Backend, chat: &str, request_id: &str, text: &str) -> Result<()> {
    let run = b
        .post(
            &format!("/chats/{chat}/runs"),
            json!({"request_id":request_id,"input":{"text":text}}),
        )
        .await?;
    let done = b
        .poll(&format!("/runs/{}", id(&run)), |r| {
            matches!(
                r["state"].as_str(),
                Some("succeeded" | "failed" | "cancelled" | "waiting_approval")
            )
        })
        .await?;
    assert_eq!(done["state"], "succeeded", "{done}");
    Ok(())
}

async fn delete_message(b: &Backend, seq: i64) -> Result<Value> {
    let status = b.get("/chats/top/messages/undo").await?;
    let point = json!({"message": seq});
    let mut body = json!({
        "history_revision":status["history_revision"],
        "range":{"between":{"start":point,"end":point}}
    });
    let path = "/chats/top/messages/delete";
    let preview = b.post(path, body.clone()).await?;
    assert_eq!(preview["message_count"], 1);
    body["confirmation"] = preview["confirmation"].clone();
    b.post(path, body).await
}

const EPISODE_MARKER: &str = "OrbitMapEpisode4942";
const PREFERENCE_MARKER: &str = "TimezonePreference7281";

fn dream_response(seq: i64) -> Response {
    // Neither marker was ever in the transcript. A match in a subsequent
    // request can only come from reusing derived material.
    let proposal = json!({
        "episodes":[{
            "topic":"OrbitMap 地图评审", "entities":["OrbitMap", "地图评审"],
            "summary":format!("OrbitMap 地图评审定在周二下午三点 {EPISODE_MARKER}"),
            "status":"active","source_seqs":[seq],"scope":"top"
        }],
        "preferences":[{
            "key":"timezone","text":format!("日程时间默认使用北京时间 {PREFERENCE_MARKER}"),
            "source_message_seq":seq,"scope":"global"
        }]
    });
    let output = json!({
        "type":"message","role":"assistant",
        "content":[{"type":"output_text","text":proposal.to_string()}]
    });
    stream(
        vec![
            json!({"type":"response.output_item.done","item":output}),
            json!({"type":"response.completed","response":{"status":"completed","output":[output]}}),
        ],
        false,
    )
}

#[derive(Default)]
struct Provider {
    source: Mutex<i64>,
    started: Notify,
    resume: Notify,
    prompts: Mutex<Vec<Value>>,
    next: Mutex<Option<Answer>>,
}

impl Provider {
    async fn start(self: &Arc<Self>) -> Result<Server> {
        let handler = self.clone();
        Server::start(Router::new().route(
            "/v1/responses",
            post(move |Json(body): Json<Value>| {
                let handler = handler.clone();
                async move { handler.serve(body).await }
            }),
        ))
        .await
    }

    async fn serve(&self, body: Value) -> Response {
        if body["instructions"]
            .as_str()
            .is_some_and(|s| s.contains("sleep-time memory consolidator"))
        {
            let seq = *self.source.lock().unwrap();
            assert!(
                body["input"]
                    .to_string()
                    .contains(&format!("#{seq} [user]"))
            );
            self.started.notify_one();
            self.resume.notified().await;
            return dream_response(seq);
        }
        self.prompts.lock().unwrap().push(body);
        let next = self.next.lock().unwrap().take();
        responses_sse(next.unwrap_or(Answer::Text("已收到。")))
    }

    fn last_request(&self) -> String {
        self.prompts.lock().unwrap().last().unwrap().to_string()
    }

    async fn newest_source(&self, b: &Backend) -> Result<i64> {
        let inputs = b.get("/chats/top/inputs").await?;
        let seq = array(&inputs["inputs"])
            .iter()
            .filter_map(|i| i["message_seq"].as_i64())
            .max()
            .unwrap();
        *self.source.lock().unwrap() = seq;
        Ok(seq)
    }
}

async fn assert_absent(b: &Backend, db: &sqlx::SqlitePool) -> Result<()> {
    assert_eq!(b.get("/memory/episodes").await?["episodes"], json!([]));
    assert_eq!(b.get("/work-memories").await?["items"], json!([]));
    let indexed: i64 = sqlx::query_scalar(
        "SELECT (SELECT COUNT(*) FROM work_memories_fts WHERE instr(text,?)>0)
              + (SELECT COUNT(*) FROM personal_episodes_fts WHERE instr(summary,?)>0)",
    )
    .bind(PREFERENCE_MARKER)
    .bind(EPISODE_MARKER)
    .fetch_one(db)
    .await?;
    assert_eq!(indexed, 0, "derived memory remained searchable");
    Ok(())
}

#[tokio::test]
async fn native_windows_recall_only_current_relevant_coordinator_memory() -> Result<()> {
    let gate = Arc::new(Provider::default());
    let server = gate.start().await?;
    let tmp = tempfile::tempdir()?;
    let b = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    configure(&b, &server).await?;
    turn(
        &b,
        "top",
        "source",
        "OrbitMap 地图评审定在周二下午三点，以后所有日程都按北京时间显示。",
    )
    .await?;
    let source = gate.newest_source(&b).await?;
    gate.resume.notify_one();
    let saved = b.post("/memory/consolidate", json!({})).await?;
    assert_eq!(saved["episodes_saved"], 1);
    for mode in ["checkpoint", "ledger", "rolling_history"] {
        b.put(
            "/agent-architecture",
            json!({"architecture":mode,"compact_after_tokens":32768,"retain_recent_tokens":8192}),
        )
        .await?;
        let question = "回顾 OrbitMap 地图评审的时间。";
        turn(&b, "top", &format!("recall-{mode}"), question).await?;
        let request = gate.last_request();
        assert_eq!(request.matches(EPISODE_MARKER).count(), 1, "{mode}");
        assert!(request.contains(PREFERENCE_MARKER));
        assert!(request.find(EPISODE_MARKER) < request.rfind(question));
        let history = b.get("/chats/top/messages?limit=100").await?;
        assert!(!history.to_string().contains(EPISODE_MARKER));
        turn(
            &b,
            "top",
            &format!("other-{mode}"),
            "Check nebula inventory.",
        )
        .await?;
        assert!(!gate.last_request().contains(EPISODE_MARKER), "{mode}");
    }
    delete_message(&b, source).await?;
    turn(&b, "top", "removed", "回顾 OrbitMap 地图评审的时间。").await?;
    let request = gate.last_request();
    assert!(!request.contains(EPISODE_MARKER) && !request.contains(PREFERENCE_MARKER));
    b.stop().await?;
    Ok(())
}

#[tokio::test]
async fn deleting_sources_rejects_late_dream_and_evicts_derived_data() -> Result<()> {
    let gate = Arc::new(Provider::default());
    let server = gate.start().await?;
    let tmp = tempfile::tempdir()?;
    let (data, home) = (tmp.path().join("data"), tmp.path().join("home"));
    let b = Backend::start(&data, &home).await?;
    configure(&b, &server).await?;
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(data.join("subwake.sqlite3"))
            .read_only(true),
    )
    .await?;
    let text = "OrbitMap 地图评审定在周二下午三点，以后所有日程都按北京时间显示。";
    turn(&b, "top", "old", text).await?;
    let seq = gate.newest_source(&b).await?;
    let initial = b.get("/memory/dream-settings").await?;
    // Model output arrives only after the actual deletion is visible.
    let pending = b
        .client
        .post(format!("{}/memory/consolidate", b.url))
        .bearer_auth(&b.token)
        .json(&json!({}))
        .send();
    let staged = async {
        tokio::time::timeout(Duration::from_secs(4), gate.started.notified()).await?;
        delete_message(&b, seq).await?;
        gate.resume.notify_one();
        Ok::<(), anyhow::Error>(())
    };
    let (response, deleted) = tokio::join!(pending, staged);
    deleted?;
    assert_eq!(response?.status(), StatusCode::CONFLICT);
    assert_eq!(
        b.get("/memory/dream-settings").await?["last_processed_seq"],
        initial["last_processed_seq"]
    );
    assert_absent(&b, &db).await?;

    // The identical text from a new direct message has a new source ID.
    turn(&b, "top", "fresh", text).await?;
    let fresh = gate.newest_source(&b).await?;
    assert!(fresh > seq);
    gate.resume.notify_one();
    let saved = b.post("/memory/consolidate", json!({})).await?;
    assert_eq!(saved["episodes_saved"], 1, "{saved}");
    assert_eq!(saved["preferences_saved"], 1, "{saved}");
    let records = b.get("/work-memories").await?;
    assert_eq!(records["items"][0]["authority"], "dream");
    assert_eq!(records["items"][0]["source_message_seq"], fresh);
    let episodes = b.get("/memory/episodes").await?;
    assert_eq!(episodes["episodes"][0]["source_seqs"], json!([fresh]));
    let ask = "回顾 OrbitMap 地图评审的时间。";
    turn(&b, "top", "recall", ask).await?;
    let prompt = gate.last_request();
    assert!(prompt.contains(PREFERENCE_MARKER) && prompt.contains(EPISODE_MARKER));

    let removed = delete_message(&b, fresh).await?;
    assert_absent(&b, &db).await?;
    turn(&b, "top", "after-delete", ask).await?;
    let prompt = gate.last_request();
    assert!(!prompt.contains(PREFERENCE_MARKER) && !prompt.contains(EPISODE_MARKER));
    b.post(
        "/chats/top/messages/undo",
        json!({
            "batch_id":removed["batch_id"],"history_revision":removed["history_revision"]
        }),
    )
    .await?;
    assert_absent(&b, &db).await?;
    db.close().await;
    b.stop().await?;
    let b = Backend::start(&data, &home).await?;
    turn(&b, "top", "after-restart", ask).await?;
    let prompt = gate.last_request();
    assert!(
        prompt.contains(text),
        "undo must restore the original user message"
    );
    assert!(!prompt.contains(PREFERENCE_MARKER) && !prompt.contains(EPISODE_MARKER));
    b.stop().await
}

#[tokio::test]
async fn manual_correction_survives_new_dream_and_source_deletion() -> Result<()> {
    const MANUAL: &str = "日程时间默认使用 UTC ManualUtc7546";
    let gate = Arc::new(Provider::default());
    let server = gate.start().await?;
    let tmp = tempfile::tempdir()?;
    let b = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    configure(&b, &server).await?;
    let original = "以后所有日程都按北京时间显示，OrbitMap 地图评审定在周二下午三点。";
    turn(&b, "top", "source", original).await?;
    let seq = gate.newest_source(&b).await?;
    gate.resume.notify_one();
    let result = b.post("/memory/consolidate", json!({})).await?;
    assert_eq!(result["preferences_saved"], 1);
    let records = b.get("/work-memories").await?;
    let memory = &records["items"][0];
    let path = format!("/work-memories/{}", id(memory));
    let corrected = b
        .put(
            &path,
            json!({
                "kind":"preference","source":"User","text":MANUAL,
                "expected_revision":memory["revision"]
            }),
        )
        .await?;
    assert!(corrected["source_message_seq"].is_null());
    assert_eq!(corrected["authority"], "manual");
    delete_message(&b, seq).await?;
    assert_eq!(b.get("/work-memories").await?["items"], json!([corrected]));

    // The automatic candidate has the same semantic key and is based on a
    // newer message. It still cannot displace the manual correction.
    turn(&b, "top", "later-source", original).await?;
    assert!(gate.newest_source(&b).await? > seq);
    gate.resume.notify_one();
    let result = b.post("/memory/consolidate", json!({})).await?;
    assert_eq!(result["ran"], true);
    assert_eq!(result["preferences_saved"], 0);
    assert_eq!(b.get("/work-memories").await?["items"], json!([corrected]));
    turn(&b, "top", "show", "用什么时区？").await?;
    assert!(gate.last_request().contains(MANUAL));
    assert!(!gate.last_request().contains(PREFERENCE_MARKER));
    b.delete(&format!(
        "{path}?expected_revision={}",
        corrected["revision"]
    ))
    .await?;
    turn(&b, "top", "forget", "再次查看设置。").await?;
    let prompt = gate.last_request();
    assert!(!prompt.contains(MANUAL) && !prompt.contains(PREFERENCE_MARKER));
    assert!(prompt.contains(original));
    b.stop().await
}

#[tokio::test]
async fn same_title_and_preference_key_do_not_cross_project_boundaries() -> Result<()> {
    let gate = Arc::new(Provider::default());
    let server = gate.start().await?;
    let tmp = tempfile::tempdir()?;
    let b = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    configure(&b, &server).await?;
    let defaults = [
        "GlobalLocale5480",
        "ProjectALocale3926",
        "ProjectBLocale1649",
    ];
    let mut chats = vec!["top".to_owned()];
    for (i, marker) in defaults.iter().enumerate() {
        let project_id = if i == 0 {
            None
        } else {
            let root = tmp.path().join(format!("workspace-{i}"));
            std::fs::create_dir(&root)?;
            let chat = b
                .project_chat(&root, json!({"agent_mode":"subwake"}))
                .await?;
            let info = b.get(&format!("/chats/{chat}")).await?;
            chats.push(chat);
            Some(info["project_id"].as_str().unwrap().to_owned())
        };
        let draft = json!({
            "kind":"preference","agent_key":"language","text":format!("默认回复语言 {marker}"),
            "source":"User","project_id":project_id
        });
        let saved = b
            .post(
                "/work-memories",
                json!({"request_id":format!("scoped-{i}"), "memory":draft}),
            )
            .await?;
        assert_eq!(saved["authority"], "manual");
        assert_eq!(saved["agent_key"], "language");
    }
    for (i, chat) in chats.iter().enumerate() {
        let key = format!("project-{i}");
        turn(&b, chat, &key, "按我的默认语言回复。").await?;
        let requests = gate.prompts.lock().unwrap();
        let body = requests.last().unwrap();
        let system = body["instructions"].as_str().unwrap();
        assert!(
            system.contains(defaults[i]),
            "missing scoped preference {i}"
        );
        for (other, marker) in defaults.iter().enumerate() {
            if other != i {
                assert!(
                    !body.to_string().contains(marker),
                    "scope {other} leaked to {i}"
                );
            }
        }
    }
    assert_eq!(array(&b.get("/work-memories").await?["items"]).len(), 3);
    b.stop().await
}

#[tokio::test]
async fn worker_report_restores_its_project_defaults_after_unrelated_chat() -> Result<()> {
    let coordinator = Arc::new(Provider::default());
    let provider = coordinator.start().await?;
    let release = Arc::new(Notify::new());
    let gate = release.clone();
    let worker = Server::start(Router::new().route(
        "/v1/responses",
        post(move || {
            let gate = gate.clone();
            async move {
                gate.notified().await;
                responses_sse(Answer::Text("WorkerReply4181"))
            }
        }),
    ))
    .await?;
    let tmp = tempfile::tempdir()?;
    let b = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    let model = configure(&b, &provider).await?;
    let worker_id = b.add_model(&worker.url, "worker", "responses").await?;
    b.patch("/chats/top", json!({"settings":{"model_id":model}}))
        .await?;
    let mut projects = vec![];
    for (name, marker) in [
        ("Aster", "AsterScope8157"),
        ("Borealis", "BorealisScope4820"),
    ] {
        let root = tmp.path().join(name);
        std::fs::create_dir_all(root.join(".git"))?;
        let project = b
            .post("/projects", json!({"title":name,"root":root}))
            .await?;
        let pref = json!({
            "kind":"preference","agent_key":"report","source":"User",
            "text":format!("项目进度首选摘要格式 {marker}"),"project_id":id(&project)
        });
        b.post("/work-memories", json!({"request_id":name,"memory":pref}))
            .await?;
        projects.push(project);
    }
    let global = json!({
        "kind":"preference","source":"User","agent_key":"language","text":"默认中文 GlobalZh7533"
    });
    b.post(
        "/work-memories",
        json!({"request_id":"language","memory":global}),
    )
    .await?;
    *coordinator.next.lock().unwrap() = Some(call(
        "ask-worker",
        "follow_up_chat",
        json!({"project_id":id(&projects[0]),"model_id":worker_id,"title":"核对检查结果"}),
    ));
    // Neither the first user request nor the task title names the project.
    // The returned report must resolve the dispatched input's project.
    let source = b
        .post(
            "/chats/top/runs",
            json!({
                "request_id":"work", "input":{"text":"请让项目会话检查一下当前状态。"}
            }),
        )
        .await?;
    let run_path = format!("/runs/{}", id(&source));
    b.poll(&run_path, |r| r["state"] == "waiting_workers")
        .await?;
    turn(
        &b,
        "top",
        "unrelated",
        "介绍一下 Borealis 项目，这次用英文。",
    )
    .await?;
    let unrelated = coordinator.last_request();
    assert!(unrelated.contains("BorealisScope4820") && !unrelated.contains("AsterScope8157"));
    release.notify_one();
    b.poll(&run_path, |r| r["state"] == "succeeded").await?;
    let resumed = coordinator.last_request();
    assert!(resumed.contains("WorkerReply4181"));
    assert!(resumed.contains("AsterScope8157"));
    assert!(!resumed.contains("BorealisScope4820"));
    assert!(resumed.contains("GlobalZh7533"));
    assert_eq!(array(&b.get("/work-memories").await?["items"]).len(), 3);
    b.stop().await
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

#[tokio::test]
async fn profile_expires_between_tool_steps_without_a_memory_write() -> Result<()> {
    const MARKER: &str = "ShortLivedProfile8827";
    let captured = Arc::new(Mutex::new(Vec::new()));
    let log = captured.clone();
    let expires = Arc::new(Mutex::new(0));
    let cutoff = expires.clone();
    let server = Server::start(Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let log = log.clone();
            let cutoff = cutoff.clone();
            async move {
                let first = {
                    let mut log = log.lock().unwrap();
                    log.push(body);
                    log.len() == 1
                };
                if first {
                    // This is the only delay. No request edits the saved row
                    // after the first prompt, so expiry must invalidate it.
                    let at = *cutoff.lock().unwrap();
                    let delay = u64::saturating_sub(at, now_ms()) + 25;
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                    return responses_sse(call(
                        "time",
                        "manage_commitment",
                        json!({"action":"time"}),
                    ));
                }
                responses_sse(Answer::Text("已查询。"))
            }
        }),
    ))
    .await?;
    let tmp = tempfile::tempdir()?;
    let b = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    configure(&b, &server).await?;
    let at = now_ms() + 2500;
    *expires.lock().unwrap() = at;
    b.post(
        "/work-memories",
        json!({
            "request_id":"expiring", "memory":{
                "kind":"preference","agent_key":"time-format","source":"User",
                "text":format!("偏好 24 小时格式 {MARKER}"),"expires_at":at
            }
        }),
    )
    .await?;
    turn(&b, "top", "clock", "请查看本机时间。").await?;
    turn(&b, "top", "later", "继续。").await?;
    {
        let requests = captured.lock().unwrap();
        assert_eq!(requests.len(), 3);
        assert!(
            requests[0]["instructions"]
                .as_str()
                .unwrap()
                .contains(MARKER)
        );
        assert!(
            array(&requests[1]["input"])
                .iter()
                .any(|item| item["type"] == "function_call_output" && item["call_id"] == "time")
        );
        for request in &requests[1..] {
            assert!(
                !request.to_string().contains(MARKER),
                "expired preference in model request"
            );
        }
    }
    b.stop().await
}
