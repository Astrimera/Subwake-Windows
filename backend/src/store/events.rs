use super::Store;
use crate::error::{Fault, Result};
use crate::types::{Event, Item, Message, Run, now};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::SqliteConnection;

macro_rules! context_events {
    () => {
        "kind IN ('model.completed','context.compacted','chat.rewound','chat.messages_deleted','chat.messages_restored')
         AND NOT (kind='chat.rewound' AND COALESCE(json_extract(data,'$.mode'),'')='files')
         AND COALESCE(json_extract(data,'$.silent'),0)=0"
    };
}

fn context_measurement(kind: &str, raw: &str) -> Result<Value> {
    let data: Value = serde_json::from_str(raw)?;
    let usage = &data["usage"];
    let used = data["tokens_after"]
        .as_u64()
        .or_else(|| usage["total_tokens"].as_u64())
        .or_else(|| {
            let input = usage["input_tokens"]
                .as_u64()
                .or_else(|| usage["prompt_tokens"].as_u64())?;
            let output = usage["output_tokens"]
                .as_u64()
                .or_else(|| usage["completion_tokens"].as_u64())
                .unwrap_or_default();
            Some(input.saturating_add(output))
        });
    if used.is_none() && (kind != "model.completed" || !data["model_id"].is_string()) {
        return Ok(Value::Null);
    }
    let mut value = json!({"model_id":data["model_id"].as_str(), "used":used, "estimated":kind!="model.completed"});
    if matches!(kind, "chat.messages_deleted" | "chat.messages_restored") {
        value["history_only"] = json!(true);
    }
    Ok(value)
}

// Keep one sanitized measurement per chat affected by this trim. This is
// deliberately off the per-turn path. A rewind supersedes the older value
// even if it has no replacement estimate yet.
async fn archive_context_windows(db: &mut SqliteConnection, cutoff: i64) -> Result<()> {
    let rows = sqlx::query_as::<_, (String, String, String)>(concat!(
        "SELECT chat_id,kind,data FROM events WHERE seq IN (
             SELECT MAX(seq) FROM events WHERE seq<=? AND chat_id IS NOT NULL AND ",
        context_events!(),
        " GROUP BY chat_id)"
    ))
    .bind(cutoff)
    .fetch_all(&mut *db)
    .await?;
    for (chat, kind, raw) in rows {
        let value = context_measurement(&kind, &raw)?;
        sqlx::query(
            "INSERT INTO archived_context_windows(chat_id,history_revision,measurement)
             SELECT id,history_revision,? FROM chats WHERE id=?
             ON CONFLICT(chat_id) DO UPDATE SET history_revision=excluded.history_revision,
               measurement=excluded.measurement",
        )
        .bind(value.to_string())
        .bind(chat)
        .execute(&mut *db)
        .await?;
    }
    Ok(())
}

/// High-frequency streaming event dispatched directly over an in-memory
/// broadcast channel to connected SSE clients without opening a SQLite
/// write transaction per chunk. Intentionally omits `seq` so durable SSE
/// cursors (`Last-Event-ID`) remain aligned strictly with persisted events.
#[derive(Clone, Debug, Serialize)]
pub struct EphemeralEvent {
    pub kind: String,
    pub chat_id: Option<String>,
    pub run_id: Option<String>,
    pub task_id: Option<String>,
    pub data: Value,
    pub created_at: i64,
    pub ephemeral: bool,
}

pub(crate) async fn event(
    db: &mut SqliteConnection,
    kind: &str,
    chat_id: Option<&str>,
    run_id: Option<&str>,
    task_id: Option<&str>,
    data: Value,
) -> Result<i64> {
    let result = sqlx::query(
        "INSERT INTO events(kind,chat_id,run_id,task_id,data,created_at)
                            VALUES(?,?,?,?,?,?)",
    )
    .bind(kind)
    .bind(chat_id)
    .bind(run_id)
    .bind(task_id)
    .bind(data.to_string())
    .bind(now())
    .execute(db)
    .await?;
    Ok(result.last_insert_rowid())
}

pub(crate) async fn run_event(
    db: &mut SqliteConnection,
    run: &Run,
    kind: &str,
    mut data: Value,
) -> Result<i64> {
    // Persist the route with the transition. A reconnect may replay this
    // event after the plan has been changed or the binding retired.
    if matches!(kind, "run.state" | "approval.requested")
        && (crate::im_channels::local_delivery_in(db, &run.id).await?
            || (kind == "run.state"
                && data["state"] == "succeeded"
                && run.chat_id == "top"
                && verified_work_card(db, &run.id).await?))
        && let Some(fields) = data.as_object_mut()
    {
        fields.insert("local_delivery".into(), Value::Bool(true));
    }
    event(
        db,
        kind,
        Some(&run.chat_id),
        Some(&run.id),
        run.task_id.as_deref(),
        data,
    )
    .await
}

// A coordinator may verify evidence directly in a user turn. Suppress only
// the redundant desktop completion popup for that exact delivery. Asking a
// question or replying on the originating channel remains ordinary behavior.
async fn verified_work_card(db: &mut SqliteConnection, run_id: &str) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM calls c
           JOIN commitment_deliveries d ON d.cid=json_extract(c.output,'$.commitment.id')
            AND d.bound_rev=json_extract(c.output,'$.commitment.rev')
            AND d.change_seq=json_extract(c.output,'$.commitment.change_seq')
           WHERE c.run_id=? AND c.state='done' AND json_extract(c.call,'$.name')='manage_commitment'
             AND json_extract(c.output,'$.ok')=1 AND json_extract(c.output,'$.action')='verify'
             AND d.kind='work' AND d.superseded_at IS NULL)",
    )
    .bind(run_id)
    .fetch_one(db)
    .await?)
}

pub(crate) async fn insert_message(
    db: &mut SqliteConnection,
    chat: &str,
    run_id: Option<&str>,
    item: &Item,
    created_at: i64,
) -> Result<i64> {
    let mut public = item.clone();
    super::secret_history::redact_item(&mut public);
    let result =
        sqlx::query("INSERT INTO messages(chat_id,run_id,item,created_at) VALUES(?,?,?,?)")
            .bind(chat)
            .bind(run_id)
            .bind(serde_json::to_string(&public)?)
            .bind(created_at)
            .execute(db)
            .await?;
    Ok(result.last_insert_rowid())
}

pub(crate) async fn append(
    db: &mut SqliteConnection,
    chat: &str,
    run: Option<&Run>,
    item: &Item,
) -> Result<i64> {
    append_at(db, chat, run, item, now()).await
}

pub(crate) async fn append_at(
    db: &mut SqliteConnection,
    chat: &str,
    run: Option<&Run>,
    item: &Item,
    created_at: i64,
) -> Result<i64> {
    let run_id = run.map(|r| r.id.as_str());
    let seq = insert_message(db, chat, run_id, item, created_at).await?;
    sqlx::query("UPDATE chats SET updated_at=? WHERE id=?")
        .bind(now())
        .bind(chat)
        .execute(&mut *db)
        .await?;
    event(
        db,
        "message.appended",
        Some(chat),
        run_id,
        run.and_then(|r| r.task_id.as_deref()),
        json!({"message_seq":seq}),
    )
    .await?;
    Ok(seq)
}

impl Store {
    pub async fn message(&self, chat: &str, sequence: i64) -> Result<Message> {
        let mut message: Message =
            sqlx::query_as("SELECT * FROM messages WHERE chat_id=? AND seq=?")
                .bind(chat)
                .bind(sequence)
                .fetch_optional(&self.pool)
                .await?
                .ok_or_else(|| Fault::missing("message in this chat"))?;
        super::secret_history::redact_item(&mut message.item);
        Ok(message)
    }

    pub async fn events(&self, after: i64, limit: i64) -> Result<Vec<Event>> {
        Ok(
            sqlx::query_as("SELECT * FROM events WHERE seq>? AND kind!='history.omitted' ORDER BY seq LIMIT ?")
                .bind(after)
                .bind(limit.clamp(1, 500))
                .fetch_all(&self.pool)
                .await?,
        )
    }

    pub async fn emit_run(&self, run: &Run, kind: &str, data: Value) -> Result<()> {
        let mut tx = self.write().await?;
        run_event(&mut tx, run, kind, data).await?;
        self.commit(tx).await
    }

    /// Broadcast a high-frequency live event (e.g. `model.delta`,
    /// `model.reasoning`, `turn.diff`) directly to connected SSE streams
    /// without contending on SQLite's write lock or bloating the `events` table.
    pub fn emit_ephemeral(&self, run: &Run, kind: &str, data: Value) {
        let _ = self.live_events.send(EphemeralEvent {
            kind: kind.to_owned(),
            chat_id: Some(run.chat_id.clone()),
            run_id: Some(run.id.clone()),
            task_id: run.task_id.clone(),
            data,
            created_at: now(),
            ephemeral: true,
        });
    }

    pub fn emit_ephemeral_ids(
        &self,
        chat_id: Option<&str>,
        run_id: Option<&str>,
        kind: &str,
        data: Value,
    ) {
        let _ = self.live_events.send(EphemeralEvent {
            kind: kind.to_owned(),
            chat_id: chat_id.map(str::to_owned),
            run_id: run_id.map(str::to_owned),
            task_id: None,
            data,
            created_at: now(),
            ephemeral: true,
        });
    }

    /// Retain at most `keep` most recent durable events to prevent unbounded DB growth.
    pub(crate) async fn prune_old_events(&self, keep: i64) -> Result<u64> {
        let keep = keep.max(1_000);
        let max_seq: Option<i64> = sqlx::query_scalar("SELECT MAX(seq) FROM events")
            .fetch_one(&self.pool)
            .await?;
        let Some(max_seq) = max_seq else {
            return Ok(0);
        };
        let cutoff = max_seq.saturating_sub(keep);
        if cutoff <= 0 {
            return Ok(0);
        }
        let mut tx = self.write().await?;
        archive_context_windows(&mut tx, cutoff).await?;
        let deleted = sqlx::query("DELETE FROM events WHERE seq <= ?")
            .bind(cutoff)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        tx.commit().await?;
        Ok(deleted)
    }

    /// Append a system context notice to a chat without mutating top-level prompt prefixes.
    pub async fn append_system_notice(&self, run: &Run, text: String) -> Result<i64> {
        let mut tx = self.write().await?;
        let seq = append(&mut tx, &run.chat_id, Some(run), &Item::Notice { text }).await?;
        self.commit(tx).await?;
        Ok(seq)
    }

    /// Return only counters for the latest window, never cumulative billing
    /// usage or the private contents of a compaction checkpoint.
    pub(crate) async fn latest_context_usage(&self, chat: &str) -> Result<Value> {
        let row: Option<(String, String)> = sqlx::query_as(concat!(
            "SELECT kind,data FROM events WHERE chat_id=? AND ",
            context_events!(),
            " ORDER BY seq DESC LIMIT 1"
        ))
        .bind(chat)
        .fetch_optional(&self.pool)
        .await?;
        if let Some((kind, data)) = row {
            return context_measurement(&kind, &data);
        }
        let archived: Option<String> = sqlx::query_scalar(
            "SELECT measurement FROM archived_context_windows w JOIN chats c
             ON c.id=w.chat_id AND c.history_revision=w.history_revision WHERE c.id=?",
        )
        .bind(chat)
        .fetch_optional(&self.pool)
        .await?;
        Ok(archived.as_deref().map(serde_json::from_str).transpose()?.unwrap_or(Value::Null))
    }

    pub async fn messages(
        &self,
        chat: &str,
        before: Option<i64>,
        limit: i64,
    ) -> Result<Vec<Message>> {
        self.chat(chat).await?;
        self.message_range(chat, 0, before.unwrap_or(i64::MAX), limit.clamp(1, 1000))
            .await
    }

    /// Fetch human-visible conversation turns (user messages and non-empty assistant replies,
    /// optionally notices) directly in SQL, skipping tool rows and empty-text tool-call turns.
    /// Returns `(messages_in_chronological_order, has_more)`.
    pub async fn visible_messages(
        &self,
        chat: &str,
        before: Option<i64>,
        limit: i64,
        include_notices: bool,
    ) -> Result<(Vec<Message>, bool)> {
        self.chat(chat).await?;
        let cap = limit.clamp(1, 50);
        let mut rows: Vec<Message> = sqlx::query_as(
            "SELECT m.* FROM messages m
             LEFT JOIN runs r ON r.id=m.run_id
             WHERE m.chat_id=? AND m.seq<? AND COALESCE(r.silent, 0)=0
               AND (
                 (json_extract(m.item,'$.type')='user' AND trim(COALESCE(json_extract(m.item,'$.text'),''))!='')
                 OR (json_extract(m.item,'$.type')='assistant' AND trim(COALESCE(json_extract(m.item,'$.text'),''))!='')
                 OR (?=1 AND json_extract(m.item,'$.type')='notice' AND trim(COALESCE(json_extract(m.item,'$.text'),''))!='')
               )
             ORDER BY m.seq DESC LIMIT ?",
        )
        .bind(chat)
        .bind(before.unwrap_or(i64::MAX))
        .bind(i64::from(include_notices))
        .bind(cap + 1)
        .fetch_all(&self.pool)
        .await?;
        let has_more = rows.len() > cap as usize;
        if has_more {
            rows.truncate(cap as usize);
        }
        rows.reverse();
        for message in &mut rows {
            super::secret_history::redact_item(&mut message.item);
        }
        Ok((rows, has_more))
    }

    /// Fetch all non-empty human-visible assistant replies produced by a specific run.
    pub async fn run_visible_replies_text(&self, run_id: &str) -> Result<Vec<String>> {
        let mut rows: Vec<String> = sqlx::query_scalar(
            "SELECT json_extract(item,'$.text') FROM messages
             WHERE run_id=? AND json_extract(item,'$.type')='assistant'
               AND trim(COALESCE(json_extract(item,'$.text'),''))!=''
             ORDER BY seq DESC LIMIT 32",
        )
        .bind(run_id)
        .fetch_all(&self.pool)
        .await?;
        rows.reverse();
        Ok(rows
            .into_iter()
            .map(|t| {
                let clean = super::secret_history::scrub_inline_secrets(&t).unwrap_or(t);
                clean.trim().chars().take(2000).collect()
            })
            .collect())
    }

    pub(crate) async fn message_range(
        &self,
        chat: &str,
        after: i64,
        before: i64,
        limit: i64,
    ) -> Result<Vec<Message>> {
        let mut messages: Vec<Message> = sqlx::query_as(
            "SELECT * FROM (
                SELECT m.* FROM messages m
                LEFT JOIN runs r ON r.id=m.run_id
                WHERE m.chat_id=? AND m.seq>? AND m.seq<? AND COALESCE(r.silent, 0)=0
                ORDER BY m.seq DESC LIMIT ?
             ) ORDER BY seq",
        )
        .bind(chat)
        .bind(after)
        .bind(before)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        for message in &mut messages {
            super::secret_history::redact_item(&mut message.item);
        }
        Ok(messages)
    }

    /// Fetch the earliest messages in `(after, before)` in chronological order.
    /// Compaction uses this so long backlogs fold from the beginning instead of
    /// skipping early messages.
    pub(crate) async fn message_range_asc(
        &self,
        chat: &str,
        after: i64,
        before: i64,
        limit: i64,
    ) -> Result<Vec<Message>> {
        let mut messages: Vec<Message> = sqlx::query_as(
            "SELECT m.* FROM messages m
             LEFT JOIN runs r ON r.id=m.run_id
             WHERE m.chat_id=? AND m.seq>? AND m.seq<? AND COALESCE(r.silent, 0)=0
             ORDER BY m.seq ASC LIMIT ?",
        )
        .bind(chat)
        .bind(after)
        .bind(before)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        for message in &mut messages {
            super::secret_history::redact_item(&mut message.item);
        }
        Ok(messages)
    }
}
