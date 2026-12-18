mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use support::{Answer, Backend, Server, array, call, chat_sse, id, stream};

#[tokio::test]
async fn parallel_readonly_search_and_apply_patch_end_to_end() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let data = tmp.path().join("data");
    let home = tmp.path().join("excluded");
    let workspace = tmp.path().join("project");
    std::fs::create_dir_all(workspace.join("src"))?;
    std::fs::write(
        workspace.join("src/app.rs"),
        "pub fn version() -> &'static str {\n    \"v1\"\n}\n",
    )?;
    std::fs::write(workspace.join("README.md"), "# Demo\nneedle here\n")?;

    let step = Arc::new(AtomicUsize::new(0));
    let step_clone = Arc::clone(&step);
    let server = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let step = Arc::clone(&step_clone);
            async move {
                let s = step.fetch_add(1, Ordering::SeqCst);
                match s {
                    0 => {
                        // Issue 3 read-only calls in parallel in a single turn.
                        let events = vec![
                            json!({"choices":[{"index":0,"delta":{"tool_calls":[
                                {"index":0,"id":"c1","type":"function","function":{"name":"find_files","arguments":json!({"pattern":"*.rs"}).to_string()}},
                                {"index":1,"id":"c2","type":"function","function":{"name":"grep_files","arguments":json!({"pattern":"needle","case_sensitive":false}).to_string()}},
                                {"index":2,"id":"c3","type":"function","function":{"name":"read_file","arguments":json!({"path":"src/app.rs"}).to_string()}}
                            ]},"finish_reason":"tool_calls"}]}),
                        ];
                        stream(events, true)
                    }
                    1 => {
                        // Verify all 3 tool outputs arrived in exact original seq order.
                        let messages = array(&body["messages"]);
                        let tool_msgs: Vec<&Value> =
                            messages.iter().filter(|m| m["role"] == "tool").collect();
                        assert_eq!(tool_msgs.len(), 3);
                        assert_eq!(tool_msgs[0]["tool_call_id"], "c1");
                        assert_eq!(tool_msgs[1]["tool_call_id"], "c2");
                        assert_eq!(tool_msgs[2]["tool_call_id"], "c3");

                        let patch = "\
*** Begin Patch
*** Update File: src/app.rs
@@ pub fn version() -> &'static str {
 pub fn version() -> &'static str {
-    \"v1\"
+    \"v2\"
 }
*** End Patch
";
                        chat_sse(call("c4", "apply_patch", json!({"patch": patch})))
                    }
                    _ => chat_sse(Answer::Text("Patched successfully.")),
                }
            }
        }),
    ))
    .await?;

    let backend = Backend::start(&data, &home).await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let model_id = backend
        .add_model(&server.url, "m", "chat_completions")
        .await?;
    backend
        .patch(
            "/permissions",
            json!({"write":"allow","shell":"ask","mcp":"deny"}),
        )
        .await?;
    let project = backend
        .post("/projects", json!({"root": workspace, "title": "Demo"}))
        .await?;
    let chat = backend
        .post(
            "/chats",
            json!({
                "mode":"quick",
                "project_id": id(&project),
                "title":"Quick Patch",
                "settings":{"model_id": model_id}
            }),
        )
        .await?;
    let run = backend
        .post(
            &format!("/chats/{}/runs", id(&chat)),
            json!({"request_id":"req-patch-1","input":{"text":"Bump version to v2"}}),
        )
        .await?;
    let done = backend
        .poll(&format!("/runs/{}", id(&run)), |r| {
            matches!(r["state"].as_str(), Some("succeeded" | "failed"))
        })
        .await?;
    assert_eq!(done["state"], "succeeded", "{done}");
    let updated = std::fs::read_to_string(workspace.join("src/app.rs"))?;
    assert!(updated.contains("\"v2\""), "{updated}");
    backend.stop().await
}

#[tokio::test]
async fn execpolicy_api_and_remember_prefix_approval_work() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let data = tmp.path().join("data");
    let home = tmp.path().join("excluded");
    let workspace = tmp.path().join("project");
    std::fs::create_dir_all(&workspace)?;

    let step = Arc::new(AtomicUsize::new(0));
    let step_clone = Arc::clone(&step);
    let server = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let step = Arc::clone(&step_clone);
            async move {
                let s = step.fetch_add(1, Ordering::SeqCst);
                match s {
                    0 => chat_sse(call("sh1", "run_command", json!({"command":"echo first_run"}))),
                    1 => {
                        let last_tool = array(&body["messages"])
                            .iter()
                            .rev()
                            .find(|m| m["role"] == "tool")
                            .cloned()
                            .unwrap_or(Value::Null);
                        assert!(
                            last_tool["content"]
                                .as_str()
                                .unwrap_or("")
                                .contains("first_run"),
                            "{last_tool}"
                        );
                        chat_sse(call("sh2", "run_command", json!({"command":"echo second_run"})))
                    }
                    _ => chat_sse(Answer::Text("Both commands ran.")),
                }
            }
        }),
    ))
    .await?;

    let backend = Backend::start(&data, &home).await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let model_id = backend
        .add_model(&server.url, "m", "chat_completions")
        .await?;
    backend
        .patch(
            "/permissions",
            json!({"write":"allow","shell":"ask","mcp":"deny"}),
        )
        .await?;

    let initial = backend.get("/execpolicy").await?;
    let before = backend.get("/execpolicy?with_revision=true").await?;
    assert_eq!(before["settings"], initial);
    assert_eq!(initial["auto_allow_readonly"], true);
    assert_eq!(initial["rules"], json!([]));

    let project = backend
        .post("/projects", json!({"root": workspace, "title": "Exec"}))
        .await?;
    let chat = backend
        .post(
            "/chats",
            json!({
                "mode":"quick",
                "project_id": id(&project),
                "title":"ExecPolicy",
                "settings":{"model_id": model_id}
            }),
        )
        .await?;
    let run = backend
        .post(
            &format!("/chats/{}/runs", id(&chat)),
            json!({"request_id":"req-exec-1","input":{"text":"Run echo twice"}}),
        )
        .await?;

    // First echo pauses for approval
    let waiting = backend
        .poll(&format!("/runs/{}", id(&run)), |r| {
            r["state"] == "waiting_approval"
        })
        .await?;
    assert_eq!(waiting["state"], "waiting_approval");

    let approvals = backend.get("/approvals?pending_only=true").await?;
    assert_eq!(approvals["approvals"][0]["detail"]["remember_prefix"], json!(["echo"]));
    let approval_id = approvals["approvals"][0]["id"].as_str().unwrap().to_owned();
    backend
        .post(
            &format!("/approvals/{approval_id}/resolve"),
            json!({"decision":"approve","remember_prefix":true}),
        )
        .await?;

    // Second echo must complete WITHOUT a second approval pause!
    let done = backend
        .poll(&format!("/runs/{}", id(&run)), |r| {
            matches!(r["state"].as_str(), Some("succeeded" | "failed"))
        })
        .await?;
    assert_eq!(done["state"], "succeeded", "{done}");

    let updated = backend.get("/execpolicy").await?;
    let rules = updated["rules"].as_array().unwrap();
    assert_eq!(rules.len(), 1);
    assert_eq!(rules[0]["decision"], "allow");
    assert_eq!(rules[0]["prefix"][0], "echo");
    let guarded = format!(
        "/execpolicy?with_revision=true&expected_revision={}",
        before["revision"].as_str().unwrap()
    );
    assert!(backend.put(&guarded, initial.clone()).await.is_err());
    assert_eq!(backend.get("/execpolicy").await?, updated);
    let fresh = backend.get("/execpolicy?with_revision=true").await?;
    let save = format!("/execpolicy?expected_revision={}", fresh["revision"].as_str().unwrap());
    assert_eq!(backend.put(&save, initial.clone()).await?, initial);
    let hooks = backend.get("/hooks?with_revision=true").await?;
    let hook_path = format!("/hooks?with_revision=true&expected_revision={}", hooks["revision"].as_str().unwrap());
    let new_rules = json!({"rules":[{"event":"Stop","command":"echo demo","enabled":false}]});
    let saved = backend.put(&hook_path, new_rules).await?;
    assert_ne!(saved["revision"], hooks["revision"]);
    assert!(backend.put(&hook_path, hooks["settings"].clone()).await.is_err());
    assert_eq!(backend.get("/hooks").await?, saved["settings"]);
    backend.stop().await
}
