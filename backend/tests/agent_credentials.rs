mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

#[cfg(windows)]
#[tokio::test]
async fn agent_credentials_encrypts_at_rest_binds_responsibilities_and_redacts_history() -> Result<()> {
    let secret_value = "Canvas-Super-Secret-9981!";
    let observed_decrypted = Arc::new(Mutex::new(None::<String>));
    let observed_prompt = Arc::new(Mutex::new(Vec::<String>::new()));

    let obs_secret = observed_decrypted.clone();
    let obs_prompt = observed_prompt.clone();
    let mock = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let obs_secret = obs_secret.clone();
            let obs_prompt = obs_prompt.clone();
            async move {
                if let Some(sys) = body["messages"][0]["content"].as_str() {
                    obs_prompt.lock().unwrap().push(sys.to_owned());
                }
                let latest_user = body["messages"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .rev()
                    .find(|m| m["role"] == "user")
                    .and_then(|m| m["content"].as_str())
                    .unwrap_or_default()
                    .to_owned();

                let last_tool = last_chat_tool(&body);
                let answer = if latest_user.starts_with("SAVE_AND_PROPOSE") {
                    match last_tool {
                        None => call(
                            "cred_save",
                            "agent_credentials",
                            json!({
                                "action": "save",
                                "key": "canvas-school",
                                "label": "University Canvas",
                                "kind": "login",
                                "service_url": "https://canvas.example.edu",
                                "username": "student01",
                                "secret": secret_value,
                                "notes": "SSO portal login"
                            }),
                        ),
                        Some((cid, _)) if cid == "cred_save" => call(
                            "plan_canvas",
                            "propose_responsibility",
                            json!({
                                "title": "Check Canvas updates",
                                "objective": "Inspect Canvas announcements and due dates.",
                                "deliverable": "Summarize new items.",
                                "credential_keys": ["canvas-school"],
                                "trigger": {"kind": "manual"}
                            }),
                        ),
                        _ => Answer::Text("Saved encrypted credential and prepared draft."),
                    }
                } else {
                    // Responsibility run (now routed directly to `top`, so prior turn tool calls may exist in history)
                    match last_tool {
                        Some((cid, parsed)) if cid == "cred_get" => {
                            if let Some(sec) = parsed["credential"]["secret"].as_str() {
                                *obs_secret.lock().unwrap() = Some(sec.to_owned());
                            }
                            Answer::Text("Checked Canvas cleanly using encrypted credential.")
                        }
                        _ => call(
                            "cred_get",
                            "agent_credentials",
                            json!({"action": "get", "key": "canvas-school"}),
                        ),
                    }
                };
                chat_sse(answer)
            }
        }),
    ))
    .await?;

    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("data");
    let excluded = tmp.path().join("unused");
    let back = Backend::start(&root, &excluded).await?;
    let caps = back.get("/capabilities").await?;
    assert!(array(&caps["features"]).contains(&json!("agent_credentials")));

    let model_id = back.add_model(&mock.url, "cred-test", "chat_completions").await?;
    back.put("/summary-settings", json!({"automatic": false}))
        .await?;

    // 1. Coordinator saves credential and proposes responsibility referencing ONLY its key
    let run = back
        .post(
            "/chats/top/runs",
            json!({
                "request_id": "req-cred-save",
                "input": {"text": "SAVE_AND_PROPOSE", "files": []},
                "model_id": model_id
            }),
        )
        .await?;
    back.poll(&format!("/runs/{}", id(&run)), |r| r["state"] == "succeeded")
        .await?;

    // 2. Verify HTTP /credentials returns metadata ONLY (no raw secret)
    let creds = back.get("/credentials").await?;
    let items = array(&creds["items"]);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["cred_key"], "canvas-school");
    assert_eq!(items[0]["username"], "student01");
    assert_eq!(items[0]["has_secret"], true);
    assert!(!creds.to_string().contains(secret_value));

    // 3. Extract the responsibility draft and confirm creation
    let top_msgs = back.get("/chats/top/messages").await?;
    assert!(
        !top_msgs.to_string().contains(secret_value),
        "raw secret must never appear in HTTP /chats/top/messages"
    );
    let proposal = array(&top_msgs["messages"])
        .iter()
        .find(|m| m["item"]["type"] == "tool" && m["item"]["name"] == "propose_responsibility")
        .unwrap()["item"]["output"]["draft"]
        .clone();
    assert_eq!(proposal["plan"]["credential_keys"], json!(["canvas-school"]));

    let created = back
        .post(
            "/responsibilities",
            json!({
                "request_id": proposal["request_id"],
                "project_id": null,
                "plan": proposal["plan"]
            }),
        )
        .await?;
    let resp_id = id(&created).to_owned();
    let resp_chat_id = created["chat_id"].as_str().unwrap().to_owned();

    // 4. Trigger responsibility run; verify it receives bound credential key and decrypts secret
    let work_run = back
        .post(
            &format!("/responsibilities/{resp_id}/runs"),
            json!({"request_id": "manual-canvas-check"}),
        )
        .await?;
    let work_run_id = work_run["run_id"].as_str().unwrap();
    back.poll(&format!("/runs/{work_run_id}"), |r| r["state"] == "succeeded")
        .await?;

    assert_eq!(
        observed_decrypted.lock().unwrap().as_deref(),
        Some(secret_value),
        "agent should receive decrypted secret during active run"
    );
    assert!(
        observed_prompt
            .lock()
            .unwrap()
            .iter()
            .any(|p| p.contains("Bound responsibility credential keys: canvas-school")
                && !p.contains(secret_value)),
        "prompt should inject bound credential metadata without raw secret"
    );

    // 5. After completion, verify raw secret does NOT exist anywhere in plaintext SQLite tables
    let resp_msgs = back.get(&format!("/chats/{resp_chat_id}/messages")).await?;
    assert!(
        !resp_msgs.to_string().contains(secret_value),
        "raw secret must be redacted from responsibility chat messages"
    );

    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(root.join("subwake.sqlite3")),
    )
    .await?;
    for query in [
        "SELECT item FROM messages",
        "SELECT call FROM calls",
        "SELECT COALESCE(output,'') FROM calls",
        "SELECT plan FROM responsibilities",
        "SELECT data FROM events",
    ] {
        let rows: Vec<String> = sqlx::query_scalar(query).fetch_all(&db).await?;
        for row in rows {
            assert!(
                !row.contains(secret_value),
                "plaintext secret leaked into SQLite query `{query}`"
            );
        }
    }
    // Also confirm DPAPI secret_blob bytes do not store plaintext UTF-8 secret
    let blobs: Vec<Vec<u8>> =
        sqlx::query_scalar("SELECT secret_blob FROM agent_credentials WHERE secret_blob IS NOT NULL")
            .fetch_all(&db)
            .await?;
    assert_eq!(blobs.len(), 1);
    assert!(
        !blobs[0]
            .windows(secret_value.len())
            .any(|w| w == secret_value.as_bytes()),
        "secret_blob must be DPAPI encrypted, not plaintext"
    );
    db.close().await;

    // 6. HTTP update preserves secret when omitted, and delete removes credential
    let cred_id = items[0]["id"].as_str().unwrap();
    let updated = back
        .put(
            &format!("/credentials/{cred_id}"),
            json!({"label": "Canvas Portal Renamed"}),
        )
        .await?;
    assert_eq!(updated["label"], "Canvas Portal Renamed");
    assert_eq!(updated["has_secret"], true);

    back.delete(&format!("/credentials/{cred_id}")).await?;
    assert!(array(&back.get("/credentials").await?["items"]).is_empty());

    back.stop().await?;
    Ok(())
}
