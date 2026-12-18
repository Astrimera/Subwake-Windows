mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Backend, Server, array, id, stream};

fn replay_marker() -> String {
    format!("  fixture-α\n{}\n中文  ", "x".repeat(1936))
}

fn check_replay(body: &Value) {
    let messages = array(&body["messages"]);
    let calls: Vec<_> = messages
        .iter()
        .filter(|m| m["tool_calls"].is_array())
        .collect();
    assert_eq!(calls.len(), 1);
    let assistant = calls[0];
    assert_eq!(assistant["role"], "assistant");
    assert_eq!(assistant["reasoning_content"], replay_marker());
    assert_eq!(assistant["content"], "");
    assert_eq!(array(&assistant["tool_calls"]).len(), 3);
    for (i, c) in array(&assistant["tool_calls"]).iter().enumerate() {
        assert_eq!(c["id"], format!("exec-{i}"));
        assert_eq!(c["function"]["name"], "exec_command");
        let output = messages
            .iter()
            .find(|m| m["role"] == "tool" && m["tool_call_id"] == c["id"])
            .unwrap();
        assert!(
            output["content"]
                .as_str()
                .unwrap()
                .contains(&format!("fixture-{i}")),
            "{output}"
        );
        assert!(output.get("reasoning_content").is_none());
    }
    assert_eq!(body.to_string().matches("fixture-α").count(), 1);
    assert!(!body.to_string().contains("_subwake_chat"));
}

fn three_tools() -> axum::response::Response {
    let calls: Vec<_> = (0..3)
        .map(|i| {
            let cmd = if cfg!(windows) {
                format!("Get-Content sample-{i}.txt")
            } else {
                format!("cat sample-{i}.txt")
            };
            json!({
                "index":i, "id":format!("exec-{i}"), "type":"function",
                "function":{"name":"exec_command","arguments":json!({"cmd":cmd}).to_string()}
            })
        })
        .collect();
    let marker = replay_marker();
    let (a, b) = marker.split_at(100);
    stream(
        vec![
            json!({"choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":a}}]}),
            json!({"choices":[{
                "index":0, "delta":{"reasoning_content":b,"tool_calls":calls},
                "finish_reason":"tool_calls"
            }]}),
        ],
        true,
    )
}

#[tokio::test]
async fn codex_chat_reasoning_survives_three_tools_restart_and_local_compaction() -> Result<()> {
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let recorded = requests.clone();
    let service = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let logged = recorded.clone();
            async move {
                let mut all = logged.lock().unwrap();
                all.push(body);
                if all.len() == 1 {
                    return three_tools();
                }
                let delta = json!({
                    "role":"assistant","content":"ready","reasoning_content":"plain-replay"
                });
                stream(
                    vec![json!({"choices":[{"index":0,"delta":delta,"finish_reason":"stop"}]})],
                    true,
                )
            }
        }),
    ))
    .await?;
    let dir = tempfile::tempdir()?;
    let data = dir.path().join("data");
    let home = dir.path().join("home");
    let project = dir.path().join("workspace");
    std::fs::create_dir_all(project.join(".git"))?;
    for i in 0..3 {
        std::fs::write(
            project.join(format!("sample-{i}.txt")),
            format!("fixture-{i}"),
        )?;
    }
    std::fs::create_dir_all(&home)?;
    let mut backend = Some(Backend::start(&data, &home).await?);
    let setup = backend.as_ref().unwrap();
    setup
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    setup
        .patch("/permissions", json!({"shell":"allow","write":"allow"}))
        .await?;
    let model = setup
        .add_model(&service.url, "deepseek-flash", "chat_completions")
        .await?;
    let project = setup
        .post("/projects", json!({"title":"Fixture","root":project}))
        .await?;
    let chat_info = setup
        .post(
            "/chats",
            json!({
                "mode":"quick","project_id":id(&project),
                "settings":{"agent_mode":"codex","model_id":model}
            }),
        )
        .await?;
    let chat = id(&chat_info);
    let route = format!("/chats/{chat}/runs");
    for i in 0..3 {
        if i == 2 {
            std::fs::write(
                home.join("config.toml"),
                "model_auto_compact_token_limit = 1\n",
            )?;
        }
        let active = if let Some(first) = backend.take() {
            first
        } else {
            Backend::start(&data, &home).await?
        };
        let turn = active
            .post(
                &route,
                json!({"request_id":format!("turn-{i}"),"input":{"text":"Use local fixture tools"}}),
            )
            .await?;
        let done = active
            .poll(&format!("/runs/{}", id(&turn)), |r| {
                matches!(
                    r["state"].as_str(),
                    Some("succeeded" | "failed" | "waiting_approval")
                )
            })
            .await?;
        assert_eq!(done["state"], "succeeded", "{done}");
        let visible = active
            .get(&format!("/chats/{chat}/messages"))
            .await?
            .to_string();
        assert!(!visible.contains("fixture-α") && !visible.contains("plain-replay"));
        active.stop().await?;
    }
    let all = requests.lock().unwrap();
    // At a one-token threshold the loader can compact several pages while
    // walking forward. Inspect the actual batch carrying these tool outputs.
    let summary = all
        .iter()
        .skip(3)
        .find(|b| {
            b.get("tools").is_none()
                && array(&b["messages"])
                    .iter()
                    .any(|m| m["tool_call_id"] == "exec-2")
        })
        .expect("tool group missing from local compaction request");
    check_replay(&all[1]);
    check_replay(&all[2]);
    check_replay(summary);
    assert!(all[1]["tools"].is_array());
    assert!(all[2]["tools"].is_array());
    assert_eq!(all[2].to_string().matches("plain-replay").count(), 1);
    let last = all.last().unwrap();
    assert!(last["tools"].is_array());
    assert!(!last.to_string().contains("fixture-α"));
    Ok(())
}
