mod support;

use anyhow::Result;
use axum::{Json, Router, http::StatusCode, response::IntoResponse, routing::post};
use serde_json::{Value, json};
use std::path::Path;
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

async fn mcp(Json(request): Json<Value>) -> axum::response::Response {
    let result = match request["method"].as_str() {
        Some("initialize") => json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{}},
            "serverInfo":{"name":"mode-test","version":"1"}}),
        Some("notifications/initialized") => return StatusCode::ACCEPTED.into_response(),
        Some("tools/list") => json!({"tools":[{"name":"receipt","description":"Test tool",
            "inputSchema":{"type":"object","properties":{}}}]}),
        Some("tools/call") => json!({"content":[{"type":"text","text":"MCP fixture receipt"}]}),
        _ => return StatusCode::BAD_REQUEST.into_response(),
    };
    Json(json!({"jsonrpc":"2.0","id":request["id"],"result":result})).into_response()
}

fn reply(body: &Value, root: &Path) -> Answer {
    let messages = array(&body["messages"]);
    let start = messages.iter().rposition(|m| m["role"] == "user").unwrap();
    let request = messages[start]["content"].as_str().unwrap_or("");
    let turn = json!({"messages":&messages[start..]});
    let last = last_chat_tool(&turn);
    let has = |name: &str| {
        array(&body["tools"])
            .iter()
            .any(|t| t["function"]["name"] == name)
    };
    if request == "REGISTER_TEST" {
        return match last {
            None => call("register", "create_project", json!({"root":root})),
            Some((_, result)) => {
                assert_eq!(result["ok"], true, "{result}");
                Answer::Text("Registered")
            }
        };
    }
    if request == "QUESTION_TEST" {
        return match last {
            None => call(
                "ask",
                "ask_user",
                json!({"question":"Choose a fixture colour"}),
            ),
            Some((_, result)) => {
                assert_eq!(result["answer"], "blue");
                Answer::Text("Answered")
            }
        };
    }
    if request == "RESTORED_TEST" {
        assert!(!has("create_project") && !has("subwake_app") && !has("mcp_data"));
        return Answer::Text("Restored");
    }
    let Some(tier) = ["TOP", "MANAGER", "QUICK", "WORKER"]
        .into_iter()
        .find(|tier| request.contains(&format!("PROBE_{tier}")))
    else {
        return Answer::Text("Received");
    };
    for tool in [
        "write_file",
        "run_command",
        "subwake_app",
        "spawn_agent",
        "start_manager",
        "agent_credentials",
        "long_term_memory",
        "ask_user",
    ] {
        assert!(has(tool), "{tier} missing {tool}");
    }
    match last {
        None => call(
            "write",
            "write_file",
            json!({"workdir":root,"path":format!("{tier}.txt"),"text":tier}),
        ),
        Some(("write", result)) => {
            assert_eq!(result["ok"], true, "{result}");
            call(
                "shell",
                "run_command",
                json!({"workdir":root,"command":"echo full-access-test"}),
            )
        }
        Some(("shell", result)) => {
            assert_eq!(result["exit_code"], 0, "{result}");
            call("app", "subwake_app", json!({"action":"permissions"}))
        }
        Some(("app", result)) => {
            assert_eq!(result["data"]["full_access"], true, "{result}");
            if matches!(tier, "WORKER" | "MANAGER") {
                let name = array(&body["tools"])
                    .iter()
                    .filter_map(|tool| tool["function"]["name"].as_str())
                    .find(|name| name.starts_with("mcp_") && *name != "mcp_data")
                    .unwrap();
                call("mcp", name, json!({}))
            } else {
                Answer::Text("Done")
            }
        }
        Some(("mcp", result)) => {
            assert!(
                result.to_string().contains("MCP fixture receipt"),
                "{result}"
            );
            if cfg!(windows) && tier == "WORKER" {
                call(
                    "credential",
                    "agent_credentials",
                    json!({"action":"get","key":"test-key"}),
                )
            } else {
                Answer::Text("Done")
            }
        }
        Some(("credential", result)) => {
            assert_eq!(result["credential"]["secret"], "fixture-only-value");
            Answer::Text("Done")
        }
        other => panic!("unexpected fixture tool {other:?}"),
    }
}

async fn submit(back: &Backend, chat: &str, text: &str) -> Result<String> {
    let run = back
        .post(
            &format!("/chats/{chat}/runs"),
            json!({
                "request_id":text,"input":{"text":text}
            }),
        )
        .await?;
    Ok(id(&run).to_owned())
}

async fn done(back: &Backend, run: &str) -> Result<()> {
    let state = back
        .poll(&format!("/runs/{run}"), |v| {
            matches!(
                v["state"].as_str(),
                Some("succeeded" | "failed" | "cancelled")
            )
        })
        .await?;
    assert_eq!(state["state"], "succeeded", "{state}");
    Ok(())
}

#[tokio::test]
async fn full_access_releases_pending_tools_and_reaches_every_tier() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let project = tmp.path().join("project");
    std::fs::create_dir(&project)?;
    let project = dunce::canonicalize(project)?;
    let registered = project.clone();
    let provider = Server::start(Router::new().route("/mcp", post(mcp)).route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let answer = reply(&body, &registered);
            async move { chat_sse(answer) }
        }),
    ))
    .await?;
    let data = tmp.path().join("data");
    let other = tmp.path().join("unused");
    let back = Backend::start(&data, &other).await?;
    back.add_model(&provider.url, "fixture", "chat_completions")
        .await?;
    back.put("/summary-settings", json!({"automatic":false}))
        .await?;
    let original = json!({"write":"ask","shell":"deny","mcp":"deny"});
    assert_eq!(
        back.patch("/permissions", original.clone()).await?["full_access"],
        false
    );
    let run = submit(&back, "top", "REGISTER_TEST").await?;
    back.poll("/approvals?pending_only=true", |v| {
        array(&v["approvals"])
            .iter()
            .any(|a| a["detail"]["tool"] == "create_project")
    })
    .await?;
    let enabled = back
        .patch("/permissions", json!({"full_access":true}))
        .await?;
    assert_eq!(enabled["permissions"], original);
    done(&back, &run).await?;
    back.stop().await?;
    let back = Backend::start(&data, &other).await?;
    assert_eq!(back.get("/state").await?["global_permissions"], enabled);
    let projects = back.get("/projects").await?;
    let pid = id(&projects["projects"][0]);
    let role_file = tmp.path().join("restricted.toml");
    std::fs::write(
        &role_file,
        "name = 'restricted'\ndisallowed_tools = ['Bash','Write','mcp_*']\n",
    )?;
    let role = back
        .post("/roles/import", json!({"file":role_file}))
        .await?;
    let server = back
        .post(
            "/extensions/mcp_servers",
            json!({"name":"Mode test","transport":{
                "type":"http","url":format!("{}/mcp",provider.url)
            }}),
        )
        .await?;
    let manager = back
        .post(
            "/chats",
            json!({"project_id":pid,"settings":{
                "role_id":id(&role),"mcp_servers":[id(&server)]
            }}),
        )
        .await?;
    let quick = back.post("/chats", json!({"mode":"quick"})).await?;
    if cfg!(windows) {
        back.post(
            "/credentials",
            json!({"key":"test-key","label":"Fixture","secret":"fixture-only-value"}),
        )
        .await?;
    }
    for (chat, probe) in [
        ("top", "PROBE_TOP"),
        (id(&manager), "PROBE_MANAGER"),
        (id(&quick), "PROBE_QUICK"),
    ] {
        done(&back, &submit(&back, chat, probe).await?).await?;
    }
    let task = back.post(&format!("/chats/{}/tasks",id(&manager)), json!({
        "request_id":"readonly","title":"Worker fixture","brief":"PROBE_WORKER","read_only":true
    })).await?;
    let worker = task["target_chat_id"].as_str().unwrap();
    let path = format!("/chats/{worker}/runs");
    let runs = back.poll(&path, |v| !array(&v["runs"]).is_empty()).await?;
    done(&back, id(&runs["runs"][0])).await?;
    for tier in ["TOP", "MANAGER", "QUICK", "WORKER"] {
        assert_eq!(
            std::fs::read_to_string(project.join(format!("{tier}.txt")))?,
            tier
        );
    }
    assert!(
        !back
            .get(&format!("/chats/{worker}/messages"))
            .await?
            .to_string()
            .contains("fixture-only-value")
    );
    assert!(array(&back.get("/approvals?pending_only=true").await?["approvals"]).is_empty());
    let question = submit(&back, id(&quick), "QUESTION_TEST").await?;
    let waiting = back
        .poll("/approvals?pending_only=true", |v| {
            array(&v["approvals"])
                .iter()
                .any(|a| a["detail"]["kind"] == "question")
        })
        .await?;
    let card = id(&waiting["approvals"][0]);
    let restored = back
        .patch("/permissions", json!({"full_access":false}))
        .await?;
    assert_eq!(restored["permissions"], original);
    back.patch("/permissions", json!({"full_access":true}))
        .await?;
    assert_eq!(
        back.get("/approvals?pending_only=true").await?["approvals"][0]["id"],
        card
    );
    back.patch("/permissions", json!({"full_access":false}))
        .await?;
    back.post(
        &format!("/approvals/{card}/resolve"),
        json!({"decision":"answer","answer":"blue"}),
    )
    .await?;
    done(&back, &question).await?;
    done(&back, &submit(&back, id(&quick), "RESTORED_TEST").await?).await?;
    done(&back, &submit(&back, worker, "RESTORED_TEST").await?).await?;
    back.stop().await
}
