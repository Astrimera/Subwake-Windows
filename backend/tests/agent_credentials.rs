mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

#[tokio::test]
async fn credential_forms_do_not_replace_duplicates_or_stale_records() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let back = Backend::start(&tmp.path().join("data"), &tmp.path().join("unused")).await?;
    let first = back
        .post(
            "/credentials",
            json!({"key": "Demo", "label": "original", "create_only": true}),
        )
        .await?;
    let url = format!("/credentials/{}", first["id"].as_str().unwrap());
    let ts = first["updated_at"].as_i64().unwrap();
    let duplicate = back
        .post(
            "/credentials",
            json!({"key": " demo ", "label": "replacement", "create_only": true}),
        )
        .await
        .unwrap_err();
    assert!(duplicate.to_string().contains("already uses that key"));
    assert_eq!(back.get("/credentials").await?["items"][0], first);

    let current = back
        .put(&url, json!({"label": "new", "expected_updated_at": ts}))
        .await?;
    assert!(current["updated_at"].as_i64().unwrap() > ts);
    let stale = back
        .put(&url, json!({"label": "old", "expected_updated_at": ts}))
        .await
        .unwrap_err();
    assert!(stale.to_string().contains("credential changed"));
    assert!(
        back.delete(&format!("{url}?expected_updated_at={ts}"))
            .await
            .unwrap_err()
            .to_string()
            .contains("credential changed")
    );
    assert_eq!(back.get("/credentials").await?["items"][0], current);
    let latest = back
        .post("/credentials", json!({"key":"demo","label":"legacy"}))
        .await?;
    assert_eq!(latest["id"], first["id"]);
    assert!(latest["updated_at"].as_i64().unwrap() > current["updated_at"].as_i64().unwrap());
    back.delete(&format!("{url}?expected_updated_at={}", latest["updated_at"]))
        .await?;
    assert_eq!(back.get("/credentials").await?["items"], json!([]));
    back.stop().await?;
    Ok(())
}

#[cfg(windows)]
#[tokio::test]
async fn agent_credentials_encrypts_at_rest_binds_responsibilities_and_redacts_history()
-> Result<()> {
    let secret_value = "fixture-vault-marker";
    let observed_decrypted = Arc::new(Mutex::new(None::<String>));
    let observed_prompt = Arc::new(Mutex::new(Vec::<String>::new()));
    let disclosures = Arc::new(Mutex::new(Vec::<String>::new()));

    let obs_secret = observed_decrypted.clone();
    let obs_prompt = observed_prompt.clone();
    let provider_disclosures = disclosures.clone();
    let mock = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let obs_secret = obs_secret.clone();
            let obs_prompt = obs_prompt.clone();
            let provider_disclosures = provider_disclosures.clone();
            async move {
                if let Some(sys) = body["messages"][0]["content"].as_str() {
                    obs_prompt.lock().unwrap().push(sys.to_owned());
                }
                let is_human_turn_msg = |m: &&Value| {
                    m["role"] == "user"
                        && m["content"]
                            .as_str()
                            .is_some_and(|c| !c.starts_with("<reference_context_update"))
                };
                let latest_user = body["messages"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .rev()
                    .find(|m| is_human_turn_msg(&m))
                    .and_then(|m| m["content"].as_str())
                    .unwrap_or_default()
                    .to_owned();

                let messages = array(&body["messages"]);
                let current = messages
                    .iter()
                    .rposition(|m| is_human_turn_msg(&m))
                    .unwrap_or(0);
                let current_turn = json!({"messages":&messages[current..]});
                let last_tool = last_chat_tool(&current_turn);
                if body.to_string().contains(secret_value) {
                    provider_disclosures.lock().unwrap().push(
                        last_tool
                            .as_ref()
                            .map_or("(no tool)", |(id, _)| *id)
                            .to_owned(),
                    );
                }
                let answer = if latest_user == "HISTORY_ONLY" {
                    Answer::Text("Read prior context.")
                } else if latest_user.starts_with("SAVE_AND_PROPOSE") {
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
                            call("after_get", "agent_credentials", json!({"action": "list"}))
                        }
                        Some(("after_get", _)) => Answer::Text("Checked the fixture."),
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

    let model_id = back
        .add_model(&mock.url, "cred-test", "chat_completions")
        .await?;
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
    back.poll(&format!("/runs/{}", id(&run)), |r| {
        r["state"] == "succeeded"
    })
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
    assert_eq!(
        proposal["plan"]["credential_keys"],
        json!(["canvas-school"])
    );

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
    let approval = pending_disclosure(&back, work_run_id).await?;
    assert_eq!(approval["detail"]["kind"], "permission");
    let grant = &approval["detail"]["arguments"];
    assert_eq!(grant["credential_id"], items[0]["id"]);
    assert_eq!(grant["model"], "cred-test");
    assert_eq!(
        grant["provider_endpoint"],
        format!("{}/v1/chat/completions", mock.url)
    );
    assert!(!approval.to_string().contains(secret_value));
    assert!(disclosures.lock().unwrap().is_empty());
    back.post(
        &format!("/approvals/{}/resolve", id(&approval)),
        json!({"decision":"approve"}),
    )
    .await?;
    back.poll(&format!("/runs/{work_run_id}"), |r| {
        r["state"] == "succeeded"
    })
    .await?;

    assert_eq!(
        observed_decrypted.lock().unwrap().as_deref(),
        Some(secret_value),
        "agent should receive decrypted secret during active run"
    );
    assert!(
        observed_prompt.lock().unwrap().iter().any(|p| p
            .contains("Bound responsibility credential keys: canvas-school")
            && !p.contains(secret_value)),
        "prompt should inject bound credential metadata without raw secret"
    );
    let history_run = back
        .post(
            &format!("/chats/{resp_chat_id}/runs"),
            json!({"request_id":"history-only","input":{"text":"HISTORY_ONLY"},"model_id":model_id}),
        )
        .await?;
    back.poll(&format!("/runs/{}", id(&history_run)), |v| {
        v["state"] == "succeeded"
    })
    .await?;
    assert_eq!(*disclosures.lock().unwrap(), ["cred_get"]);

    // Changing the destination after an approval card was issued invalidates its grant.
    let reroute_run = back
        .post(
            &format!("/responsibilities/{resp_id}/runs"),
            json!({"request_id":"changed-provider"}),
        )
        .await?;
    let reroute_id = reroute_run["run_id"].as_str().unwrap();
    let stale = pending_disclosure(&back, reroute_id).await?;
    let rerouted = Arc::new(Mutex::new(Vec::<bool>::new()));
    let sink = rerouted.clone();
    let other = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let sink = sink.clone();
            async move {
                sink.lock()
                    .unwrap()
                    .push(body.to_string().contains("fixture-vault-marker"));
                chat_sse(Answer::Text("Handled without sharing credentials."))
            }
        }),
    ))
    .await?;
    back.put(
        &format!("/models/{model_id}"),
        json!({"spec":{"name":"cred-test","model":"cred-test",
        "url":format!("{}/v1",other.url),"wire":"chat_completions","efforts":["low","high"],
        "input_price":0.0,"output_price":0.0}}),
    )
    .await?;
    back.post(
        &format!("/approvals/{}/resolve", id(&stale)),
        json!({"decision":"approve"}),
    )
    .await?;
    back.poll(&format!("/runs/{reroute_id}"), |r| {
        r["state"] == "succeeded"
    })
    .await?;
    assert!(!rerouted.lock().unwrap().is_empty());
    assert!(!rerouted.lock().unwrap().contains(&true));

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
        "SELECT detail FROM approvals",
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
    let blobs: Vec<Vec<u8>> = sqlx::query_scalar(
        "SELECT secret_blob FROM agent_credentials WHERE secret_blob IS NOT NULL",
    )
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

async fn pending_disclosure(back: &Backend, run_id: &str) -> Result<Value> {
    let matches = |a: &&Value| a["run_id"] == run_id && a["detail"]["tool"] == "agent_credentials";
    let list = back
        .poll("/approvals?pending_only=true", |v| {
            array(&v["approvals"]).iter().find(matches).is_some()
        })
        .await?;
    Ok(array(&list["approvals"])
        .iter()
        .find(matches)
        .unwrap()
        .clone())
}

#[tokio::test]
async fn project_plans_bind_only_eligible_credential_ids() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let back = Backend::start(&tmp.path().join("data"), &tmp.path().join("unused")).await?;
    let mut pairs = Vec::new();
    for name in ["project-a", "project-b"] {
        let dir = tmp.path().join(name);
        std::fs::create_dir(&dir)?;
        let project = back
            .post("/projects", json!({"title":name,"root":dir}))
            .await?;
        let cred = back
            .post(
                "/credentials",
                json!({"key":"same-key","label":name,"project_id":id(&project)}),
            )
            .await?;
        pairs.push((id(&project).to_owned(), id(&cred).to_owned()));
    }
    let create = |request: &str, ids: Value| {
        json!({"request_id":request,"project_id":pairs[0].0,
        "plan":{"title":"Check fixture","objective":"Review sample","deliverable":"Report","trigger":{"kind":"manual"},
                "credential_keys":["same-key"],"credential_ids":ids}})
    };
    let bound = back
        .post("/responsibilities", create("scope-valid", json!([])))
        .await?;
    assert_eq!(bound["plan"]["credential_ids"], json!([pairs[0].1]));
    let denied = back
        .post(
            "/responsibilities",
            create("scope-wrong", json!([pairs[1].1])),
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(denied.contains("scope"), "{denied}");
    back.post("/credentials", json!({"key":"same-key","label":"global"}))
        .await?;
    let ambiguous = back
        .post("/responsibilities", create("scope-ambiguous", json!([])))
        .await
        .unwrap_err()
        .to_string();
    assert!(ambiguous.contains("unique"), "{ambiguous}");
    let chosen = back
        .post(
            "/responsibilities",
            create("scope-exact", json!([pairs[0].1])),
        )
        .await?;
    assert_eq!(chosen["plan"]["credential_ids"], json!([pairs[0].1]));
    back.stop().await
}

#[cfg(windows)]
#[tokio::test]
async fn rejects_redacted_placeholder_and_clarifies_save_masking() -> Result<()> {
    let real_secret = "real-canvas-secret-99";
    let save_output = Arc::new(Mutex::new(None::<Value>));
    let rejected_output = Arc::new(Mutex::new(None::<Value>));
    let observed_secret = Arc::new(Mutex::new(None::<String>));

    let save_sink = save_output.clone();
    let reject_sink = rejected_output.clone();
    let secret_sink = observed_secret.clone();
    let mock = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let save_sink = save_sink.clone();
            let reject_sink = reject_sink.clone();
            let secret_sink = secret_sink.clone();
            async move {
                let is_human_turn_msg = |m: &&Value| {
                    m["role"] == "user"
                        && m["content"]
                            .as_str()
                            .is_some_and(|c| !c.starts_with("<reference_context_update"))
                };
                let messages = array(&body["messages"]);
                let current = messages
                    .iter()
                    .rposition(|m| is_human_turn_msg(&m))
                    .unwrap_or(0);
                let current_turn = json!({"messages": &messages[current..]});
                let last_tool = last_chat_tool(&current_turn);
                let answer = match last_tool {
                    None => call(
                        "save_real",
                        "agent_credentials",
                        json!({
                            "action": "save",
                            "key": "canvas-guard",
                            "label": "Canvas Guard",
                            "kind": "login",
                            "username": "student",
                            "secret": real_secret
                        }),
                    ),
                    Some(("save_real", parsed)) => {
                        *save_sink.lock().unwrap() = Some(parsed);
                        call(
                            "save_redacted",
                            "agent_credentials",
                            json!({
                                "action": "save",
                                "key": "canvas-guard",
                                "label": "Canvas Guard",
                                "kind": "login",
                                "username": "student",
                                "secret": "[REDACTED]"
                            }),
                        )
                    }
                    Some(("save_redacted", parsed)) => {
                        *reject_sink.lock().unwrap() = Some(parsed);
                        call(
                            "get_after",
                            "agent_credentials",
                            json!({"action": "get", "key": "canvas-guard"}),
                        )
                    }
                    Some(("get_after", parsed)) => {
                        if let Some(sec) = parsed["credential"]["secret"].as_str() {
                            *secret_sink.lock().unwrap() = Some(sec.to_owned());
                        }
                        Answer::Text("Verified guard.")
                    }
                    _ => Answer::Text("Done."),
                };
                chat_sse(answer)
            }
        }),
    ))
    .await?;

    let tmp = tempfile::tempdir()?;
    let back = Backend::start(&tmp.path().join("data"), &tmp.path().join("unused")).await?;
    let model_id = back
        .add_model(&mock.url, "guard-test", "chat_completions")
        .await?;
    back.put("/summary-settings", json!({"automatic": false}))
        .await?;
    back.patch("/permissions", json!({"full_access": true}))
        .await?;

    let run = back
        .post(
            "/chats/top/runs",
            json!({
                "request_id": "req-redacted-guard",
                "input": {"text": "Save and verify", "files": []},
                "model_id": model_id
            }),
        )
        .await?;
    back.poll(&format!("/runs/{}", id(&run)), |r| {
        r["state"] == "succeeded"
    })
    .await?;

    let saved = save_output
        .lock()
        .unwrap()
        .clone()
        .expect("save_real output");
    assert_eq!(saved["secret_status"], "encrypted_and_stored");
    assert!(
        saved["note"]
            .as_str()
            .unwrap_or_default()
            .contains("[REDACTED]"),
        "save note must explain [REDACTED] history masking: {saved}"
    );

    let rejected = rejected_output
        .lock()
        .unwrap()
        .clone()
        .expect("save_redacted output");
    assert_eq!(rejected["ok"], false);
    assert!(
        rejected["error"]
            .as_str()
            .unwrap_or_default()
            .contains("[REDACTED]"),
        "saving literal [REDACTED] must be rejected with clear error: {rejected}"
    );

    // Original encrypted secret must remain intact after the rejected [REDACTED] save.
    assert_eq!(
        observed_secret.lock().unwrap().as_deref(),
        Some(real_secret)
    );

    // HTTP POST /credentials and PUT /credentials/{id} must also reject literal [REDACTED].
    let http_create_err = back
        .post(
            "/credentials",
            json!({"key": "http-redacted", "secret": "[REDACTED]"}),
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(http_create_err.contains("[REDACTED]"), "{http_create_err}");

    let creds = back.get("/credentials").await?;
    let cred_id = creds["items"][0]["id"].as_str().unwrap();
    let http_update_err = back
        .put(
            &format!("/credentials/{cred_id}"),
            json!({"secret": " [redacted] "}),
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(http_update_err.contains("[REDACTED]"), "{http_update_err}");

    back.stop().await?;
    Ok(())
}
