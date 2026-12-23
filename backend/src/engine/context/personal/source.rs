//! Read the coordinator's independent candidate sets in one SQLite snapshot.
//! Never read an unapplied input body or material from the undo journal.
use super::RECENT_MESSAGE_FETCH_LIMIT;
use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::{Item, Message, Run};
use futures::TryStreamExt;
use std::collections::BTreeSet;

pub(super) struct Snapshot {
    pub messages: Vec<Message>,
    pub through: i64,
    pub reports: BTreeSet<i64>,
    pub cut: Option<i64>,
}

pub(super) async fn load(
    store: &Store,
    run: &Run,
    budget: usize,
    previous_cut: Option<i64>,
) -> Result<Snapshot> {
    let mut tx = store.pool.begin().await?;
    let db = &mut *tx;
    let mut messages: Vec<Message> = sqlx::query_as(
        "SELECT * FROM messages WHERE run_id=? AND chat_id=? AND seq>? ORDER BY seq DESC LIMIT ?",
    )
    .bind(&run.id)
    .bind(&run.chat_id)
    .bind(previous_cut.unwrap_or(0))
    .bind(RECENT_MESSAGE_FETCH_LIMIT + 1)
    .fetch_all(&mut *db)
    .await?;
    let cut = if messages.len() > RECENT_MESSAGE_FETCH_LIMIT as usize {
        // Re-open roughly one fifth of the page on an actual overflow. The next
        // step can append instead of ejecting another pair at every request.
        messages.truncate((RECENT_MESSAGE_FETCH_LIMIT * 4 / 5 + 1) as usize);
        messages.pop().map(|m| m.seq)
    } else {
        previous_cut
    };
    // Keep only verified report anchors, never infer authority from a message's text.
    // No earlier report can be visible outside the raw page except the latest one.
    let reports: BTreeSet<i64> = sqlx::query_scalar::<_, i64>(
        "SELECT m.seq FROM inputs i JOIN messages m ON m.seq=i.message_seq AND m.run_id=i.run_id
         WHERE i.run_id=? AND m.chat_id=? AND i.user_authored=0 AND i.rewound=0
         AND i.deleted_item_hash IS NULL AND i.request_key GLOB 'delegation-report:*'
         AND json_extract(m.item,'$.type')='notice' ORDER BY i.message_seq DESC LIMIT ?",
    )
    .bind(&run.id)
    .bind(&run.chat_id)
    .bind(RECENT_MESSAGE_FETCH_LIMIT)
    .fetch_all(&mut *db)
    .await?
    .into_iter()
    .collect();
    if let Some(end) = cut {
        // The raw tool trace is bounded, but a long tool chain must not change
        // which user corrections are in force. Stream these within the real budget.
        // The bound run ID is non-null. IS lets SQLite scan messages_user_turns
        // instead of the partial run index covering every tool response. A
        // verified report is a notice, so the two branches cannot overlap.
        let mut earlier = sqlx::query_as::<_, Message>(
            "SELECT * FROM messages WHERE chat_id=?2 AND run_id IS ?1 AND seq<=?3
             AND json_valid(item) AND json_extract(item,'$.type')='user'
             UNION ALL
             SELECT * FROM messages WHERE seq=?4 AND seq<=?3 AND run_id=?1 AND chat_id=?2
             ORDER BY seq",
        )
        .bind(&run.id)
        .bind(&run.chat_id)
        .bind(end)
        .bind(reports.last().copied())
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
         AND json_valid(m.item) AND json_extract(m.item,'$.type')='user' ORDER BY m.seq DESC LIMIT ?",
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
        reports,
        cut,
    })
}
