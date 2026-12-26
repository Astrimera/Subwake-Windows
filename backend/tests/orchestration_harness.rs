mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

#[tokio::test]
async fn top_effort_validation_uses_the_bound_lead_and_rejects_stale_policy_writes() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    let spec = |name: &str, effort: &str| {
        json!({"spec":{"name":name,"model":name,"url":"http://127.0.0.1:1/v1",
            "wire":"chat_completions","efforts":[effort]}})
    };
    backend.post("/models", spec("first", "low")).await?;
    let lead = backend.post("/models", spec("lead", "high")).await?;
    let route = "/orchestration-settings";
    let revision = backend.get(route).await?["revision"].clone();
    let saved = backend
        .put(
            route,
            json!({
                "expected_revision":revision, "roles":{"lead":{"model_id":id(&lead)}}
            }),
        )
        .await?;
    assert!(
        backend
            .put(route, json!({"expected_revision":revision,"enabled":false}))
            .await
            .is_err()
    );
    assert_eq!(backend.get(route).await?, saved);
    let chat = backend
        .patch("/chats/top", json!({"settings":{"effort":"high"}}))
        .await?;
    assert!(chat["settings"]["model_id"].is_null());
    assert_eq!(chat["settings"]["effort"], "high");
    assert!(
        backend
            .patch("/chats/top", json!({"settings":{"effort":"low"}}))
            .await
            .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn reviewer_depth_respects_the_role_escalation_and_explicit_overrides() -> Result<()> {
    let server = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|| async { chat_sse(Answer::Text("Review completed.")) }),
    ))
    .await?;
    let tmp = tempfile::tempdir()?;
    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    let model = backend
        .post(
            "/models",
            json!({"spec":{"name":"Reviewer","model":"reviewer",
                "url":format!("{}/v1", server.url),"wire":"chat_completions",
                "efforts":["low","medium","high","xhigh"]}}),
        )
        .await?;
    let route = "/orchestration-settings";
    let revision = backend.get(route).await?["revision"].clone();
    backend
        .put(
            route,
            json!({"expected_revision":revision,
                "roles":{"reviewer":{"model_id":id(&model),"effort":"medium"}},
                "review_gate":{"default_effort":"high","high_risk_effort":"xhigh"}}),
        )
        .await?;
    for (key, path, explicit, expected) in [
        ("regular", "src/view.rs", None, "medium"),
        ("sensitive", "src/auth.rs", None, "xhigh"),
        ("pinned", "src/auth.rs", Some("low"), "low"),
    ] {
        let task = backend
            .post(
                "/chats/top/tasks",
                json!({"request_id":key,"task_kind":"code_review","title":key,
                    "brief":"Review changes.","high_risk_paths":[path],"effort":explicit}),
            )
            .await?;
        let run_id = task["active_run_id"].as_str().unwrap();
        let run = backend.get(&format!("/runs/{run_id}")).await?;
        assert_eq!(run["model_id"], id(&model), "{key}");
        assert_eq!(run["effort"], expected, "{key}");
    }
    backend.stop().await?;
    Ok(())
}

fn next_unseen_tool<'a>(body: &'a Value, seen_count: &mut usize) -> Option<(&'a str, Value)> {
    let tools: Vec<&Value> = array(&body["messages"])
        .iter()
        .filter(|m| m["role"] == "tool")
        .collect();
    if tools.len() > *seen_count {
        let item = tools[*seen_count];
        *seen_count += 1;
        let id = item["tool_call_id"].as_str().unwrap();
        let val = serde_json::from_str(item["content"].as_str().unwrap()).unwrap();
        return Some((id, val));
    }
    None
}

#[tokio::test]
async fn orchestration_roles_readonly_guards_and_review_round_cap() -> Result<()> {
    #[derive(Default)]
    struct State {
        seen_calls: Vec<(String, Option<String>, String)>,
        manager_tools_seen: usize,
        advisor_write_denied: bool,
        advisor_shell_denied: bool,
        advisor_read_ok: bool,
        reviewer_write_denied: bool,
        review_task_id: Option<String>,
        round2_sent: bool,
        round3_sent: bool,
        round3_blocked_msg: Option<String>,
        round3_override_ok: bool,
        advisor_task_id: Option<String>,
    }
    let state = Arc::new(Mutex::new(State::default()));
    let state_for_server = state.clone();

    let model_server = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let state = state_for_server.clone();
            async move {
                let slug = body["model"].as_str().unwrap_or("").to_owned();
                let effort = body
                    .get("reasoning_effort")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let sys = body["messages"][0]["content"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned();
                {
                    let mut st = state.lock().unwrap();
                    st.seen_calls.push((slug.clone(), effort.clone(), sys.clone()));
                }

                // 1) Read-only Advisor worker (auto-routed to advisor-gemini)
                if sys.contains("<task_mode kind=\"advisor_plan\"") {
                    if let Some((call_id, out)) = last_chat_tool(&body) {
                        if call_id == "adv-try-write" {
                            if out["ok"] == false
                                && out["error"]
                                    .as_str()
                                    .is_some_and(|e| e.contains("denied"))
                            {
                                state.lock().unwrap().advisor_write_denied = true;
                            }
                            return chat_sse(call(
                                "adv-try-shell",
                                "run_command",
                                json!({"command": "echo should-be-denied"}),
                            ));
                        }
                        if call_id == "adv-try-shell" {
                            if out["ok"] == false
                                && out["error"]
                                    .as_str()
                                    .is_some_and(|e| e.contains("denied"))
                            {
                                state.lock().unwrap().advisor_shell_denied = true;
                            }
                            return chat_sse(call(
                                "adv-read-file",
                                "read_file",
                                json!({"path": "README.md"}),
                            ));
                        }
                        if call_id == "adv-read-file" {
                            if out["ok"] == true {
                                state.lock().unwrap().advisor_read_ok = true;
                            }
                            return chat_sse(Answer::Text(
                                "Independent read-only plan complete. [推测/SPECULATION] Billing needs idempotency keys.",
                            ));
                        }
                    }
                    return chat_sse(call(
                        "adv-try-write",
                        "write_file",
                        json!({"path": "hacked.txt", "text": "must not be written"}),
                    ));
                }

                // 2) Independent Code Reviewer worker (auto-routed to reviewer-gpt with xhigh on billing)
                if sys.contains("<task_mode kind=\"code_review\"") {
                    let last_is_tool = array(&body["messages"])
                        .last()
                        .is_some_and(|m| m["role"] == "tool");
                    if last_is_tool && let Some((call_id, out)) = last_chat_tool(&body) {
                        if call_id == "rev-try-write" {
                            if out["ok"] == false
                                && out["error"]
                                    .as_str()
                                    .is_some_and(|e| e.contains("denied"))
                            {
                                state.lock().unwrap().reviewer_write_denied = true;
                            }
                            return chat_sse(Answer::Text(
                                "[BLOCKING] Missing idempotency check in src/billing/charge.rs.",
                            ));
                        }
                    }
                    if sys.contains("round=\"1/2\"") {
                        return chat_sse(call(
                            "rev-try-write",
                            "write_file",
                            json!({"path": "reviewer_edit.txt", "text": "must be denied"}),
                        ));
                    }
                    if sys.contains("round=\"2/2\"") {
                        return chat_sse(Answer::Text(
                            "[BLOCKING] Refund path still lacks atomic guard.",
                        ));
                    }
                    return chat_sse(Answer::Text("PASS: zero blocking issues remaining."));
                }

                // 3) Project Manager (Lead) orchestrating advisor + 2-round capped code review + round-3 override
                let mut st = state.lock().unwrap();
                let mut saw_spawn_review = false;
                let mut saw_followup_round2 = false;
                while let Some((call_id, out)) = next_unseen_tool(&body, &mut st.manager_tools_seen) {
                    if call_id == "spawn-advisor" {
                        st.advisor_task_id = Some(
                            out["task"]["id"]
                                .as_str()
                                .unwrap_or_else(|| panic!("spawn-advisor failed: {out}"))
                                .to_owned(),
                        );
                        return chat_sse(call(
                            "spawn-review",
                            "spawn_agent",
                            json!({
                                "title": "Billing security review",
                                "brief": "Audit src/billing/charge.rs for calculation or double-charge flaws.",
                                "task_kind": "code_review",
                                "high_risk_paths": ["src/billing/charge.rs"]
                            }),
                        ));
                    }
                    if call_id == "spawn-review" {
                        st.review_task_id = Some(
                            out["task"]["id"]
                                .as_str()
                                .unwrap_or_else(|| panic!("spawn-review failed: {out}"))
                                .to_owned(),
                        );
                        saw_spawn_review = true;
                    }
                    if call_id == "followup-round2" {
                        assert_eq!(out["ok"], true, "round 2 follow_up_task should succeed: {out}");
                        saw_followup_round2 = true;
                    }
                    if call_id == "followup-round3-blocked" {
                        assert_eq!(
                            out["ok"], false,
                            "round 3 without override MUST be blocked by 2-round cap: {out}"
                        );
                        st.round3_blocked_msg = out["error"].as_str().map(str::to_owned);
                        let rid = st.review_task_id.clone().unwrap();
                        // The model can request an override, but only the user can authorize the next round.
                        return chat_sse(call(
                            "followup-round3-override",
                            "follow_up_task",
                            json!({
                                "task_id": rid,
                                "text": "User approved round 3 deep audit.",
                                "allow_extra_review_round": true
                            }),
                        ));
                    }
                    if call_id == "followup-round3-override" {
                        assert_eq!(
                            out["ok"], true,
                            "round 3 with allow_extra_review_round=true should succeed: {out}"
                        );
                        st.round3_override_ok = true;
                        return chat_sse(Answer::Text("Authorized round 3 review started."));
                    }
                }

                if st.advisor_task_id.is_none() {
                    return chat_sse(call(
                        "spawn-advisor",
                        "spawn_agent",
                        json!({
                            "title": "Independent billing architecture plan",
                            "brief": "Raw user request: design billing idempotency without seeing lead draft.",
                            "task_kind": "advisor_plan"
                        }),
                    ));
                }

                let combined: String = array(&body["messages"])
                    .iter()
                    .filter_map(|m| m["content"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");

                if !st.round2_sent && combined.contains("Missing idempotency check") {
                    st.round2_sent = true;
                    let rid = st.review_task_id.clone().unwrap();
                    return chat_sse(call(
                        "followup-round2",
                        "follow_up_task",
                        json!({
                            "task_id": rid,
                            "text": "Added idempotency key; please run round 2 review."
                        }),
                    ));
                }
                if st.round2_sent
                    && !st.round3_sent
                    && combined.contains("Refund path still lacks atomic guard")
                {
                    st.round3_sent = true;
                    let rid = st.review_task_id.clone().unwrap();
                    return chat_sse(call(
                        "followup-round3-blocked",
                        "follow_up_task",
                        json!({
                            "task_id": rid,
                            "text": "Fixed refund path; attempt round 3 automatically."
                        }),
                    ));
                }

                if saw_spawn_review {
                    return chat_sse(Answer::Text(
                        "Dispatched independent read-only advisor and high-risk code review.",
                    ));
                }
                if saw_followup_round2 {
                    return chat_sse(Answer::Text("Sent round 2 review follow-up."));
                }

                chat_sse(Answer::Text("All specialist orchestration passes complete."))
            }
        }),
    ))
    .await?;

    let tmp = tempfile::tempdir()?;
    let workspace = tmp.path().join("project");
    let data = tmp.path().join("data");
    let excluded = tmp.path().join("legacy");
    for d in [&workspace, &excluded] {
        tokio::fs::create_dir_all(d).await?;
    }
    tokio::fs::write(workspace.join("README.md"), "# Billing Service\n").await?;

    let backend = Backend::start(&data, &excluded).await?;

    // 1. Capabilities advertise multi_model_orchestration
    let caps = backend.get("/capabilities").await?;
    assert!(
        array(&caps["features"])
            .iter()
            .any(|f| f == "multi_model_orchestration")
    );

    // 2. Register 3 specialist models + 1 disposable model
    let add_m = |name: &str, slug: &str, efforts: Vec<&str>| {
        json!({
            "spec": {
                "name": name,
                "model": slug,
                "url": format!("{}/v1", model_server.url),
                "wire": "chat_completions",
                "efforts": efforts,
                "input_price": 1.0,
                "output_price": 2.0
            }
        })
    };
    let lead_id = id(&backend.post("/models", add_m("Claude Lead", "lead-claude", vec!["medium", "high"])).await?).to_owned();
    let advisor_id = id(&backend.post("/models", add_m("Gemini Advisor", "advisor-gemini", vec!["low", "high"])).await?).to_owned();
    let reviewer_id = id(&backend.post("/models", add_m("GPT Reviewer", "reviewer-gpt", vec!["high", "xhigh"])).await?).to_owned();
    let temp_browser_id = id(&backend.post("/models", add_m("Temp Browser", "temp-browser", vec!["high"])).await?).to_owned();

    // 3. Configure orchestration settings (and test validation rejects max_rounds=0)
    let bad_resp = backend
        .client
        .put(format!("{}/orchestration-settings", backend.url))
        .bearer_auth(&backend.token)
        .json(&json!({ "review_gate": { "max_rounds": 0 } }))
        .send()
        .await?;
    assert_eq!(bad_resp.status(), 400);

    let saved = backend
        .put(
            "/orchestration-settings",
            json!({
                "enabled": true,
                "roles": {
                    "lead": { "model_id": lead_id, "effort": "high" },
                    "advisor": { "model_id": advisor_id, "effort": "high" },
                    "reviewer": { "model_id": reviewer_id },
                    "browser_research": { "model_id": temp_browser_id }
                },
                "review_gate": {
                    "enabled": true,
                    "max_rounds": 2,
                    "default_effort": "high",
                    "high_risk_effort": "xhigh",
                    "high_risk_patterns": ["billing", "auth"],
                    "blocking_categories": ["算错钱或核心计算逻辑错误", "丢数据或数据损坏"]
                },
                "global_rules": "GLOBAL_ORCH_RULE_CHECK",
                "role_rules": {
                    "advisor": "ADVISOR_CUSTOM_RULE_CHECK"
                }
            }),
        )
        .await?;
    assert_eq!(saved["revision"], 1);
    assert_eq!(saved["roles"]["advisor"]["model_id"], advisor_id);
    assert_eq!(saved["roles"]["reviewer"]["model_id"], reviewer_id);

    // Deleting a bound model automatically clears its orchestration slot
    backend.delete(&format!("/models/{temp_browser_id}")).await?;
    let after_del = backend.get("/orchestration-settings").await?;
    assert!(after_del["roles"]["browser_research"].get("model_id").is_none());

    // Snapshot includes orchestration_settings
    let snap = backend.get("/state").await?;
    assert_eq!(snap["orchestration_settings"]["roles"]["reviewer"]["model_id"], reviewer_id);

    // 4. Enable global write+shell=allow so we prove read_only permission_ceiling REALLY overrides global allow!
    backend
        .patch("/permissions", json!({"write": "allow", "shell": "allow"}))
        .await?;

    let manager_chat = backend
        .project_chat(&workspace, json!({"model_id": lead_id, "effort": "high"}))
        .await?;

    // Guardrail: read-only advisor_plan cannot require shell checks
    let bad_advisor_task = backend
        .client
        .post(format!("{}/chats/{manager_chat}/tasks", backend.url))
        .bearer_auth(&backend.token)
        .json(&json!({
            "request_id": "bad-adv-checks",
            "title": "Invalid advisor",
            "brief": "Advisor with shell check",
            "task_kind": "advisor_plan",
            "checks": ["echo hi"]
        }))
        .send()
        .await?;
    assert_eq!(bad_advisor_task.status(), 400);

    // 5. Run full multi-model scenario on manager_chat
    let run = backend
        .post(
            &format!("/chats/{manager_chat}/runs"),
            json!({
                "request_id": "req-orch-1",
                "input": {"text": "Design and review billing idempotency", "files": []}
            }),
        )
        .await?;
    let run_id = id(&run).to_owned();
    let approvals = backend.poll("/approvals?pending_only=true", |v| {
        array(&v["approvals"]).iter().any(|a| a["detail"]["review_override"]["round"] == 3)
    }).await?;
    let card = array(&approvals["approvals"]).iter()
        .find(|a| a["detail"]["review_override"]["round"] == 3).unwrap();
    let review_id = card["detail"]["review_override"]["task_id"].as_str().unwrap();
    let before = backend.get(&format!("/tasks/{review_id}")).await?;
    assert_eq!(array(&before["runs"]).len(), 2);
    assert!(!state.lock().unwrap().round3_override_ok);
    backend.post(&format!("/approvals/{}/resolve", id(card)), json!({"decision":"approve"})).await?;
    let final_run = backend
        .poll(&format!("/runs/{run_id}"), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(final_run["state"], "succeeded");

    // 6. Verify all mechanical guarantees!
    let st = state.lock().unwrap();
    assert!(st.advisor_write_denied, "advisor_plan must hard-deny write_file even when global permissions allow write");
    assert!(st.advisor_shell_denied, "advisor_plan must hard-deny run_command even when global permissions allow shell");
    assert!(st.advisor_read_ok, "advisor_plan must still be able to read workspace files");
    assert!(st.reviewer_write_denied, "code_review must hard-deny write_file");
    assert!(!workspace.join("hacked.txt").exists());
    assert!(!workspace.join("reviewer_edit.txt").exists());

    let blocked_msg = st
        .round3_blocked_msg
        .as_deref()
        .expect("round 3 follow_up_task must be rejected by 2-round review cap");
    assert!(blocked_msg.contains("cap of 2 rounds"));
    assert!(blocked_msg.contains("approval"));
    assert!(st.round3_override_ok, "round 3 with allow_extra_review_round=true must succeed");

    // Verify specialist model auto-routing, xhigh high-risk escalation, and prompt injection
    assert!(
        st.seen_calls.iter().any(|(slug, eff, sys)| {
            slug == "advisor-gemini"
                && eff.as_deref() == Some("high")
                && sys.contains("<harness_orchestration_policy>")
                && sys.contains("GLOBAL_ORCH_RULE_CHECK")
                && sys.contains("ADVISOR_CUSTOM_RULE_CHECK")
                && sys.contains("kind=\"advisor_plan\" read_only=\"true\"")
        }),
        "advisor_plan should auto-route to advisor-gemini with custom advisor rules"
    );
    assert!(
        st.seen_calls.iter().any(|(slug, eff, sys)| {
            slug == "reviewer-gpt"
                && eff.as_deref() == Some("xhigh")
                && sys.contains("kind=\"code_review\" read_only=\"true\" round=\"1/2\" risk=\"high_risk (billing)\"")
        }),
        "code_review touching billing should auto-route to reviewer-gpt and escalate effort to xhigh"
    );
    assert!(
        st.seen_calls.iter().any(|(slug, _, sys)| {
            slug == "reviewer-gpt" && sys.contains("round=\"2/2\"")
        }),
        "round 2 code_review must show round 2/2"
    );
    assert!(
        st.seen_calls.iter().any(|(slug, _, sys)| {
            slug == "reviewer-gpt" && sys.contains("round=\"3/2\"")
        }),
        "round 3 override must show round 3/2"
    );

    drop(st);
    backend.stop().await?;
    Ok(())
}
