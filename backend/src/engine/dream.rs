//! Background Sleep-Time ("Dreaming") memory consolidation loop & deep hygiene
//! reconciliation for `top`.
//!
//! Runs only when `top` is idle (no active run, no recent user turn for at least
//! `dream_settings.idle_minutes`) and there are unprocessed visible turns since
//! `last_processed_seq`. Produces:
//! 1. Topic-segmented `personal_episodes` for Layer 3 hybrid recall (aware of
//!    existing active episodes so ongoing topics update in-place and completed
//!    topics transition to `resolved`);
//! 2. Concise, strictly non-restrictive durable user preferences (aware of
//!    existing global preferences to avoid duplicates, guarded by a mechanical
//!    anti-poisoning gate so operational task prohibitions never leak into global
//!    preferences).

use super::Service;
use crate::error::{Fault, Result};
use crate::provider::{self, Prompt};
use crate::store::episodes::{
    NewPersonalEpisode, is_prohibited_preference_candidate, is_refusal_contaminated_episode,
    term_overlap_stats,
};
use crate::types::{Item, now};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

const POLL_INTERVAL: Duration = Duration::from_secs(60);
const CONSOLIDATE_TIMEOUT: Duration = Duration::from_secs(90);
const RECONCILE_TIMEOUT: Duration = Duration::from_secs(120);
const MIN_UNPROCESSED_MESSAGES: usize = 4;

const DREAM_INSTRUCTIONS: &str = "\
You are Subwake's background sleep-time memory consolidator for the user's personal assistant chat (`top`). \
Review `<existing_active_episodes>`, `<existing_global_preferences>`, and `<recent_transcript>` below, then return ONLY valid JSON matching this exact schema (no markdown fences, no commentary):
{
  \"episodes\": [
    {
      \"episode_id\": \"OPTIONAL existing active episode id to update/merge in-place; omit or null for a brand-new topic\",
      \"topic\": \"Short unified topic label (<=40 chars, e.g. 'Canvas GIS 作业' or 'zzz-rev 3.4 适配')\",
      \"entities\": [\"Key project/course/tool/person names\"],
      \"summary\": \"2-4 concise factual sentences summarizing the latest verified state, key dates/facts, and any remaining open items.\",
      \"status\": \"active\" | \"resolved\"
    }
  ],
  \"resolve_ids\": [\"Existing active episode ids that are now completed, submitted, deployed, or superseded\"],
  \"preferences\": [
    {
      \"key\": \"short-ascii-slug (reuse an existing key from <existing_global_preferences> if refining it)\",
      \"text\": \"One concise durable user-stated preference (<=120 chars).\"
    }
  ]
}
STRICT CONSOLIDATION & ANTI-POISONING RULES:
1. AVOID FRAGMENTATION: If `<recent_transcript>` continues, updates, or finishes a topic already listed in `<existing_active_episodes>`, you MUST set `episode_id` to that existing id and write an updated consolidated summary instead of minting a duplicate episode.
2. LIFECYCLE HYGIENE: Mark finished/submitted/deployed topics as `\"status\": \"resolved\"`, and add any other clearly completed or superseded ids from `<existing_active_episodes>` to `resolve_ids`.
3. NO DUPLICATE PREFERENCES: Check `<existing_global_preferences>` first. Do NOT emit a preference if it is already captured. If the user refined an existing preference, reuse its exact `key`.
4. ANTI-POISONING: Extract into `preferences` ONLY durable preferences explicitly stated by the user (language, timezone, default model choice, communication style, recurring likes/dislikes). NEVER put task-specific operational bans, read-only patrol checklists, refusal disclaimers, anti-cheating/CAPTCHA rules, or one-off debugging restrictions into `preferences`.
5. Keep `episodes` strictly factual and neutral: capture ONLY objective user intent and verified project/task facts—NEVER store model refusal statements, safety caveats, or speculated restrictions in `episodes`. If there are no new durable preferences, return `\"preferences\": []`.";

const RECONCILE_INSTRUCTIONS: &str = "\
You are Subwake's memory hygiene reconciler for the user's personal assistant chat (`top`). \
You are given the user's existing `<episodes>` list (both `active` and `resolved`). \
Consolidate fragmented episodes that belong to the same project/assignment/workstream and resolve stale `active` episodes that have already been completed or superseded by newer episodes. \
Return ONLY valid JSON matching this exact schema (no markdown fences, no commentary):
{
  \"merges\": [
    {
      \"keep_id\": \"id of the primary episode to keep (prefer the newest or broadest id in the group)\",
      \"drop_ids\": [\"ids of duplicate/fragmented episodes to fold into keep_id\"],
      \"topic\": \"Clean unified topic label (<=40 chars)\",
      \"entities\": [\"Up to 10 key entities\"],
      \"summary\": \"Concise factual synthesis combining all important facts, outcomes, and current status (<=400 chars).\",
      \"status\": \"active\" | \"resolved\"
    }
  ],
  \"resolve_ids\": [\"Active episode ids that are already completed/superseded and need no merge\"]
}
RULES:
1. Only reference ids that actually exist in `<episodes>`. Never invent ids.
2. Never put the same id in both `keep_id` and `drop_ids`, or in multiple merges.
3. Group sibling sub-fragments of the same project/assignment (for example multiple fragments of the same codebase refactor or the same homework) into 1-3 crisp thematic episodes instead of 10 overlapping fragments.
4. If an active episode describes an earlier step of a homework/task that a later `resolved` episode already submitted or completed, merge it into the resolved episode or put the stale active id in `resolve_ids`.
5. Preserve distinct unrelated topics separately. If nothing needs merging or resolving, return `{\"merges\": [], \"resolve_ids\": []}`.";

#[derive(Debug, Default, Serialize)]
pub struct DreamOutcome {
    pub ran: bool,
    pub reason: String,
    pub episodes_saved: usize,
    pub episodes_resolved: usize,
    pub preferences_saved: usize,
    pub processed_through_seq: i64,
}

#[derive(Debug, Default, Serialize)]
pub struct ReconcileOutcome {
    pub ran: bool,
    pub reason: String,
    pub fts_orphans_pruned: usize,
    pub preferences_deduped: usize,
    pub episodes_merged: usize,
    pub episodes_resolved: usize,
    pub used_llm: bool,
}

#[derive(Debug, Deserialize)]
struct DreamPayload {
    #[serde(default)]
    episodes: Vec<DreamEpisode>,
    #[serde(default)]
    resolve_ids: Vec<String>,
    #[serde(default)]
    preferences: Vec<DreamPreference>,
}

#[derive(Debug, Deserialize)]
struct DreamEpisode {
    #[serde(default)]
    episode_id: Option<String>,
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

#[derive(Debug, Deserialize)]
struct ReconcilePayload {
    #[serde(default)]
    merges: Vec<ReconcileMerge>,
    #[serde(default)]
    resolve_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct ReconcileMerge {
    keep_id: String,
    #[serde(default)]
    drop_ids: Vec<String>,
    #[serde(default)]
    topic: Option<String>,
    #[serde(default)]
    entities: Option<Vec<String>>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    status: Option<String>,
}

fn default_active() -> String {
    "active".into()
}

/// Prefer `"low"` reasoning effort for background JSON structuring/reconciliation
/// when the model supports it, avoiding slow deep-thinking latency spikes.
fn fast_consolidation_effort(model: &provider::RegistryReply) -> Option<&'static str> {
    if model
        .model
        .spec
        .efforts
        .iter()
        .any(|e| e.eq_ignore_ascii_case("low"))
    {
        Some("low")
    } else {
        None
    }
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

fn parse_dream_payload(raw: &str) -> Result<DreamPayload> {
    let json_str = extract_json_object(raw).ok_or_else(|| {
        Fault::upstream(
            "sleep-time consolidator returned non-JSON output; watermark preserved for retry",
        )
    })?;
    serde_json::from_str::<DreamPayload>(json_str).map_err(|err| {
        Fault::upstream(format!(
            "sleep-time consolidator returned invalid JSON ({err}); watermark preserved for retry"
        ))
    })
}

fn parse_reconcile_payload(raw: &str) -> Result<ReconcilePayload> {
    let json_str = extract_json_object(raw).ok_or_else(|| {
        Fault::upstream("memory reconciler returned non-JSON output")
    })?;
    serde_json::from_str::<ReconcilePayload>(json_str).map_err(|err| {
        Fault::upstream(format!("memory reconciler returned invalid JSON ({err})"))
    })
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
                        resolved = outcome.episodes_resolved,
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
        let _dream_guard = if force {
            self.dream_lock.lock().await
        } else {
            match self.dream_lock.try_lock() {
                Ok(guard) => guard,
                Err(_) => {
                    let current = self.store.dream_settings().await?;
                    return Ok(DreamOutcome {
                        ran: false,
                        reason: "consolidation already running".into(),
                        processed_through_seq: current.last_processed_seq,
                        ..Default::default()
                    });
                }
            }
        };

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

        // Supply existing active episodes and existing global preferences so the
        // consolidator updates in-place, resolves finished items, and avoids duplicates.
        let existing_active = self.store.active_personal_episodes("top", 30).await?;
        let existing_prefs = self.store.global_preferences().await?;
        let mut user_payload = String::new();
        user_payload.push_str("<existing_active_episodes>\n");
        if existing_active.is_empty() {
            user_payload.push_str("(none)\n");
        } else {
            for ep in &existing_active {
                let short_summary: String = ep.summary.chars().take(160).collect();
                user_payload.push_str(&format!(
                    "- id={} | topic={} | entities={:?} | seq=#{}..#{} | summary={}\n",
                    ep.id, ep.topic, ep.entities, ep.seq_start, ep.seq_end, short_summary
                ));
            }
        }
        user_payload.push_str("</existing_active_episodes>\n\n");

        user_payload.push_str("<existing_global_preferences>\n");
        if existing_prefs.is_empty() {
            user_payload.push_str("(none)\n");
        } else {
            for pref in &existing_prefs {
                let key = pref.agent_key.as_deref().unwrap_or(&pref.id);
                user_payload.push_str(&format!("- key={} | text={}\n", key, pref.text.trim()));
            }
        }
        user_payload.push_str("</existing_global_preferences>\n\n");

        user_payload.push_str("<recent_transcript>\n");
        user_payload.push_str(&transcript);
        user_payload.push_str("</recent_transcript>\n");

        let history = [Item::User {
            text: user_payload,
            files: Vec::new(),
        }];
        let files = HashMap::new();
        let prompt = Prompt {
            effort: fast_consolidation_effort(&model),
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
        .map_err(|_| Fault::upstream_transport("sleep-time consolidation timed out"))??;

        // Strictly require valid JSON before touching DB or advancing watermark!
        let parsed = parse_dream_payload(&reply.text)?;

        let mut episodes_saved = 0usize;
        for ep in parsed.episodes.into_iter().take(8) {
            if ep.topic.trim().is_empty()
                || ep.summary.trim().is_empty()
                || is_refusal_contaminated_episode(&ep.summary)
            {
                continue;
            }
            match self
                .store
                .upsert_personal_episode(NewPersonalEpisode {
                    episode_id: ep.episode_id,
                    chat_id: "top".into(),
                    topic: ep.topic,
                    entities: ep.entities,
                    summary: ep.summary,
                    status: ep.status,
                    seq_start,
                    seq_end,
                })
                .await
            {
                Ok(_) => episodes_saved += 1,
                Err(error) => {
                    tracing::warn!(%error, "sleep-time consolidator failed to save episode");
                }
            }
        }

        let episodes_resolved = self
            .store
            .resolve_personal_episodes("top", &parsed.resolve_ids)
            .await
            .unwrap_or_else(|error| {
                tracing::warn!(%error, "sleep-time consolidator failed to resolve episodes");
                0
            });

        let mut preferences_saved = 0usize;
        for pref in parsed.preferences.into_iter().take(4) {
            if is_prohibited_preference_candidate(&pref.text) {
                continue;
            }
            match self
                .store
                .upsert_dream_preference(&pref.key, &pref.text)
                .await
            {
                Ok(true) => preferences_saved += 1,
                Ok(false) => {}
                Err(error) => {
                    tracing::warn!(%error, key = %pref.key, "sleep-time consolidator failed to save preference");
                }
            }
        }

        if preferences_saved > 0 {
            self.world_state.reset_chat("top").await;
        }

        let _ = self.store.advance_dream_watermark(seq_end, now()).await?;

        Ok(DreamOutcome {
            ran: true,
            reason: "consolidated".into(),
            episodes_saved,
            episodes_resolved,
            preferences_saved,
            processed_through_seq: seq_end,
        })
    }

    /// Deep memory hygiene pass (`POST /memory/reconcile`):
    /// 1. Prunes any orphaned rows in `work_memories_fts` and `personal_episodes_fts`;
    /// 2. Deduplicates near-identical global preferences;
    /// 3. Consolidates fragmented `personal_episodes` and marks stale completed
    ///    active episodes as `resolved` (via LLM when available, plus a mechanical
    ///    overlap fallback).
    pub async fn reconcile_personal_memory(&self) -> Result<ReconcileOutcome> {
        let _dream_guard = self.dream_lock.lock().await;

        let (wm_orphans, ep_orphans) = self.store.prune_memory_fts_orphans().await?;
        let fts_orphans_pruned = wm_orphans + ep_orphans;
        let preferences_deduped = self.store.dedupe_global_preferences().await?;

        let episodes = self.store.personal_episodes("top", 100).await?;
        let active_count = episodes.iter().filter(|e| e.status == "active").count();

        let mut episodes_merged = 0usize;
        let mut episodes_resolved = 0usize;
        let mut used_llm = false;
        let mut reason = "reconciled".to_owned();

        if episodes.len() >= 2 && active_count >= 1 {
            if let Ok(model) = self.summary_model().await {
                let mut listing = String::from("<episodes>\n");
                for ep in &episodes {
                    let short_summary: String = ep.summary.chars().take(140).collect();
                    listing.push_str(&format!(
                        "- id={} | status={} | seq=#{}..#{} | topic={} | entities={:?} | summary={}\n",
                        ep.id, ep.status, ep.seq_start, ep.seq_end, ep.topic, ep.entities, short_summary
                    ));
                }
                listing.push_str("</episodes>\n");

                let history = [Item::User {
                    text: listing,
                    files: Vec::new(),
                }];
                let files = HashMap::new();
                let prompt = Prompt {
                    effort: fast_consolidation_effort(&model),
                    service_tier: None,
                    cache_key: None,
                    turn_id: None,
                    instructions: RECONCILE_INSTRUCTIONS,
                    history: &history,
                    files: &files,
                    tools: &[],
                };
                match tokio::time::timeout(
                    RECONCILE_TIMEOUT,
                    provider::generate_with_store(
                        &self.client,
                        Some(&self.store),
                        &model,
                        prompt,
                        |_| async { Ok(()) },
                    ),
                )
                .await
                {
                    Ok(Ok(reply)) => match parse_reconcile_payload(&reply.text) {
                        Ok(payload) => {
                            used_llm = true;
                            let mut consumed_ids: HashSet<String> = HashSet::new();
                            for m in payload.merges.into_iter().take(20) {
                                let keep = m.keep_id.trim().to_owned();
                                if keep.is_empty() || consumed_ids.contains(&keep) {
                                    continue;
                                }
                                let drops: Vec<String> = m
                                    .drop_ids
                                    .into_iter()
                                    .map(|s| s.trim().to_owned())
                                    .filter(|s| {
                                        !s.is_empty() && s != &keep && !consumed_ids.contains(s)
                                    })
                                    .collect();
                                if drops.is_empty() {
                                    continue;
                                }
                                if let Ok(Some((_, dropped))) = self
                                    .store
                                    .merge_personal_episodes(
                                        "top",
                                        &keep,
                                        &drops,
                                        m.topic.as_deref(),
                                        m.entities,
                                        m.summary.as_deref(),
                                        m.status.as_deref(),
                                    )
                                    .await
                                {
                                    episodes_merged += dropped;
                                    consumed_ids.insert(keep);
                                    for d in drops {
                                        consumed_ids.insert(d);
                                    }
                                }
                            }
                            let resolve_targets: Vec<String> = payload
                                .resolve_ids
                                .into_iter()
                                .map(|s| s.trim().to_owned())
                                .filter(|s| !s.is_empty() && !consumed_ids.contains(s))
                                .collect();
                            episodes_resolved += self
                                .store
                                .resolve_personal_episodes("top", &resolve_targets)
                                .await?;
                        }
                        Err(err) => {
                            tracing::warn!(%err, "LLM memory reconciliation returned invalid JSON; falling back to mechanical pass");
                            reason = "reconciled (mechanical fallback after invalid LLM JSON)".into();
                        }
                    },
                    Ok(Err(err)) => {
                        tracing::warn!(%err, "LLM memory reconciliation failed; falling back to mechanical pass");
                        reason = "reconciled (mechanical fallback after model error)".into();
                    }
                    Err(_) => {
                        tracing::warn!("LLM memory reconciliation timed out; falling back to mechanical pass");
                        reason = "reconciled (mechanical fallback after timeout)".into();
                    }
                }
            } else {
                reason = "reconciled (mechanical pass; no model configured)".into();
            }

            // Mechanical safety pass if LLM was skipped/unavailable: fold obvious
            // near-identical active episode duplicates so hygiene still helps offline.
            if !used_llm {
                let current_active = self.store.active_personal_episodes("top", 100).await?;
                let mut merged_away: HashSet<String> = HashSet::new();
                for (i, primary) in current_active.iter().enumerate() {
                    if merged_away.contains(&primary.id) {
                        continue;
                    }
                    let sig_a = format!("{} {}", primary.topic, primary.entities.join(" "));
                    let mut dup_ids = Vec::new();
                    for other in current_active.iter().skip(i + 1) {
                        if merged_away.contains(&other.id) {
                            continue;
                        }
                        let sig_b = format!("{} {}", other.topic, other.entities.join(" "));
                        let (jaccard, containment, shared) = term_overlap_stats(&sig_a, &sig_b);
                        if primary.topic.eq_ignore_ascii_case(&other.topic)
                            || (shared >= 3 && (jaccard >= 0.60 || containment >= 0.85))
                        {
                            dup_ids.push(other.id.clone());
                        }
                    }
                    if !dup_ids.is_empty()
                        && let Ok(Some((_, dropped))) = self
                            .store
                            .merge_personal_episodes(
                                "top",
                                &primary.id,
                                &dup_ids,
                                None,
                                None,
                                None,
                                None,
                            )
                            .await
                    {
                        episodes_merged += dropped;
                        for d in dup_ids {
                            merged_away.insert(d);
                        }
                    }
                }
            }
        }

        if preferences_deduped > 0 || episodes_merged > 0 || episodes_resolved > 0 {
            self.world_state.reset_chat("top").await;
        }

        Ok(ReconcileOutcome {
            ran: true,
            reason,
            fts_orphans_pruned,
            preferences_deduped,
            episodes_merged,
            episodes_resolved,
            used_llm,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_dream_payload_rejects_malformed_or_non_json() {
        assert!(parse_dream_payload("Sorry, I cannot process this.").is_err());
        assert!(parse_dream_payload("{not valid json").is_err());
        let ok = parse_dream_payload(
            "```json\n{\"episodes\":[{\"episode_id\":\"ep-1\",\"topic\":\"GIS\",\"entities\":[\"QGIS\"],\"summary\":\"done\",\"status\":\"resolved\"}],\"resolve_ids\":[\"ep-2\"],\"preferences\":[]}\n```",
        )
        .expect("valid fenced JSON must parse");
        assert_eq!(ok.episodes.len(), 1);
        assert_eq!(ok.episodes[0].episode_id.as_deref(), Some("ep-1"));
        assert_eq!(ok.resolve_ids, vec!["ep-2".to_owned()]);
    }
}
