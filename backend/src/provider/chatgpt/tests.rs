use super::*;
use axum::Json;

#[test]
fn stored_subscription_models_validate_the_destination_before_use() {
    let mut specs = fallback_chatgpt_models(&codex_responses_base());
    let model = &mut specs[0];
    assert!(model.endpoint().is_ok());
    model.url = "https://example.test/v1".into();
    assert!(model.endpoint().is_err());
}

#[tokio::test]
async fn in_flight_refresh_cannot_restore_or_replace_an_explicit_account() -> anyhow::Result<()> {
    use tokio::sync::Notify;
    use tokio::time::{Duration, timeout};

    let started = Arc::new(Notify::new());
    let resume = Arc::new(Notify::new());
    let handler = {
        let started = started.clone();
        let resume = resume.clone();
        move || {
            let started = started.clone();
            let resume = resume.clone();
            async move {
                started.notify_one();
                resume.notified().await;
                Json(
                    json!({"access_token": "refreshed-test-token", "refresh_token":"renewed-fixture"}),
                )
            }
        }
    };
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let issuer = format!("http://{}", listener.local_addr()?);
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new().route("/oauth/token", axum::routing::post(handler)),
        )
        .await
    });
    let temp = tempfile::tempdir()?;
    let store = Store::open(temp.path().to_path_buf()).await?;
    let broker = Broker::new();
    let tokens = |name: &str| StoredTokens {
        account_id: name.into(),
        access_token: "expired-fixture".into(),
        refresh_token: "fixture".into(),
        expires_at: 0,
        email: None,
        plan_type: None,
        user_id: None,
        id_token: None,
        client_id: "local-test".into(),
        issuer: issuer.clone(),
    };
    for replace_account in [false, true] {
        store.save_chatgpt_tokens(tokens("first"), "oauth").await?;
        let task_store = store.clone();
        let task = tokio::spawn(async move {
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            task_store
                .chatgpt_access_token(&client, None)
                .await
                .is_err()
        });
        timeout(Duration::from_secs(5), started.notified()).await?;
        store.disconnect_chatgpt(&broker).await?;
        if replace_account {
            store.save_chatgpt_tokens(tokens("second"), "oauth").await?;
        }
        resume.notify_one();
        assert!(timeout(Duration::from_secs(5), task).await??);
        let row = store.load_chatgpt_row().await?;
        assert_eq!(
            row.map(|r| r.1),
            replace_account.then(|| "second".to_string())
        );
    }
    server.abort();
    Ok(())
}

#[tokio::test]
async fn chatgpt_failover_never_downgrades_paid_to_free_and_upgrades_free_to_paid()
-> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::open(temp.path().to_path_buf()).await?;
    let mk_tokens = |id: &str, plan: &str| StoredTokens {
        account_id: id.into(),
        access_token: format!("access-{id}"),
        refresh_token: format!("refresh-{id}"),
        expires_at: now() / 1000 + 3600,
        email: Some(format!("{id}@example.test")),
        plan_type: Some(plan.into()),
        user_id: Some(format!("user-{id}")),
        id_token: None,
        client_id: "local-test".into(),
        issuer: DEFAULT_ISSUER.into(),
    };

    let free_acct = store
        .save_chatgpt_tokens(mk_tokens("acct-free", "free"), "oauth")
        .await?;
    let pro_acct = store
        .save_chatgpt_tokens(mk_tokens("acct-pro", "pro"), "oauth")
        .await?;

    // Active account is Pro; failover must NOT downgrade Pro -> Free.
    let downgrade = store.try_failover_chatgpt_account(&pro_acct.id).await?;
    assert!(
        downgrade.is_none(),
        "failover should refuse downgrading a paid account to a free account"
    );

    // If the Free account hits an unsupported model error, paid recovery must upgrade to Pro.
    let upgraded = store
        .try_failover_to_paid_chatgpt_account(&free_acct.id)
        .await?;
    assert_eq!(
        upgraded.as_ref().map(|a| a.id.as_str()),
        Some(pro_acct.id.as_str())
    );

    // With a second paid account (Plus), Pro can fail over to Plus (never Free).
    let plus_acct = store
        .save_chatgpt_tokens(mk_tokens("acct-plus", "plus"), "oauth")
        .await?;
    let switched = store.try_failover_chatgpt_account(&pro_acct.id).await?;
    assert_eq!(
        switched.as_ref().map(|a| a.id.as_str()),
        Some(plus_acct.id.as_str())
    );

    // With a third paid account (Team), excluding Pro + Plus advances to Team, then stops cleanly.
    let team_acct = store
        .save_chatgpt_tokens(mk_tokens("acct-team", "team"), "oauth")
        .await?;
    let mut tried = std::collections::HashSet::new();
    tried.insert(pro_acct.id.clone());
    tried.insert(plus_acct.id.clone());
    let third = store
        .try_failover_chatgpt_account_excluding(&plus_acct.id, &tried)
        .await?;
    assert_eq!(
        third.as_ref().map(|a| a.id.as_str()),
        Some(team_acct.id.as_str())
    );
    tried.insert(team_acct.id.clone());
    let exhausted = store
        .try_failover_chatgpt_account_excluding(&team_acct.id, &tried)
        .await?;
    assert!(exhausted.is_none());
    Ok(())
}

#[test]
fn parses_chatgpt_catalog_model_messages_and_token_truncation() {
    let body = serde_json::json!({
        "models": [{
            "slug": "gpt-6.1-sol",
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
    let specs = parse_chatgpt_models_catalog(&body, "https://chatgpt.com/backend-api/codex");
    assert_eq!(specs.len(), 1);
    let spec = &specs[0];
    assert_eq!(spec.truncation_tokens, Some(10000));
    assert_eq!(spec.truncation_bytes, None);
    assert_eq!(spec.default_reasoning_level.as_deref(), Some("medium"));
    assert_eq!(spec.supports_search_tool, Some(true));
    assert!(spec.base_instructions.as_deref().unwrap().contains("based on GPT-6"));
    assert!(spec.persistent_instructions.as_deref().unwrap().contains("extremely persistent"));
    assert!(spec.collaboration_mode_default.as_deref().unwrap().contains("Execute decisively"));
}
