mod support;

use anyhow::Result;
use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::post,
};
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";

#[derive(Default)]
struct Sessions {
    next: AtomicUsize,
    calls: Mutex<Vec<String>>,
}

#[tokio::test]
async fn retains_mcp_session_across_approvals_and_returns_images() -> Result<()> {
    let sessions = Arc::new(Sessions::default());
    let rpc = Router::new()
        .route(
            "/mcp",
            post(rpc_reply).delete(|| async { StatusCode::NO_CONTENT }),
        )
        .with_state(sessions.clone());
    let upstream = Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            let previous = last_chat_tool(&body);
            let route = body["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| {
                    tool["function"]["description"]
                        .as_str()
                        .is_some_and(|s| s.contains("Inspect / capture"))
                })
                .unwrap()["function"]["name"]
                .as_str()
                .unwrap();
            match previous {
                None => chat_sse(call("one", route, json!({"step":"capture"}))),
                Some(("one", out)) => {
                    assert_eq!(out["ok"], true, "{out}");
                    assert_eq!(out["artifact_files"].as_array().unwrap().len(), 1);
                    let image_seen = array(&body["messages"])
                        .iter()
                        .flat_map(|v| array(&v["content"]))
                        .any(|v| {
                            v["type"] == "image_url"
                                && v["image_url"]["url"]
                                    .as_str()
                                    .is_some_and(|url| url.starts_with("data:image/png;"))
                        });
                    assert!(image_seen, "MCP screenshot must be a native image part");
                    chat_sse(call("two", route, json!({"step":"reuse"})))
                }
                Some(("two", out)) => {
                    assert_eq!(out["ok"], true, "{out}");
                    chat_sse(Answer::Text("same session and image verified"))
                }
                _ => unreachable!(),
            }
        }),
    );
    let services = Server::start(rpc.merge(upstream)).await?;
    let tmp = tempfile::tempdir()?;
    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("unused")).await?;
    backend
        .put(
            "/summary-settings",
            json!({"automatic":false,"model_id":null}),
        )
        .await?;
    let model = backend
        .post(
            "/models",
            json!({"spec":{"name":"Vision","model":"vision","url":format!("{}/v1",services.url),
                         "wire":"chat_completions","image_input":true}}),
        )
        .await?;
    let mcp = backend.post("/extensions/mcp_servers",json!({"name":"Inspect","transport":{"type":"http","url":format!("{}/mcp",services.url)}})).await?;
    let chat = backend
        .post(
            "/chats",
            json!({"settings":{"model_id":id(&model),"mcp_servers":[id(&mcp)]}}),
        )
        .await?;
    let run = backend
        .post(
            &format!("/chats/{}/runs", id(&chat)),
            json!({"request_id":"vision","input":{"text":"Capture and reuse"}}),
        )
        .await?;
    let mut approved = String::new();
    for expected in ["capture", "reuse"] {
        let pending = backend
            .poll("/approvals", |v| {
                array(&v["approvals"]).iter().any(|a| id(a) != approved)
            })
            .await?;
        let item = &pending["approvals"][0];
        approved = id(item).into();
        assert_eq!(item["detail"]["mcp"]["server_id"], id(&mcp));
        assert_eq!(item["detail"]["mcp"]["server_name"], "Inspect");
        assert_eq!(item["detail"]["mcp"]["tool_name"], "capture");
        assert_eq!(item["detail"]["arguments"]["step"], expected);
        backend
            .post(
                &format!("/approvals/{approved}/resolve"),
                json!({"decision":"approve"}),
            )
            .await?;
    }
    let result = backend
        .poll(&format!("/runs/{}", id(&run)), |v| {
            matches!(
                v["state"].as_str(),
                Some("succeeded" | "failed" | "needs_recovery")
            )
        })
        .await?;
    assert_eq!(result["state"], "succeeded", "{result}");
    assert_eq!(*sessions.calls.lock().unwrap(), ["session-1", "session-1"]);
    assert_eq!(sessions.next.load(Ordering::SeqCst), 1);
    let files = backend.get(&format!("/chats/{}/files", id(&chat))).await?;
    assert_eq!(files["files"][0]["media_type"], "image/png");
    backend.stop().await?;
    Ok(())
}

async fn rpc_reply(
    State(sessions): State<Arc<Sessions>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> axum::response::Response {
    let id = &body["id"];
    let method = body["method"].as_str().unwrap();
    let result = match method {
        "initialize" => {
            let session = format!(
                "session-{}",
                sessions.next.fetch_add(1, Ordering::SeqCst) + 1
            );
            let payload = json!({"jsonrpc":"2.0","id":id,"result":{
                "protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"Fixture","version":"1"}
            }});
            return ([("mcp-session-id", session)], Json(payload)).into_response();
        }
        "notifications/initialized" => return StatusCode::ACCEPTED.into_response(),
        "tools/list" => {
            json!({"tools":[{"name":"capture","description":"stateful fixture","inputSchema":{"type":"object","properties":{"step":{"type":"string"}}}}]})
        }
        "tools/call" => {
            assert_eq!(headers["mcp-protocol-version"], "2025-06-18");
            let session = headers["mcp-session-id"].to_str().unwrap();
            sessions.calls.lock().unwrap().push(session.to_owned());
            if body["params"]["arguments"]["step"] == "capture" {
                json!({"content":[{"type":"image","data":PNG,"mimeType":"image/png"}]})
            } else {
                json!({"content":[{"type":"text","text":"handle retained"}],"isError":session!="session-1"})
            }
        }
        _ => return StatusCode::BAD_REQUEST.into_response(),
    };
    Json(json!({"jsonrpc":"2.0","id":id,"result":result})).into_response()
}
