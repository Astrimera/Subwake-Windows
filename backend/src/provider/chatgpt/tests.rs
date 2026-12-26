use super::*;
use crate::store::{RunLane, Submission, model_retry::ModelRetry};
use crate::types::{Input, Item, Run};

async fn plan_store() -> anyhow::Result<(tempfile::TempDir, Store)> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dunce::canonicalize(dir.path())?).await?;
    for profile in ["a", "b", "c"] {
        sqlx::query(
            "INSERT INTO chatgpt_plan_profiles(id,client_id,status,is_active,generation,created_at,updated_at)
             VALUES(?1,'registration-'||?1,'connected',?2,?1,1,1)",
        )
        .bind(profile)
        .bind(profile == "a")
        .execute(&store.pool)
        .await?;
    }
    Ok((dir, store))
}

fn plan_access(store: &Store, profile: &str) -> ChatgptAccess {
    ChatgptAccess {
        session_store: store.clone(),
        run_id: None,
        row_id: profile.into(),
        generation: profile.into(),
        access_token: String::new(),
    }
}

#[tokio::test]
async fn late_catalog_cannot_replace_a_newer_account_choice() -> anyhow::Result<()> {
    let (_dir, store) = plan_store().await?;
    let broker = Broker::new();
    let old = broker.begin_selection(&store).await?;
    let latest = broker.begin_selection(&store).await?;
    let current = store
        .upsert_chatgpt_model_specs(&plan_access(&store, "c"), vec![sample()], Some(&latest))
        .await?;
    // B's own generation is still valid when its slower request completes.
    let late = store
        .upsert_chatgpt_model_specs(&plan_access(&store, "b"), vec![], Some(&old))
        .await;
    assert_eq!(late.err().unwrap().code, "conflict");
    let status = store.chatgpt_status(&broker).await?;
    assert_eq!(status["active_account_id"], "c");
    assert_eq!(status["model_count"], 1);
    assert_eq!(store.models().await?[0].key_epoch, current[0].key_epoch);
    Ok(())
}

#[tokio::test]
async fn sign_in_and_sign_out_supersede_pending_account_changes() -> anyhow::Result<()> {
    let (_dir, store) = plan_store().await?;
    let broker = Broker::new();
    let old = broker.begin_selection(&store).await?;
    let target = store.plan_login_target(LoginOptions::default()).await?;
    let rejected = store
        .upsert_chatgpt_model_specs(&plan_access(&store, "b"), vec![], Some(&old))
        .await;
    assert_eq!(rejected.err().unwrap().code, "conflict");
    let pending = PendingLogin {
        exchanging: true,
        selection: target.selection,
        state: id(),
        verifier: id(),
        redirect_uri: String::new(),
        profile_id: target.id,
        client_id: None,
        nonce: id(),
        expires_at: now() + LOGIN_TTL_MS,
        cancel: CancellationToken::new(),
    };
    *broker.pending.lock().await = Some(pending.clone());
    // Synthetic profiles have no credentials, so sign-out cannot send a revoke request.
    store.sign_out_chatgpt(&Client::new(), &broker, None).await?;
    assert!(pending.cancel.is_cancelled());
    let stale = store.remember_plan_registration(&pending, "test-registration").await;
    assert_eq!(stale.err().unwrap().code, "conflict");
    let status = store.chatgpt_status(&broker).await?;
    assert_eq!(status["connected"], false);
    assert_eq!(status["accounts"].as_array().unwrap().len(), 3);
    Ok(())
}

async fn queued_plan_run() -> anyhow::Result<(tempfile::TempDir, Store, Run, Model)> {
    let (dir, store) = plan_store().await?;
    let models = store
        .upsert_chatgpt_model_specs(&plan_access(&store, "a"), vec![sample()], None)
        .await?;
    let request = Submission {
        request_id: id(),
        input: Input { text: "continue".into(), ..Default::default() },
        model_id: Some(models[0].id.clone()),
        effort: None,
        max_steps: None,
        step_budget: None,
    };
    let submitted = store.submit("top", request).await?;
    store.check_plan_run(&submitted.id).await?;
    Ok((dir, store, submitted, models[0].clone()))
}

#[tokio::test]
async fn queued_plan_input_waits_for_explicit_retry_after_account_switch() -> anyhow::Result<()> {
    let (_dir, store, submitted, model) = queued_plan_run().await?;
    let selection = Broker::new().begin_selection(&store).await?;
    store.upsert_chatgpt_model_specs(&plan_access(&store, "b"), vec![sample()], Some(&selection)).await?;
    let run = store.claim(std::iter::empty(), &[RunLane::Coordinator]).await?.unwrap().run;
    assert_eq!(run.id, submitted.id);
    // Codex resolves before apply_inputs. A failed preparation must not put
    // this prompt in subsequent turns or automatically send it to B.
    let failure = store.resolve_run_model(&Client::new(), &run).await.err().unwrap();
    assert_eq!(failure.code, "chatgpt_run_selection_changed");
    store.fail_run_from_error(&run.id, &failure).await?;
    let failure_seq = store.model_retry_ticket(&run.id).await?.unwrap();
    let inputs = store.inputs("top", None, 10).await?;
    assert_eq!(inputs[0].state, "closed");
    assert_eq!(inputs[0].message_seq, None);
    assert_eq!(store.prompt_progress("top", 0).await?, (0, 0, 0));
    assert!(store.summary_due().await?.is_empty());
    assert!(store.check_plan_run(&run.id).await.is_err());
    let retry = ModelRetry { failure_seq, model_id: model.id, effort: None };
    let resumed = store.retry_model_step(&run.id, retry).await?;
    store.check_plan_run(&resumed.id).await?;
    assert_eq!(store.model_retry_ticket(&run.id).await?, None);
    let run = store.claim(std::iter::empty(), &[RunLane::Coordinator]).await?.unwrap().run;
    assert!(store.apply_inputs(&run).await?);
    assert!(!store.apply_inputs(&run).await?);
    let applied = store.inputs("top", None, 10).await?;
    assert_eq!(applied.len(), 1);
    assert_eq!(applied[0].seq, inputs[0].seq);
    assert!(applied[0].message_seq.is_some());
    assert_eq!(store.prompt_progress("top", 0).await?, (inputs[0].seq, 1, 0));
    assert_eq!(store.summary_due().await?, vec!["top".to_owned()]);
    Ok(())
}

#[tokio::test]
async fn plan_limit_preserves_the_retry_ticket_until_resume() -> anyhow::Result<()> {
    let (_dir, store, _, model) = queued_plan_run().await?;
    let run = store.claim(std::iter::empty(), &[RunLane::Coordinator]).await?.unwrap().run;
    store.apply_inputs(&run).await?;
    assert!(store.begin_model(&run).await?);
    let code = "subscription_sharing_usage_limit_exceeded";
    let failure = plan_error(StatusCode::TOO_MANY_REQUESTS, &json!({"error":{"code":code}}), None);
    store.plan_rejection(&plan_access(&store, "a"), code).await?;
    store.fail_run_from_error(&run.id, &failure).await?;
    let failure_seq = store.model_retry_ticket(&run.id).await?.unwrap();
    let retry = || ModelRetry { failure_seq, model_id: model.id.clone(), effort: None };
    let paused = store.retry_model_step(&run.id, retry()).await.err().unwrap();
    assert!(paused.message.contains("暂停"));
    assert_eq!(store.run(&run.id).await?.state, "failed");
    assert_eq!(store.model_retry_ticket(&run.id).await?, Some(failure_seq));
    sqlx::query("UPDATE chatgpt_plan_profiles SET limited=0,generation='resumed' WHERE id='a'")
        .execute(&store.pool).await?;
    let resumed = store.retry_model_step(&run.id, retry()).await?;
    assert_eq!(resumed.state, "queued");
    store.check_plan_run(&resumed.id).await?;
    Ok(())
}

#[tokio::test]
async fn handshake_switch_allows_retry_only_for_a_bound_run() -> anyhow::Result<()> {
    let (_dir, store, _, model) = queued_plan_run().await?;
    let run = store.claim(std::iter::empty(), &[RunLane::Coordinator]).await?.unwrap().run;
    store.apply_inputs(&run).await?;
    assert!(store.begin_model(&run).await?);
    let mut access = plan_access(&store, "a");
    access.run_id = Some(run.id.clone());
    store.check_plan_selection(&access, &model).await?;
    let mut edited = model.clone();
    edited.key_epoch = id();
    assert_eq!(store.check_plan_selection(&access, &edited).await.unwrap_err().code, "conflict");
    let selection = Broker::new().begin_selection(&store).await?;
    store.upsert_chatgpt_model_specs(&plan_access(&store, "b"), vec![sample()], Some(&selection)).await?;
    let failure = store.check_plan_selection(&access, &model).await.unwrap_err();
    assert_eq!(failure.code, "chatgpt_run_selection_changed");
    let probe = plan_access(&store, "a");
    assert_eq!(store.check_plan_selection(&probe, &model).await.unwrap_err().code, "conflict");
    store.fail_run_from_error(&run.id, &failure).await?;
    assert!(store.model_retry_ticket(&run.id).await?.is_some());
    Ok(())
}

#[tokio::test]
async fn plan_run_rejects_account_and_generation_changes_until_explicit_retry() -> anyhow::Result<()> {
    let (_dir, store, _, model) = queued_plan_run().await?;
    let model_id = model.id;
    let broker = Broker::new();
    let run = store.claim(std::iter::empty(), &[RunLane::Coordinator]).await?.unwrap().run;
    store.apply_inputs(&run).await?;
    assert!(store.begin_model(&run).await?);
    let item = Item::Assistant { text: "partial".into(), calls: vec![], provider_items: vec![] };
    store.record_reply_with_continuation(&run, &item, &[], json!({}), true).await?;
    let selection = broker.begin_selection(&store).await?;
    let next = store
        .upsert_chatgpt_model_specs(&plan_access(&store, "b"), vec![sample()], Some(&selection))
        .await?;
    assert_eq!(next[0].id, model_id);
    let run = store.set_model(&run.id, &model_id, Some("low")).await?;
    let failure = store.resolve_run_model(&Client::new(), &run).await.err().unwrap();
    assert_eq!(failure.code, "chatgpt_run_selection_changed");
    store.fail_run_from_error(&run.id, &failure).await?;
    let failure_seq = store.model_retry_ticket(&run.id).await?.unwrap();
    let retry = ModelRetry { failure_seq, model_id, effort: None };
    let resumed = store.retry_model_step(&run.id, retry).await?;
    assert_eq!(resumed.steps, 1);
    store.check_plan_run(&resumed.id).await?;
    sqlx::query("UPDATE chatgpt_plan_profiles SET generation='new' WHERE id='b'")
        .execute(&store.pool).await?;
    assert_eq!(store.check_plan_run(&resumed.id).await.unwrap_err().code,
               "chatgpt_run_selection_changed");
    Ok(())
}

#[test]
fn parses_chatgpt_catalog_model_messages_and_token_truncation() {
    let body = serde_json::json!({
        "models": [{
            "visibility":"list","slug": "gpt-6.1-sol",
            "display_name": "GPT-6.1-Sol",
            "context_window": 500000,
            "supported_reasoning_levels": [{"effort": "low"}, {"effort": "high"}, {"effort": "max"}],
            "default_reasoning_level": "medium",
            "default_verbosity": "low",
            "supports_search_tool": true,
            "truncation_policy": {"mode": "tokens", "limit": 10000},
            "base_instructions": "",
            "model_messages": {
                "instructions_template": "You are Codex, based on GPT-6. Persist until done.",
                "persistent_instructions": "Be extremely persistent.",
                "collaboration_modes": {
                    "default": "# Collaboration Mode: Default\nExecute decisively."
                }
            }
        }]
    });
    let specs = parse_chatgpt_models_catalog(&body, &api_base());
    assert_eq!(specs.len(), 1);
    let spec = &specs[0];
    assert_eq!(spec.truncation_tokens, Some(10000));
    assert_eq!(spec.truncation_bytes, None);
    assert_eq!(spec.default_reasoning_level.as_deref(), Some("medium"));
    assert_eq!(spec.supports_search_tool, Some(true));
    assert!(
        spec.base_instructions
            .as_deref()
            .unwrap()
            .contains("based on GPT-6")
    );
    assert!(
        spec.persistent_instructions
            .as_deref()
            .unwrap()
            .contains("extremely persistent")
    );
    assert!(
        spec.collaboration_mode_default
            .as_deref()
            .unwrap()
            .contains("Execute decisively")
    );
}

fn sample() -> ModelSpec {
    parse_chatgpt_models_catalog(
        &json!({"models":[{
            "slug":"gpt-6.3-astra","display_name":"Astra","visibility":"list",
            "input_modalities":["text","image","audio","video"],
            "supported_reasoning_levels":["low","medium","high","max"],
            "additional_speed_tiers":["fast"]
        }]}),
        &api_base(),
    )
    .remove(0)
}

#[test]
fn approved_catalog_only_and_no_invented_capabilities() {
    let models = parse_chatgpt_models_catalog(
        &json!({"models":[
            {"slug":"x","visibility":"hide"},{"slug":"absent"},
            {"slug":"second","visibility":"list"},{"slug":"first","visibility":"list"},
            {"slug":"second","visibility":"list"}
        ]}),
        &api_base(),
    );
    assert_eq!(
        models.iter().map(|s| s.model.as_str()).collect::<Vec<_>>(),
        ["second", "first"]
    );
    assert!(models[0].efforts.is_empty() && models[0].service_tiers.is_empty());
    assert!(!models[0].image_input);
    assert_eq!(
        models[0].endpoint().unwrap().as_str(),
        format!("{}/responses", api_base())
    );
    let astra = sample();
    assert!(astra.image_input && !astra.accepts_audio() && !astra.accepts_video());
    assert_eq!(astra.service_tiers[0].id, "priority");
    assert!(!astra.native_persistent());
    assert!(
        parse_chatgpt_models_catalog(&json!({"data":[{"id":"arbitrary"}]}), &api_base()).is_empty()
    );
}

#[test]
fn merges_advertised_tiers_without_a_duplicate_standard_or_fast_override() {
    let models = parse_chatgpt_models_catalog(
        &json!({"models":[
            {"slug":"a","visibility":"list","service_tiers":[{"id":"standard"},{"id":"flex","name":"Flex"}],
             "additional_speed_tiers":["fast","priority","other"]},
            {"slug":"b","visibility":"list","service_tiers":["default","fast","priority"]},
            {"slug":"c","visibility":"list","service_tiers":[{"id":"standard"}]}
        ]}),
        &api_base(),
    );
    let tiers: Vec<Vec<&str>> = models
        .iter()
        .map(|m| m.service_tiers.iter().map(|t| t.id.as_str()).collect())
        .collect();
    assert_eq!(
        tiers,
        vec![vec!["flex", "priority"], vec!["priority"], vec![]]
    );
    assert_eq!(
        crate::provider::model_config::normalize_chatgpt_service_tier(Some("fast"), &models[2]),
        None
    );
}

#[test]
fn validates_issued_client_and_does_not_bind_a_different_profile() {
    assert!(registration_id(None, None).is_err());
    assert!(registration_id(None, Some(identity::NEW_CLIENT)).is_err());
    assert!(registration_id(Some("app-a"), Some("app-b")).is_err());
    assert!(registration_id(None, Some(" app ")).is_err());
    assert_eq!(registration_id(Some("app-a"), None).unwrap(), "app-a");
    assert_eq!(
        registration_id(None, Some("oaiapp_Example-123")).unwrap(),
        "oaiapp_Example-123"
    );
}

#[test]
fn subscription_tools_are_scoped_and_the_cache_key_stays_stable() {
    let mut body = json!({"model":"gpt-6.3-astra","store":true,"stream":false,
        "input":[{"type":"message","role":"system","content":"instructions"},
            {"type":"function_call","call_id":"c","name":"read_local","arguments":"{}"},
            {"type":"function_call_output","call_id":"c","output":"ok"},
            {"type":"message","role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,AA=="}]}],
        "previous_response_id":"resp","prompt_cache_retention":"24h","prompt_cache_key":"stable",
        "max_output_tokens":40,"metadata":{"test":true},"service_tier":"priority",
        "tools":[{"type":"tool_search"},{"type":"file_search"},{"type":"computer_use_preview"},
            {"type":"function","name":"read_local","defer_loading":true},
            {"type":"custom","name":"patch"},{"type":"web_search"},{"type":"mcp"}]});
    prepare_plan_request(&mut body, &sample()).unwrap();
    assert_eq!(body["input"][0]["role"], "developer");
    assert_eq!(body["input"][1]["namespace"], "subwake");
    assert_eq!(body["input"][2]["output"], "ok");
    assert_eq!(body["input"][3]["content"][0]["type"], "input_image");
    assert_eq!(body["tools"][0]["type"], "namespace");
    assert_eq!(body["tools"][0]["tools"].as_array().unwrap().len(), 2);
    assert!(body["tools"][0]["tools"][0].get("defer_loading").is_none());
    assert_eq!(body["tools"][1]["type"], "web_search");
    assert_eq!(body["tools"].as_array().unwrap().len(), 2);
    for k in [
        "previous_response_id",
        "prompt_cache_retention",
        "max_output_tokens",
        "metadata",
    ] {
        assert!(body.get(k).is_none())
    }
    assert_eq!(body["store"], false);
    assert_eq!(body["stream"], true);
    assert_eq!(body["service_tier"], "priority");
    assert_eq!(body["prompt_cache_key"], "stable");
    let before = body.clone();
    prepare_plan_request(&mut body, &sample()).unwrap();
    assert_eq!(body, before);
}

#[test]
fn unsupported_media_and_tiers_are_rejected_before_sending() {
    for input in [
        json!({"type":"input_video_reference"}),
        json!({"type":"input_audio"}),
        json!({"type":"input_file","file_data":"data:video/mp4;base64,AA=="}),
    ] {
        let mut body = json!({"input":[{"role":"user","content":[input]}]});
        assert!(prepare_plan_request(&mut body, &sample()).is_err());
    }
    let mut tier = json!({"input":[],"service_tier":"ultrafast"});
    assert!(prepare_plan_request(&mut tier, &sample()).is_err());
}

#[test]
fn plan_error_keeps_provider_diagnostics_and_fails_closed() {
    let err = plan_error(
        StatusCode::BAD_REQUEST,
        &json!({"error":{
        "code":"subscription_sharing_unsupported_capability","param":"tools[0].type"}}),
        Some("req_test"),
    );
    assert!(err.message.contains("tools[0].type") && err.message.contains("req_test"));
    assert!(!err.is_transient_transport());
    let error = plan::inspect_event(
        &json!({"type":"response.failed","response":{"error":{
        "code":"subscription_sharing_usage_limit_exceeded"}}}),
        Some("req_2"),
    )
    .unwrap_err();
    assert_eq!(error.code, "subscription_sharing_usage_limit_exceeded");
    assert!(error.message.contains("https://chatgpt.com/settings/usage"));
    assert!(!plan::should_refresh(
        StatusCode::FORBIDDEN,
        "invalid_token"
    ));
    assert!(!plan::should_refresh(
        StatusCode::UNAUTHORIZED,
        "subscription_sharing_invalid_user"
    ));
    assert!(plan::should_refresh(
        StatusCode::UNAUTHORIZED,
        "token_expired"
    ));
    assert!(plan::inspect_event(&json!({"type":"response.incomplete"}), None).is_err());
}

#[test]
fn plan_tier_requires_a_recognized_server_value() {
    assert_eq!(
        plan::service_tier(&json!({"service_tier":"priority"})),
        Some("priority")
    );
    assert_eq!(
        plan::service_tier(&json!({"service_tier":"default"})),
        Some("default")
    );
    for missing in [
        json!({}),
        json!({"service_tier":"unknown"}),
        json!({"service_tier":42}),
    ] {
        assert_eq!(plan::service_tier(&missing), None);
    }
}

#[test]
fn plan_stable_instructions_are_in_the_cacheable_prefix_once() {
    let request = json!({"input":[{"role":"user","content":"test"}],"instructions":"stable guidance","prompt_cache_key":"chat"});
    let mut body = request.clone();
    prepare_plan_request(&mut body, &sample()).unwrap();
    assert!(body.get("instructions").is_none());
    assert_eq!(body["input"][0]["role"], "developer");
    assert_eq!(body["input"][0]["content"][0]["text"], "stable guidance");
    assert_eq!(body["input"][1]["role"], "user");
    let once = body.clone();
    prepare_plan_request(&mut body, &sample()).unwrap();
    assert_eq!(body, once);
    let mut helper = request.clone();
    helper.as_object_mut().unwrap().remove("prompt_cache_key");
    prepare_plan_request(&mut helper, &sample()).unwrap();
    assert_eq!(helper["instructions"], "stable guidance");
    let mut older = sample();
    older.model = "gpt-6.1-sol".into();
    let mut body = request;
    prepare_plan_request(&mut body, &older).unwrap();
    assert_eq!(body["instructions"], "stable guidance");
}
