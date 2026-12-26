use super::*;

const USER: &str = "100001";

fn page(first: i64, last: i64) -> Result<HistoryPage> {
    // Deliberately return pages newest-first with multiple messages each second.
    let messages: Vec<_> = (first..=last)
        .rev()
        .map(|i| {
            json!({
                "user_id": USER, "message_id": format!("m{i}"), "message_seq": i,
                "time": (100 + i / 4).to_string(), "message":format!("message {i}")
            })
        })
        .collect();
    HistoryPage::parse(json!({"messages":messages}), false)
}

async fn setup() -> anyhow::Result<(tempfile::TempDir, Service, QqBridgeConfig)> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path().to_owned()).await?;
    let cfg = apply_patch(
        &store,
        QqBridgeConfigPatch {
            enabled: Some(true),
            allowed_users: Some(vec![USER.into()]),
            ..Default::default()
        },
    )
    .await?;
    state_set(&store, "recovery_since:100001", "100").await?;
    let service = Service::new(store, 1, CancellationToken::new(), "http://127.0.0.1:0")?;
    Ok((directory, service, cfg))
}

#[tokio::test]
async fn overlapping_pages_keep_same_second_order_and_checkpoint_after_durable_receipts()
-> anyhow::Result<()> {
    let (_dir, service, cfg) = setup().await?;
    let store = &service.store;
    let fetch = |cursor: Option<String>| async move {
        match cursor.as_deref() {
            None => page(47, 86),
            Some("47") => page(8, 47),
            Some("8") => page(1, 8),
            _ => panic!("unexpected cursor"),
        }
    };
    sqlx::query(
        "CREATE TRIGGER fail_receipt BEFORE INSERT ON qq_bridge_incoming
        WHEN NEW.message_id='m60' BEGIN SELECT RAISE(ABORT,'fixture'); END",
    )
    .execute(&store.pool)
    .await?;
    assert!(recover(&service, &cfg, USER, "top", fetch).await.is_err());
    assert_eq!(
        state_get(store, "recovery_since:100001").await?.as_deref(),
        Some("100")
    );
    sqlx::query("DROP TRIGGER fail_receipt")
        .execute(&store.pool)
        .await?;
    recover(&service, &cfg, USER, "top", fetch).await?;
    let ids: Vec<String> =
        sqlx::query_scalar("SELECT message_id FROM qq_bridge_incoming ORDER BY rowid")
            .fetch_all(&store.pool)
            .await?;
    assert_eq!(ids, (1..=86).map(|i| format!("m{i}")).collect::<Vec<_>>());
    assert_eq!(
        state_get(store, "recovery_since:100001").await?.as_deref(),
        Some("121")
    );
    Ok(())
}

#[tokio::test]
async fn repeated_cursor_or_truncated_history_marks_gap_until_a_complete_retry()
-> anyhow::Result<()> {
    let (_dir, service, cfg) = setup().await?;
    let store = &service.store;
    let mut calls = 0;
    let result = recover(&service, &cfg, USER, "top", |_| {
        calls += 1;
        std::future::ready(page(31, 70))
    })
    .await;
    assert!(result.is_err());
    assert_eq!(calls, 2);
    assert_eq!(gap_count(store).await?, 1);
    assert_eq!(
        state_get(store, "recovery_since:100001").await?.as_deref(),
        Some("100")
    );
    assert!(inbox::pending(store).await?.is_empty());
    recover(&service, &cfg, USER, "top", |_| async { page(1, 8) }).await?;
    assert_eq!(gap_count(store).await?, 0);
    assert!(
        recover(&service, &cfg, USER, "top", |_| async { page(30, 32) })
            .await
            .is_err()
    );
    assert_eq!(gap_count(store).await?, 1);
    assert_eq!(
        state_get(store, "recovery_since:100001").await?.as_deref(),
        Some("102")
    );
    Ok(())
}

#[tokio::test]
async fn native_full_page_of_filtered_messages_still_has_a_backward_cursor() -> Result<()> {
    let mut calls = 0;
    let recovered = read_pages(100, true, |cursor: Option<String>| {
        calls += 1;
        let first = calls == 1;
        async move {
            if first {
                let records: Vec<_> = (1..=40).map(|i| json!({
                "msgId": (9007199254740993122u64+i).to_string(), "msgTime":"103","msgSeq":i
            })).collect();
                let mut page = HistoryPage::parse(json!({"messages":records}), true)?;
                page.messages.clear();
                Ok(page)
            } else {
                assert_eq!(cursor.as_deref(), Some("9007199254740993123"));
                page(1, 5)
            }
        }
    })
    .await?;
    assert_eq!(calls, 2);
    assert_eq!(recovered.len(), 5);
    Ok(())
}
