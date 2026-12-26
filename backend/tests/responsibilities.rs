mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

#[tokio::test]
async fn standalone_responsibility_uses_one_chat_for_manual_and_scheduled_runs() -> Result<()> {
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            if body["messages"]
                .to_string()
                .contains("Standalone fixture note.")
            {
                chat_sse(Answer::Text("Work delivered with the saved note."))
            } else {
                chat_sse(Answer::Text("Saved note did not reach the model."))
            }
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("data");
    let backend = Backend::start(&root, &temp.path().join("excluded")).await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let model = backend
        .add_model(&provider.url, "standalone", "chat_completions")
        .await?;
    let mut request = json!({
        "request_id":"standalone-item",
        "plan":{"title":"Standalone work","objective":"Run the review.","deliverable":"Report",
            "trigger":{"kind":"manual"},"model_id":model}
    });
    let work = backend.post("/responsibilities", request.clone()).await?;
    request["project_id"] = Value::Null;
    assert_eq!(
        backend.post("/responsibilities", request.clone()).await?["id"],
        work["id"]
    );
    assert_eq!(work["project_id"], Value::Null);
    let chat_id = work["chat_id"].as_str().unwrap();
    assert_ne!(chat_id, "top");
    let chat = backend.get(&format!("/chats/{chat_id}")).await?;
    assert_eq!(chat["project_id"], Value::Null);
    assert_eq!(chat["kind"], "standalone");
    assert_eq!(chat["is_responsibility"], true);
    let path = format!("/responsibilities/{}", id(&work));
    let note = backend
        .post(
            &format!("{path}/notes"),
            json!({
                "request_id":"standalone-note","text":"Standalone fixture note."
            }),
        )
        .await?;
    assert_eq!(note["project_id"], Value::Null);
    assert_eq!(note["source_chat_id"], chat_id);
    let manual = backend
        .post(&format!("{path}/runs"), json!({"request_id":"manual"}))
        .await?;
    let manual_id = manual["run_id"].as_str().unwrap();
    backend
        .poll(&format!("/runs/{manual_id}"), |run| {
            run["state"] == "succeeded"
        })
        .await?;

    request["plan"]["trigger"] = json!({"kind":"interval","minutes":1});
    let updated = backend
        .put(
            &path,
            json!({"revision":work["revision"],"plan":request["plan"]}),
        )
        .await?;
    assert_eq!(updated["chat_id"], chat_id);
    assert_eq!(updated["project_id"], Value::Null);
    let pool = SqlitePool::connect_with(
        SqliteConnectOptions::new().filename(root.join("subwake.sqlite3")),
    )
    .await?;
    sqlx::query("UPDATE responsibilities SET next_at=1 WHERE id=?")
        .bind(id(&work))
        .execute(&pool)
        .await?;
    pool.close().await;
    let state = backend
        .poll("/responsibilities", |data| {
            data["items"][0]["runs"][0]["cause"] == "schedule"
                && data["items"][0]["runs"][0]["run_state"] == "succeeded"
        })
        .await?;
    let latest = &state["items"][0]["runs"][0];
    assert_eq!(latest["result"], "Work delivered with the saved note.");
    let scheduled_id = latest["run_id"].as_str().unwrap();
    assert_eq!(
        backend.get(&format!("/runs/{scheduled_id}")).await?["chat_id"],
        chat_id
    );
    backend.stop().await
}

#[tokio::test]
async fn work_continues_in_one_chat_with_scoped_memory_and_durable_triggers() -> Result<()> {
    let requests = Arc::new(Mutex::new(Vec::<String>::new()));
    let observations = requests.clone();
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let observations = observations.clone();
            async move {
                let messages = body["messages"].to_string();
                let needs_answer = messages.contains("Run the inventory review.")
                    && !messages.contains("Inventory review delivered.");
                observations.lock().unwrap().push(messages);
                if needs_answer && last_chat_tool(&body).is_none() {
                    chat_sse(call(
                        "fixture-question",
                        "ask_user",
                        json!({"question":"Review which area?"}),
                    ))
                } else {
                    chat_sse(Answer::Text("Inventory review delivered."))
                }
            }
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let data = temp.path().join("backend");
    let excluded = temp.path().join("unused");
    let fixture = temp.path().join("fixture");
    let unrelated = temp.path().join("unrelated");
    tokio::fs::create_dir(&fixture).await?;
    tokio::fs::create_dir(&unrelated).await?;
    let backend = Backend::start(&data, &excluded).await?;
    let model = backend
        .add_model(&provider.url, "fixture-reviewer", "chat_completions")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let project = backend
        .post("/projects", json!({"title":"Fixture","root":fixture}))
        .await?;
    let plan = json!({
        "request_id":"fixture-responsibility", "project_id":id(&project),
        "plan":{"title":"Inventory review","objective":"Run the inventory review.",
            "deliverable":"Report the results with evidence.","trigger":{"kind":"interval","minutes":10},
            "model_id":model,"effort":"low"}
    });
    let work = backend.post("/responsibilities", plan.clone()).await?;
    assert_eq!(
        backend.post("/responsibilities", plan).await?["chat_id"],
        work["chat_id"]
    );
    let path = format!("/responsibilities/{}", id(&work));
    let chat = work["chat_id"].as_str().unwrap();
    assert_ne!(chat, "top");
    let detail = backend.get(&format!("/chats/{chat}")).await?;
    assert_eq!(detail["kind"], "standalone");
    assert_eq!(detail["is_responsibility"], true);
    assert_eq!(detail["settings"]["permissions"]["shell"], "ask");
    assert_eq!(
        backend.get("/responsibilities/keep-alive").await?["needed"],
        true
    );

    let note = backend
        .post(
            &format!("{path}/notes"),
            json!({
                "request_id":"work-note", "text":"Scope marker: current responsibility only."
            }),
        )
        .await?;
    assert_eq!(note["source_chat_id"], chat);
    assert_eq!(note["project_id"], project["id"]);
    backend
        .post(
            &format!("{path}/notes"),
            json!({
                "request_id":"expired-note", "text":"Expired note must stay out.", "expires_at":1
            }),
        )
        .await?;
    let project_memory = json!({
        "kind":"decision","text":"Old project decision.","source":"Fixture decision",
        "project_id":id(&project),"source_chat_id":chat
    });
    let memory = backend
        .post(
            "/work-memories",
            json!({
                "request_id":"project-decision","memory":project_memory.clone()
            }),
        )
        .await?;
    let mut edited = project_memory;
    edited["text"] = json!("Updated project decision.");
    backend
        .put(&format!("/work-memories/{}", id(&memory)), edited)
        .await?;
    let preference = backend.post("/work-memories",json!({
        "request_id":"confirmed-preference","memory":{
            "kind":"preference","text":"Use concise result summaries.","source":"Fixture preference"
        }
    })).await?;

    let trigger = format!("{path}/runs");
    let run = backend
        .post(&trigger, json!({"request_id":"click-once"}))
        .await?;
    let duplicate = backend
        .post(&trigger, json!({"request_id":"click-once"}))
        .await?;
    assert_eq!(duplicate["run_id"], run["run_id"]);
    let run_id = run["run_id"].as_str().unwrap();
    let run_path = format!("/runs/{run_id}");
    backend
        .poll(&run_path, |value| value["state"] == "waiting_approval")
        .await?;
    let approvals = backend.get("/approvals?pending_only=true").await?;
    let question = array(&approvals["approvals"])
        .iter()
        .find(|value| value["run_id"] == run_id)
        .unwrap();
    assert_eq!(question["detail"]["kind"], "question");
    backend
        .post(
            &format!("/approvals/{}/resolve", id(question)),
            json!({"decision":"answer","answer":"Only the fixture."}),
        )
        .await?;
    backend
        .poll(&run_path, |value| value["state"] == "succeeded")
        .await?;
    let list = backend.get("/responsibilities").await?;
    let returned = &list["items"][0];
    assert_eq!(returned["runs"][0]["result"], "Inventory review delivered.");
    assert!(returned["runs"][0]["result_seq"].as_i64().is_some());

    let reusable = json!({
        "run_id":run_id,"name":"inventory-review","description":"Review a fixture inventory.",
        "instructions":"Collect the paths and review the results."
    });
    let skill = backend
        .post(&format!("{path}/skill"), reusable.clone())
        .await?;
    let retry = backend.post(&format!("{path}/skill"), reusable).await?;
    assert_eq!(retry["id"], skill["id"]);
    let document = backend
        .get(&format!("/extensions/skills/{}/document", id(&skill)))
        .await?;
    assert!(
        document
            .to_string()
            .contains("Collect the paths and review the results.")
    );
    assert!(document.to_string().contains(run_id));

    let other_chat = backend
        .project_chat(&unrelated, json!({"model_id":model}))
        .await?;
    let other_run = backend
        .post(
            &format!("/chats/{other_chat}/runs"),
            json!({
                "request_id":"another-project","input":{"text":"Other project question."}
            }),
        )
        .await?;
    backend
        .poll(&format!("/runs/{}", id(&other_run)), |value| {
            value["state"] == "succeeded"
        })
        .await?;
    {
        let messages = requests.lock().unwrap();
        let target = messages
            .iter()
            .find(|body| body.contains("Run the inventory review."))
            .unwrap();
        assert!(target.contains("current responsibility only"));
        assert!(target.contains("Updated project decision."));
        assert!(target.contains("Use concise result summaries."));
        assert!(!target.contains("Old project decision."));
        assert!(!target.contains("Expired note must stay out."));
        let other = messages
            .iter()
            .find(|body| body.contains("Other project question."))
            .unwrap();
        assert!(other.contains("Use concise result summaries."));
        assert!(!other.contains("Updated project decision."));
        assert!(!other.contains("current responsibility only"));
    }

    backend
        .delete(&format!("/work-memories/{}", id(&preference)))
        .await?;
    backend.stop().await?;
    // Advance the stored clock while the process is down to exercise restart catch-up.
    let db = SqlitePool::connect_with(
        SqliteConnectOptions::new().filename(data.join("subwake.sqlite3")),
    )
    .await?;
    sqlx::query("UPDATE responsibilities SET next_at=1 WHERE id=?")
        .bind(id(&work))
        .execute(&db)
        .await?;
    db.close().await;

    let backend = Backend::start(&data, &excluded).await?;
    let caught_up = backend
        .poll("/responsibilities", |value| {
            value["items"][0]["runs"][0]["cause"] == "schedule"
                && value["items"][0]["runs"][0]["run_state"] == "succeeded"
        })
        .await?;
    let updated = &caught_up["items"][0];
    assert_eq!(updated["chat_id"], chat);
    assert_eq!(array(&updated["runs"]).len(), 2);
    assert_ne!(updated["runs"][0]["run_id"], run_id);
    let scheduled_run = updated["runs"][0]["run_id"].as_str().unwrap();
    let scheduled = backend.get(&format!("/runs/{scheduled_run}")).await?;
    assert_eq!(scheduled["chat_id"], chat);
    {
        let messages = requests.lock().unwrap();
        let latest = messages.last().unwrap();
        assert!(latest.contains("Inventory review delivered."));
        assert!(!latest.contains("Use concise result summaries."));
    }
    backend.stop().await?;
    let backend = Backend::start(&data, &excluded).await?;
    let still_two = backend.get("/responsibilities").await?;
    assert_eq!(array(&still_two["items"][0]["runs"]).len(), 2);
    let paused = backend
        .put(&path, json!({"revision":updated["revision"],"paused":true}))
        .await?;
    assert!(paused["next_at"].is_null());
    assert_eq!(
        backend.get("/responsibilities/keep-alive").await?["needed"],
        false
    );
    backend.stop().await
}

#[tokio::test]
async fn coordinator_retries_padded_interval_as_the_same_schedule() -> Result<()> {
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            let mut proposal = json!({
                "title":"Joint check", "objective":"Check both fixture sources.",
                "deliverable":"One combined report.", "silent_when_idle":true,
                "draft_only":false, "project":null, "credential_keys":[],
                "trigger":{"kind":"interval","minutes":120}
            });
            let call_id = match last_chat_tool(&body) {
                None => {
                    proposal["trigger"] = json!({
                        "kind":"interval","minutes":120,"branch":"","command":"","days":[],
                        "description":null,"hour":0,"minute":0,"offset_minutes":null,
                        "owner":"","repo":"","url":""
                    });
                    "padded"
                }
                Some((id, output)) => {
                    assert_eq!(output["status"], "created", "{output}");
                    assert_eq!(output["draft"]["plan"]["trigger"], proposal["trigger"]);
                    if id == "minimal" {
                        return chat_sse(Answer::Text("Scheduled."));
                    }
                    "minimal"
                }
            };
            chat_sse(call(call_id, "propose_responsibility", proposal))
        }),
    ))
    .await?;
    let tmp = tempfile::tempdir()?;
    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("excluded")).await?;
    let model = backend.add_model(&provider.url, "fixture-scheduler", "chat_completions").await?;
    let run = backend.post("/chats/top/runs", json!({
        "request_id":"combined-schedule","model_id":model,
        "input":{"text":"Check both sources together every two hours."}
    })).await?;
    backend.poll(&format!("/runs/{}", id(&run)), |v| v["state"] == "succeeded").await?;
    let list = backend.get("/responsibilities").await?;
    assert_eq!(array(&list["items"]).len(), 1);
    let task = &list["items"][0];
    assert_eq!(task["plan"]["trigger"], json!({"kind":"interval","minutes":120}));
    assert_eq!(task["next_at"].as_i64().unwrap() - task["created_at"].as_i64().unwrap(), 7_200_000);
    backend.stop().await
}

#[tokio::test]
async fn coordinator_activates_a_requested_schedule_without_desktop_confirmation() -> Result<()> {
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            let tools = array(&body["tools"]);
            let can_propose = tools
                .iter()
                .any(|tool| tool["function"]["name"] == "propose_responsibility");
            let history = body["messages"].to_string();
            if history.contains("A plain project question.") {
                assert!(
                    !can_propose,
                    "project chats must not offer the proposal tool"
                );
                return chat_sse(Answer::Text("Project reply."));
            }
            assert!(
                can_propose,
                "global conversation should offer the proposal tool"
            );
            if let Some(("draft-work", output)) = last_chat_tool(&body) {
                assert_eq!(output["status"], "created");
                assert!(output["next_at"].is_i64());
                assert!(output["responsibility_id"].is_string());
                return chat_sse(Answer::Text("Scheduled for weekday mornings."));
            }
            if !history.contains("At 9 in the morning.") {
                return chat_sse(Answer::Text("What time on weekdays?"));
            }
            assert!(history.contains("Schedule the inventory review for Fixture."));
            chat_sse(call(
                "draft-work",
                "propose_responsibility",
                json!({
                    "title":"Inventory review",
                    "project":"Fixture",
                    "objective":"Review the inventory each weekday.",
                    "deliverable":"Report missing inventory.",
                    "trigger":{"kind":"calendar","days":[1,2,3,4,5],"hour":9,"minute":0}
                }),
            ))
        }),
    ))
    .await?;

    let temp = tempfile::tempdir()?;
    let root = temp.path().join("project");
    tokio::fs::create_dir(&root).await?;
    let backend =
        Backend::start(&temp.path().join("backend"), &temp.path().join("excluded")).await?;
    let model = backend
        .add_model(&provider.url, "fixture-planner", "chat_completions")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let project = backend
        .post("/projects", json!({"title":"Fixture","root":root}))
        .await?;
    let state = backend.get("/state").await?;
    let top = state["top_chat_id"].as_str().unwrap();
    let endpoint = format!("/chats/{top}/runs");
    for (key, text) in [
        (
            "draft-about-review",
            "Schedule the inventory review for Fixture.",
        ),
        ("draft-time", "At 9 in the morning."),
    ] {
        let run = backend
            .post(
                &endpoint,
                json!({
                    "request_id":key,"model_id":model,"input":{"text":text}
                }),
            )
            .await?;
        backend
            .poll(&format!("/runs/{}", id(&run)), |value| {
                value["state"] == "succeeded"
            })
            .await?;
    }
    let messages = backend.get(&format!("/chats/{top}/messages")).await?;
    let timeline = array(&messages["messages"]);
    assert!(
        timeline
            .iter()
            .any(|m| m["item"]["text"] == "What time on weekdays?")
    );
    let proposal = timeline
        .iter()
        .find_map(|m| {
            let item = &m["item"];
            (item["type"] == "tool" && item["name"] == "propose_responsibility")
                .then_some(&item["output"]["draft"])
        })
        .expect("the model proposal is persisted in the top conversation");
    assert_eq!(proposal["project_id"], project["id"]);
    assert_eq!(proposal["local_time"], false);
    assert_eq!(proposal["plan"]["trigger"]["hour"], 9);
    let listing = backend.get("/responsibilities").await?;
    assert_eq!(array(&listing["items"]).len(), 1);
    let work = &listing["items"][0];
    assert_eq!(work["paused"], false);
    assert_eq!(work["local_delivery"], "off");
    assert_eq!(work["plan"]["trigger"], proposal["plan"]["trigger"]);
    assert!(work["next_at"].as_i64().unwrap() > work["created_at"].as_i64().unwrap());
    assert_eq!(work["request_id"], proposal["request_id"]);
    // A retry with the same receipt must not create another background chat.
    let retry = backend.post("/responsibilities", json!({
        "request_id":proposal["request_id"],"project_id":project["id"],"plan":proposal["plan"]
    })).await?;
    assert_eq!(retry["chat_id"], work["chat_id"]);
    assert_eq!(
        backend.get("/responsibilities/keep-alive").await?["needed"],
        true
    );
    let refreshed = backend.get("/responsibilities").await?;
    assert_eq!(refreshed["items"][0]["request_id"], proposal["request_id"]);

    assert_ne!(work["chat_id"], "top");
    let project_chat = backend
        .post("/chats", json!({"project_id": project["id"]}))
        .await?;
    let follow_up = backend.post(&format!("/chats/{}/runs", id(&project_chat)),json!({
        "request_id":"run-project","model_id":model,"input":{"text":"A plain project question."}
    })).await?;
    backend
        .poll(&format!("/runs/{}", id(&follow_up)), |value| {
            value["state"] == "succeeded"
        })
        .await?;
    backend.stop().await
}

#[tokio::test]
async fn scheduled_responsibility_silent_reply_suppresses_chat_clutter_and_records_audit()
-> Result<()> {
    let toggle = Arc::new(Mutex::new(true));
    let toggle_clone = toggle.clone();
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let toggle = toggle_clone.clone();
            async move {
                let prompt = body["messages"].to_string();
                assert!(
                    prompt.contains("[定时任务提醒") && prompt.contains("[SILENT]"),
                    "scheduled wakeup must inform Coordinator of scheduled nature and silent rule"
                );
                if *toggle.lock().unwrap() {
                    chat_sse(Answer::Text("[SILENT] 检查完毕，暂无新动态"))
                } else {
                    chat_sse(Answer::Text("重要提醒：发现 2 项即将到期的新事项。"))
                }
            }
        }),
    ))
    .await?;

    let temp = tempfile::tempdir()?;
    let data = temp.path().join("data");
    let backend = Backend::start(&data, &temp.path().join("excluded")).await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let model = backend
        .add_model(&provider.url, "silent-checker", "chat_completions")
        .await?;

    let work = backend
        .post(
            "/responsibilities",
            json!({
                "request_id": "silent-work-1",
                "plan": {
                    "title": "日常静默巡检",
                    "objective": "检查最新公告与任务变化。",
                    "deliverable": "仅在有重要变化时汇报。",
                    "trigger": {"kind": "interval", "minutes": 30},
                    "model_id": model,
                    "silent_when_idle": true
                }
            }),
        )
        .await?;
    assert_ne!(work["chat_id"], "top");

    // 1. Trigger a scheduled run that returns [SILENT]
    let pool = SqlitePool::connect_with(
        SqliteConnectOptions::new().filename(data.join("subwake.sqlite3")),
    )
    .await?;
    sqlx::query("UPDATE responsibilities SET next_at=1 WHERE id=?")
        .bind(id(&work))
        .execute(&pool)
        .await?;
    let state = backend
        .poll("/responsibilities", |v| {
            v["items"][0]["runs"]
                .as_array()
                .is_some_and(|r| r.len() == 1 && r[0]["run_state"] == "succeeded")
        })
        .await?;
    let first_run = &state["items"][0]["runs"][0];
    assert_eq!(first_run["silent"], true);
    assert!(
        first_run["payload_summary"]
            .as_str()
            .unwrap_or("")
            .contains("检查完毕")
    );

    // Top chat must have ZERO visible messages and ZERO unread count from the silent run!
    let top_messages = backend.get("/chats/top/messages").await?;
    assert!(
        array(&top_messages["messages"]).is_empty(),
        "silent scheduled run must not leave clutter in top chat"
    );
    let chats = backend.get("/chats").await?;
    let top_row = array(&chats["chats"])
        .iter()
        .find(|c| c["id"] == "top")
        .unwrap();
    assert_eq!(top_row["unread"], 0);

    // Wakeup audit must accurately attribute the silent run.
    let audit = backend.get("/wakeups?limit=20").await?;
    assert!(
        array(&audit["rollup"])
            .iter()
            .any(|r| r["trigger_rule"] == "responsibility" && r["silent_runs"].as_i64() == Some(1))
    );

    // 2. Next scheduled run finds an important update -> speaks visibly to Coordinator!
    *toggle.lock().unwrap() = false;
    sqlx::query("UPDATE responsibilities SET next_at=2 WHERE id=?")
        .bind(id(&work))
        .execute(&pool)
        .await?;
    pool.close().await;
    let state2 = backend
        .poll("/responsibilities", |v| {
            v["items"][0]["runs"]
                .as_array()
                .is_some_and(|r| r.len() == 2 && r[0]["run_state"] == "succeeded")
        })
        .await?;
    assert_eq!(state2["items"][0]["runs"][0]["silent"], false);
    let top_messages2 = backend.get("/chats/top/messages").await?;
    assert!(array(&top_messages2["messages"]).iter().any(|m| {
        m["item"]["text"]
            .as_str()
            .is_some_and(|t| t.contains("发现 2 项即将到期的新事项"))
    }));
    backend.stop().await
}

#[tokio::test]
async fn a_due_command_probe_waits_for_its_slot_and_obeys_live_revocation() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let project_dir = tmp.path().join("project");
    std::fs::create_dir(&project_dir)?;
    let back = Backend::start(&tmp.path().join("data"), &tmp.path().join("unused")).await?;
    let proj = back
        .post(
            "/projects",
            json!({"title":"Probe fixture","root":project_dir}),
        )
        .await?;
    back.patch("/permissions", json!({"shell":"ask"})).await?;
    #[cfg(windows)]
    let command = "[IO.File]::WriteAllText([IO.Path]::Combine([Environment]::CurrentDirectory,'observed.txt'),'fixture')";
    #[cfg(not(windows))]
    let command = "echo fixture > observed.txt";
    let work=back.post("/responsibilities",json!({"request_id":"probe-ask","project_id":id(&proj),
        "plan":{"title":"Check temporary project","objective":"Check fixture","deliverable":"Report",
        "trigger":{"kind":"command_probe","command":command,"minutes":1}}})).await?;
    let key = id(&work);
    let find = |rows: &Value| {
        array(&rows["items"])
            .iter()
            .find(|v| v["id"] == key)
            .cloned()
            .unwrap_or(Value::Null)
    };
    let pending = back
        .poll("/responsibilities", |rows| {
            find(rows)["pending_probe_approval"] == true
        })
        .await?;
    let first = find(&pending);
    assert!(!project_dir.join("observed.txt").exists());
    let decide = format!("/responsibilities/{key}/probe-decision");
    let outdated = back
        .post(
            &decide,
            json!({"revision":first["revision"],"due_at":0,"allow":true}),
        )
        .await;
    assert!(outdated.is_err());
    back.patch("/permissions", json!({"shell":"deny"})).await?;
    back.poll("/responsibilities", |rows| {
        find(rows)["last_error"].is_string()
    })
    .await?;
    assert!(!project_dir.join("observed.txt").exists());
    assert!(
        back.post(
            &decide,
            json!({"revision":first["revision"],"due_at":first["next_at"],"allow":true})
        )
        .await
        .is_err()
    );
    back.stop().await
}

#[tokio::test]
async fn delete_responsibility_cleans_up_runs_memories_and_archives_isolated_chat() -> Result<()> {
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(_): Json<Value>| async { chat_sse(Answer::Text("Checked once.")) }),
    ))
    .await?;

    let temp = tempfile::tempdir()?;
    let back = Backend::start(&temp.path().join("data"), &temp.path().join("excluded")).await?;
    back.add_model(&provider.url, "fixture", "chat_completions")
        .await?;

    let created = back
        .post(
            "/responsibilities",
            json!({
                "request_id": "del-work-1",
                "project_id": null,
                "plan": {
                    "title": "Temporary Patrol",
                    "objective": "Check temporary source.",
                    "deliverable": "Summarize findings.",
                    "trigger": {"kind": "manual"}
                }
            }),
        )
        .await?;
    let work_id = id(&created).to_owned();
    let chat_id = created["chat_id"].as_str().unwrap().to_owned();
    assert_ne!(chat_id, "top");

    // Add a scoped work note and trigger one run so dependent tables are populated.
    back.post(
        &format!("/responsibilities/{work_id}/notes"),
        json!({"request_id": "del-note-1", "text": "Only inspect page one."}),
    )
    .await?;
    let run = back
        .post(
            &format!("/responsibilities/{work_id}/runs"),
            json!({"request_id": "del-run-1"}),
        )
        .await?;
    let run_id = run["run_id"].as_str().unwrap();
    back.poll(&format!("/runs/{run_id}"), |r| r["state"] == "succeeded")
        .await?;

    assert_eq!(array(&back.get("/responsibilities").await?["items"]).len(), 1);
    assert_eq!(array(&back.get("/work-memories").await?["items"]).len(), 1);

    // Delete the responsibility via DELETE /api/v1/responsibilities/{id}
    let deleted = back
        .delete(&format!("/responsibilities/{work_id}"))
        .await?;
    assert_eq!(deleted["ok"], true);

    assert!(array(&back.get("/responsibilities").await?["items"]).is_empty());
    assert!(array(&back.get("/work-memories").await?["items"]).is_empty());
    let archived_chat = back.get(&format!("/chats/{chat_id}")).await?;
    assert_eq!(archived_chat["archived"], true);

    // Deleting a second time returns 404 not_found.
    assert!(back.delete(&format!("/responsibilities/{work_id}")).await.is_err());

    back.stop().await
}
