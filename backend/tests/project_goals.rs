mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

fn answer(body: &Value, exercise_retry: bool) -> Answer {
    let tools = array(&body["tools"]);
    let has = |name: &str| tools.iter().any(|t| t["function"]["name"] == name);
    if has("advance_project_goal") {
        assert_eq!(tools.len(), 1);
        assert!(body.to_string().contains("replay-check"));
        assert!(!body.to_string().contains("unrelated-chat-nonce"));
        // A successful but unregistered command is not acceptance. The next
        // manager decision must see the precise missing evidence.
        let note = if exercise_retry && !body.to_string().contains("previous_task") {
            "first-pass-fixture"
        } else {
            if exercise_retry {
                assert!(body.to_string().contains("missing_checks"))
            }
            "Run the registered check."
        };
        return call(
            "decision",
            "advance_project_goal",
            json!({"action":"dispatch","note":note}),
        );
    }
    if has("manage_project_goal") {
        if let Some((_, output)) = last_chat_tool(body) {
            assert!(output.to_string().contains("replay-check"), "{output}");
            return Answer::Text("Registered.");
        }
        let schema = &tools
            .iter()
            .find(|t| t["function"]["name"] == "manage_project_goal")
            .unwrap()["function"]["parameters"]["properties"];
        let mut args = json!({"action":"create","title":"replay-check","objective":"Verify the local echo fixture",
            "checks":["echo goal-fixture"],"scope":"","acceptance":"","artifacts":[],"part_key":"1","offset":0,"expected_rev":0,"goal_id":""});
        if exercise_retry {
            assert!(schema.get("project_id").is_some());
            args["project_id"] = json!("isolated-workspace");
            args["source_chat"] = json!("");
        } else {
            assert!(schema.get("project_id").is_none());
            assert!(schema.get("source_chat").is_none());
        }
        return call("register", "manage_project_goal", args);
    }
    if has("run_command") {
        assert!(!has("spawn_agent") && !has("manage_commitment"));
        return if last_chat_tool(body).is_some() {
            Answer::Text("Check complete.")
        } else {
            call(
                "verify",
                "run_command",
                json!({"command":if body.to_string().contains("first-pass-fixture"){"echo preliminary"}else{"echo goal-fixture"}}),
            )
        };
    }
    Answer::Text("No changes.")
}

async fn scenario(codex: bool) -> Result<()> {
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| async move { chat_sse(answer(&body, !codex)) }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("isolated-workspace");
    std::fs::create_dir(&root)?;
    let data = temp.path().join("db");
    let other = temp.path().join("unused");
    let back = Backend::start(&data, &other).await?;
    let mid = back
        .add_model(&provider.url, "fixture", "chat_completions")
        .await?;
    back.put("/summary-settings", json!({"automatic":false}))
        .await?;
    back.patch("/permissions", json!({"full_access":true}))
        .await?;
    let manager = back
        .project_chat(
            &root,
            json!({"model_id":mid,"agent_mode":if codex{"codex"}else{"subwake"}}),
        )
        .await?;
    let path = if codex {
        format!("/chats/{manager}/runs")
    } else {
        "/chats/top/runs".to_owned()
    };
    let run=back.post(&path,json!({"request_id":"start","input":{"text":"请持续跟进 isolated-workspace 的 replay-check，用 echo goal-fixture 验收。unrelated-chat-nonce"}})).await?;
    let reply = back
        .poll(&format!("/runs/{}", id(&run)), |v| {
            v["state"] == "succeeded" || v["state"] == "failed"
        })
        .await?;
    assert_eq!(reply["state"], "succeeded", "{reply}");
    let result = back
        .poll("/project-goals", |v| {
            matches!(
                v["goals"][0]["state"].as_str(),
                Some("blocked" | "done" | "dirty" | "needs_review")
            )
        })
        .await?;
    let g = &result["goals"][0];
    assert_eq!(g["state"], "done", "{result}");
    assert_eq!(g["manager"], manager);
    assert_eq!(
        g["origin_chat"],
        if codex { manager.as_str() } else { "top" }
    );
    assert!(g["origin_message"].as_i64().is_some_and(|seq| seq > 0));
    let path = format!("/project-goals/{}", id(g));
    let detail = back.get(&path).await?;
    assert_eq!(array(&detail["tasks"]).len(), if codex { 1 } else { 2 });
    assert_eq!(detail["evidence"]["check_results"][0]["status"], "passed");
    back.stop().await?;
    let back = Backend::start(&data, &other).await?;
    let after = back.get(&path).await?;
    assert_eq!(detail["tasks"], after["tasks"]);
    assert_eq!(after["goal"]["state"], "done");
    back.stop().await?;
    Ok(())
}

#[tokio::test]
async fn top_to_native_manager_verifies_real_command() -> Result<()> {
    scenario(false).await
}

#[tokio::test]
async fn codex_manager_verifies_real_command() -> Result<()> {
    scenario(true).await
}
