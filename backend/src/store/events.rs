use super::Store;
use crate::error::{Fault, Result};
use crate::types::{Event, Item, Message, Run, now};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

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
    data: Value,
) -> Result<i64> {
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
    let run_id = run.map(|r| r.id.as_str());
    let seq = insert_message(db, chat, run_id, item, now()).await?;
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
        let mut message: Message = sqlx::query_as("SELECT * FROM messages WHERE chat_id=? AND seq=?")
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
            sqlx::query_as("SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT ?")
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

    pub async fn messages(
        &self,
        chat: &str,
        before: Option<i64>,
        limit: i64,
    ) -> Result<Vec<Message>> {
        self.chat(chat).await?;
        self.message_range(chat, 0, before.unwrap_or(i64::MAX), limit.clamp(1, 300))
            .await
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
