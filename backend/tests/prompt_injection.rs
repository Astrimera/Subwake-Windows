mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, id, responses_sse};

async fn finish(backend: &Backend, run: &Value) -> Result<()> {
    let result = backend
        .poll(&format!("/runs/{}", id(run)), |value| {
            matches!(value["state"].as_str(), Some("succeeded" | "failed"))
        })
        .await?;
    assert_eq!(result["state"], "succeeded", "{result}");
    Ok(())
}

#[tokio::test]
async fn manual_prompt_injection_delivers_all_three_layers_in_codex_and_native_modes() -> Result<()>
{
    let captured: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let provider = Server::start(Router::new().route(
        "/v1/responses",
        post({
            let captured = captured.clone();
            move |Json(body): Json<Value>| {
                let captured = captured.clone();
                async move {
                    captured.lock().unwrap().push(body);
                    responses_sse(Answer::Text("ack"))
                }
            }
        }),
    ))
    .await?;

    let temp = tempfile::tempdir()?;
    let data = temp.path().join("data");
    let unused = temp.path().join("unused");
    let backend = Backend::start(&data, &unused).await?;
    // The test sends four long layers together. Use a provider window that
    // fits all of them so the independent model budget check stays enabled.
    let fixture = backend
        .post(
            "/models",
            json!({"spec":{
                "name":"Long context fixture","model":"gpt-5.4-fixture",
                "url":format!("{}/v1",provider.url),"wire":"responses","context_tokens":256000
            }}),
        )
        .await?;
    let model = id(&fixture);
    backend
        .put("/summary-settings", json!({"automatic": false}))
        .await?;

    // 1. Default settings & snapshot check (developer_mode defaults to false)
    let initial = backend.get("/prompt-injection").await?;
    assert_eq!(initial["settings"]["developer_mode"], false);
    assert_eq!(initial["settings"]["enabled"], false);
    assert_eq!(initial["settings"]["revision"], 0);
    let state = backend.get("/state").await?;
    assert!(state["prompt_injection_settings"].is_object());

    // Exceed the former 64 KiB limit in each layer. Verify the complete
    // strings on the provider wire, not just their presence in settings.
    let large = "context ".repeat(8200);
    let global_dev = format!("GLOBAL_DEV_DIRECTIVE_ALPHA {large}开发者末尾");
    let global_agents = format!("GLOBAL_AGENTS_CONTEXT_BETA {large}预设末尾");
    let chat_dev = format!("CHAT_DEV_OVERRIDE_DELTA {large}会话末尾");
    let one_shot = format!("ONESHOT_PREFIX_EPSILON {large}单次末尾");
    let native_agents = format!("NATIVE_ISOLATED_AGENTS_ZETA {large}原生末尾");

    // 2. Save global rules with developer_mode=false first and verify NOTHING is injected
    let updated = backend
        .put(
            "/prompt-injection",
            json!({
                "developer_mode": false,
                "enabled": true,
                "layer": "developer",
                "content": global_dev,
                "presets": [
                    {
                        "id": "preset_agents",
                        "name": "Global Agents Context",
                        "description": "Always active context",
                        "layer": "agents_md",
                        "content": global_agents,
                        "enabled_globally": true
                    },
                    {
                        "id": "preset_prefix",
                        "name": "Strict Prefix",
                        "description": "Selectable per chat",
                        "layer": "user_prefix",
                        "content": "PRESET_USER_PREFIX_GAMMA",
                        "enabled_globally": false
                    }
                ]
            }),
        )
        .await?;
    assert_eq!(updated["settings"]["developer_mode"], false);
    assert_eq!(updated["settings"]["revision"], 1);
    assert_eq!(updated["settings"]["presets"].as_array().unwrap().len(), 2);

    let gated_chat = backend
        .post(
            "/chats",
            json!({
                "title": "Developer Mode Gate Test",
                "mode": "quick",
                "settings": {
                    "model_id": model,
                    "agent_mode": "codex",
                    "prompt_injection": {
                        "inherit_global": true,
                        "enabled": true,
                        "layer": "developer",
                        "content": chat_dev,
                        "active_preset_ids": ["preset_prefix"],
                        "disabled_global_preset_ids": []
                    }
                }
            }),
        )
        .await?;
    let gated_chat_id = id(&gated_chat);
    let gated_run = backend
        .post(
            &format!("/chats/{gated_chat_id}/runs"),
            json!({
                "request_id": "req-gated-1",
                "input": {
                    "text": "PLAIN_USER_TEXT_WHEN_DEV_OFF",
                    "files": [],
                    "injected_prefix": "ONESHOT_SHOULD_NOT_APPLY"
                }
            }),
        )
        .await?;
    finish(&backend, &gated_run).await?;
    {
        let reqs = captured.lock().unwrap();
        let body = reqs.last().expect("gated request").to_string();
        assert!(!body.contains("GLOBAL_DEV_DIRECTIVE_ALPHA"));
        assert!(!body.contains("GLOBAL_AGENTS_CONTEXT_BETA"));
        assert!(!body.contains("CHAT_DEV_OVERRIDE_DELTA"));
        assert!(!body.contains("PRESET_USER_PREFIX_GAMMA"));
        assert!(!body.contains("ONESHOT_SHOULD_NOT_APPLY"));
        assert!(body.contains("PLAIN_USER_TEXT_WHEN_DEV_OFF"));
    }

    // 2b. Enable Developer Mode via dedicated endpoint
    let dev_on = backend
        .put("/developer-mode", json!({"enabled": true}))
        .await?;
    assert_eq!(dev_on["settings"]["developer_mode"], true);
    assert_eq!(dev_on["settings"]["revision"], 2);

    // 3. Codex mode chat: inherits global dev + global agents_md, activates preset_prefix,
    //    and attaches one-shot injected_prefix on submission.
    let codex_chat = backend
        .post(
            "/chats",
            json!({
                "title": "Codex Prompt Injection Test",
                "mode": "quick",
                "settings": {
                    "model_id": model,
                    "agent_mode": "codex",
                    "prompt_injection": {
                        "inherit_global": true,
                        "enabled": true,
                        "layer": "developer",
                        "content": chat_dev,
                        "active_preset_ids": ["preset_prefix"],
                        "disabled_global_preset_ids": []
                    }
                }
            }),
        )
        .await?;
    let codex_chat_id = id(&codex_chat);
    let run1 = backend
        .post(
            &format!("/chats/{codex_chat_id}/runs"),
            json!({
                "request_id": "req-codex-1",
                "input": {
                    "text": "ACTUAL_USER_MESSAGE",
                    "files": [],
                    "injected_prefix": one_shot
                }
            }),
        )
        .await?;
    finish(&backend, &run1).await?;

    // Verify persisted message keeps `text` clean while storing combined `injected_prefix`
    let msgs = backend
        .get(&format!("/chats/{codex_chat_id}/messages"))
        .await?;
    let user_msg = msgs["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["item"]["type"] == "user")
        .expect("persisted user message");
    assert_eq!(user_msg["item"]["text"], "ACTUAL_USER_MESSAGE");
    assert_eq!(
        user_msg["item"]["injected_prefix"],
        format!("PRESET_USER_PREFIX_GAMMA\n\n{one_shot}")
    );

    // Inspect Codex wire request: developer, AGENTS.md, and user prefix all landed in right layers
    {
        let reqs = captured.lock().unwrap();
        let body = reqs.last().expect("codex request");
        let input_items = array(&body["input"]);
        let dev_blob: String = input_items
            .iter()
            .filter(|it| it["role"] == "developer")
            .map(|it| it.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            dev_blob.contains(&global_dev) && dev_blob.contains(&chat_dev),
            "incomplete developer layer in Codex input"
        );
        let user_msgs: Vec<String> = input_items
            .iter()
            .filter(|it| it["role"] == "user")
            .map(|it| it.to_string())
            .collect();
        let all_user = user_msgs.join("\n");
        assert!(
            all_user.contains("# AGENTS.md instructions") && all_user.contains(&global_agents),
            "incomplete agents_md layer in Codex input"
        );
        assert!(
            all_user.contains("PRESET_USER_PREFIX_GAMMA")
                && all_user.contains(&one_shot)
                && all_user.contains("ACTUAL_USER_MESSAGE"),
            "incomplete user_prefix + one-shot prefix in Codex input"
        );
    }

    // 4. Subwake native mode chat with inherit_global=false and custom agents_md + developer
    let native_chat = backend
        .post(
            "/chats",
            json!({
                "title": "Native Prompt Injection Test",
                "mode": "quick",
                "settings": {
                    "model_id": model,
                    "agent_mode": "subwake",
                    "prompt_injection": {
                        "inherit_global": false,
                        "enabled": true,
                        "layer": "agents_md",
                        "content": native_agents,
                        "active_preset_ids": [],
                        "disabled_global_preset_ids": []
                    }
                }
            }),
        )
        .await?;
    let native_chat_id = id(&native_chat);
    let run2 = backend
        .post(
            &format!("/chats/{native_chat_id}/runs"),
            json!({
                "request_id": "req-native-1",
                "input": {
                    "text": "NATIVE_USER_QUESTION",
                    "files": []
                }
            }),
        )
        .await?;
    finish(&backend, &run2).await?;

    {
        let reqs = captured.lock().unwrap();
        let body = reqs.last().expect("native request");
        let instructions = body["instructions"].as_str().unwrap_or("");
        assert!(
            !instructions.contains("GLOBAL_DEV_DIRECTIVE_ALPHA"),
            "inherit_global=false leaked global developer directive"
        );
        assert!(
            !instructions.contains("GLOBAL_AGENTS_CONTEXT_BETA"),
            "inherit_global=false leaked global agents_md preset"
        );
        assert!(
            instructions.contains(&native_agents),
            "native chat custom agents_md missing from instructions"
        );
    }

    backend.stop().await
}

#[tokio::test]
async fn long_prompt_settings_round_trip_above_default_json_limit() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("home")).await?;
    let text = format!("{}完整末尾", "文".repeat(710_000));
    let saved = backend
        .put(
            "/prompt-injection",
            json!({
                "developer_mode": true, "enabled": true, "layer": "developer", "content": text,
            }),
        )
        .await?;
    assert!(saved["settings"]["content"] == text);
    let chat = backend
        .patch(
            "/chats/top",
            json!({
                "settings":{"prompt_injection":{"enabled":true,"content":text}}
            }),
        )
        .await?;
    assert!(chat["settings"]["prompt_injection"]["content"] == text);
    let rule = "规则".repeat(2000);
    let intensity = backend
        .put(
            "/intensity-settings",
            json!({
                "precision_prompt_overrides":{"obsessive":rule}
            }),
        )
        .await?;
    assert!(intensity["settings"]["precision_prompt_overrides"]["obsessive"] == rule);
    let policy = backend
        .put(
            "/orchestration-settings",
            json!({
                "global_rules":rule,"role_rules":{"lead":rule}
            }),
        )
        .await?;
    assert!(policy["global_rules"] == rule && policy["role_rules"]["lead"] == rule);
    assert!(backend.get("/state").await?["prompt_injection_settings"]["content"] == text);
    backend.stop().await
}
