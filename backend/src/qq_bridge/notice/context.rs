//! Per-generation, recipient-scoped QQ context. This is never stored in the
//! chat, frozen system prompt, worker instructions or compaction checkpoints.
use crate::{error::Result, store::Store, types::now};
use serde_json::json;

pub(super) async fn recent(store: &Store, run_id: &str) -> Result<Option<String>> {
    let mut tx = store.pool.begin().await?;
    // The target can be set by an approval. Only a QQ-originated conversation
    // gets a transcript. Desktop turns must not inherit last_active_qq_user.
    let scope: Option<(String, i64)> = sqlx::query_as(
        "SELECT s.value, COALESCE(CAST((SELECT value FROM qq_bridge_state
                  WHERE key='delivery_context_since') AS INTEGER),0)
         FROM runs r JOIN qq_bridge_state s ON s.key='run_target:'||r.id
         JOIN qq_bridge_config c ON c.id=1 AND c.enabled=1
         WHERE r.id=? AND r.chat_id='top' AND r.silent=0
           AND s.value IN (SELECT value FROM json_each(c.allowed_users))
           AND COALESCE((SELECT request_key FROM inputs WHERE run_id=r.id
                 AND user_authored=1 AND rewound=0 ORDER BY message_seq DESC LIMIT 1),
                 r.request_key) GLOB 'qq:*'",
    )
    .bind(run_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((peer, since)) = scope else {
        return Ok(None);
    };
    // Sent means acknowledged by the transport, not read by the user. Include
    // the small interval between committing a tagged reply and queue polling.
    // Only plain Coordinator replies, never approvals, files or command results.
    let rows: Vec<(String, i64, String)> = sqlx::query_as(
        "SELECT status,at,substr(body,1,360) FROM (
           SELECT o.status, o.updated_at AS at, o.text_content AS body, o.enqueue_seq AS ord
           FROM qq_bridge_outgoing o
           WHERE o.qq_user=?1 AND o.target_chat_id='top' AND o.kind='text'
             AND o.status IN ('sent','queued','sending') AND o.created_at>=?2
             AND o.dedup_key GLOB 'top_msg:*' AND o.text_content IS NOT NULL
           UNION ALL
           SELECT 'pending', m.created_at, json_extract(m.item,'$.text'), m.seq
           FROM messages m WHERE m.run_id=?3 AND m.chat_id='top' AND m.created_at>=?2
             AND m.seq>COALESCE((SELECT CAST(value AS INTEGER) FROM qq_bridge_state
                                WHERE key='top_watermark_seq'),0)
             AND json_extract(m.item,'$.type')='assistant'
             AND json_extract(m.item,'$.qq_notice') IN ('send','question')
             AND COALESCE((SELECT i.request_key FROM inputs i WHERE i.run_id=m.run_id
                 AND i.user_authored=1 AND i.rewound=0 AND i.message_seq<m.seq
                 ORDER BY i.message_seq DESC LIMIT 1),
                 (SELECT request_key FROM runs WHERE id=m.run_id)) GLOB 'qq:*'
             AND NOT EXISTS(SELECT 1 FROM qq_bridge_outgoing WHERE source_seq=m.seq)
             AND NOT EXISTS(SELECT 1 FROM json_each(m.item,'$.calls') j
                       WHERE json_extract(j.value,'$.name') IN ('ask_user','request_user_input'))
        ) ORDER BY at DESC, ord DESC LIMIT 8",
    )
    .bind(&peer)
    .bind(since)
    .bind(run_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let ts = now();
    let mut entries = Vec::new();
    let mut remaining = 1600usize;
    for (status, at, body) in rows {
        if remaining == 0 {
            break;
        }
        let text: String = body.chars().take(remaining).collect();
        remaining -= text.chars().count();
        let state = if status == "sent" { "sent" } else { "pending" };
        entries.push(json!({"state":state,"seconds_ago":(ts-at).max(0)/1000,"text":text}));
    }
    entries.reverse();
    Ok(Some(serde_json::to_string(&entries)?))
}
