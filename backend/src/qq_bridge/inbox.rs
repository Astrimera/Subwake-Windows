use super::config::{OutgoingDraft, enqueue_outgoing_in, truncate_chars};
use crate::error::Result;
use crate::store::{Store, Submission, emit, insert_submission, require_chat, steer};
use crate::types::{Input, Run, digest, now};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

fn request_key(key: &str) -> String {
    format!("qq:{}", &digest(key.as_bytes())[..32])
}

pub(super) async fn record(
    store: &Store,
    key: &str,
    user: &str,
    target_chat_id: &str,
    message_id: Option<&str>,
    preview: &str,
    attachments: &str,
    event: &Value,
) -> Result<()> {
    let mut tx = store.write().await?;
    let new = sqlx::query(
        "INSERT OR IGNORE INTO qq_bridge_incoming
         (dedup_key,qq_user,message_id,text_preview,attachments_json,action,status,created_at,target_chat_id)
         VALUES(?,?,?,?,?,'chat','received',?,?)",
    )
    .bind(key)
    .bind(user)
    .bind(message_id)
    .bind(truncate_chars(preview, 240))
    .bind(attachments)
    .bind(now())
    .bind(target_chat_id)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        > 0;
    let payload_key = format!("incoming_payload:{key}");
    if !new {
        // Rehydrate a pending receipt from an older version only on redelivery.
        let legacy: Option<String> = sqlx::query_scalar(
            "SELECT COALESCE(target_chat_id,'top') FROM qq_bridge_incoming
             WHERE dedup_key=? AND qq_user=? AND status='received'
               AND NOT EXISTS(SELECT 1 FROM qq_bridge_state WHERE key=?)",
        )
        .bind(key)
        .bind(user)
        .bind(&payload_key)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(original) = legacy else {
            return Ok(());
        };
        let prior_run: Option<String> = sqlx::query_scalar(
            "SELECT i.run_id FROM inputs i JOIN runs r ON r.id=i.run_id
             WHERE r.chat_id=? AND i.request_key=? LIMIT 1",
        )
        .bind(&original)
        .bind(request_key(key))
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(run) = prior_run {
            finish(&mut tx, key, "chat", Some(&run), "submitted", None).await?;
            return store.commit(tx).await;
        }
        if original != target_chat_id {
            finish(&mut tx, key, "chat", None, "revoked", None).await?;
            return store.commit(tx).await;
        }
    }
    set_state(&mut tx, &payload_key, &event.to_string()).await?;
    store.commit(tx).await
}

pub(super) async fn pending(store: &Store) -> Result<Vec<(String, String, String, String)>> {
    Ok(sqlx::query_as(
        "SELECT i.dedup_key,i.qq_user,COALESCE(i.target_chat_id,'top'),s.value FROM qq_bridge_state s
         JOIN qq_bridge_incoming i ON i.dedup_key=substr(s.key,length('incoming_payload:')+1)
         WHERE s.key GLOB 'incoming_payload:*' AND i.status='received'
         ORDER BY i.created_at,i.rowid LIMIT 16",
    )
    .fetch_all(&store.pool)
    .await?)
}

// Revoke in the binding transaction. A quick A -> B -> A change must not
// resurrect a message from the previous authorization.
pub(super) async fn revoke_unbound(db: &mut SqliteConnection) -> Result<()> {
    let keys: Vec<String> = sqlx::query_scalar(
        "UPDATE qq_bridge_incoming AS i SET status='revoked'
         WHERE i.status='received' AND CASE WHEN COALESCE(i.target_chat_id,'top')='top'
           THEN NOT EXISTS (SELECT 1 FROM qq_bridge_config c, json_each(c.allowed_users) u
                            WHERE c.id=1 AND u.value=i.qq_user)
           ELSE NOT EXISTS (SELECT 1 FROM qq_bridge_chat_bindings b
                            WHERE b.qq_user=i.qq_user AND b.chat_id=i.target_chat_id)
         END RETURNING dedup_key",
    )
    .fetch_all(&mut *db)
    .await?;
    for key in keys {
        sqlx::query("DELETE FROM qq_bridge_state WHERE key=?")
            .bind(format!("incoming_payload:{key}"))
            .execute(&mut *db)
            .await?;
    }
    Ok(())
}

pub(super) async fn matches_pending(
    db: &mut SqliteConnection,
    key: &str,
    user: &str,
    target: &str,
) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM qq_bridge_incoming WHERE dedup_key=? AND qq_user=?
          AND COALESCE(target_chat_id,'top')=? AND status='received')",
    )
    .bind(key)
    .bind(user)
    .bind(target)
    .fetch_one(db)
    .await?)
}

pub(super) async fn is_pending_legacy(store: &Store, user: &str, message_id: &str) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM qq_bridge_incoming WHERE dedup_key=? AND status='received'
          AND NOT EXISTS(SELECT 1 FROM qq_bridge_state WHERE key='incoming_payload:'||dedup_key))",
    )
    .bind(format!("msg:{user}:{message_id}"))
    .fetch_one(&store.pool)
    .await?)
}

async fn set_state(db: &mut SqliteConnection, key: &str, value: &str) -> Result<()> {
    sqlx::query(
        "INSERT INTO qq_bridge_state(key,value,updated_at) VALUES(?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
    )
    .bind(key)
    .bind(value)
    .bind(now())
    .execute(&mut *db)
    .await?;
    Ok(())
}

async fn finish(
    db: &mut SqliteConnection,
    key: &str,
    action: &str,
    run: Option<&str>,
    status: &str,
    error: Option<&str>,
) -> Result<()> {
    sqlx::query("UPDATE qq_bridge_incoming SET action=?, run_id=?, status=?, error=? WHERE dedup_key=? AND status='received'")
        .bind(action).bind(run).bind(status).bind(error).bind(key).execute(&mut *db).await?;
    sqlx::query("DELETE FROM qq_bridge_state WHERE key=?")
        .bind(format!("incoming_payload:{key}"))
        .execute(&mut *db)
        .await?;
    emit(db, "qq_bridge.changed", json!({"reason":"incoming"})).await
}

pub(super) async fn finish_reply(
    store: &Store,
    key: &str,
    user: &str,
    target_chat_id: &str,
    action: &str,
    status: &str,
    error: Option<&str>,
    reply: Option<String>,
) -> Result<()> {
    let mut tx = store.write().await?;
    if !matches_pending(&mut tx, key, user, target_chat_id).await? {
        return Ok(());
    }
    if let Some(text) = reply {
        enqueue_outgoing_in(
            &mut tx,
            vec![OutgoingDraft {
                dedup_key: format!("reply:{key}"),
                qq_user: user.to_owned(),
                kind: "text".into(),
                text_content: Some(text),
                file_path: None,
                display_name: None,
                source_seq: None,
                target_chat_id: Some(target_chat_id.to_owned()),
            }],
        )
        .await?;
    }
    finish(&mut tx, key, action, None, status, error).await?;
    store.commit(tx).await
}

// Commit queue input, recipient and receipt together. On a crash the entire receipt is either
// still available for retry, or both it and its single matching chat input are complete.
pub(super) async fn submit(
    store: &Store,
    key: &str,
    user: &str,
    target_chat_id: &str,
    account: &str,
    input: Input,
) -> Result<()> {
    let mut tx = store.write().await?;
    if !matches_pending(&mut tx, key, user, target_chat_id).await? {
        finish(&mut tx, key, "chat", None, "revoked", None).await?;
        return store.commit(tx).await;
    }
    let allowed: bool = if target_chat_id == "top" {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM qq_bridge_config c, json_each(c.allowed_users) u
            WHERE c.id=1 AND c.enabled=1 AND (c.qq_account='' OR ?='' OR c.qq_account=?) AND u.value=?)",
        )
        .bind(account)
        .bind(account)
        .bind(user)
        .fetch_one(&mut *tx)
        .await?
    } else {
        sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM qq_bridge_config c
                JOIN qq_bridge_chat_bindings b ON b.qq_user = ? AND b.chat_id = ?
                JOIN chats ch ON ch.id = b.chat_id AND ch.archived = 0
                WHERE c.id=1 AND c.enabled=1 AND (c.qq_account='' OR ?='' OR c.qq_account=?)
            )",
        )
        .bind(user)
        .bind(target_chat_id)
        .bind(account)
        .bind(account)
        .fetch_one(&mut *tx)
        .await?
    };
    if !allowed {
        finish(&mut tx, key, "chat", None, "revoked", None).await?;
        return store.commit(tx).await;
    }
    let active: Option<Run> = sqlx::query_as(
        "SELECT r.* FROM runs r JOIN qq_bridge_state s ON s.key='run_target:'||r.id
         WHERE r.chat_id=? AND r.state IN ('queued','running','waiting_workers')
           AND r.cancel_requested=0 AND s.value=? ORDER BY r.seq DESC LIMIT 1",
    )
    .bind(target_chat_id)
    .bind(user)
    .fetch_optional(&mut *tx)
    .await?;
    let request_id = request_key(key);
    let (id, action) = if let Some(run) = active {
        steer(&mut tx, &run, &request_id, input, true).await?;
        (run.id, "steer")
    } else {
        let target_chat = require_chat(&mut tx, target_chat_id).await?;
        let run = insert_submission(
            &mut tx,
            &target_chat,
            None,
            true,
            Submission {
                request_id,
                input,
                model_id: None,
                effort: None,
                max_steps: None,
                step_budget: None,
            },
        )
        .await?;
        (run.id, "chat")
    };
    set_state(&mut tx, &format!("run_target:{id}"), user).await?;
    if target_chat_id == "top" {
        set_state(&mut tx, "last_active_qq_user", user).await?;
    }
    finish(&mut tx, key, action, Some(&id), "submitted", None).await?;
    store.commit(tx).await
}
