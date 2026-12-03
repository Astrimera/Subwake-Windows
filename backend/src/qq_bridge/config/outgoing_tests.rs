use super::*;

fn draft(key: &str, user: &str, kind: &str) -> OutgoingDraft {
    OutgoingDraft {
        dedup_key: key.into(),
        qq_user: user.into(),
        kind: kind.into(),
        text_content: None,
        file_path: None,
        display_name: None,
        source_seq: None,
    }
}

async fn replace_recipients(store: &Store, users: &[&str]) -> Result<()> {
    let mut imported = ImportedConfig {
        config: QqBridgeConfig {
            allowed_users: users.iter().map(|s| (*s).into()).collect(),
            ..Default::default()
        },
        source: "config.json".into(),
        napcat_only: false,
    };
    save_imported_config(store, &mut imported).await?;
    Ok(())
}

#[tokio::test]
async fn removing_recipient_cancels_backlog_without_replaying_it_after_regrant() -> Result<()> {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(temp.path().into()).await?;
    let user = "100001";
    replace_recipients(&store, &[user]).await?;

    for kind in ["text", "image", "file"] {
        enqueue_outgoing(&store, vec![draft(kind, user, kind)]).await?;
    }
    sqlx::query("UPDATE qq_bridge_outgoing SET status='sent' WHERE kind='text'")
        .execute(&store.pool)
        .await?;
    sqlx::query("UPDATE qq_bridge_outgoing SET status='uncertain' WHERE kind='file'")
        .execute(&store.pool)
        .await?;
    replace_recipients(&store, &[]).await?;
    assert_eq!(
        enqueue_outgoing(&store, vec![draft("late", user, "text")]).await?,
        0
    );
    assert_eq!(retry_uncertain_outgoing(&store, None).await?, 0);
    replace_recipients(&store, &[user]).await?;
    assert_eq!(retry_uncertain_outgoing(&store, None).await?, 0);
    assert!(claim_next_outgoing(&store).await?.is_none());

    let states: Vec<(String, String)> =
        sqlx::query_as("SELECT kind, status FROM qq_bridge_outgoing ORDER BY kind")
            .fetch_all(&store.pool)
            .await?;
    assert_eq!(
        states,
        [
            ("file".into(), "revoked".into()),
            ("image".into(), "revoked".into()),
            ("text".into(), "sent".into()),
        ]
    );
    assert_eq!(
        enqueue_outgoing(&store, vec![draft("new", user, "text")]).await?,
        1
    );
    assert_eq!(claim_next_outgoing(&store).await?.unwrap().dedup_key, "new");
    Ok(())
}

#[tokio::test]
async fn old_outbox_entries_are_checked_at_recovery_retry_and_claim() -> Result<()> {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(temp.path().into()).await?;
    let authorized = "100001";
    let removed = "100002";
    replace_recipients(&store, &[authorized, removed]).await?;
    enqueue_outgoing(
        &store,
        vec![
            draft("top_msg:1:img", authorized, "image"),
            draft("top_msg:2:doc", authorized, "file"),
            draft("tool:approved", authorized, "file"),
            draft("old", removed, "text"),
        ],
    )
    .await?;
    sqlx::query("UPDATE qq_bridge_outgoing SET status='sending' WHERE kind='image'")
        .execute(&store.pool)
        .await?;
    sqlx::query("UPDATE qq_bridge_outgoing SET status='uncertain' WHERE kind='file'")
        .execute(&store.pool)
        .await?;
    // Model a persisted outbox from an older installation.
    sqlx::query("UPDATE qq_bridge_config SET allowed_users=?")
        .bind(json!([authorized]).to_string())
        .execute(&store.pool)
        .await?;
    recover_inflight_outgoing(&store).await?;
    let legacy: String =
        sqlx::query_scalar("SELECT id FROM qq_bridge_outgoing WHERE dedup_key='top_msg:2:doc'")
            .fetch_one(&store.pool)
            .await?;
    assert_eq!(retry_uncertain_outgoing(&store, Some(&legacy)).await?, 0);
    assert_eq!(retry_uncertain_outgoing(&store, None).await?, 1);
    assert_eq!(
        claim_next_outgoing(&store).await?.unwrap().dedup_key,
        "tool:approved"
    );
    assert!(claim_next_outgoing(&store).await?.is_none());
    Ok(())
}
