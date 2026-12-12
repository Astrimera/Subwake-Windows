mod support;

use anyhow::Result;
use axum::{Json, Router, extract::State, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use support::{Answer, Backend, Server, array, call, chat_sse, id, responses_sse};

#[derive(Default)]
struct Fixture {
    peer: String,
    other: String,
    manager_requests: Vec<Value>,
    peer_tools: Vec<Value>,
}

async fn model(
    State(state): State<Arc<Mutex<Fixture>>>,
    Json(body): Json<Value>,
) -> axum::response::Response {
    let responses = body.get("input").is_some();
    let mut fixture = state.lock().unwrap();
    let answer = if body["model"] == "project-manager" {
        let step = fixture.manager_requests.len();
        fixture.manager_requests.push(body);
        match step {
            0 => call("list", "search_chats", json!({})),
            1 => call("read", "read_chat", json!({"chat_id":fixture.peer})),
            2 => call(
                "foreign-read",
                "read_chat",
                json!({"chat_id":fixture.other}),
            ),
            3 => call(
                "foreign-send",
                "follow_up_chat",
                json!({"chat_id":fixture.other,"text":"foreign marker"}),
            ),
            4 => call(
                "send",
                "follow_up_chat",
                json!({"chat_id":fixture.peer,"text":"local instruction"}),
            ),
            5 => {
                let due = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_millis() as u64
                    + 1500;
                call(
                    "recheck",
                    "schedule_followup",
                    json!({"run_at_ms":due,"reason":"inspect peer on wake"}),
                )
            }
            6 => Answer::Text("scheduled"),
            _ => Answer::Text("manager woke"),
        }
    } else {
        fixture.peer_tools.push(body["tools"].clone());
        Answer::Text("peer visible reply")
    };
    if responses {
        responses_sse(answer)
    } else {
        chat_sse(answer)
    }
}

fn last_output(request: &Value) -> &str {
    if let Some(input) = request["input"].as_array() {
        input
            .iter()
            .rev()
            .find(|m| m["type"] == "function_call_output")
            .and_then(|m| m["output"].as_str())
            .unwrap()
    } else {
        array(&request["messages"])
            .iter()
            .rev()
            .find(|m| m["role"] == "tool")
            .and_then(|m| m["content"].as_str())
            .unwrap()
    }
}

fn advertised(tools: &Value, name: &str) -> bool {
    array(tools)
        .iter()
        .any(|t| t["name"] == name || t["function"]["name"] == name)
}

async fn exercise(mode: &str, wire: &str) -> Result<()> {
    let state = Arc::new(Mutex::new(Fixture::default()));
    let server = Server::start(
        Router::new()
            .route("/v1/responses", post(model))
            .route("/v1/chat/completions", post(model))
            .with_state(state.clone()),
    )
    .await?;
    let temp = tempfile::tempdir()?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("home")).await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    if mode == "codex" {
        backend
            .patch("/permissions", json!({"full_access":true}))
            .await?;
    }
    let manager_model = backend
        .add_model(&server.url, "project-manager", wire)
        .await?;
    let peer_model = backend.add_model(&server.url, "peer", wire).await?;
    let mut projects = Vec::new();
    for folder in ["one", "two"] {
        let root = temp.path().join(folder);
        std::fs::create_dir(&root)?;
        projects.push(
            backend
                .post(
                    "/projects",
                    json!({"title":"same project title","root":root}),
                )
                .await?,
        );
    }
    let manager = backend
        .post(
            "/chats",
            json!({"project_id":id(&projects[0]),"mode":"workspace",
        "settings":{"agent_mode":mode,"model_id":manager_model}}),
        )
        .await?;
    let mut peers = Vec::new();
    for project in &projects {
        peers.push(
            backend
                .post(
                    "/chats",
                    json!({"title":"same chat title","project_id":id(project),
            "mode":"quick","settings":{"agent_mode":mode,"model_id":peer_model}}),
                )
                .await?,
        );
    }
    let peer = id(&peers[0]);
    let other = id(&peers[1]);
    {
        let mut fixture = state.lock().unwrap();
        fixture.peer = peer.into();
        fixture.other = other.into();
    }
    for (chat, prompt) in [(peer, "seed peer"), (id(&manager), "inspect and follow up")] {
        let run = backend
            .post(
                &format!("/chats/{chat}/runs"),
                json!({"request_id":"initial","input":{"text":prompt}}),
            )
            .await?;
        let done = backend
            .poll(&format!("/runs/{}", id(&run)), |r| {
                r["state"] == "succeeded" || r["state"] == "failed"
            })
            .await?;
        assert_eq!(done["state"], "succeeded", "{done}");
    }
    backend
        .poll(&format!("/chats/{}/messages", id(&manager)), |page| {
            page.to_string().contains("manager woke")
        })
        .await?;
    let peer_inputs = backend.get(&format!("/chats/{peer}/inputs")).await?;
    assert_eq!(
        array(&peer_inputs["inputs"])
            .iter()
            .filter(|v| v["item"]["text"] == "local instruction")
            .count(),
        1
    );
    let other_inputs = backend.get(&format!("/chats/{other}/inputs")).await?;
    assert!(array(&other_inputs["inputs"]).is_empty());
    {
        let fixture = state.lock().unwrap();
        let requests = &fixture.manager_requests;
        for name in [
            "search_chats",
            "read_chat",
            "follow_up_chat",
            "schedule_followup",
        ] {
            assert!(
                advertised(&requests[0]["tools"], name),
                "manager missing {name}"
            );
        }
        assert!(!fixture.peer_tools.is_empty());
        assert!(
            fixture
                .peer_tools
                .iter()
                .all(|tools| !advertised(tools, "follow_up_chat"))
        );
        let listing: Value = serde_json::from_str(last_output(&requests[1]))?;
        let chats = array(&listing["chats"]);
        assert!(chats.iter().any(|c| c["id"] == peer));
        assert!(chats.iter().all(|c| c["project_id"] == projects[0]["id"]));
        let transcript: Value = serde_json::from_str(last_output(&requests[2]))?;
        assert_eq!(transcript["run_state"], "succeeded");
        assert!(
            transcript["messages"]
                .to_string()
                .contains("peer visible reply")
        );
        assert!(last_output(&requests[3]).contains("accessible project chat"));
        assert!(last_output(&requests[4]).contains("accessible project chat"));
        let sent: Value = serde_json::from_str(last_output(&requests[5]))?;
        assert_eq!(sent["chat_id"], peer);
        assert_eq!(sent["delivery"], "queued");
        assert!(last_output(&requests[6]).contains("followup_id"));
        let wake = if wire == "responses" {
            &requests[7]["input"]
        } else {
            &requests[7]["messages"]
        };
        assert!(
            array(wake)
                .iter()
                .any(|m| m.to_string().contains("Scheduled Follow-up")
                    && m.to_string().contains("inspect peer on wake"))
        );
    }
    backend.stop().await
}

#[tokio::test]
async fn codex_manager_manages_independent_project_chat() -> Result<()> {
    exercise("codex", "responses").await
}

#[tokio::test]
async fn codex_manager_with_chat_completions_manages_independent_project_chat() -> Result<()> {
    exercise("codex", "chat_completions").await
}

#[tokio::test]
async fn native_manager_manages_independent_project_chat() -> Result<()> {
    exercise("subwake", "chat_completions").await
}
