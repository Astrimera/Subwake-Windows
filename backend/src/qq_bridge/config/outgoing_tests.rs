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
        target_chat_id: None,
    }
}

fn chat_draft(key: &str, user: &str, chat_id: &str, kind: &str) -> OutgoingDraft {
    OutgoingDraft {
        dedup_key: key.into(),
        qq_user: user.into(),
        kind: kind.into(),
        text_content: None,
        file_path: None,
        display_name: None,
        source_seq: None,
        target_chat_id: Some(chat_id.into()),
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
async fn text_chunks_and_media_keep_enqueue_order_after_reopen() -> Result<()> {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(temp.path().into()).await?;
    let user = "100001";
    replace_recipients(&store, &[user]).await?;
    let mut keys: Vec<String> = (0..14).map(|i| format!("tool:test:text:{i}")).collect();
    keys.extend(["tool:test:cap:0", "tool:test:cap:1", "tool:test:media"].map(str::to_owned));
    let batch = keys.iter().map(|key| {
        draft(key, user, if key.ends_with("media") { "file" } else { "text" })
    }).collect();
    assert_eq!(enqueue_outgoing(&store, batch).await?, keys.len());
    // Force the UUID and clock tie breakers to give the wrong answer.
    sqlx::query("UPDATE qq_bridge_outgoing SET id=printf('id-%03d',100-rowid),created_at=42")
        .execute(&store.pool)
        .await?;
    store.pool.close().await;
    let store = Store::open(temp.path().into()).await?;
    for key in keys {
        let item = claim_next_outgoing(&store).await?.unwrap();
        assert_eq!(item.dedup_key, key);
        finish_outgoing_sent(&store, &item.id, None).await?;
    }
    assert!(claim_next_outgoing(&store).await?.is_none());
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

#[tokio::test]
async fn bound_chat_outgoing_is_strictly_scoped_and_revoked_on_unbind_or_rebind() -> Result<()> {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(temp.path().into()).await?;
    let owner = "100001";
    let guest = "200002";
    replace_recipients(&store, &[owner]).await?;

    let chat_a = store
        .create_chat(crate::store::NewChat {
            title: Some("项目经理 A".into()),
            ..Default::default()
        })
        .await?;
    let chat_b = store
        .create_chat(crate::store::NewChat {
            title: Some("项目经理 B".into()),
            ..Default::default()
        })
        .await?;

    // Binding the owner's QQ to a project chat must fail with conflict.
    assert!(
        upsert_chat_binding(
            &store,
            ChatBindingUpsert {
                qq_user: owner.into(),
                chat_id: chat_a.id.clone(),
                expected_chat_id: None,
                label: Some("冲突".into()),
                forward_approvals: None,
                sync_all_replies: None,
            }
        )
        .await
        .is_err()
    );

    let bound = upsert_chat_binding(
        &store,
        ChatBindingUpsert {
            qq_user: guest.into(),
            chat_id: chat_a.id.clone(),
            expected_chat_id: None,
            label: Some("合作伙伴".into()),
            forward_approvals: Some(true),
            sync_all_replies: Some(false),
        },
    )
    .await?;
    assert_eq!(bound.chat_id, chat_a.id);
    assert!(bound.forward_approvals);
    assert!(!bound.sync_all_replies);

    // Guest cannot receive top-scoped messages or chat_b messages; only chat_a.
    assert_eq!(
        enqueue_outgoing(&store, vec![draft("top_msg:1:part:0", guest, "text")]).await?,
        0
    );
    assert_eq!(
        enqueue_outgoing(&store, vec![chat_draft("b_msg", guest, &chat_b.id, "text")]).await?,
        0
    );
    assert_eq!(
        enqueue_outgoing(&store, vec![chat_draft("a_msg", guest, &chat_a.id, "text")]).await?,
        1
    );

    // A move requires confirmation of the original target and keeps its options.
    let mut redirect = ChatBindingUpsert {
        qq_user: guest.into(),
        chat_id: chat_b.id.clone(),
        expected_chat_id: None,
        label: None,
        forward_approvals: None,
        sync_all_replies: None,
    };
    assert!(upsert_chat_binding(&store, redirect.clone()).await.is_err());
    redirect.expected_chat_id = Some(chat_b.id.clone());
    assert!(upsert_chat_binding(&store, redirect.clone()).await.is_err());
    redirect.expected_chat_id = Some(chat_a.id.clone());
    let moved = upsert_chat_binding(&store, redirect).await?;
    assert_eq!(moved.label, bound.label);
    assert!(moved.forward_approvals);
    assert!(!moved.sync_all_replies);
    assert!(delete_chat_binding(&store, guest, Some(&chat_a.id)).await.is_err());
    assert!(claim_next_outgoing(&store).await?.is_none());
    let status: String =
        sqlx::query_scalar("SELECT status FROM qq_bridge_outgoing WHERE dedup_key = 'a_msg'")
            .fetch_one(&store.pool)
            .await?;
    assert_eq!(status, "revoked");

    // Chat B now works, and deleting the binding revokes chat B's outbox.
    assert_eq!(
        enqueue_outgoing(&store, vec![chat_draft("b_msg_2", guest, &chat_b.id, "text")]).await?,
        1
    );
    assert!(delete_chat_binding(&store, guest, Some(&chat_b.id)).await?);
    assert!(claim_next_outgoing(&store).await?.is_none());
    Ok(())
}
