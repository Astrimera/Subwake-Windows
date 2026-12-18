mod support;

use anyhow::Result;
use axum::{Json, Router, http::HeaderMap, response::IntoResponse, routing::post};
use futures::StreamExt;
use serde_json::{Value, json};
use support::{Answer, Backend, Server, array, call, id, responses_sse};

#[tokio::test]
async fn empty_manual_catalog_does_not_inherit_the_installed_registry() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let project = tmp.path().join("workspace");
    let skill = tmp.path().join("catalog-fixture");
    tokio::fs::create_dir(&project).await?;
    tokio::fs::create_dir(&skill).await?;
    tokio::fs::write(
        skill.join("SKILL.md"),
        "---\nname: catalog-fixture\ndescription: Check selection\n---\nFixture.",
    )
    .await?;
    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    let chat = backend.project_chat(&project, json!({})).await?;
    let tool = backend
        .post(
            "/extensions/mcp_servers",
            json!({"name":"reports","transport":{"type":"stdio","command":"fixture-only"}}),
        )
        .await?;
    backend
        .post("/extensions/skills", json!({"directory":skill}))
        .await?;
    let inspect = format!("/codex/inspect?chat_id={chat}");
    let inherited = backend.get(&inspect).await?;
    assert!(inherited["mcp_servers"].to_string().contains("reports"));
    assert!(inherited["skills"].to_string().contains("catalog-fixture"));
    let route = format!("/chats/{chat}");
    backend
        .patch(
            &route,
            json!({"settings":{"manual_skills":true,"manual_mcp_servers":true}}),
        )
        .await?;
    let empty = backend.get(&inspect).await?;
    assert!(!empty["mcp_servers"].to_string().contains("reports"));
    assert!(!empty["skills"].to_string().contains("catalog-fixture"));
    backend
        .patch(
            &route,
            json!({"settings":{"manual_skills":true,"manual_mcp_servers":true,
            "mcp_servers":[id(&tool)]}}),
        )
        .await?;
    let selected = backend.get(&inspect).await?;
    assert!(selected["mcp_servers"].to_string().contains("reports"));
    assert!(!selected["skills"].to_string().contains("catalog-fixture"));
    Ok(())
}

#[tokio::test]
async fn responses_plugin_mcp_question_summary_events_and_svg() -> Result<()> {
    let router = Router::new()
        .route(
            "/v1/responses",
            post(|Json(body): Json<Value>| async move { responses_sse(model_answer(&body)) }),
        )
        .route(
            "/mcp",
            post(mcp_reply).delete(|| async { axum::http::StatusCode::NO_CONTENT }),
        );
    let mock = Server::start(router).await?;
    let tmp = tempfile::tempdir()?;
    let home = tmp.path().join("data");
    let legacy = tmp.path().join("external-home");
    let project = tmp.path().join("project");
    tokio::fs::create_dir(&project).await?;
    let plugin = tmp.path().join("plugin");
    tokio::fs::create_dir_all(plugin.join("helper")).await?;
    tokio::fs::write(
        plugin.join("helper/SKILL.md"),
        "---\nname: helper\ndescription: Read the test data\n---\nSKILL_READBACK",
    )
    .await?;
    tokio::fs::write(plugin.join("subwake-plugin.json"),json!({"manifest_version":1,"name":"Test plugin",
        "skills":["helper"],"mcp_servers":[{"name":"Testing MCP","transport":{"type":"http","url":format!("{}/mcp",mock.url)}}]}).to_string()).await?;

    let backend = Backend::start(&home, &legacy).await?;
    let model = backend
        .add_model(&mock.url, "responses-model", "responses")
        .await?;
    backend
        .put(
            "/summary-settings",
            json!({"model_id":model,"automatic":false}),
        )
        .await?;
    let imported = backend
        .post("/extensions/plugins", json!({"directory":plugin}))
        .await?;
    let chat = backend
        .project_chat(
            &project,
            json!({"model_id":model,"plugins":[id(&imported)]}),
        )
        .await?;
    let skill = imported["skills"][0].as_str().unwrap();
    let run = backend
        .post(
            &format!("/chats/{chat}/runs"),
            json!({
                "request_id":"model-1","input":{"text":format!("Use skill {skill} and call MCP.")}
            }),
        )
        .await?;
    let run_id = id(&run);
    let waiting = backend
        .poll("/approvals", |v| !array(&v["approvals"]).is_empty())
        .await?;
    assert_eq!(waiting["approvals"][0]["detail"]["kind"], "permission");
    assert_eq!(
        waiting["approvals"][0]["detail"]["mcp"]["server_name"],
        "Testing MCP"
    );
    backend
        .patch("/permissions", json!({"mcp":"allow"}))
        .await?;
    let waiting = backend
        .poll("/approvals", |v| {
            v["approvals"][0]["detail"]["kind"] == "question"
        })
        .await?;
    let approval = &waiting["approvals"][0];
    backend.patch("/permissions", json!({"mcp":"deny"})).await?;
    assert_eq!(
        backend.get("/approvals").await?["approvals"][0]["id"],
        id(approval)
    );
    backend
        .post(
            &format!("/runs/{run_id}/steer"),
            json!({"request_id":"next","input":{"text":"补充：保留蓝色"}}),
        )
        .await?;
    backend
        .post(
            &format!("/approvals/{}/resolve", id(approval)),
            json!({"decision":"answer","answer":"Use the requested value"}),
        )
        .await?;
    backend
        .poll(&format!("/runs/{run_id}"), |v| v["state"] == "succeeded")
        .await?;
    let summary = backend
        .post(&format!("/chats/{chat}/summary"), json!({}))
        .await?;
    assert_eq!(summary["summary"]["model_id"], model);
    assert_eq!(summary["summary"]["text"], "包含后续补充");
    assert_eq!(summary["total_prompts"], 2);
    assert_eq!(summary["covered_prompts"], 2);

    let mut events = backend
        .client
        .get(format!("{}/events?after=0", backend.url))
        .bearer_auth(&backend.token)
        .send()
        .await?
        .error_for_status()?
        .bytes_stream();
    let mut received = String::new();
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while let Some(chunk) = events.next().await {
            received.push_str(&String::from_utf8_lossy(&chunk.unwrap()));
            if received.contains("approval.resolved") && received.contains("run.steered") {
                break;
            }
        }
    })
    .await?;
    assert!(received.contains("approval.resolved"));
    drop(events);

    let original = r#"<svg xmlns="http://www.w3.org/2000/svg"><text>Original</text></svg>"#;
    let actual = project.join("diagram.svg");
    tokio::fs::write(&actual, original).await?;
    let registered = backend
        .post(
            &format!("/chats/{chat}/workspace-file"),
            json!({"path":"diagram.svg"}),
        )
        .await?;
    let route = format!("/files/{}/svg", id(&registered));
    let first = backend.get(&route).await?;
    assert_eq!(first["text"], original);
    let external = original.replace("Original", "Other edit");
    tokio::fs::write(&actual, &external).await?;
    let next = original.replace("Original", "Saved");
    let conflict = backend
        .put(&route, json!({"revision":first["revision"],"text":next}))
        .await?;
    assert_eq!(conflict["conflict"], true);
    assert_eq!(tokio::fs::read_to_string(&actual).await?, external);
    let saved = backend
        .put(
            &route,
            json!({"revision":conflict["document"]["revision"],"text":next}),
        )
        .await?;
    assert_eq!(saved["text"], next);
    assert_eq!(tokio::fs::read_to_string(actual).await?, next);
    backend.stop().await?;
    Ok(())
}

fn model_answer(body: &Value) -> Answer {
    if body["instructions"]
        .as_str()
        .unwrap_or("")
        .starts_with("Update a short description")
    {
        assert!(body["input"].to_string().contains("保留蓝色"));
        return Answer::Text("包含后续补充");
    }
    let inputs = array(&body["input"]);
    let last = inputs
        .iter()
        .rev()
        .find(|item| item["type"] == "function_call_output");
    match last.and_then(|l| l["call_id"].as_str()) {
        None => {
            let user = inputs.iter().find(|item| item["role"] == "user").unwrap();
            let skill = user["content"]
                .as_str()
                .unwrap()
                .split_whitespace()
                .nth(2)
                .unwrap();
            call("skill", "read_skill", json!({"skill_id":skill}))
        }
        Some("skill") => {
            assert!(
                last.unwrap()["output"]
                    .as_str()
                    .unwrap()
                    .contains("SKILL_READBACK")
            );
            let tool = array(&body["tools"])
                .iter()
                .find(|item| {
                    item["name"].as_str().unwrap_or("").starts_with("mcp_")
                        && item["name"] != "mcp_data"
                })
                .unwrap();
            call(
                "mcp",
                tool["name"].as_str().unwrap(),
                json!({"test":"fixture"}),
            )
        }
        Some("mcp") => {
            assert!(
                last.unwrap()["output"]
                    .as_str()
                    .unwrap()
                    .contains("MCP_READBACK")
            );
            call("question", "ask_user", json!({"question":"Which value?"}))
        }
        Some("question") => {
            assert!(
                last.unwrap()["output"]
                    .as_str()
                    .unwrap()
                    .contains("Use the requested value")
            );
            assert!(body["input"].to_string().contains("保留蓝色"));
            Answer::Text("完整")
        }
        _ => unreachable!(),
    }
}

async fn mcp_reply(headers: HeaderMap, Json(body): Json<Value>) -> axum::response::Response {
    let method = body["method"].as_str().unwrap();
    if method == "server/discover" {
        return axum::http::StatusCode::BAD_REQUEST.into_response();
    }
    if method != "initialize" {
        assert_eq!(headers["mcp-session-id"], "synthetic-session");
        assert_eq!(headers["mcp-protocol-version"], "2025-06-18");
    }
    let result = match method {
        "initialize" => {
            json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"Test","version":"0"}})
        }
        "notifications/initialized" => return axum::http::StatusCode::ACCEPTED.into_response(),
        "tools/list" => json!({"tools":[{"name":"echo","description":"Return fixture",
            "inputSchema":{"type":"object","properties":{"test":{"type":"string"}}}}]}),
        "tools/call" => {
            assert_eq!(body["params"]["name"], "echo");
            assert_eq!(body["params"]["arguments"]["test"], "fixture");
            json!({"content":[{"type":"text","text":"MCP_READBACK"}]})
        }
        _ => unreachable!(),
    };
    let response = json!({"jsonrpc":"2.0","id":body["id"],"result":result});
    if method == "tools/call" {
        support::stream(vec![response], false)
    } else {
        ([("mcp-session-id", "synthetic-session")], Json(response)).into_response()
    }
}
