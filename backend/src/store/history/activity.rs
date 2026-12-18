//! Keep the activity feed in sync without replaying old notifications on undo.
//! Leave a cursor placeholder until normal event pruning; restore only rows
//! that have not aged out. Model usage and run lifecycle events stay intact.
use crate::error::Result;
use sqlx::SqliteConnection;

pub(super) async fn hide(db: &mut SqliteConnection, chat: &str, batch: i64) -> Result<Vec<i64>> {
    sqlx::query(
        "INSERT INTO deleted_history_links(batch,kind,link_id,data)
         SELECT ?1,'activity',CAST(e.seq AS TEXT),json_object('kind',e.kind,'data',e.data)
         FROM events e WHERE e.chat_id=?2 AND (
             (e.kind='message.appended' AND json_extract(e.data,'$.message_seq') IN
                (SELECT seq FROM deleted_messages WHERE batch=?1 AND partial=0))
          OR (e.kind IN ('input.applied','input.accepted') AND json_extract(e.data,'$.input_seq') IN
                (SELECT seq FROM deleted_inputs WHERE batch=?1))
          OR (e.kind IN ('tool.started','tool.completed','approval.requested') AND json_extract(e.data,'$.call_id') IN
                (SELECT id FROM deleted_calls WHERE batch=?1))
          OR (e.kind='approval.resolved' AND json_extract(e.data,'$.approval_id') IN
                (SELECT id FROM deleted_approvals WHERE batch=?1))
          OR (e.kind='plan.updated' AND e.run_id IN
                (SELECT run_id FROM deleted_calls WHERE batch=?1 AND json_extract(call,'$.name')='update_plan')
              AND (SELECT json_extract(done.data,'$.call_id') FROM events done
                   WHERE done.chat_id=e.chat_id AND done.run_id=e.run_id AND done.kind='tool.completed'
                     AND done.seq>e.seq AND json_extract(done.data,'$.name')='update_plan'
                   ORDER BY done.seq LIMIT 1) IN (SELECT id FROM deleted_calls WHERE batch=?1))
         )",
    )
    .bind(batch)
    .bind(chat)
    .execute(&mut *db)
    .await?;
    sqlx::query(
        "UPDATE events SET kind='history.omitted',data='{}' WHERE chat_id=? AND seq IN (
           SELECT CAST(link_id AS INTEGER) FROM deleted_history_links WHERE batch=? AND kind='activity')",
    )
    .bind(chat)
    .bind(batch)
    .execute(&mut *db)
    .await?;
    recent(db, batch).await
}

pub(super) async fn restore(db: &mut SqliteConnection, chat: &str, batch: i64) -> Result<Vec<i64>> {
    sqlx::query(
        "UPDATE events SET kind=json_extract(l.data,'$.kind'),data=json_extract(l.data,'$.data')
         FROM deleted_history_links l WHERE l.batch=? AND l.kind='activity' AND events.chat_id=?
           AND events.kind='history.omitted' AND events.seq=CAST(l.link_id AS INTEGER)",
    )
    .bind(batch)
    .bind(chat)
    .execute(&mut *db)
    .await?;
    recent(db, batch).await
}

// The desktop Inspector only buffers the latest 120 events. Never attach a
// full transcript or a copy of deleted tool arguments to an SSE frame.
async fn recent(db: &mut SqliteConnection, batch: i64) -> Result<Vec<i64>> {
    Ok(sqlx::query_scalar(
        "SELECT CAST(link_id AS INTEGER) FROM deleted_history_links
         WHERE batch=? AND kind='activity' ORDER BY 1 DESC LIMIT 120",
    )
    .bind(batch)
    .fetch_all(db)
    .await?)
}
