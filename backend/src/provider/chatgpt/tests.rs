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
