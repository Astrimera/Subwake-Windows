mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

#[tokio::test]
async fn prompt_driven_intensity_controls_system_prompts_overrides_and_delegation() -> Result<()> {
    let seen_prompts = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
    let cheap_id_slot = Arc::new(Mutex::new(String::new()));
    let prompts_for_server = seen_prompts.clone();
    let cheap_for_server = cheap_id_slot.clone();

    let model_server = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let seen_prompts = prompts_for_server.clone();
            let cheap_id_slot = cheap_for_server.clone();
            async move {
                let model_slug = body["model"].as_str().unwrap_or("").to_owned();
                let sys = body["messages"][0]["content"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned();
                seen_prompts.lock().unwrap().push((model_slug.clone(), sys.clone()));

                // Top coordinator dispatches two subtasks:
                // 1) inherits coordinator's flagship + obsessive
                // 2) explicitly overrides to ultra_low + rapid on the cheap model
                if sys.contains("Global Coordinator") {
                    if let Some((call_id, tool_out)) = last_chat_tool(&body) {
                        if call_id == "call-list-models" {
                            // Verify enriched list_models includes output_price & preference_rank
                            let models = tool_out["models"].as_array().unwrap();
                            assert!(models.iter().any(|m| m["output_price"] == 0.6));
                            assert!(models.iter().any(|m| m["output_price"] == 75.0));
                            return chat_sse(call(
                                "call-spawn-inherit",
                                "spawn_agent",
                                json!({
                                    "title": "Deep craft worker",
                                    "brief": "Inherit coordinator intensity"
                                }),
                            ));
                        }
                        if call_id == "call-spawn-inherit" {
                            let cheap_id = cheap_id_slot.lock().unwrap().clone();
                            return chat_sse(call(
                                "call-spawn-override",
                                "spawn_agent",
                                json!({
                                    "title": "Fast budget worker",
                                    "brief": "Override to ultra_low and rapid",
                                    "model_id": cheap_id,
                                    "effort": "low",
                                    "model_intensity": "ultra_low",
                                    "task_precision": "rapid"
                                }),
                            ));
                        }
                        return chat_sse(Answer::Text("Dispatched both workers."));
                    }
                    let last_user = array(&body["messages"])
                        .iter()
                        .rev()
                        .find(|m| m["role"] == "user")
                        .and_then(|m| m["content"].as_str())
                        .unwrap_or("");
                    if last_user.contains("DELEGATE_BOTH") {
                        return chat_sse(call("call-list-models", "list_models", json!({})));
                    }
                    return chat_sse(Answer::Text("Coordinator ack."));
                }

                chat_sse(Answer::Text("Done."))
            }
        }),
    ))
    .await?;

    let tmp = tempfile::tempdir()?;
    let data_dir = tmp.path().join("data");
    let excluded = tmp.path().join("legacy");
    tokio::fs::create_dir_all(&excluded).await?;
    let backend = Backend::start(&data_dir, &excluded).await?;

    // 1. Capabilities advertise prompt_driven_intensity
    let caps = backend.get("/capabilities").await?;
    assert!(
        array(&caps["features"])
            .iter()
            .any(|f| f == "prompt_driven_intensity")
    );

    // 2. GET /intensity-settings returns 7 tiers per axis + defaults
    let initial = backend.get("/intensity-settings").await?;
    assert_eq!(initial["settings"]["default_model_intensity"], "balanced");
    assert_eq!(initial["settings"]["default_task_precision"], "standard");
    assert_eq!(array(&initial["catalog"]["model_intensities"]).len(), 7);
    assert_eq!(array(&initial["catalog"]["task_precisions"]).len(), 7);

    // 3. Register cheap, mid, and expensive models (out of price order)
    let expensive = backend
        .post(
            "/models",
            json!({
                "spec": {
                    "name": "Flagship Opus",
                    "model": "flagship-opus",
                    "url": format!("{}/v1", model_server.url),
                    "wire": "chat_completions",
                    "efforts": ["high", "xhigh"],
                    "input_price": 15.0,
                    "output_price": 75.0
                }
            }),
        )
        .await?;
    let cheap = backend
        .post(
            "/models",
            json!({
                "spec": {
                    "name": "Budget Mini",
                    "model": "budget-mini",
                    "url": format!("{}/v1", model_server.url),
                    "wire": "chat_completions",
                    "efforts": ["low", "medium"],
                    "input_price": 0.15,
                    "output_price": 0.6
                }
            }),
        )
        .await?;
    let expensive_id = id(&expensive).to_owned();
    let cheap_id = id(&cheap).to_owned();
    *cheap_id_slot.lock().unwrap() = cheap_id.clone();

    backend
        .put(
            "/model-preferences",
            json!({"preferences": [expensive_id, cheap_id, null, null, null]}),
        )
        .await?;

    // 4. Update global defaults & add a custom prompt override for obsessive precision
    let updated = backend
        .put(
            "/intensity-settings",
            json!({
                "default_model_intensity": "strong",
                "default_task_precision": "meticulous",
                "precision_prompt_overrides": {
                    "obsessive": "CUSTOM_OBSESSIVE_DIRECTIVE_V1: Always run extra polish loops."
                }
            }),
        )
        .await?;
    assert_eq!(updated["settings"]["default_model_intensity"], "strong");
    assert_eq!(updated["settings"]["default_task_precision"], "meticulous");
    assert_eq!(updated["settings"]["revision"], 1);
    assert_eq!(
        updated["settings"]["precision_prompt_overrides"]["obsessive"],
        "CUSTOM_OBSESSIVE_DIRECTIVE_V1: Always run extra polish loops."
    );

    // Snapshot reflects updated global defaults
    let snap = backend.get("/state").await?;
    assert_eq!(snap["intensity_settings"]["default_model_intensity"], "strong");
    assert_eq!(snap["intensity_settings"]["default_task_precision"], "meticulous");

    // 5. Reject invalid intensity values on chat settings
    let invalid_resp = backend
        .client
        .post(format!("{}/chats", backend.url))
        .bearer_auth(&backend.token)
        .json(&json!({
            "mode": "quick",
            "settings": { "model_intensity": "nonexistent_tier" }
        }))
        .send()
        .await?;
    assert_eq!(invalid_resp.status(), 400);

    // 6. Quick chat with no explicit intensity inherits global defaults (strong + meticulous)
    let quick_default = backend
        .post(
            "/chats",
            json!({
                "mode": "quick",
                "title": "Inherited Quick Chat",
                "settings": { "model_id": cheap_id }
            }),
        )
        .await?;
    let quick_id = id(&quick_default).to_owned();
    let run1 = backend
        .post(
            &format!("/chats/{quick_id}/runs"),
            json!({"request_id": "req-quick-1", "input": {"text": "Hello", "files": []}}),
        )
        .await?;
    backend
        .poll(&format!("/runs/{}", id(&run1)), |r| r["state"] == "succeeded")
        .await?;

    {
        let prompts = seen_prompts.lock().unwrap();
        let (_, sys) = prompts.last().unwrap();
        assert!(sys.contains("<task_intensity_policy>"));
        assert!(sys.contains("<model_intensity tier=\"strong\" level=\"5/7\">"));
        assert!(sys.contains("<task_precision tier=\"meticulous\" level=\"5/7\">"));
        assert!(
            sys.contains("<reply_first_turn>"),
            "quick chat should receive reply-first cue right after a new user message"
        );
        // Model catalog hint orders cheap model before expensive model
        let cheap_pos = sys.find("model=budget-mini").expect("cheap model in catalog");
        let exp_pos = sys.find("model=flagship-opus").expect("expensive model in catalog");
        assert!(cheap_pos < exp_pos);
    }

    // 7. Set top coordinator to flagship + obsessive and delegate two workers
    backend
        .patch(
            "/chats/top",
            json!({
                "settings": {
                    "model_id": expensive_id,
                    "effort": "high",
                    "model_intensity": "flagship",
                    "task_precision": "obsessive"
                }
            }),
        )
        .await?;
    let top_run = backend
        .post(
            "/chats/top/runs",
            json!({"request_id": "req-top-delegate", "input": {"text": "DELEGATE_BOTH", "files": []}}),
        )
        .await?;
    let top_run_id = id(&top_run).to_owned();
    backend
        .poll(&format!("/runs/{top_run_id}"), |r| {
            r["state"] == "succeeded" || r["awaiting_reports"] == true
        })
        .await?;

    // Wait for both spawned tasks to finish their runs
    backend
        .poll("/tasks", |t| {
            let tasks = array(&t["tasks"]);
            tasks.len() >= 2
                && tasks
                    .iter()
                    .all(|tk| tk["run_state"] == "succeeded")
        })
        .await?;

    let prompts = seen_prompts.lock().unwrap().clone();
    // The reply-first cue is static: it applies when the latest input is a new
    // user message, and stays in place on tool follow-up steps so the
    // instruction prefix remains cache-stable.
    let coord_prompts: Vec<&String> = prompts
        .iter()
        .filter(|(_, sys)| sys.contains("Global Coordinator"))
        .map(|(_, sys)| sys)
        .collect();
    assert!(coord_prompts.len() >= 2);
    assert!(
        coord_prompts[0].contains("<reply_first_turn>"),
        "coordinator step 1 must receive reply-first cue"
    );
    assert!(
        coord_prompts[1].contains("<reply_first_turn>")
            && coord_prompts[1].contains("When continuing from tool results, do not repeat"),
        "coordinator tool follow-up step keeps the same conditional cue"
    );

    // Inherited worker got flagship + obsessive + CUSTOM_OBSESSIVE_DIRECTIVE_V1, and no reply-first cue
    let inherited_worker_prompt = prompts.iter().find(|(_, sys)| {
        sys.contains("execution worker")
            && sys.contains("<model_intensity tier=\"flagship\" level=\"6/7\">")
            && sys.contains("<task_precision tier=\"obsessive\" level=\"7/7\">")
            && sys.contains("CUSTOM_OBSESSIVE_DIRECTIVE_V1")
            && !sys.contains("<reply_first_turn>")
    });
    assert!(
        inherited_worker_prompt.is_some(),
        "expected inherited worker to receive flagship + obsessive + custom override"
    );

    // Overridden worker got ultra_low + rapid on budget-mini
    let overridden_worker_prompt = prompts.iter().find(|(slug, sys)| {
        slug == "budget-mini"
            && sys.contains("execution worker")
            && sys.contains("<model_intensity tier=\"ultra_low\" level=\"1/7\">")
            && sys.contains("<task_precision tier=\"rapid\" level=\"1/7\">")
    });
    assert!(
        overridden_worker_prompt.is_some(),
        "expected overridden worker to receive ultra_low + rapid on budget-mini"
    );

    // 8. Clearing override reverts obsessive back to built-in directive
    let cleared = backend
        .put(
            "/intensity-settings",
            json!({ "precision_prompt_overrides": {} }),
        )
        .await?;
    assert!(
        cleared["settings"]
            .get("precision_prompt_overrides")
            .is_none()
    );

    backend.stop().await?;
    Ok(())
}
