mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

#[tokio::test]
async fn supervisors_save_recall_and_update_scoped_memory_across_restart() -> Result<()> {
    let mock = Server::start(Router::new().route("/v1/chat/completions", post(
        |Json(body): Json<Value>| async move {
            let command = latest_input(&body);
            let key = command.split(' ').next().unwrap_or_default();
            let answered = last_chat_tool(&body).is_some_and(|(call_id, _)| call_id == key);
            let answer = if answered {
                Answer::Text("Done.")
            } else {
                let args = match key {
                    "global" => json!({"action":"remember","key":"brief","kind":"preference","text":"Prefer brief updates"}),
                    "project" => json!({"action":"remember","key":"decision","kind":"decision","text":"项目 A 决议"}),
                    "private" => json!({"action":"remember","key":"local","kind":"procedure","text":"Standalone workflow"}),
                    "update" => json!({"action":"remember","key":"brief","kind":"preference","text":"Prefer a single brief update"}),
                    "deny" => json!({"action":"recall","project_id":command.split_once(' ').unwrap().1}),
                    _ => json!({"action":"recall","query":"项目 A"}),
                };
                match key {
                    "global" => call("global","long_term_memory",args),
                    "project" => call("project","long_term_memory",args),
                    "private" => call("private","long_term_memory",args),
                    "update" => call("update","long_term_memory",args),
                    "deny" => call("deny","long_term_memory",args),
                    _ => call("recall","long_term_memory",args),
                }
            };
            chat_sse(answer)
        },
    ))).await?;
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("data");
    let excluded = tmp.path().join("unused");
    let back = Backend::start(&root, &excluded).await?;
    back.add_model(&mock.url, "memory", "chat_completions")
        .await?;
    back.put("/summary-settings", json!({"automatic":false}))
        .await?;
    let a = tmp.path().join("a");
    let b = tmp.path().join("b");
    std::fs::create_dir(&a)?;
    std::fs::create_dir(&b)?;
    let a = back.project_chat(&a, json!({})).await?;
    let b = back.project_chat(&b, json!({})).await?;
    let private = back
        .post("/chats", json!({"title":"Personal thread"}))
        .await?;
    run(&back, "top", "global").await?;
    run(&back, &a, "project").await?;
    run(&back, id(&private), "private").await?;
    let before = back.get("/work-memories").await?;
    let items = array(&before["items"]);
    assert_eq!(items.len(), 3);
    let global_id = id(items
        .iter()
        .find(|item| item["agent_key"] == "brief")
        .unwrap())
    .to_owned();
    assert!(items.iter().all(|item| item["source_run_id"].is_string()));
    let expiry = 4_102_444_800_000_i64;
    back.put(
        &format!("/work-memories/{global_id}"),
        json!({"kind":"preference","text":"Prefer brief updates","source":"User","expires_at":expiry}),
    )
    .await?;
    back.stop().await?;

    let back = Backend::start(&root, &excluded).await?;
    run(&back, "top", "update").await?;
    let patched = back.get("/work-memories").await?;
    let items = array(&patched["items"]);
    assert_eq!(items.len(), 3);
    let updated = items.iter().find(|item| item["id"] == global_id).unwrap();
    assert_eq!(updated["text"], "Prefer a single brief update");
    assert_eq!(updated["expires_at"], expiry);
    let view = back.get(&format!("/work-memories?chat_id={b}")).await?;
    assert_eq!(array(&view["items"]).len(), 1, "{view}");
    let recall = run(&back, &a, "recall").await?;
    assert_eq!(
        tool_result(&back, &a, &recall, "long_term_memory").await?["items"][0]["text"],
        "项目 A 决议"
    );
    let project = back.get(&format!("/chats/{a}")).await?;
    let denied = run(
        &back,
        &b,
        &format!("deny {}", project["project_id"].as_str().unwrap()),
    )
    .await?;
    assert_eq!(
        tool_result(&back, &b, &denied, "long_term_memory").await?["ok"],
        false
    );
    back.stop().await?;
    Ok(())
}

#[tokio::test]
async fn coordinator_installs_extensions_and_other_tiers_cannot_call_application_actions()
-> Result<()> {
    let tmp = tempfile::tempdir()?;
    let plugin = tmp.path().join("plugin");
    let skill = plugin.join("useful");
    std::fs::create_dir_all(&skill)?;
    std::fs::write(
        skill.join("SKILL.md"),
        "---\nname: useful\ndescription: Test skill\n---\nFixture workflow",
    )?;
    std::fs::write(
        plugin.join("subwake-plugin.json"),
        r#"{"manifest_version":1,"name":"Subwake routine","skills":["useful"]}"#,
    )?;
    let mock = Server::start(Router::new().route("/v1/chat/completions", post({
        let plugin = plugin.clone();
        move |Json(body):Json<Value>| {
            let plugin = plugin.clone();
            async move {
                let tools = array(&body["tools"]);
                let exposed = tools.iter().any(|tool| tool["function"]["name"] == "subwake_app");
                let last = last_chat_tool(&body);
                let answer = if latest_input(&body) == "manager app request" {
                    if last.is_some() { Answer::Text("Done.") } else {
                        call("manager","subwake_app",json!({"action":if exposed { "extensions" } else { "describe" }}))
                    }
                } else {
                    assert!(exposed);
                    match last.as_ref().map(|(id,_)| *id) {
                        Some("skill") => call("unbound","subwake_app",json!({"action":"extension.install_plugin","body":{"directory":plugin}})),
                        Some("unbound") => {
                            assert_eq!(last.as_ref().unwrap().1["ok"], false);
                            call("preview","subwake_app",json!({"action":"extension.install_plugin","body":{"directory":plugin,"preview":true}}))
                        }
                        Some("preview") => {
                            let digest = last.as_ref().unwrap().1["data"]["preview_digest"].as_str().expect("preview digest");
                            call("plugin","subwake_app",json!({"action":"extension.install_plugin","body":{"directory":plugin,"preview":false,"expected_digest":digest}}))
                        }
                        Some("plugin") => call("mcp","subwake_app",json!({"action":"extension.add_mcp","body":{
                            "name":"Fixture","transport":{"type":"stdio","command":"fixture-only","env":{"SECRET":"FIXTURE_SECRET_ENV"}}}})),
                        Some("mcp") => call("list","subwake_app",json!({"action":"extensions"})),
                        Some("list") => call("approve","subwake_app",json!({"action":"approval.resolve","id":"other"})),
                        Some("approve") => Answer::Text("Done."),
                        _ => call("skill","subwake_app",json!({"action":"extension.install_skill","body":{"directory":plugin.join("useful")}})),
                    }
                };
                chat_sse(answer)
            }
        }
    }))).await?;
    let back = Backend::start(&tmp.path().join("data"), &tmp.path().join("unused")).await?;
    back.add_model(&mock.url, "app", "chat_completions").await?;
    back.put("/summary-settings", json!({"automatic":false}))
        .await?;
    back.patch("/permissions", json!({"write":"allow","mcp":"allow"}))
        .await?;
    let top_run = run(&back, "top", "install fixture extensions").await?;
    let catalog = back.get("/extensions").await?;
    assert!(
        array(&catalog["skills"])
            .iter()
            .any(|skill| skill["name"] == "useful")
    );
    assert!(
        array(&catalog["plugins"])
            .iter()
            .any(|plugin| plugin["name"] == "Subwake routine")
    );
    assert_eq!(catalog["mcp_servers"][0]["spec"]["name"], "Fixture");
    if cfg!(windows) {
        assert!(
            array(&catalog["plugins"])
                .iter()
                .any(|plugin| plugin["id"] == "computer-use-ultra")
        );
    }
    let messages = back.get("/chats/top/messages").await?;
    let output: Vec<_> = array(&messages["messages"])
        .iter()
        .filter(|m| m["run_id"] == top_run && m["item"]["type"] == "tool")
        .collect();
    assert_eq!(output.len(), 7);
    assert!(
        output
            .iter()
            .any(|m| m["item"]["output"]["data"]["mcp_servers"].is_array())
    );
    assert!(output.iter().all(|m| {
        !m["item"]["output"]
            .to_string()
            .contains("FIXTURE_SECRET_ENV")
    }));
    assert!(output.iter().any(|m| m["item"]["output"]["ok"] == false));
    let manager = back.post("/chats", json!({"title":"Manager"})).await?;
    let chat = id(&manager);
    let manager_run = run(&back, chat, "manager app request").await?;
    assert_eq!(
        tool_result(&back, chat, &manager_run, "subwake_app").await?["error"],
        "tool is not enabled for this chat"
    );
    back.stop().await?;
    Ok(())
}

#[tokio::test]
async fn memory_edits_change_chat_visibility_only_when_scope_is_supplied() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let back = Backend::start(&tmp.path().join("data"), &tmp.path().join("unused")).await?;
    let a = back.post("/chats", json!({"title":"Manager A"})).await?;
    let b = back.post("/chats", json!({"title":"Manager B"})).await?;
    let view_a = format!("/work-memories?chat_id={}", id(&a));
    let view_b = format!("/work-memories?chat_id={}", id(&b));
    let mut draft = json!({"kind":"preference","text":"Use plain headings.","source":"User"});
    let created = back
        .post(
            "/work-memories",
            json!({"request_id":"pref","memory":draft}),
        )
        .await?;
    let path = format!("/work-memories/{}", id(&created));
    assert_eq!(back.get(&view_b).await?["items"][0]["id"], created["id"]);

    draft["scope_chat_id"] = a["id"].clone();
    assert_eq!(
        back.put(&path, draft.clone()).await?["scope_chat_id"],
        a["id"]
    );
    assert_eq!(back.get(&view_a).await?["items"][0]["id"], created["id"]);
    assert!(array(&back.get(&view_b).await?["items"]).is_empty());

    draft.as_object_mut().unwrap().remove("scope_chat_id");
    draft["text"] = json!("Use short headings.");
    assert_eq!(
        back.put(&path, draft.clone()).await?["scope_chat_id"],
        a["id"]
    );
    assert_eq!(back.get(&view_a).await?["items"][0]["text"], draft["text"]);
    assert!(array(&back.get(&view_b).await?["items"]).is_empty());

    draft["scope_chat_id"] = Value::Null;
    assert!(back.put(&path, draft).await?["scope_chat_id"].is_null());
    assert_eq!(back.get(&view_b).await?["items"][0]["id"], created["id"]);
    back.stop().await
}

#[tokio::test]
async fn coordinator_prompt_selects_notes_for_the_current_responsibility_only() -> Result<()> {
    let observed = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let requests = observed.clone();
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let requests = requests.clone();
            async move {
                let system = array(&body["messages"])
                    .iter()
                    .find(|message| message["role"] == "system")
                    .and_then(|message| message["content"].as_str())
                    .unwrap();
                requests.lock().unwrap().push(system.to_owned());
                chat_sse(Answer::Text("Done."))
            }
        }),
    ))
    .await?;
    let tmp = tempfile::tempdir()?;
    let back = Backend::start(&tmp.path().join("data"), &tmp.path().join("unused")).await?;
    back.put("/summary-settings", json!({"automatic":false}))
        .await?;
    let model = back
        .add_model(&provider.url, "notes", "chat_completions")
        .await?;
    let preference = "Use blue headings in reports.";
    back.post(
        "/work-memories",
        json!({"request_id":"headings","memory":{
            "kind":"preference","source":"User","text":preference
        }}),
    )
    .await?;
    let mut work_ids = Vec::new();
    for index in 0..8 {
        let work = back.post("/responsibilities", json!({
            "request_id":format!("work-{index}"),"plan":{
                "title":format!("Review {index}"),"objective":"Review details.","deliverable":"Report",
                "model_id":model,"trigger":{"kind":"manual"}
            }
        })).await?;
        back.post(
            &format!("/responsibilities/{}/notes", id(&work)),
            json!({
                "request_id":format!("note-{index}"),"text":format!("Fixture note #{index}.")
            }),
        )
        .await?;
        work_ids.push(id(&work).to_owned());
    }

    run(&back, "top", "Ordinary question").await?;
    {
        let requests = observed.lock().unwrap();
        let ordinary = requests.last().unwrap();
        assert!(ordinary.contains(preference));
        assert!(!ordinary.contains("Fixture note #"));
    }

    // Older runs can retain their responsibility link without wake-up metadata.
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(tmp.path().join("data/subwake.sqlite3")),
    )
    .await?;
    sqlx::query(
        "CREATE TRIGGER fixture_legacy_run AFTER INSERT ON responsibility_runs
         WHEN NEW.run_id IS NOT NULL BEGIN
             UPDATE runs SET wakeup_cause=NULL WHERE id=NEW.run_id;
         END",
    )
    .execute(&db)
    .await?;
    db.close().await;

    let work = back
        .post(
            &format!("/responsibilities/{}/runs", work_ids[0]),
            json!({"request_id":"start"}),
        )
        .await?;
    let work_run = work["run_id"].as_str().unwrap();
    back.poll(&format!("/runs/{work_run}"), |run| {
        run["state"] == "succeeded"
    })
    .await?;
    {
        let requests = observed.lock().unwrap();
        let active = requests.last().unwrap();
        assert!(active.contains(preference));
        assert!(active.contains("Fixture note #0."));
        assert_eq!(active.matches("Fixture note #").count(), 1);
    }
    back.stop().await
}

fn latest_input(body: &Value) -> &str {
    array(&body["messages"])
        .iter()
        .rev()
        .find(|message| {
            message["role"] == "user"
                && message["content"].as_str().is_some_and(|c| {
                    !c.starts_with("<reference_context_update")
                        && !c.starts_with("Subwake 运行记录")
                })
        })
        .and_then(|message| message["content"].as_str())
        .unwrap_or_default()
}

#[tokio::test]
async fn coordinator_uses_the_saved_model_connection_without_rebinding_its_credential() -> Result<()>
{
    let mock = Server::start(Router::new().route("/v1/chat/completions", post(
        |Json(request): Json<Value>| async move {
            let answer = match last_chat_tool(&request).as_ref().map(|(id, _)| *id) {
                None => call("rename", "subwake_app", json!({
                    "action": "model.update_service", "id": latest_input(&request),
                    "body": {"name": "Renamed", "url": "https://fixture.invalid/v1"}
                })),
                Some("rename") => call("link", "subwake_app", json!({
                    "action": "model.link", "id": latest_input(&request),
                    "body": {"spec": {"name": "Linked fixture", "model": "test", "wire": "responses"}}
                })),
                Some("link") => call("rebind", "subwake_app", json!({
                    "action": "model.add_service", "body": {
                        "name": "Rejected", "url": "https://other.invalid/v1",
                        "api_key_env": "FIXTURE_MODEL_BINDING"
                    }
                })),
                _ => Answer::Text("Done."),
            };
            chat_sse(answer)
        },
    ))).await?;
    let tmp = tempfile::tempdir()?;
    let back = Backend::start(&tmp.path().join("data"), &tmp.path().join("unused")).await?;
    back.add_model(&mock.url, "coordinator", "chat_completions")
        .await?;
    back.put("/summary-settings", json!({"automatic":false}))
        .await?;
    back.patch("/permissions", json!({"write":"allow"})).await?;
    let saved = back.post("/model-services", json!({
        "name": "Fixture", "url": "https://fixture.invalid/v1", "api_key_env": "FIXTURE_MODEL_BINDING"
    })).await?;
    run(&back, "top", id(&saved)).await?;
    let services = back.get("/model-services").await?;
    let services = array(&services["services"]);
    assert_eq!(services.len(), 1);
    assert_eq!(services[0]["name"], "Renamed");
    assert_eq!(services[0]["api_key_env"], "FIXTURE_MODEL_BINDING");
    let models = back.get("/models").await?;
    assert!(array(&models["models"]).iter().any(|model| {
        model["service_id"] == saved["id"] && model["spec"]["url"] == saved["url"]
    }));
    let history = back.get("/chats/top/messages").await?;
    assert!(
        array(&history["messages"])
            .iter()
            .any(|m| { m["item"]["call_id"] == "rebind" && m["item"]["output"]["ok"] == false })
    );
    back.stop().await?;
    Ok(())
}

#[tokio::test]
async fn coordinator_controls_cli_workers_system_memory_and_bridges_via_subwake_app() -> Result<()> {
    let mock = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(request): Json<Value>| async move {
            let last = last_chat_tool(&request);
            let answer = match last.as_ref().map(|(id, _)| *id) {
                None => call(
                    "desc_cli",
                    "subwake_app",
                    json!({"action": "describe", "group": "cli"}),
                ),
                Some("desc_cli") => {
                    assert_eq!(last.as_ref().unwrap().1["ok"], true);
                    call(
                        "cli_create",
                        "subwake_app",
                        json!({
                            "action": "cli.create",
                            "body": {
                                "name": "Antigravity Custom",
                                "kind": "antigravity",
                                "command": "C:\\Tools\\agy.exe",
                                "protocol": "auto",
                                "env": {"ANTIGRAVITY_API_KEY": "FIXTURE_CLI_SECRET_KEY"},
                                "enabled": true
                            }
                        }),
                    )
                }
                Some("cli_create") => {
                    let res = &last.as_ref().unwrap().1;
                    assert_eq!(res["ok"], true, "{res}");
                    assert!(
                        !res.to_string().contains("FIXTURE_CLI_SECRET_KEY"),
                        "cli.create response must redact env_json"
                    );
                    let worker_id = res["data"]["id"].as_str().expect("worker id");
                    call(
                        "cli_update",
                        "subwake_app",
                        json!({
                            "action": "cli.update",
                            "id": worker_id,
                            "body": {"model": "gemini-2.5-pro", "enabled": false}
                        }),
                    )
                }
                Some("cli_update") => {
                    assert_eq!(last.as_ref().unwrap().1["ok"], true);
                    call("cli_list", "subwake_app", json!({"action": "cli.list"}))
                }
                Some("cli_list") => {
                    let res = &last.as_ref().unwrap().1;
                    assert_eq!(res["ok"], true, "{res}");
                    assert!(
                        !res.to_string().contains("FIXTURE_CLI_SECRET_KEY"),
                        "cli.list response must redact env_json"
                    );
                    call(
                        "arch_update",
                        "subwake_app",
                        json!({
                            "action": "system.agent_architecture_update",
                            "body": {
                                "architecture": "codex",
                                "compact_after_tokens": 48000,
                                "retain_recent_tokens": 12000
                            }
                        }),
                    )
                }
                Some("arch_update") => {
                    assert_eq!(last.as_ref().unwrap().1["ok"], true);
                    call(
                        "dream_update",
                        "subwake_app",
                        json!({
                            "action": "memory.dream_update",
                            "body": {"enabled": true, "idle_minutes": 45}
                        }),
                    )
                }
                Some("dream_update") => {
                    assert_eq!(last.as_ref().unwrap().1["ok"], true);
                    call(
                        "qq_status",
                        "subwake_app",
                        json!({"action": "extension.qq_status"}),
                    )
                }
                Some("qq_status") => {
                    assert_eq!(last.as_ref().unwrap().1["ok"], true);
                    call(
                        "self_rewind",
                        "subwake_app",
                        json!({
                            "action": "chat.rewind",
                            "id": "top",
                            "body": {"target_message_seq": 1}
                        }),
                    )
                }
                Some("self_rewind") => {
                    assert_eq!(last.as_ref().unwrap().1["ok"], false);
                    Answer::Text("All controls verified.")
                }
                _ => Answer::Text("Done."),
            };
            chat_sse(answer)
        }),
    ))
    .await?;

    let tmp = tempfile::tempdir()?;
    let back = Backend::start(&tmp.path().join("data"), &tmp.path().join("unused")).await?;
    back.add_model(&mock.url, "coordinator", "chat_completions")
        .await?;
    back.put("/summary-settings", json!({"automatic":false}))
        .await?;
    back.patch("/permissions", json!({"write":"allow"})).await?;

    let top_run = run(&back, "top", "exercise full subwake control plane").await?;

    let cli = back.get("/acp-workers").await?;
    let workers = array(&cli["items"]);
    assert_eq!(workers.len(), 1);
    assert_eq!(workers[0]["name"], "Antigravity Custom");
    assert_eq!(workers[0]["kind"], "antigravity");
    assert_eq!(workers[0]["command"], "C:\\Tools\\agy.exe");
    assert_eq!(workers[0]["model"], "gemini-2.5-pro");
    assert_eq!(workers[0]["enabled"], false);

    let arch = back.get("/agent-architecture").await?;
    assert_eq!(arch["architecture"], "codex");
    assert_eq!(arch["compact_after_tokens"], 48000);

    let dream = back.get("/memory/dream-settings").await?;
    assert_eq!(dream["idle_minutes"], 45);

    let messages = back.get("/chats/top/messages").await?;
    let all_json = messages.to_string();
    assert!(
        !all_json.contains("FIXTURE_CLI_SECRET_KEY"),
        "secret CLI env var must never appear in chat transcript"
    );
    let tool_outputs: Vec<_> = array(&messages["messages"])
        .iter()
        .filter(|m| m["run_id"] == top_run && m["item"]["type"] == "tool")
        .collect();
    assert_eq!(tool_outputs.len(), 8);

    back.stop().await?;
    Ok(())
}

async fn run(back: &Backend, chat: &str, input: &str) -> Result<String> {
    let receipt = back
        .post(
            &format!("/chats/{chat}/runs"),
            json!({"request_id":input,"input":{"text":input}}),
        )
        .await?;
    let run = id(&receipt).to_owned();
    let result = back
        .poll(&format!("/runs/{run}"), |run| {
            matches!(run["state"].as_str(), Some("succeeded" | "failed"))
        })
        .await?;
    assert_eq!(result["state"], "succeeded", "{result}");
    Ok(run)
}

async fn tool_result(back: &Backend, chat: &str, run: &str, tool: &str) -> Result<Value> {
    let messages = back.get(&format!("/chats/{chat}/messages")).await?;
    let item = array(&messages["messages"])
        .iter()
        .find(|message| {
            message["run_id"] == run
                && message["item"]["type"] == "tool"
                && message["item"]["name"] == tool
        })
        .ok_or_else(|| anyhow::anyhow!("missing {tool} result"))?;
    Ok(item["item"]["output"].clone())
}
