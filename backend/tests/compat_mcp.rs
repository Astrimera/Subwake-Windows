mod support;

#[cfg(windows)]
#[path = "compat_mcp/oauth.rs"]
mod oauth;
#[cfg(windows)]
#[path = "compat_mcp/stdio.rs"]
mod stdio;

use anyhow::Result;
use axum::{Json, Router, http::HeaderMap, routing::post};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

#[tokio::test]
async fn modern_mcp_negotiation_preserves_tool_arguments_and_required_headers() -> Result<()> {
    let mcp = Server::start(Router::new().route("/mcp", post(modern))).await?;
    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            if let Some((_, out)) = last_chat_tool(&body) {
                assert_eq!(out["ok"], true, "{out}");
                assert_eq!(out["result"]["content"][0]["text"], "routed");
                chat_sse(Answer::Text("confirmed"))
            } else {
                let tool = array(&body["tools"])
                    .iter()
                    .find(|tool| {
                        tool["function"]["description"]
                            .as_str()
                            .is_some_and(|s| s.contains("modern / inspect"))
                    })
                    .unwrap();
                chat_sse(call(
                    "w",
                    tool["function"]["name"].as_str().unwrap(),
                    json!({"route":{"region":"上海"}}),
                ))
            }
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let b = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    b.put(
        "/summary-settings",
        json!({"model_id":null,"automatic":false}),
    )
    .await?;
    let entry = b
        .post(
            "/extensions/mcp_servers",
            json!({"name":"modern","transport":{"type":"http","url":format!("{}/mcp",mcp.url)}}),
        )
        .await?;
    let info = b
        .post(
            &format!("/extensions/mcp_servers/{}/probe", id(&entry)),
            json!({}),
        )
        .await?;
    assert_eq!(info["connection"]["version"], "2026-07-28");
    assert_eq!(info["connection"]["dialect"], "per_request");
    assert_eq!(info["tools"], json!(["inspect"]));
    let selected = b
        .add_model(&model.url, "fixture", "chat_completions")
        .await?;
    b.patch("/permissions", json!({"mcp":"allow"})).await?;
    let chat = b
        .post(
            "/chats",
            json!({"settings":{"model_id":selected,"mcp_servers":[id(&entry)]}}),
        )
        .await?;
    let run = b
        .post(
            &format!("/chats/{}/runs", id(&chat)),
            json!({"request_id":"mcp","input":{"text":"Use the fixture tool"}}),
        )
        .await?;
    let done = b
        .poll(&format!("/runs/{}", id(&run)), |v| {
            matches!(
                v["state"].as_str(),
                Some("succeeded" | "failed" | "needs_recovery")
            )
        })
        .await?;
    assert_eq!(done["state"], "succeeded", "{done}");
    b.stop().await?;
    Ok(())
}

async fn modern(headers: HeaderMap, Json(body): Json<Value>) -> Json<Value> {
    assert_eq!(headers["mcp-protocol-version"], "2026-07-28");
    assert_eq!(headers["mcp-method"], body["method"].as_str().unwrap());
    assert_eq!(
        body["params"]["_meta"]["io.modelcontextprotocol/protocolVersion"],
        "2026-07-28"
    );
    assert!(!headers.contains_key("mcp-session-id"));
    let result = match body["method"].as_str().unwrap() {
        "server/discover" => json!({"protocolVersions":["2026-07-28"],"capabilities":{"tools":{}}}),
        "tools/list" => {
            json!({"tools":[{"name":"inspect","inputSchema":{"type":"object","properties":{
                "route":{"type":"object","properties":{"region":{"type":"string","x-mcp-header":"region"}}}
            }}}]})
        }
        "tools/call" => {
            assert_eq!(headers["mcp-name"], "inspect");
            assert_eq!(
                headers["mcp-param-region"].to_str().unwrap(),
                format!("=?base64?{}?=", STANDARD.encode("上海"))
            );
            assert_eq!(body["params"]["arguments"]["route"]["region"], "上海");
            json!({"content":[{"type":"text","text":"routed"}]})
        }
        method => panic!("Unexpected MCP method {method}"),
    };
    Json(json!({"jsonrpc":"2.0","id":body["id"],"result":result}))
}
