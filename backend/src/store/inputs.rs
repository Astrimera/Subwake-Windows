use super::{
    Store,
    events::{append, run_event},
};
use crate::error::Result;
use crate::types::{Item, Run, now};
use serde::Serialize;
use serde_json::json;
use sqlx::SqliteConnection;

#[derive(Serialize, sqlx::FromRow)]
pub struct InputReceipt {
    pub seq: i64,
    pub run_id: String,
    pub request_id: String,
    #[sqlx(json)]
    pub item: Item,
    pub user_authored: bool,
    pub state: String,
    pub message_seq: Option<i64>,
    pub created_at: i64,
}

impl Store {
    pub async fn inputs(
        &self,
        chat: &str,
        before: Option<i64>,
        limit: i64,
    ) -> Result<Vec<InputReceipt>> {
        self.chat(chat).await?;
        let mut rows = sqlx::query_as(
            "SELECT i.seq,i.run_id,i.request_key AS request_id,
            i.item,i.user_authored,i.message_seq,i.created_at,CASE
                WHEN i.message_seq IS NOT NULL THEN 'applied'
                WHEN r.state IN ('succeeded','failed','cancelled') THEN 'closed'
                ELSE 'pending' END AS state
            FROM inputs i JOIN runs r ON r.id=i.run_id
            WHERE r.chat_id=? AND i.seq<? ORDER BY i.seq DESC LIMIT ?",
        )
        .bind(chat)
        .bind(before.unwrap_or(i64::MAX))
        .bind(limit.clamp(1, 300))
        .fetch_all(&self.pool)
        .await?;
        rows.reverse();
        Ok(rows)
    }
}

pub(super) async fn enqueue(
    db: &mut SqliteConnection,
    run: &Run,
    request_id: &str,
    item: &str,
    user_authored: bool,
) -> Result<()> {
    let result = sqlx::query(
        "INSERT INTO inputs(run_id,request_key,item,user_authored,created_at) VALUES(?,?,?,?,?)",
    )
    .bind(&run.id)
    .bind(request_id)
    .bind(item)
    .bind(user_authored)
    .bind(now())
    .execute(&mut *db)
    .await?;
    run_event(
        db,
        run,
        "input.accepted",
        json!({"input_seq":result.last_insert_rowid(),"request_id":request_id}),
    )
    .await?;
    Ok(())
}

pub(super) async fn apply_inputs(db: &mut SqliteConnection, run: &Run) -> Result<bool> {
    apply_pending(db, run, false).await
}

pub(super) async fn preserve_notices(db: &mut SqliteConnection, run: &Run) -> Result<()> {
    apply_pending(db, run, true).await.map(|_| ())
}

async fn apply_pending(db: &mut SqliteConnection, run: &Run, notices_only: bool) -> Result<bool> {
    let rows: Vec<(i64, String)> = sqlx::query_as(
        "SELECT seq,item FROM inputs WHERE run_id=? AND message_seq IS NULL
           AND (NOT ? OR (user_authored=0 AND json_extract(item,'$.type')='notice'))
         ORDER BY seq",
    )
    .bind(&run.id)
    .bind(notices_only)
    .fetch_all(&mut *db)
    .await?;
    for (seq, item) in &rows {
        let message = append(db, &run.chat_id, Some(run), &serde_json::from_str(item)?).await?;
        sqlx::query("UPDATE inputs SET message_seq=? WHERE seq=?")
            .bind(message)
            .bind(seq)
            .execute(&mut *db)
            .await?;
        run_event(
            db,
            run,
            "input.applied",
            json!({"input_seq":seq,"message_seq":message}),
        )
        .await?;
    }
    Ok(!rows.is_empty())
}
