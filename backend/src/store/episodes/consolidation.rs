//! Stale-model protection shared by background consolidation and reconciliation.
use super::{clip_clean, is_near_duplicate_preference, is_prohibited_preference_candidate};
use crate::error::{Fault, Result};
use crate::store::{secret_history::scrub_inline_secrets, work_memory};
use crate::types::now;
use sqlx::SqliteConnection;

/// Recheck the epoch under the same BEGIN IMMEDIATE that publishes all outputs.
/// A changed history or generation invalidates even a syntactically valid reply.
/// Expiration can change the input set without an intervening database write.
#[derive(Debug, PartialEq, sqlx::FromRow)]
pub(crate) struct DreamEpoch {
    history_revision: i64,
    generation: i64,
    last_input: Option<i64>,
    settings: Option<String>,
    next_expiry: Option<i64>,
}

impl DreamEpoch {
    pub(crate) fn settings(&self) -> Result<super::DreamSettings> {
        Ok(self
            .settings
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?
            .unwrap_or_default())
    }

    pub(crate) async fn read(db: &mut SqliteConnection) -> Result<Self> {
        Ok(sqlx::query_as(
            "SELECT c.history_revision,s.generation,
               (SELECT MAX(i.seq) FROM inputs i JOIN runs r ON r.id=i.run_id
                WHERE r.chat_id='top' AND i.user_authored=1 AND i.rewound=0) AS last_input,
               (SELECT value FROM preferences WHERE key='dream_settings') AS settings,
               (SELECT MIN(expires_at) FROM work_memories WHERE kind='preference'
                AND responsibility_id IS NULL AND project_id IS NULL AND scope_chat_id IS NULL
                AND expires_at>?) AS next_expiry
             FROM chats c JOIN work_memory_state s ON s.id=1 WHERE c.id='top'",
        )
        .bind(now())
        .fetch_one(db)
        .await?)
    }

    pub(crate) async fn verify(&self, db: &mut SqliteConnection) -> Result<()> {
        if self != &Self::read(db).await? {
            return Err(Fault::conflict(
                "history, settings or memory changed during consolidation; retry with fresh sources",
            ));
        }
        Ok(())
    }
}

pub(in crate::store) async fn clear_derived_episodes(
    db: &mut SqliteConnection,
    seq: i64,
) -> Result<()> {
    // Deletion also removes the matching FTS documents via the v19 trigger.
    sqlx::query(
        "DELETE FROM personal_episodes WHERE chat_id='top'
         AND ?1 BETWEEN seq_start AND seq_end
         AND (json_array_length(source_seqs)=0 OR EXISTS(
           SELECT 1 FROM json_each(source_seqs) WHERE value=?1))",
    )
    .bind(seq)
    .execute(db)
    .await?;
    Ok(())
}

pub(crate) async fn apply_dream_preference(
    db: &mut SqliteConnection,
    key: &str,
    text: &str,
    source_message_seq: i64,
) -> Result<bool> {
    let candidate = clip_clean(text, 240);
    if is_prohibited_preference_candidate(&candidate) || scrub_inline_secrets(text).is_some() {
        return Ok(false);
    }
    let key: String = key
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_lowercase() || c.is_ascii_digit() {
                c
            } else {
                '-'
            }
        })
        .take(64)
        .collect();
    let bare = key.trim_matches('-').trim_start_matches("pref-");
    if bare.is_empty() {
        return Ok(false);
    }
    let pref_key = format!("pref-{bare}");
    let prefs: Vec<work_memory::WorkMemory> = sqlx::query_as(
        "SELECT * FROM work_memories
         WHERE kind='preference' AND responsibility_id IS NULL AND project_id IS NULL
           AND scope_chat_id IS NULL AND (expires_at IS NULL OR expires_at>?)",
    )
    .bind(now())
    .fetch_all(&mut *db)
    .await?;
    // Similarity may suppress duplicates, but must never choose a target to
    // overwrite. Only the exact key can be updated by the guarded writer.
    let mut existing = false;
    for prior in &prefs {
        let old_key = prior.agent_key.as_deref();
        if old_key == Some(&pref_key) || old_key == Some(bare) {
            if prior.authority != "dream" {
                return Ok(false);
            }
            existing = true;
        } else if is_near_duplicate_preference(old_key, &prior.text, Some(&pref_key), &candidate) {
            return Ok(false);
        }
    }
    if !existing && prefs.len() >= 12 {
        return Ok(false);
    }
    work_memory::write_dream_preference(db, &pref_key, &candidate, source_message_seq).await
}
