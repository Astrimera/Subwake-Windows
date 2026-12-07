//! Background Sleep-Time ("Dreaming") memory consolidation loop for `top`.
//!
//! Runs only when `top` is idle (no active run, no recent user turn for at least
//! `dream_settings.idle_minutes`) and there are unprocessed visible turns since
//! `last_processed_seq`. Produces:
//! 1. Topic-segmented `personal_episodes` for Layer 3 hybrid recall;
//! 2. Concise, strictly non-restrictive durable user preferences (guarded by a
//!    mechanical anti-poisoning gate so operational task prohibitions never leak
//!    into global preferences).

use super::Service;
use crate::error::Result;
use crate::provider::{self, Prompt};
use crate::store::episodes::{NewPersonalEpisode, is_prohibited_preference_candidate};
use crate::types::{Item, now};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

const POLL_INTERVAL: Duration = Duration::from_secs(60);
const CONSOLIDATE_TIMEOUT: Duration = Duration::from_secs(60);
const MIN_UNPROCESSED_MESSAGES: usize = 4;

const DREAM_INSTRUCTIONS: &str = "\
You are Subwake's background sleep-time memory consolidator for the user's personal assistant chat (`top`). \
Analyze the recent conversation excerpt below and return ONLY valid JSON matching this exact schema (no markdown fences, no commentary):
{
  \"episodes\": [
    {
      \"topic\": \"Short topic label (<=40 chars, e.g. 'Canvas GIS 作业' or 'zzz-rev 3.4 适配')\",
      \"entities\": [\"Key project/course/tool/person names\"],
      \"summary\": \"2-4 concise factual sentences summarizing what happened, key dates/facts, and current status.\",
      \"status\": \"active\" | \"resolved\"
    }
  ],
  \"preferences\": [
    {
      \"key\": \"short-ascii-slug\",
      \"text\": \"One concise durable user-stated preference (<=120 chars).\"
    }
  ]
}
STRICT ANTI-POISONING RULES:
1. Extract into `preferences` ONLY durable preferences explicitly stated by the user (language, timezone, default model choice, communication style, recurring likes/dislikes).
2. NEVER put task-specific operational bans, read-only patrol checklists, refusal disclaimers, anti-cheating/CAPTCHA rules, or one-off debugging restrictions into `preferences`.
3. Keep `episodes` strictly factual and neutral (what topics were discussed, verified outcomes, deadlines, open items).
4. If there are no new durable preferences, return `\"preferences\": []`.";

#[derive(Debug, Default, Serialize)]
pub struct DreamOutcome {
    pub ran: bool,
    pub reason: String,
    pub episodes_saved: usize,
    pub preferences_saved: usize,
    pub processed_through_seq: i64,
}

#[derive(Debug, Deserialize)]
struct DreamPayload {
    #[serde(default)]
    episodes: Vec<DreamEpisode>,
    #[serde(default)]
    preferences: Vec<DreamPreference>,
}

#[derive(Debug, Deserialize)]
struct DreamEpisode {
    topic: String,
    #[serde(default)]
    entities: Vec<String>,
    summary: String,
    #[serde(default = "default_active")]
    status: String,
}

#[derive(Debug, Deserialize)]
struct DreamPreference {
    key: String,
    text: String,
}

fn default_active() -> String {
    "active".into()
}

fn extract_json_object(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .map(str::trim)
        .and_then(|s| s.strip_suffix("```"))
        .map(str::trim)
        .unwrap_or(trimmed);
    let start = stripped.find('{')?;
    let end = stripped.rfind('}')?;
    (end >= start).then_some(&stripped[start..=end])
}

impl Service {
    pub(super) async fn dream_loop(self: std::sync::Arc<Self>) {
        let mut timer = tokio::time::interval(POLL_INTERVAL);
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // Skip immediate startup tick so boot stays completely idle.
        timer.tick().await;
        loop {
            tokio::select! {
                _ = self.shutdown.cancelled() => break,
                _ = timer.tick() => {}
            }
            if self.shutdown.is_cancelled() {
                break;
            }
            match self.consolidate_personal_memory(false).await {
                Ok(outcome) if outcome.ran => {
                    tracing::info!(
                        episodes = outcome.episodes_saved,
                        preferences = outcome.preferences_saved,
                        through_seq = outcome.processed_through_seq,
                        "Subwake sleep-time memory consolidation completed"
                    );
                }
                Ok(_) => {}
                Err(error) => {
                    tracing::warn!(%error, "Subwake sleep-time memory consolidation failed");
                }
            }
        }
    }

    pub async fn consolidate_personal_memory(&self, force: bool) -> Result<DreamOutcome> {
        let settings = self.store.dream_settings().await?;
        if !force && !settings.enabled {
            return Ok(DreamOutcome {
                ran: false,
                reason: "disabled".into(),
                processed_through_seq: settings.last_processed_seq,
                ..Default::default()
            });
        }

        let active_top: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM runs
                WHERE chat_id='top' AND state NOT IN ('succeeded','failed','cancelled')
            )",
        )
        .fetch_one(&self.store.pool)
        .await?;
        if active_top {
            return Ok(DreamOutcome {
                ran: false,
                reason: "top chat has an active run".into(),
                processed_through_seq: settings.last_processed_seq,
                ..Default::default()
            });
        }

        let last_activity: Option<i64> = sqlx::query_scalar(
            "SELECT MAX(created_at) FROM messages WHERE chat_id='top'",
        )
        .fetch_one(&self.store.pool)
        .await?;
        let ts = now();
        let idle_ms = (settings.idle_minutes as i64) * 60_000;
        if !force && last_activity.is_some_and(|at| ts.saturating_sub(at) < idle_ms) {
            return Ok(DreamOutcome {
                ran: false,
                reason: "top chat is not idle yet".into(),
                processed_through_seq: settings.last_processed_seq,
                ..Default::default()
            });
        }

        // Fetch unprocessed human-visible messages on `top` after watermark.
        let rows: Vec<(i64, String)> = sqlx::query_as(
            "SELECT m.seq, m.item
             FROM messages m
             LEFT JOIN runs r ON r.id = m.run_id
             WHERE m.chat_id='top'
               AND m.seq > ?
               AND COALESCE(r.silent, 0) = 0
               AND json_extract(m.item, '$.type') IN ('user', 'assistant')
               AND COALESCE(trim(json_extract(m.item, '$.text')), '') <> ''
             ORDER BY m.seq ASC
             LIMIT 80",
        )
        .bind(settings.last_processed_seq)
        .fetch_all(&self.store.pool)
        .await?;

        if rows.is_empty() || (!force && rows.len() < MIN_UNPROCESSED_MESSAGES) {
            return Ok(DreamOutcome {
                ran: false,
                reason: "insufficient unprocessed messages".into(),
                processed_through_seq: settings.last_processed_seq,
                ..Default::default()
            });
        }

        let seq_start = rows.first().map(|(s, _)| *s).unwrap_or(0);
        let mut seq_end = seq_start;
        let mut transcript = String::new();
        for (seq, raw) in &rows {
            let Ok(mut item) = serde_json::from_str::<Item>(raw) else {
                continue;
            };
            crate::store::credentials::redact_item_secrets(&mut item);
            let (role, text) = match item {
                Item::User { text, .. } => ("user", text),
                Item::Assistant { text, .. } => ("assistant", text),
                _ => continue,
            };
            let clipped: String = text.trim().chars().take(800).collect();
            let line = format!("#{seq} [{role}]: {clipped}\n");
            if transcript.len() + line.len() > 16_000 && seq_end > seq_start {
                break;
            }
            transcript.push_str(&line);
            seq_end = *seq;
        }

        if transcript.is_empty() {
            let _ = self.store.advance_dream_watermark(seq_end, ts).await?;
            return Ok(DreamOutcome {
                ran: false,
                reason: "no text to consolidate".into(),
                processed_through_seq: seq_end,
                ..Default::default()
            });
        }

        let Ok(model) = self.summary_model().await else {
            return Ok(DreamOutcome {
                ran: false,
                reason: "no summary model available".into(),
                processed_through_seq: settings.last_processed_seq,
                ..Default::default()
            });
        };

        let history = [Item::User {
            text: transcript,
            files: Vec::new(),
        }];
        let files = HashMap::new();
        let prompt = Prompt {
            effort: None,
            service_tier: None,
            cache_key: None,
            turn_id: None,
            instructions: DREAM_INSTRUCTIONS,
            history: &history,
            files: &files,
            tools: &[],
        };
        let reply = tokio::time::timeout(
            CONSOLIDATE_TIMEOUT,
            provider::generate_with_store(
                &self.client,
                Some(&self.store),
                &model,
                prompt,
                |_| async { Ok(()) },
            ),
        )
        .await
        .map_err(|_| crate::error::Fault::upstream_transport("sleep-time consolidation timed out"))??;

        let json_str = extract_json_object(&reply.text).unwrap_or("{}");
        let parsed: DreamPayload = serde_json::from_str(json_str).unwrap_or(DreamPayload {
            episodes: Vec::new(),
            preferences: Vec::new(),
        });

        let mut episodes_saved = 0usize;
        for ep in parsed.episodes.into_iter().take(6) {
            if ep.topic.trim().is_empty() || ep.summary.trim().is_empty() {
                continue;
            }
            if self
                .store
                .upsert_personal_episode(NewPersonalEpisode {
                    chat_id: "top".into(),
                    topic: ep.topic,
                    entities: ep.entities,
                    summary: ep.summary,
                    status: ep.status,
                    seq_start,
                    seq_end,
                })
                .await
                .is_ok()
            {
                episodes_saved += 1;
            }
        }

        let mut preferences_saved = 0usize;
        for pref in parsed.preferences.into_iter().take(4) {
            if is_prohibited_preference_candidate(&pref.text) {
                continue;
            }
            if self
                .store
                .upsert_dream_preference(&pref.key, &pref.text)
                .await
                .unwrap_or(false)
            {
                preferences_saved += 1;
            }
        }

        let _ = self.store.advance_dream_watermark(seq_end, now()).await?;

        Ok(DreamOutcome {
            ran: true,
            reason: "consolidated".into(),
            episodes_saved,
            preferences_saved,
            processed_through_seq: seq_end,
        })
    }
}
