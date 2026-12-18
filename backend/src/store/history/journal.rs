//! Journal the actual rows, not generated summaries. Restoring inserts at their
//! old sequence numbers and never enqueues models, tools, approvals or deliveries.
use super::{range::Edit, stale};
use crate::error::{Fault, Result};
use crate::types::{digest, now};
use serde::Serialize;
use serde_json::json;
use sqlx::SqliteConnection;

#[derive(Debug, Serialize, sqlx::FromRow)]
pub(crate) struct Batch {
    pub id: i64,
    pub message_count: i64,
    pub tool_count: i64,
    pub created_at: i64,
}

pub(super) async fn latest(db: &mut SqliteConnection, chat: &str) -> Result<Option<Batch>> {
    Ok(sqlx::query_as(
        "SELECT id,message_count,tool_count,created_at FROM chat_deletions
         WHERE chat_id=? ORDER BY id DESC LIMIT 1",
    )
    .bind(chat)
    .fetch_optional(db)
    .await?)
}

pub(super) async fn remove(db: &mut SqliteConnection, chat: &str, edit: &Edit) -> Result<i64> {
    let batch = sqlx::query(
        "INSERT INTO chat_deletions(chat_id,message_count,tool_count,read_seq,tail_seq,created_at)
         SELECT id,?,?,read_seq,COALESCE((SELECT MAX(seq) FROM messages WHERE chat_id=chats.id),0),?
         FROM chats WHERE id=?",
    )
    .bind(edit.messages as i64)
    .bind(edit.tools as i64)
    .bind(now())
    .bind(chat)
    .execute(&mut *db)
    .await?
    .last_insert_rowid();

    let removed = serde_json::to_string(&edit.remove)?;
    let closed = serde_json::to_string(&edit.closed)?;
    sqlx::query(
        "INSERT INTO deleted_messages(batch,seq,run_id,item,created_at)
         SELECT ?,seq,run_id,item,created_at FROM messages WHERE chat_id=?
         AND seq IN (SELECT value FROM json_each(?))",
    )
    .bind(batch)
    .bind(chat)
    .bind(&removed)
    .execute(&mut *db)
    .await?;
    sqlx::query(
        "INSERT INTO deleted_inputs(batch,seq,message_seq,item)
         SELECT ?,i.seq,i.message_seq,i.item FROM inputs i JOIN runs r ON r.id=i.run_id
         WHERE r.chat_id=? AND i.rewound=0 AND
          (i.message_seq IN (SELECT seq FROM deleted_messages WHERE batch=?)
            OR i.seq IN (SELECT value FROM json_each(?)))",
    )
    .bind(batch)
    .bind(chat)
    .bind(batch)
    .bind(closed)
    .execute(&mut *db)
    .await?;
    let receipts: Vec<(i64, String)> =
        sqlx::query_as("SELECT seq,item FROM deleted_inputs WHERE batch=?")
            .bind(batch)
            .fetch_all(&mut *db)
            .await?;
    // Retain a retry identity; an acknowledgement replay must not recreate
    // a deleted message, even if it was a steer in an already completed run.
    let hashes: Vec<_> = receipts
        .iter()
        .map(|(seq, raw)| json!([seq, digest(raw.as_bytes())]))
        .collect();
    sqlx::query(
        "UPDATE inputs SET message_seq=NULL,rewound=1,deleted_item_hash=json_extract(h.value,'$[1]'),
          item=json_object('type','user','text','','files',json_array())
         FROM json_each(?) h WHERE inputs.seq=json_extract(h.value,'$[0]')"
    ).bind(serde_json::to_string(&hashes)?).execute(&mut *db).await?;

    sqlx::query(
        "INSERT INTO deleted_history_links(batch,kind,link_id,data)
         SELECT ?,'task',id,json_object('seq',result_message_seq,'run',active_run_id,'ts',updated_at)
         FROM tasks WHERE result_message_seq IN (SELECT seq FROM deleted_messages WHERE batch=?)"
    ).bind(batch).bind(batch).execute(&mut *db).await?;
    sqlx::query(
        "UPDATE tasks SET result_message_seq=NULL
        WHERE result_message_seq IN (SELECT seq FROM deleted_messages WHERE batch=?)",
    )
    .bind(batch)
    .execute(&mut *db)
    .await?;
    sqlx::query("DELETE FROM messages WHERE chat_id=? AND seq IN (SELECT seq FROM deleted_messages WHERE batch=?)")
        .bind(chat).bind(batch).execute(&mut *db).await?;
    if chat == "top" {
        crate::store::commitments::invalidate_missing_sources(db).await?;
    }
    for (seq, replacement) in &edit.replace {
        sqlx::query(
            "INSERT INTO deleted_messages(batch,seq,run_id,item,created_at,partial)
                     SELECT ?,seq,run_id,item,created_at,1 FROM messages WHERE chat_id=? AND seq=?",
        )
        .bind(batch)
        .bind(chat)
        .bind(seq)
        .execute(&mut *db)
        .await?;
        sqlx::query("UPDATE messages SET item=? WHERE chat_id=? AND seq=?")
            .bind(serde_json::to_string(replacement)?)
            .bind(chat)
            .bind(seq)
            .execute(&mut *db)
            .await?;
    }
    // Never replay opaque provider state generated from the old prefix.
    // Keep unselected visible text, calls and results.
    if let Some(first) = edit.remove.iter().chain(edit.replace.keys()).min() {
        sqlx::query(
            "INSERT INTO deleted_history_links(batch,kind,link_id,data)
             SELECT ?, 'provider', CAST(seq AS TEXT), json_extract(item,'$.provider_items')
             FROM messages WHERE chat_id=? AND seq>? AND json_extract(item,'$.type')='assistant'
             AND json_array_length(item,'$.provider_items')>0",
        )
        .bind(batch)
        .bind(chat)
        .bind(first)
        .execute(&mut *db)
        .await?;
        sqlx::query(
            "UPDATE messages SET item=json_set(item,'$.provider_items',json_array())
             WHERE chat_id=? AND seq IN (
               SELECT CAST(link_id AS INTEGER) FROM deleted_history_links WHERE batch=? AND kind='provider')",
        ).bind(chat).bind(batch).execute(&mut *db).await?;
    }
    if !edit.calls.is_empty() {
        let captured = sqlx::query(
            "INSERT INTO deleted_calls(batch,seq,id,run_id,call,state,approved,wait_task,output)
            SELECT ?,seq,id,run_id,call,state,approved,wait_task,output FROM calls
            WHERE seq IN (SELECT value FROM json_each(?)) AND protected_arguments IS NULL",
        )
        .bind(batch)
        .bind(serde_json::to_string(&edit.calls)?)
        .execute(&mut *db)
        .await?;
        if captured.rows_affected() != edit.calls.len() as u64 {
            return Err(stale());
        }
        sqlx::query("INSERT INTO deleted_approvals(batch,id,call_id,run_id,detail,state,answer,created_at,resolved_at)
            SELECT ?,id,call_id,run_id,detail,state,answer,created_at,resolved_at FROM approvals
            WHERE call_id IN (SELECT id FROM deleted_calls WHERE batch=?)")
            .bind(batch).bind(batch).execute(&mut *db).await?;
        sqlx::query(
            "DELETE FROM approvals WHERE id IN (SELECT id FROM deleted_approvals WHERE batch=?)",
        )
        .bind(batch)
        .execute(&mut *db)
        .await?;
        sqlx::query("DELETE FROM calls WHERE seq IN (SELECT seq FROM deleted_calls WHERE batch=?)")
            .bind(batch)
            .execute(&mut *db)
            .await?;
    }
    if !edit.plan_runs.is_empty() {
        sqlx::query("INSERT INTO deleted_history_links(batch,kind,link_id,data)
            SELECT ?,'plan',chat_id,json_object('run',run_id,'text',explanation,'items',items,'ts',updated_at)
            FROM chat_plans WHERE chat_id=? AND run_id IN (SELECT value FROM json_each(?))
            AND NOT EXISTS(SELECT 1 FROM calls c WHERE c.run_id=chat_plans.run_id AND c.state='done'
              AND json_extract(c.call,'$.name')='update_plan' AND c.seq>(
              SELECT COALESCE(MAX(d.seq),0) FROM deleted_calls d WHERE d.batch=? AND d.run_id=c.run_id
              AND json_extract(d.call,'$.name')='update_plan'))")
            .bind(batch).bind(chat).bind(serde_json::to_string(&edit.plan_runs)?).bind(batch)
            .execute(&mut *db).await?;
        sqlx::query(
            "DELETE FROM chat_plans WHERE chat_id=? AND EXISTS(
                     SELECT 1 FROM deleted_history_links WHERE batch=? AND kind='plan')",
        )
        .bind(chat)
        .bind(batch)
        .execute(&mut *db)
        .await?;
    }
    if chat != "top" {
        crate::store::commitments::evidence::invalidate_missing(db).await?;
    }
    crate::store::work_memory::invalidate_missing_sources(db).await?;
    let episodes: Vec<crate::store::episodes::PersonalEpisode> = sqlx::query_as(
        "SELECT e.* FROM personal_episodes e WHERE e.chat_id=? AND EXISTS(
          SELECT 1 FROM deleted_messages d WHERE d.batch=? AND
          ((json_array_length(e.source_seqs)=0 AND d.seq BETWEEN e.seq_start AND e.seq_end)
           OR EXISTS(SELECT 1 FROM json_each(e.source_seqs) s WHERE s.value=d.seq)))",
    )
    .bind(chat)
    .bind(batch)
    .fetch_all(&mut *db)
    .await?;
    for ep in episodes {
        // An undo restores the conversation, not an automatically distilled
        // projection that may have since been forgotten or corrected.
        if ep.source_seqs.is_empty() {
            sqlx::query(
                "INSERT INTO deleted_history_links(batch,kind,link_id,data) VALUES(?,'episode',?,?)",
            )
            .bind(batch)
            .bind(&ep.id)
            .bind(serde_json::to_string(&ep)?)
            .execute(&mut *db)
            .await?;
        }
        sqlx::query("DELETE FROM personal_episodes WHERE id=? AND chat_id=?")
            .bind(&ep.id)
            .bind(chat)
            .execute(&mut *db)
            .await?;
    }
    Ok(batch)
}

pub(super) async fn undo(db: &mut SqliteConnection, chat: &str, batch: i64) -> Result<Vec<i64>> {
    if latest(db, chat).await?.is_none_or(|b| b.id != batch) {
        return Err(Fault::conflict(
            "this deletion is no longer the latest in this chat",
        ));
    }
    sqlx::query(
        "INSERT INTO messages(seq,chat_id,run_id,item,created_at)
          SELECT seq,?,run_id,item,created_at FROM deleted_messages WHERE batch=? AND partial=0",
    )
    .bind(chat)
    .bind(batch)
    .execute(&mut *db)
    .await?;
    let partials: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM deleted_messages WHERE batch=? AND partial=1")
            .bind(batch)
            .fetch_one(&mut *db)
            .await?;
    let updated = sqlx::query(
        "UPDATE messages SET item=d.item FROM deleted_messages d
          WHERE d.batch=? AND d.partial=1 AND messages.chat_id=? AND messages.seq=d.seq",
    )
    .bind(batch)
    .bind(chat)
    .execute(&mut *db)
    .await?;
    if updated.rows_affected() != partials as u64 {
        return Err(stale());
    }
    sqlx::query(
        "UPDATE inputs SET item=d.item,message_seq=d.message_seq,rewound=0,deleted_item_hash=NULL
        FROM deleted_inputs d WHERE d.batch=? AND d.seq=inputs.seq",
    )
    .bind(batch)
    .execute(&mut *db)
    .await?;
    sqlx::query(
        "INSERT INTO calls(seq,id,run_id,call,state,approved,wait_task,output)
        SELECT seq,id,run_id,call,state,approved,wait_task,output FROM deleted_calls WHERE batch=?",
    )
    .bind(batch)
    .execute(&mut *db)
    .await?;
    sqlx::query("INSERT INTO approvals(id,call_id,run_id,detail,state,answer,created_at,resolved_at)
        SELECT id,call_id,run_id,detail,state,answer,created_at,resolved_at FROM deleted_approvals WHERE batch=?")
        .bind(batch).execute(&mut *db).await?;

    // Provider state created after the edit no longer matches the restored prefix.
    sqlx::query(
        "UPDATE messages SET item=json_set(item,'$.provider_items',json_array())
         WHERE chat_id=? AND seq>(SELECT tail_seq FROM chat_deletions WHERE id=?)
          AND json_extract(item,'$.type')='assistant' AND json_array_length(item,'$.provider_items')>0",
    ).bind(chat).bind(batch).execute(&mut *db).await?;
    // Restore only the envelopes captured with the original prefix. Later
    // turns use their structured text and tool exchange on the rebuilt prefix.
    sqlx::query(
        "UPDATE messages SET item=json_set(item,'$.provider_items',json(l.data))
         FROM deleted_history_links l WHERE l.batch=? AND l.kind='provider'
           AND messages.chat_id=? AND messages.seq=CAST(l.link_id AS INTEGER)",
    )
    .bind(batch)
    .bind(chat)
    .execute(&mut *db)
    .await?;

    // Later task/plan changes win. Never overwrite work done after deletion.
    sqlx::query("UPDATE tasks SET result_message_seq=json_extract(l.data,'$.seq')
        FROM deleted_history_links l WHERE l.batch=? AND l.kind='task' AND tasks.id=l.link_id
         AND tasks.active_run_id IS json_extract(l.data,'$.run') AND tasks.updated_at=json_extract(l.data,'$.ts')
         AND tasks.result_message_seq IS NULL")
        .bind(batch).execute(&mut *db).await?;
    sqlx::query("INSERT OR IGNORE INTO chat_plans(chat_id,run_id,explanation,items,updated_at)
        SELECT ?,json_extract(data,'$.run'),json_extract(data,'$.text'),json_extract(data,'$.items'),
            json_extract(data,'$.ts') FROM deleted_history_links WHERE batch=? AND kind='plan'")
        .bind(chat).bind(batch).execute(&mut *db).await?;
    let episodes: Vec<String> = sqlx::query_scalar(
        "SELECT data FROM deleted_history_links WHERE batch=? AND kind='episode'",
    )
    .bind(batch)
    .fetch_all(&mut *db)
    .await?;
    for raw in episodes {
        let ep: crate::store::episodes::PersonalEpisode = serde_json::from_str(&raw)?;
        if !ep.source_seqs.is_empty() { continue; }
        sqlx::query("INSERT INTO personal_episodes(id,chat_id,topic,entities,summary,status,seq_start,seq_end,created_at,updated_at,manual)
            VALUES(?,?,?,?,?,?,?,?,?,?,?)")
            .bind(&ep.id).bind(chat).bind(&ep.topic).bind(serde_json::to_string(&ep.entities)?)
            .bind(&ep.summary).bind(&ep.status).bind(ep.seq_start).bind(ep.seq_end)
            .bind(ep.created_at).bind(ep.updated_at).bind(ep.manual).execute(&mut *db).await?;
        crate::store::episodes::sync_episode_fts_upsert(db, &ep).await?;
    }
    sqlx::query("UPDATE chats SET read_seq=MAX(read_seq,(SELECT read_seq FROM chat_deletions WHERE id=?)) WHERE id=?")
        .bind(batch).bind(chat).execute(&mut *db).await?;
    let recent = super::activity::restore(db, chat, batch).await?;
    sqlx::query("DELETE FROM chat_deletions WHERE chat_id=? AND id=?")
        .bind(chat)
        .bind(batch)
        .execute(&mut *db)
        .await?;
    Ok(recent)
}
