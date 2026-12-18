//! Read the coordinator's independent candidate sets in one SQLite snapshot.
//! Never read an unapplied input body or material from the undo journal.
use super::RECENT_MESSAGE_FETCH_LIMIT;
use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::{Item, Message, Run};
use futures::TryStreamExt;

pub(super) struct Snapshot {
    pub messages: Vec<Message>,
    pub through: i64,
    pub report: Option<i64>,
    pub cut: Option<i64>,
}

pub(super) async fn load(store: &Store, run: &Run, budget: usize) -> Result<Snapshot> {
    let mut tx = store.pool.begin().await?;
    let db = &mut *tx;
    let mut messages: Vec<Message> = sqlx::query_as(
        "SELECT * FROM messages WHERE run_id=? AND chat_id=? ORDER BY seq DESC LIMIT ?",
    )
    .bind(&run.id)
    .bind(&run.chat_id)
    .bind(RECENT_MESSAGE_FETCH_LIMIT + 1)
    .fetch_all(&mut *db)
    .await?;
    let cut = if messages.len() > RECENT_MESSAGE_FETCH_LIMIT as usize {
        messages.pop().map(|m| m.seq)
    } else {
        None
    };
    let report: Option<i64> = sqlx::query_scalar(
        "SELECT MAX(m.seq) FROM inputs i JOIN messages m ON m.seq=i.message_seq AND m.run_id=i.run_id
         WHERE i.run_id=? AND m.chat_id=? AND i.user_authored=0 AND i.rewound=0
         AND i.request_key GLOB 'delegation-report:*' AND json_extract(m.item,'$.type')='notice'",
    ).bind(&run.id).bind(&run.chat_id).fetch_one(&mut *db).await?;
    if let Some(end) = cut {
        // The raw tool trace is bounded, but a long tool chain must not change
        // which user corrections are in force. Stream these within the real budget.
        let mut earlier = sqlx::query_as::<_, Message>(
            "SELECT * FROM messages WHERE run_id=? AND chat_id=? AND seq<=?
             AND (json_extract(item,'$.type')='user' OR seq=?) ORDER BY seq",
        )
        .bind(&run.id)
        .bind(&run.chat_id)
        .bind(end)
        .bind(report)
        .fetch(&mut *db);
        let mut remaining = budget;
        while let Some(m) = earlier.try_next().await? {
            remaining = remaining
                .checked_sub(super::item_content_bytes(&m.item))
                .ok_or_else(|| {
                    Fault::invalid("Earlier coordinator inputs exceed the selected model window")
                })?;
            messages.push(m);
        }
    }

    // Keep the prior page independent of the growing active trace. The bounded
    // dialogue page can be all progress, so fetch its nearest user separately.
    let prior: Vec<Message> = sqlx::query_as(
        "SELECT m.* FROM messages m LEFT JOIN runs r ON r.id=m.run_id
         WHERE m.chat_id=? AND m.run_id IS NOT ? AND COALESCE(r.silent,0)=0
         AND (json_extract(m.item,'$.type') IN ('user','notice') OR
              (json_extract(m.item,'$.type')='assistant' AND trim(json_extract(m.item,'$.text'))<>''))
         ORDER BY m.seq DESC LIMIT 64",
    ).bind(&run.chat_id).bind(&run.id).fetch_all(&mut *db).await?;
    let start = messages.iter().map(|m| m.seq).min().unwrap_or(i64::MAX);
    // A worker might report after many progress messages in another task.
    // Keep an intervening correction even if a newer ordinary turn follows it.
    let foreign: Vec<Message> = sqlx::query_as(
        "SELECT m.* FROM messages m LEFT JOIN runs r ON r.id=m.run_id
         WHERE m.chat_id=? AND m.run_id IS NOT ? AND COALESCE(r.silent,0)=0
         AND json_extract(m.item,'$.type')='user' ORDER BY m.seq DESC LIMIT ?",
    )
    .bind(&run.chat_id)
    .bind(&run.id)
    .bind(if prior.iter().any(|m| m.seq > start) {
        super::MAX_RECENT_HUMAN_TURNS as i64
    } else {
        1
    })
    .fetch_all(&mut *db)
    .await?;
    messages.extend(
        foreign
            .into_iter()
            .enumerate()
            .filter_map(|(pos, m)| (pos == 0 || m.seq > start).then_some(m)),
    );
    messages.extend(prior);
    let previous = messages
        .iter()
        .filter(|m| m.run_id.as_deref() != Some(&run.id) && matches!(m.item, Item::User { .. }))
        .max_by_key(|m| m.seq);
    if let Some(user) = previous
        && let Some(id) = &user.run_id
        && !messages.iter().any(|m| {
            m.seq > user.seq
                && m.run_id == user.run_id
                && matches!(&m.item, Item::Assistant { text, calls, .. }
                    if calls.is_empty() && !text.trim().is_empty())
        })
    {
        let answer: Option<Message> = sqlx::query_as(
            "SELECT * FROM messages WHERE run_id=? AND chat_id=? AND seq>?
             AND json_extract(item,'$.type')='assistant' AND trim(json_extract(item,'$.text'))<>''
             AND COALESCE(json_array_length(item,'$.calls'),0)=0 ORDER BY seq DESC LIMIT 1",
        )
        .bind(id)
        .bind(&run.chat_id)
        .bind(user.seq)
        .fetch_optional(&mut *db)
        .await?;
        messages.extend(answer);
    }
    tx.commit().await?;
    messages.sort_unstable_by_key(|m| m.seq);
    messages.dedup_by_key(|m| m.seq);
    for msg in &mut messages {
        crate::store::secret_history::redact_item(&mut msg.item);
    }
    Ok(Snapshot {
        through: messages.last().map_or(0, |m| m.seq),
        messages,
        report,
        cut,
    })
}
