//! A model receives a bounded transcript. Its output can cite only rows in
//! that transcript. No database lock is held while it generates the reply.
use super::{DreamEpoch, DreamOutcome, DreamPayload, PersonalEpisode, Store};
use crate::error::{Fault, Result};
use crate::store::{
    episodes::{NewPersonalEpisode, apply_dream_preference, is_refusal_contaminated_episode},
    secret_history::scrub_inline_secrets,
};
use crate::types::{Item, now};
use std::collections::{BTreeMap, HashSet};

#[cfg(test)]
mod tests;

pub(super) struct DreamBatch {
    pub transcript: String,
    sources: BTreeMap<i64, Option<String>>,
    reply_to: BTreeMap<i64, i64>,
}

impl DreamBatch {
    pub(super) async fn load(store: &Store, after: i64) -> Result<Self> {
        // Only direct, applied user inputs qualify as preference evidence.
        // Remove the assistant echo from a forgotten input's run as well.
        let rows: Vec<(i64, String, Option<i64>)> = sqlx::query_as(
            "SELECT seq,item,parent_seq FROM dream_transcript WHERE seq>? ORDER BY seq LIMIT 80",
        )
        .bind(after)
        .fetch_all(&store.pool)
        .await?;
        let mut sources = BTreeMap::new();
        let mut reply_to = BTreeMap::new();
        let mut transcript = String::new();
        for (seq, raw, user_seq) in rows {
            let mut item: Item = serde_json::from_str(&raw)?;
            crate::store::credentials::redact_item_secrets(&mut item);
            let (role, text) = match item {
                Item::User { text, .. } => ("user", text),
                Item::Assistant { text, .. } => ("assistant", text),
                _ => continue,
            };
            let clipped: String = text.trim().chars().take(800).collect();
            let line = format!("#{seq} [{role}]: {}\n", serde_json::to_string(&clipped)?);
            if transcript.len() + line.len() > 16_000 {
                break;
            }
            transcript.push_str(&line);
            if role == "assistant"
                && let Some(parent) = user_seq
            {
                reply_to.insert(seq, parent);
            }
            sources.insert(seq, (role == "user").then_some(clipped));
        }
        Ok(Self {
            transcript,
            sources,
            reply_to,
        })
    }

    pub(super) fn len(&self) -> usize {
        self.sources.len()
    }

    fn sole_user(&self) -> Option<i64> {
        let mut users = self
            .sources
            .iter()
            .filter_map(|(&seq, user)| user.is_some().then_some(seq));
        let first = users.next()?;
        users.next().is_none().then_some(first)
    }

    fn episode_sources(&self, supplied: Option<Vec<i64>>) -> Result<Vec<i64>> {
        // Older single-turn providers can be mapped to the one visible exchange.
        // Multi-turn batches must explicitly identify the contributing rows.
        let mut sources = match supplied {
            Some(ids) => ids,
            None if self.sole_user().is_some() => self.sources.keys().copied().collect(),
            None => return Err(Fault::upstream("dream episode missing exact sources")),
        };
        if sources.is_empty()
            || sources.len() > 80
            || sources.iter().any(|id| !self.sources.contains_key(id))
        {
            return Err(Fault::upstream(
                "dream episode cited messages outside the transcript",
            ));
        }
        // An assistant paraphrase is also derived from its triggering input.
        // Deleting that input or forgetting its preference must retire the
        // derived digest even if only the answer was cited.
        for index in 0..sources.len() {
            if let Some(parent) = self.reply_to.get(&sources[index]) {
                sources.push(*parent);
            }
        }
        sources.sort_unstable();
        sources.dedup();
        Ok(sources)
    }

    fn preference_source(&self, supplied: Option<i64>) -> Option<i64> {
        let seq = supplied.or_else(|| self.sole_user())?;
        let text = self.sources.get(&seq)?.as_deref()?.to_ascii_lowercase();
        // Global defaults must not be inferred from a temporary instruction.
        if [
            "这次",
            "本次",
            "这轮",
            "这个项目",
            "当前项目",
            "本项目",
            "临时",
            "this time",
            "just for",
            "for now",
            "this project",
            "this turn",
        ]
        .iter()
        .any(|marker| text.contains(marker))
        {
            return None;
        }
        // Without an explicit citation require additional evidence of duration.
        if supplied.is_none()
            && ![
                "以后", "默认", "总是", "一直", "习惯", "喜欢", "偏好", "always", "default",
                "prefer", "from now",
            ]
            .iter()
            .any(|marker| text.contains(marker))
        {
            return None;
        }
        Some(seq)
    }

    pub(super) async fn publish(
        self,
        store: &Store,
        epoch: &DreamEpoch,
        existing: &[PersonalEpisode],
        mut payload: DreamPayload,
    ) -> Result<DreamOutcome> {
        let Some((&end, _)) = self.sources.last_key_value() else {
            return Err(Fault::conflict("empty memory batch"));
        };
        if payload.episodes.len() > 8
            || payload.preferences.len() > 4
            || payload.resolutions.len() + payload.resolve_ids.len() > 30
        {
            return Err(Fault::upstream(
                "memory batch exceeded the requested bounds",
            ));
        }
        let mut available: HashSet<_> = existing
            .iter()
            .filter(|e| !e.manual)
            .map(|e| e.id.as_str())
            .collect();
        let mut outcome = DreamOutcome {
            ran: true,
            reason: "consolidated".into(),
            processed_through_seq: end,
            ..Default::default()
        };
        let mut tx = store.write().await?;
        epoch.verify(&mut tx).await?;

        for ep in payload.episodes {
            if ep.scope.as_deref().is_some_and(|scope| scope != "top")
                || is_refusal_contaminated_episode(&ep.summary)
                || scrub_inline_secrets(&ep.topic).is_some()
                || scrub_inline_secrets(&ep.summary).is_some()
                || ep
                    .entities
                    .iter()
                    .any(|entity| scrub_inline_secrets(entity).is_some())
            {
                outcome.candidates_rejected += 1;
                continue;
            }
            if !matches!(ep.status.as_str(), "active" | "resolved") {
                return Err(Fault::upstream("invalid episode status"));
            }
            let episode_id = ep.episode_id.filter(|id| !id.trim().is_empty());
            if let Some(id) = &episode_id
                && !available.remove(id.as_str())
            {
                return Err(Fault::upstream("invalid or duplicate episode target"));
            }
            let sources = self.episode_sources(ep.source_seqs)?;
            Store::write_episode(
                &mut tx,
                NewPersonalEpisode {
                    episode_id,
                    chat_id: "top".into(),
                    topic: ep.topic,
                    entities: ep.entities,
                    summary: ep.summary,
                    status: ep.status,
                    seq_start: sources[0],
                    seq_end: sources[sources.len() - 1],
                },
                sources,
            )
            .await?;
            outcome.episodes_saved += 1;
        }
        for episode_id in payload.resolve_ids {
            payload.resolutions.push(super::DreamResolution {
                episode_id,
                source_seqs: self.episode_sources(None)?,
            });
        }
        for resolution in payload.resolutions {
            if !available.remove(resolution.episode_id.as_str()) {
                return Err(Fault::upstream("invalid or duplicate resolution target"));
            }
            let sources = self.episode_sources(Some(resolution.source_seqs))?;
            outcome.episodes_resolved += Store::resolve_personal_episodes(
                &mut tx,
                "top",
                &[resolution.episode_id],
                &sources,
            )
            .await?;
        }
        for pref in payload.preferences {
            let source = self.preference_source(pref.source_message_seq);
            if let Some(seq) = source
                && pref.scope.as_deref().is_none_or(|scope| scope == "global")
                && apply_dream_preference(&mut tx, &pref.key, &pref.text, seq).await?
            {
                outcome.preferences_saved += 1;
            } else {
                outcome.candidates_rejected += 1;
            }
        }
        Store::advance_dream_watermark(&mut tx, end, now()).await?;
        store.commit(tx).await?;
        Ok(outcome)
    }
}
