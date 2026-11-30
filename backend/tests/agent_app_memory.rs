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
    back.stop().await?;

    let back = Backend::start(&root, &excluded).await?;
    run(&back, "top", "update").await?;
    let patched = back.get("/work-memories").await?;
    let items = array(&patched["items"]);
    assert_eq!(items.len(), 3);
    assert!(
        items
            .iter()
            .any(|item| item["id"] == global_id && item["text"] == "Prefer a single brief update")
    );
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
                        Some("skill") => call("plugin","subwake_app",json!({"action":"extension.install_plugin","body":{"directory":plugin}})),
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
    assert_eq!(output.len(), 5);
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

fn latest_input(body: &Value) -> &str {
    array(&body["messages"])
        .iter()
        .rev()
        .find(|message| message["role"] == "user")
        .and_then(|message| message["content"].as_str())
        .unwrap_or_default()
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
