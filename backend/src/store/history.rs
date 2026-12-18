//! Delete an inclusive chat interval. Keep the undo stack separate from live
//! transcript queries and invalidate derived state on both delete and restore.
mod activity;
mod journal;
mod range;
#[cfg(test)]
mod tests;

use super::{event, require_chat};
use crate::error::{Fault, Result};
use crate::types::now;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::SqliteConnection;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DeleteMessages {
    range: range::Range,
    history_revision: i64,
    confirmation: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Undo {
    batch_id: i64,
    history_revision: i64,
}

pub(crate) enum Action {
    Delete(DeleteMessages),
    Undo(Undo),
}

fn stale() -> Fault {
    Fault::conflict("chat history changed; select the messages again")
}

pub(crate) async fn status(db: &mut SqliteConnection, id: &str) -> Result<Value> {
    let chat = require_chat(db, id).await?;
    Ok(
        json!({"chat_id":id, "history_revision":chat.history_revision, "undo":journal::latest(db,id).await?}),
    )
}

/// Caller owns the SQLite writer until in-memory caches are evicted too.
/// A new turn cannot start against the pre-edit session in between.
pub(crate) async fn change(db: &mut SqliteConnection, id: &str, action: Action) -> Result<Value> {
    let chat = require_chat(db, id).await?;
    let revision = match &action {
        Action::Delete(req) => req.history_revision,
        Action::Undo(req) => req.history_revision,
    };
    if revision != chat.history_revision {
        return Err(stale());
    }
    if chat.archived {
        return Err(Fault::conflict(
            "unarchive the chat before deleting messages",
        ));
    }
    let busy: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM runs WHERE chat_id=?
         AND state NOT IN ('succeeded','failed','cancelled'))",
    )
    .bind(id)
    .fetch_one(&mut *db)
    .await?;
    if busy {
        return Err(Fault::conflict(
            "stop or finish active runs before editing history",
        ));
    }
    let (kind, batch, recent) = match action {
        Action::Delete(req) => {
            let edit = range::resolve(db, id, req.range).await?;
            let confirmation = edit.confirmation(id, revision)?;
            match req.confirmation {
                None => {
                    return Ok(json!({
                        "preview":true,"chat_id":id,"history_revision":revision,
                        "message_count":edit.messages,"tool_count":edit.tools,"paired":edit.paired,
                        "confirmation":confirmation,
                    }));
                }
                Some(expected) if expected != confirmation => return Err(stale()),
                _ => {}
            }
            let batch = journal::remove(db, id, &edit).await?;
            let recent = activity::hide(db, id, batch).await?;
            ("chat.messages_deleted", batch, recent)
        }
        Action::Undo(req) => {
            let recent = journal::undo(db, id, req.batch_id).await?;
            ("chat.messages_restored", req.batch_id, recent)
        }
    };
    sqlx::query("DELETE FROM summaries WHERE chat_id=?")
        .bind(id)
        .execute(&mut *db)
        .await?;
    let reset_sessions = reset_cli_history(db, id).await?;
    let next: i64 = sqlx::query_scalar(
        "UPDATE chats SET history_revision=history_revision+1,updated_at=MAX(updated_at+1,?),
           read_seq=COALESCE((SELECT MAX(m.seq) FROM messages m WHERE m.chat_id=chats.id AND m.seq<=chats.read_seq),0)
         WHERE id=? RETURNING history_revision",
    )
    .bind(now())
    .bind(id)
    .fetch_one(&mut *db)
    .await?;

    // No model call on editing. Estimate only the retained transcript bytes;
    // system instructions, tool definitions and media are added at request time.
    // Opaque reasoning envelopes can dwarf the actual text and repeat it.
    let bytes: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(length(CAST(CASE WHEN json_extract(m.item,'$.type')='assistant'
              THEN json_remove(m.item,'$.provider_items') ELSE m.item END AS BLOB))),0) FROM messages m
         LEFT JOIN runs r ON r.id=m.run_id WHERE m.chat_id=? AND COALESCE(r.silent,0)=0",
    )
    .bind(id)
    .fetch_one(&mut *db)
    .await?;
    let tokens = crate::codex_mode::truncate::approx_tokens_from_bytes(bytes as usize);
    let last: Option<String> = sqlx::query_scalar(
        "SELECT model_id FROM runs WHERE chat_id=? AND silent=0 ORDER BY seq DESC LIMIT 1",
    )
    .bind(id)
    .fetch_optional(&mut *db)
    .await?;
    let outcome = json!({
        "chat_id":id, "history_revision":next, "batch_id":batch,
        "model_id":chat.settings.model_id.or(last), "reset_sessions":reset_sessions,
        "tokens_after":tokens, "undo":journal::latest(db,id).await?,
        "activity":{"hidden":kind=="chat.messages_deleted","seqs":recent},
    });
    event(db, kind, Some(id), None, None, outcome.clone()).await?;
    Ok(outcome)
}

pub(super) async fn reset_cli_history(db: &mut SqliteConnection, id: &str) -> Result<u64> {
    let deleted = sqlx::query(
        "DELETE FROM acp_sessions WHERE task_id=? OR
        task_id IN (SELECT id FROM tasks WHERE target_chat_id=?)",
    )
    .bind(format!("chat:{id}"))
    .bind(id)
    .execute(db)
    .await?;
    Ok(deleted.rows_affected())
}
