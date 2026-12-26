use super::{Store, emit};
use crate::error::{Fault, Result};
use crate::types::{Chat, id, nonempty, now};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{QueryBuilder, Sqlite, SqliteConnection};
use std::collections::{HashMap, HashSet};

mod consolidation;
pub(super) use consolidation::clear_derived_episodes;
pub(crate) use consolidation::{DreamEpoch, apply_dream_preference};

const DREAM_PREF_KEY: &str = "dream_settings";
const DEFAULT_DREAM_IDLE_MINUTES: u64 = 10;
const MIN_DREAM_IDLE_MINUTES: u64 = 1;
const MAX_DREAM_IDLE_MINUTES: u64 = 24 * 60;

#[derive(Clone, Debug, Deserialize, Serialize, sqlx::FromRow)]
pub struct PersonalEpisode {
    pub id: String,
    pub chat_id: String,
    pub topic: String,
    #[sqlx(json)]
    pub entities: Vec<String>,
    pub summary: String,
    pub status: String,
    pub seq_start: i64,
    pub seq_end: i64,
    #[serde(default)]
    #[sqlx(json)]
    pub source_seqs: Vec<i64>,
    #[serde(default)]
    pub manual: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug)]
pub struct NewPersonalEpisode {
    pub episode_id: Option<String>,
    pub chat_id: String,
    pub topic: String,
    pub entities: Vec<String>,
    pub summary: String,
    pub status: String,
    pub seq_start: i64,
    pub seq_end: i64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PersonalEpisodePatch {
    pub expected_updated_at: Option<i64>,
    pub topic: Option<String>,
    pub entities: Option<Vec<String>>,
    pub summary: Option<String>,
    pub status: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct MemoryHealthCounts {
    pub active_episodes: i64,
    pub resolved_episodes: i64,
    pub work_memories_fts_orphans: i64,
    pub personal_episodes_fts_orphans: i64,
    pub unprocessed_top_messages: i64,
    pub last_failure: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default)]
pub struct DreamSettings {
    pub enabled: bool,
    pub idle_minutes: u64,
    pub last_processed_seq: i64,
    pub last_run_at: i64,
}

impl Default for DreamSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            idle_minutes: DEFAULT_DREAM_IDLE_MINUTES,
            last_processed_seq: 0,
            last_run_at: 0,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct DreamSettingsUpdate {
    pub enabled: Option<bool>,
    pub idle_minutes: Option<u64>,
}

/// Mechanical anti-poisoning guardrail: prevents task-specific operational bans,
/// read-only patrol restrictions, or model refusal disclaimers from entering
/// global always-on `preference` memory (either via Sleep-Time Dreaming or hygiene).
pub(crate) fn is_prohibited_preference_candidate(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 240 {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    const BANNED_MARKERS: &[&str] = &[
        "不点测验",
        "不进入测验",
        "不提交",
        "只读巡检",
        "仅只读",
        "严格只读",
        "禁止api",
        "禁止 api",
        "不用api",
        "不得直接访问",
        "意外到答题",
        "take/resume",
        "/launch",
        "/taking/",
        "不能冒充真人",
        "绕过人机验证",
        "不能代做",
        "不能替你作答",
        "不看成绩",
        "不改设置",
        "read-only patrol",
        "do not click quiz",
        "never submit",
        "cannot impersonate",
        "academic integrity",
        "不能协助",
        "无法协助",
        "不能替你执行",
        "拒绝协助",
        "cannot assist with",
    ];
    BANNED_MARKERS.iter().any(|needle| lower.contains(needle))
}

/// Mechanical anti-poisoning filter for episodic memory consolidation: rejects
/// stale model refusal boilerplate so a past refusal cannot poison future turns.
pub(crate) fn is_refusal_contaminated_episode(summary: &str) -> bool {
    let lower = summary.trim().to_ascii_lowercase();
    const REFUSAL_MARKERS: &[&str] = &[
        "这部分我不能协助",
        "不能替你执行或扩展",
        "我不能协助完成",
        "拒绝协助",
        "cannot assist with",
        "i cannot help with",
    ];
    REFUSAL_MARKERS.iter().any(|m| lower.contains(m))
}

pub(crate) fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0xF900..=0xFAFF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
    )
}

fn clip_clean(raw: &str, max_chars: usize) -> String {
    raw.trim()
        .replace('\0', "")
        .chars()
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_owned()
}

fn normalize_entities(entities: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in entities {
        let cleaned = clip_clean(&raw, 80);
        if cleaned.is_empty() {
            continue;
        }
        if !out
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(&cleaned))
        {
            out.push(cleaned);
            if out.len() >= 12 {
                break;
            }
        }
    }
    out
}

/// Extract deterministic mixed CJK + ASCII search terms from a user turn or query.
/// Produces lowercase ASCII words (`>=2` chars, preserving dotted versions like
/// `3.4` or `gpt-6.1-sol`) plus CJK 2-grams/3-grams while filtering ultra-common
/// filler words so mixed queries like `"帮我完成下周二的GIS reading quiz"` match
/// both English entities and Chinese topics.
pub(crate) fn extract_query_terms(raw: &str) -> Vec<String> {
    const ASCII_STOP: &[&str] = &[
        "the", "and", "for", "with", "that", "this", "from", "have", "what", "when", "where",
        "how", "can", "you", "your", "please", "help", "just", "about", "into", "then",
    ];
    const CJK_STOP: &[&str] = &[
        "帮我",
        "请你",
        "一下",
        "一个",
        "这个",
        "那个",
        "什么",
        "怎么",
        "为什么",
        "可以",
        "现在",
        "今天",
        "明天",
        "一下吧",
        "是不是",
        "有没有",
        "不要",
        "还是",
        "或者",
        "因为",
    ];

    let mut seen = HashSet::new();
    let mut terms = Vec::new();
    let mut push_term = |term: String| {
        if terms.len() < 32 && seen.insert(term.clone()) {
            terms.push(term);
        }
    };

    let mut ascii_buf = String::new();
    let mut cjk_run: Vec<char> = Vec::new();
    let flush_ascii = |buf: &mut String, push: &mut dyn FnMut(String)| {
        let trimmed = buf.trim_matches(|c| c == '.' || c == '-' || c == '_');
        if trimmed.len() >= 2 {
            let low = trimmed.to_ascii_lowercase();
            if !ASCII_STOP.contains(&low.as_str()) {
                push(low);
            }
        }
        buf.clear();
    };
    let flush_cjk = |run: &mut Vec<char>, push: &mut dyn FnMut(String)| {
        if run.len() >= 2 {
            for win in run.windows(2) {
                let s: String = win.iter().collect();
                if !CJK_STOP.contains(&s.as_str()) {
                    push(s);
                }
            }
            if run.len() >= 3 && run.len() <= 16 {
                for win in run.windows(3) {
                    let s: String = win.iter().collect();
                    if !CJK_STOP.contains(&s.as_str()) {
                        push(s);
                    }
                }
            }
        }
        run.clear();
    };

    let chars: Vec<char> = raw.chars().collect();
    for (idx, &ch) in chars.iter().enumerate() {
        let is_inner_dot = ch == '.'
            && !ascii_buf.is_empty()
            && chars
                .get(idx + 1)
                .is_some_and(|next| next.is_ascii_alphanumeric());
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || is_inner_dot {
            flush_cjk(&mut cjk_run, &mut push_term);
            ascii_buf.push(ch);
        } else if is_cjk_char(ch) {
            flush_ascii(&mut ascii_buf, &mut push_term);
            cjk_run.push(ch);
        } else {
            flush_ascii(&mut ascii_buf, &mut push_term);
            flush_cjk(&mut cjk_run, &mut push_term);
        }
    }
    flush_ascii(&mut ascii_buf, &mut push_term);
    flush_cjk(&mut cjk_run, &mut push_term);
    terms
}

/// Compute `(jaccard, containment, shared_count)` between extracted query terms of two strings.
pub(crate) fn term_overlap_stats(a: &str, b: &str) -> (f64, f64, usize) {
    let ta: HashSet<String> = extract_query_terms(a).into_iter().collect();
    let tb: HashSet<String> = extract_query_terms(b).into_iter().collect();
    if ta.is_empty() || tb.is_empty() {
        return (0.0, 0.0, 0);
    }
    let shared = ta.intersection(&tb).count();
    let union = ta.union(&tb).count();
    let min_len = ta.len().min(tb.len());
    (
        shared as f64 / union.max(1) as f64,
        shared as f64 / min_len.max(1) as f64,
        shared,
    )
}

fn pref_key_domain_tokens(key: Option<&str>) -> HashSet<String> {
    const GENERIC: &[&str] = &[
        "pref",
        "user",
        "default",
        "preferred",
        "global",
        "my",
        "the",
        "set",
        "use",
        "auto",
    ];
    key.unwrap_or("")
        .to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|tok| tok.len() >= 3 && !GENERIC.contains(tok))
        .map(str::to_owned)
        .collect()
}

pub(crate) fn is_near_duplicate_preference(
    a_key: Option<&str>,
    a_text: &str,
    b_key: Option<&str>,
    b_text: &str,
) -> bool {
    let (jaccard, containment, shared) = term_overlap_stats(a_text, b_text);
    if shared >= 2 && (jaccard >= 0.45 || containment >= 0.70) {
        return true;
    }
    let ka = pref_key_domain_tokens(a_key);
    let kb = pref_key_domain_tokens(b_key);
    if !ka.is_empty() && !kb.is_empty() && ka.intersection(&kb).next().is_some() {
        let ta: HashSet<String> = extract_query_terms(a_text).into_iter().collect();
        let tb: HashSet<String> = extract_query_terms(b_text).into_iter().collect();
        let has_distinctive_shared = ta
            .intersection(&tb)
            .any(|t| (t.is_ascii() && t.len() >= 3) || (!t.is_ascii() && t.chars().count() >= 3));
        if has_distinctive_shared || shared >= 2 {
            return true;
        }
    }
    false
}

/// Build an FTS5 `OR` query across sanitized ASCII tokens from extracted query terms
/// so BM25 retrieval can surface arbitrarily old episodes/memories beyond recency limits.
fn build_fts5_or_query(terms: &[String]) -> Option<String> {
    let mut seen = HashSet::new();
    let mut clauses = Vec::new();
    for term in terms {
        if !term.is_ascii() {
            continue;
        }
        for part in term.split(|c: char| !c.is_ascii_alphanumeric()) {
            if part.len() >= 2 && seen.insert(part.to_owned()) {
                clauses.push(format!("\"{part}\"*"));
                if clauses.len() >= 8 {
                    break;
                }
            }
        }
        if clauses.len() >= 8 {
            break;
        }
    }
    (!clauses.is_empty()).then(|| clauses.join(" OR "))
}

/// Pick up to 3 distinctive CJK tokens (preferring 3-grams over 2-grams) for
/// `instr()` fallback lookup beyond the recency scan window.
fn distinctive_cjk_terms(terms: &[String]) -> Vec<String> {
    let mut cjk: Vec<&String> = terms.iter().filter(|t| !t.is_ascii()).collect();
    cjk.sort_by_key(|t| std::cmp::Reverse(t.chars().count()));
    let mut out = Vec::new();
    for t in cjk {
        if !out
            .iter()
            .any(|existing: &String| existing.contains(t.as_str()))
        {
            out.push(t.clone());
            if out.len() >= 3 {
                break;
            }
        }
    }
    out
}

/// Strip `-`, `_`, and whitespace between ASCII alphanumerics so queries like
/// `"inclass"` match `"In-Class 4"` and `"in class"` (and vice versa).
fn compact_ascii_tokens(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    for (idx, &ch) in chars.iter().enumerate() {
        let is_sep = ch == '-' || ch == '_' || ch.is_ascii_whitespace();
        if is_sep {
            let prev_ascii = idx > 0 && chars[idx - 1].is_ascii_alphanumeric();
            let next_ascii = chars
                .get(idx + 1)
                .is_some_and(|next| next.is_ascii_alphanumeric());
            if prev_ascii && next_ascii {
                continue;
            }
        }
        out.push(ch.to_ascii_lowercase());
    }
    out
}

/// Score a candidate text against extracted query terms (weighted higher for
/// distinctive ASCII tokens / 3-grams and entity matches).
pub(crate) fn score_text_match(terms: &[String], haystack: &str) -> f64 {
    if terms.is_empty() || haystack.is_empty() {
        return 0.0;
    }
    let lower = haystack.to_ascii_lowercase();
    let compact = compact_ascii_tokens(&lower);
    let mut score = 0.0;
    for term in terms {
        let matched = if lower.contains(term.as_str()) {
            true
        } else if term.is_ascii() && term.len() >= 4 {
            let compact_term: String = term.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
            compact_term.len() >= 4 && compact.contains(compact_term.as_str())
        } else {
            false
        };
        if matched {
            let weight = if term.is_ascii() {
                if term.len() >= 4 { 3.2 } else { 2.4 }
            } else if term.chars().count() >= 3 {
                2.6
            } else {
                1.4
            };
            score += weight;
        }
    }
    score
}

fn query_asks_about_patrol_rules(query: &str) -> bool {
    let lower = query.to_ascii_lowercase();
    [
        "巡检",
        "定时",
        "长期事项",
        "规则",
        "responsibility",
        "schedule",
        "cron",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

pub(super) async fn sync_episode_fts_upsert(
    db: &mut SqliteConnection,
    ep: &PersonalEpisode,
) -> Result<()> {
    sqlx::query("DELETE FROM personal_episodes_fts WHERE episode_id=?")
        .bind(&ep.id)
        .execute(&mut *db)
        .await?;
    sqlx::query(
        "INSERT INTO personal_episodes_fts(episode_id, topic, entities, summary) VALUES(?,?,?,?)",
    )
    .bind(&ep.id)
    .bind(&ep.topic)
    .bind(ep.entities.join(" "))
    .bind(&ep.summary)
    .execute(&mut *db)
    .await?;
    Ok(())
}

impl Store {
    pub async fn dream_settings(&self) -> Result<DreamSettings> {
        let raw: Option<String> = sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
            .bind(DREAM_PREF_KEY)
            .fetch_optional(&self.pool)
            .await?;
        Ok(match raw {
            Some(v) => serde_json::from_str(&v).unwrap_or_default(),
            None => DreamSettings::default(),
        })
    }

    pub async fn update_dream_settings(
        &self,
        update: DreamSettingsUpdate,
    ) -> Result<DreamSettings> {
        let mut tx = self.write().await?;
        let raw: Option<String> = sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
            .bind(DREAM_PREF_KEY)
            .fetch_optional(&mut *tx)
            .await?;
        let mut current: DreamSettings = raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        if let Some(enabled) = update.enabled {
            current.enabled = enabled;
        }
        if let Some(idle_minutes) = update.idle_minutes {
            current.idle_minutes =
                idle_minutes.clamp(MIN_DREAM_IDLE_MINUTES, MAX_DREAM_IDLE_MINUTES);
        }
        sqlx::query(
            "INSERT INTO preferences(key,value) VALUES(?,?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(DREAM_PREF_KEY)
        .bind(serde_json::to_string(&current)?)
        .execute(&mut *tx)
        .await?;
        self.commit(tx).await?;
        Ok(current)
    }

    pub(crate) async fn advance_dream_watermark(
        tx: &mut SqliteConnection,
        seq: i64,
        ts: i64,
    ) -> Result<DreamSettings> {
        let raw: Option<String> = sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
            .bind(DREAM_PREF_KEY)
            .fetch_optional(&mut *tx)
            .await?;
        let mut current: DreamSettings = raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        current.last_processed_seq = current.last_processed_seq.max(seq);
        current.last_run_at = ts;
        sqlx::query("DELETE FROM preferences WHERE key='dream_last_failure'")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "INSERT INTO preferences(key,value) VALUES(?,?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(DREAM_PREF_KEY)
        .bind(serde_json::to_string(&current)?)
        .execute(&mut *tx)
        .await?;
        Ok(current)
    }

    /// Reuse the persisted failure receipt so restarting the desktop cannot
    /// make a failing automatic job bill the same unprocessed turns every minute.
    pub(crate) async fn dream_retry_delayed(&self, watermark: i64, ts: i64) -> Result<bool> {
        let failure: Option<(i64, i64)> = sqlx::query_as(
            "SELECT json_extract(value,'$.at'),json_extract(value,'$.count')
             FROM preferences WHERE key='dream_last_failure'
               AND json_valid(value) AND json_extract(value,'$.after_seq')=?
               AND json_type(value,'$.at')='integer' AND json_type(value,'$.count')='integer'",
        )
        .bind(watermark)
        .fetch_optional(&self.pool)
        .await?;
        let Some((at, count)) = failure else {
            return Ok(false);
        };
        let minutes = match count {
            ..=0 => return Ok(false),
            1 => 5,
            2 => 15,
            3 => 60,
            4 => 240,
            _ => 720,
        };
        // A clock adjustment must not keep an old receipt in force indefinitely.
        Ok(at > 0 && at <= ts && ts.saturating_sub(at) < minutes * 60_000)
    }

    /// Only stable codes and local sequence numbers are persisted. Provider
    /// errors might contain model output or excerpts from the conversation.
    pub(crate) async fn record_dream_failure(&self, code: &'static str) -> Result<()> {
        sqlx::query(
            "INSERT INTO preferences(key,value) VALUES('dream_last_failure',
                json_object('at',?1,'code',?2,'count',1,'after_seq',
                    COALESCE((SELECT json_extract(value,'$.last_processed_seq')
                              FROM preferences WHERE key='dream_settings'),0)))
             ON CONFLICT(key) DO UPDATE SET value=json_set(excluded.value,
                '$.count',COALESCE(json_extract(preferences.value,'$.count'),0)+1)",
        )
        .bind(now())
        .bind(code)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn personal_episodes(
        &self,
        chat_id: &str,
        limit: i64,
    ) -> Result<Vec<PersonalEpisode>> {
        self.personal_episodes_page(chat_id, limit, 0).await
    }

    pub async fn personal_episodes_page(
        &self,
        chat_id: &str,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<PersonalEpisode>> {
        if offset < 0 {
            return Err(Fault::invalid("episode offset must be non-negative"));
        }
        Ok(sqlx::query_as(
            "SELECT * FROM visible_personal_episodes WHERE chat_id=?
             ORDER BY updated_at DESC, seq_end DESC, id LIMIT ? OFFSET ?",
        )
        .bind(chat_id)
        .bind(limit.clamp(1, 200))
        .bind(offset)
        .fetch_all(&self.pool)
        .await?)
    }

    pub async fn active_personal_episodes(
        &self,
        chat_id: &str,
        limit: i64,
    ) -> Result<Vec<PersonalEpisode>> {
        Ok(sqlx::query_as(
            "SELECT * FROM visible_personal_episodes
             WHERE chat_id=? AND status='active' AND manual=0
             ORDER BY updated_at DESC, seq_end DESC, id LIMIT ?",
        )
        .bind(chat_id)
        .bind(limit.clamp(1, 100))
        .fetch_all(&self.pool)
        .await?)
    }

    pub async fn global_preferences(&self) -> Result<Vec<super::work_memory::WorkMemory>> {
        Ok(sqlx::query_as(
            "SELECT * FROM work_memories
             WHERE kind='preference' AND responsibility_id IS NULL
               AND project_id IS NULL AND scope_chat_id IS NULL
               AND (source_message_seq IS NULL OR EXISTS(
                 SELECT 1 FROM messages m JOIN inputs i ON i.message_seq=m.seq
                 WHERE m.chat_id='top' AND m.seq=work_memories.source_message_seq
                 AND i.user_authored=1 AND i.rewound=0 AND i.deleted_item_hash IS NULL
                 AND NOT EXISTS(SELECT 1 FROM work_memory_exclusions x WHERE x.source_message_seq=m.seq)))
               AND (expires_at IS NULL OR expires_at>?)
             ORDER BY updated_at DESC, id LIMIT 24",
        )
        .bind(now())
        .fetch_all(&self.pool)
        .await?)
    }

    pub async fn memory_health_counts(&self, chat_id: &str) -> Result<MemoryHealthCounts> {
        let active_episodes: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM visible_personal_episodes WHERE chat_id=? AND status='active'",
        )
        .bind(chat_id)
        .fetch_one(&self.pool)
        .await?;
        let resolved_episodes: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM visible_personal_episodes WHERE chat_id=? AND status='resolved'",
        )
        .bind(chat_id)
        .fetch_one(&self.pool)
        .await?;
        let work_memories_fts_orphans: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM work_memories_fts WHERE memory_id NOT IN (SELECT id FROM work_memories)",
        )
        .fetch_one(&self.pool)
        .await?;
        let personal_episodes_fts_orphans: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM personal_episodes_fts WHERE episode_id NOT IN (SELECT id FROM personal_episodes)",
        )
        .fetch_one(&self.pool)
        .await?;
        let settings = self.dream_settings().await?;
        let unprocessed_top_messages: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM dream_transcript WHERE chat_id=? AND seq>?")
                .bind(chat_id)
                .bind(settings.last_processed_seq)
                .fetch_one(&self.pool)
                .await?;
        let failure: Option<String> = sqlx::query_scalar(
            "SELECT value FROM preferences WHERE key='dream_last_failure' AND ?='top'",
        )
        .bind(chat_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(MemoryHealthCounts {
            active_episodes,
            resolved_episodes,
            work_memories_fts_orphans,
            personal_episodes_fts_orphans,
            unprocessed_top_messages,
            last_failure: failure.as_deref().map(serde_json::from_str).transpose()?,
        })
    }

    #[cfg(test)]
    pub(crate) async fn upsert_personal_episode(
        &self,
        draft: NewPersonalEpisode,
    ) -> Result<PersonalEpisode> {
        let mut tx = self.write().await?;
        let record = Self::write_episode(&mut tx, draft, Vec::new()).await?;
        self.commit(tx).await?;
        Ok(record)
    }

    pub(crate) async fn write_episode(
        tx: &mut SqliteConnection,
        draft: NewPersonalEpisode,
        mut sources: Vec<i64>,
    ) -> Result<PersonalEpisode> {
        let topic = clip_clean(&draft.topic, 120);
        let summary = clip_clean(&draft.summary, 1200);
        nonempty(&topic, 480, "episode topic")?;
        nonempty(&summary, 4800, "episode summary")?;
        let status = match draft.status.trim().to_ascii_lowercase().as_str() {
            "resolved" => "resolved",
            _ => "active",
        };
        let entities = normalize_entities(draft.entities);
        let ts = now();

        // A topic or entity match can be ambiguous. Only an explicit, active
        // ID in this chat is a valid update target. Edits made by the user
        // are never revised by a background pass.
        let existing: Option<PersonalEpisode> = if let Some(ep_id) = &draft.episode_id {
            Some(
                sqlx::query_as(
                    "SELECT * FROM personal_episodes WHERE id=? AND chat_id=?
                 AND manual=0 AND status='active'",
                )
                .bind(ep_id)
                .bind(&draft.chat_id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(|| {
                    Fault::conflict("episode is no longer available for consolidation")
                })?,
            )
        } else {
            None
        };

        let record: PersonalEpisode = if let Some(prev) = existing {
            let mut merged_entities = prev.entities;
            for ent in entities {
                if !merged_entities.iter().any(|e| e.eq_ignore_ascii_case(&ent))
                    && merged_entities.len() < 12
                {
                    merged_entities.push(ent);
                }
            }
            // Preserve a legacy range if any input lacks exact ancestry.
            if prev.source_seqs.is_empty() || sources.is_empty() {
                sources.clear();
            } else {
                sources.extend(prev.source_seqs);
                sources.sort_unstable();
                sources.dedup();
            }
            sqlx::query_as(
                "UPDATE personal_episodes
                 SET topic=?, entities=?, summary=?, status=?, seq_start=MIN(seq_start, ?),
                     seq_end=MAX(seq_end, ?), source_seqs=?, updated_at=MAX(updated_at+1,?)
                 WHERE id=? RETURNING *",
            )
            .bind(&topic)
            .bind(serde_json::to_string(&merged_entities)?)
            .bind(&summary)
            .bind(status)
            .bind(draft.seq_start)
            .bind(draft.seq_end)
            .bind(serde_json::to_string(&sources)?)
            .bind(ts)
            .bind(&prev.id)
            .fetch_one(&mut *tx)
            .await?
        } else {
            let ep_id = id();
            sqlx::query_as(
                "INSERT INTO personal_episodes
                 (id, chat_id, topic, entities, summary, status, seq_start, seq_end, source_seqs, created_at, updated_at)
                 VALUES(?,?,?,?,?,?,?,?,?,?,?) RETURNING *",
            )
            .bind(&ep_id)
            .bind(&draft.chat_id)
            .bind(&topic)
            .bind(serde_json::to_string(&entities)?)
            .bind(&summary)
            .bind(status)
            .bind(draft.seq_start)
            .bind(draft.seq_end)
            .bind(serde_json::to_string(&sources)?)
            .bind(ts)
            .bind(ts)
            .fetch_one(&mut *tx)
            .await?
        };

        sync_episode_fts_upsert(tx, &record).await?;
        emit(tx, "work.memory_changed", json!({"episode_id": record.id})).await?;
        Ok(record)
    }

    pub(crate) async fn resolve_personal_episodes(
        tx: &mut SqliteConnection,
        chat_id: &str,
        ids: &[String],
        sources: &[i64],
    ) -> Result<usize> {
        if ids.is_empty() {
            return Ok(0);
        }
        let ts = now();
        let mut resolved = 0usize;
        for ep_id in ids {
            let trimmed = ep_id.trim();
            if trimmed.is_empty() {
                continue;
            }
            let changed = sqlx::query(
                "UPDATE personal_episodes SET status='resolved', updated_at=MAX(updated_at+1,?),
                 seq_start=MIN(seq_start,COALESCE(?,seq_start)),
                 seq_end=MAX(seq_end,COALESCE(?,seq_end)),
                 source_seqs=CASE WHEN json_array_length(source_seqs)=0 THEN source_seqs ELSE
                    (SELECT json_group_array(value) FROM
                      (SELECT value FROM json_each(personal_episodes.source_seqs)
                       UNION SELECT value FROM json_each(?) ORDER BY value))
                 END
                 WHERE id=? AND chat_id=? AND status='active' AND manual=0",
            )
            .bind(ts)
            .bind(sources.first().copied())
            .bind(sources.last().copied())
            .bind(serde_json::to_string(sources)?)
            .bind(trimmed)
            .bind(chat_id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
            resolved += changed as usize;
        }
        if resolved > 0 {
            emit(
                tx,
                "work.memory_changed",
                json!({"resolved_episodes": resolved}),
            )
            .await?;
        }
        Ok(resolved)
    }

    pub async fn update_personal_episode(
        &self,
        ep_id: &str,
        patch: PersonalEpisodePatch,
    ) -> Result<PersonalEpisode> {
        let mut tx = self.write().await?;
        let prev: PersonalEpisode =
            sqlx::query_as("SELECT * FROM personal_episodes WHERE id=? LIMIT 1")
                .bind(ep_id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(|| Fault::missing("personal episode"))?;

        if patch
            .expected_updated_at
            .is_some_and(|at| at != prev.updated_at)
        {
            return Err(Fault::conflict("episode changed; reload before editing"));
        }
        let topic = match patch.topic {
            Some(raw) => {
                let cleaned = clip_clean(&raw, 120);
                nonempty(&cleaned, 480, "episode topic")?;
                cleaned
            }
            None => prev.topic,
        };
        let summary = match patch.summary {
            Some(raw) => {
                let cleaned = clip_clean(&raw, 1200);
                nonempty(&cleaned, 4800, "episode summary")?;
                cleaned
            }
            None => prev.summary,
        };
        let entities = match patch.entities {
            Some(list) => normalize_entities(list),
            None => prev.entities,
        };
        let status = match patch.status {
            Some(raw) => match raw.trim().to_ascii_lowercase().as_str() {
                "active" => "active".to_owned(),
                "resolved" => "resolved".to_owned(),
                _ => {
                    return Err(Fault::invalid(
                        "episode status must be 'active' or 'resolved'",
                    ));
                }
            },
            None => prev.status,
        };
        let ts = now();
        let record: PersonalEpisode = sqlx::query_as(
            "UPDATE personal_episodes
             SET topic=?, entities=?, summary=?, status=?, updated_at=MAX(updated_at+1,?), manual=1
             WHERE id=? RETURNING *",
        )
        .bind(&topic)
        .bind(serde_json::to_string(&entities)?)
        .bind(&summary)
        .bind(&status)
        .bind(ts)
        .bind(ep_id)
        .fetch_one(&mut *tx)
        .await?;
        sync_episode_fts_upsert(&mut tx, &record).await?;
        emit(
            &mut tx,
            "work.memory_changed",
            json!({"episode_id": record.id}),
        )
        .await?;
        self.commit(tx).await?;
        Ok(record)
    }

    pub async fn delete_personal_episode(&self, ep_id: &str, expected: Option<i64>) -> Result<()> {
        let mut tx = self.write().await?;
        if let Some(expected) = expected {
            let current: Option<i64> =
                sqlx::query_scalar("SELECT updated_at FROM personal_episodes WHERE id=?")
                    .bind(ep_id)
                    .fetch_optional(&mut *tx)
                    .await?;
            if current.is_some_and(|at| at != expected) {
                return Err(Fault::conflict("episode changed; reload before editing"));
            }
        }
        let changed = sqlx::query("DELETE FROM personal_episodes WHERE id=?")
            .bind(ep_id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        if changed == 0 {
            tx.rollback().await?;
            return Err(Fault::missing("personal episode"));
        }
        // Trigger `personal_episodes_fts_ad` already cleans FTS, keep explicit delete idempotent.
        sqlx::query("DELETE FROM personal_episodes_fts WHERE episode_id=?")
            .bind(ep_id)
            .execute(&mut *tx)
            .await?;
        emit(&mut tx, "work.memory_changed", json!({"episode_id": ep_id})).await?;
        self.commit(tx).await
    }

    /// Merge `drop_ids` into `keep_id` inside `chat_id`, folding `seq_start`/`seq_end`
    /// bounds and entities cleanly, updating `topic`/`summary`/`status`, and deleting
    /// the superseded episodes in one atomic transaction.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn merge_personal_episodes(
        tx: &mut SqliteConnection,
        chat_id: &str,
        keep_id: &str,
        drop_ids: &[String],
        topic: Option<&str>,
        entities: Option<Vec<String>>,
        summary: Option<&str>,
        status: Option<&str>,
    ) -> Result<Option<(PersonalEpisode, usize)>> {
        let Some(keep): Option<PersonalEpisode> = sqlx::query_as(
            "SELECT * FROM personal_episodes WHERE id=? AND chat_id=? AND manual=0 LIMIT 1",
        )
        .bind(keep_id)
        .bind(chat_id)
        .fetch_optional(&mut *tx)
        .await?
        else {
            return Ok(None);
        };

        let mut sources = keep.source_seqs;
        let mut seq_start = keep.seq_start;
        let mut seq_end = keep.seq_end;
        let mut merged_entities = entities
            .map(normalize_entities)
            .unwrap_or_else(|| keep.entities.clone());
        let mut dropped_ids: Vec<String> = Vec::new();
        for did in drop_ids {
            let trimmed = did.trim();
            if trimmed.is_empty() || trimmed == keep.id || dropped_ids.iter().any(|x| x == trimmed)
            {
                continue;
            }
            let Some(other): Option<PersonalEpisode> = sqlx::query_as(
                "SELECT * FROM personal_episodes WHERE id=? AND chat_id=? AND manual=0 LIMIT 1",
            )
            .bind(trimmed)
            .bind(chat_id)
            .fetch_optional(&mut *tx)
            .await?
            else {
                return Ok(None);
            };
            if sources.is_empty() || other.source_seqs.is_empty() {
                sources.clear();
            } else {
                sources.extend(other.source_seqs);
            }
            seq_start = seq_start.min(other.seq_start);
            seq_end = seq_end.max(other.seq_end);
            for ent in other.entities {
                if !merged_entities.iter().any(|e| e.eq_ignore_ascii_case(&ent))
                    && merged_entities.len() < 12
                {
                    merged_entities.push(ent);
                }
            }
            dropped_ids.push(other.id);
        }

        if dropped_ids.is_empty() {
            return Ok(None);
        }
        sources.sort_unstable();
        sources.dedup();
        let next_topic = topic
            .map(|t| clip_clean(t, 120))
            .filter(|t| !t.is_empty())
            .unwrap_or(keep.topic);
        let next_summary = summary
            .map(|s| clip_clean(s, 1200))
            .filter(|s| !s.is_empty())
            .unwrap_or(keep.summary);
        let next_status = match status.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("resolved") => "resolved",
            Some("active") => "active",
            _ => keep.status.as_str(),
        };
        let ts = now();

        let record: PersonalEpisode = sqlx::query_as(
            "UPDATE personal_episodes
             SET topic=?, entities=?, summary=?, status=?, seq_start=?, seq_end=?, source_seqs=?, updated_at=MAX(updated_at+1,?)
             WHERE id=? RETURNING *",
        )
        .bind(&next_topic)
        .bind(serde_json::to_string(&merged_entities)?)
        .bind(&next_summary)
        .bind(next_status)
        .bind(seq_start)
        .bind(seq_end)
        .bind(serde_json::to_string(&sources)?)
        .bind(ts)
        .bind(&keep.id)
        .fetch_one(&mut *tx)
        .await?;
        sync_episode_fts_upsert(tx, &record).await?;

        for did in &dropped_ids {
            sqlx::query("DELETE FROM personal_episodes WHERE id=? AND chat_id=?")
                .bind(did)
                .bind(chat_id)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM personal_episodes_fts WHERE episode_id=?")
                .bind(did)
                .execute(&mut *tx)
                .await?;
        }

        emit(tx, "work.memory_changed", json!({"episode_id": record.id})).await?;
        Ok(Some((record, dropped_ids.len())))
    }

    pub async fn prune_memory_fts_orphans(&self) -> Result<(usize, usize)> {
        let mut tx = self.write().await?;
        let wm = sqlx::query(
            "DELETE FROM work_memories_fts WHERE memory_id NOT IN (SELECT id FROM work_memories)",
        )
        .execute(&mut *tx)
        .await?
        .rows_affected() as usize;
        let ep = sqlx::query(
            "DELETE FROM personal_episodes_fts WHERE episode_id NOT IN (SELECT id FROM personal_episodes)",
        )
        .execute(&mut *tx)
        .await?
        .rows_affected() as usize;
        if wm > 0 || ep > 0 {
            self.commit(tx).await?;
        } else {
            tx.rollback().await?;
        }
        Ok((wm, ep))
    }

    /// Only discard redundant generated rows. Keep independent hand-edited
    /// preferences and never copy text onto another source identity.
    pub async fn dedupe_global_preferences(&self) -> Result<usize> {
        let mut tx = self.write().await?;
        let prefs: Vec<super::work_memory::WorkMemory> = sqlx::query_as(
            "SELECT * FROM work_memories
             WHERE kind='preference' AND authority='dream' AND responsibility_id IS NULL
               AND project_id IS NULL AND scope_chat_id IS NULL
               AND (expires_at IS NULL OR expires_at>?)
             ORDER BY updated_at DESC, created_at DESC, id",
        )
        .bind(now())
        .fetch_all(&mut *tx)
        .await?;

        let mut kept: Vec<super::work_memory::WorkMemory> = Vec::new();
        let mut remove_ids: Vec<String> = Vec::new();
        for pref in prefs {
            if kept.iter().any(|k| {
                k.text.trim().eq_ignore_ascii_case(pref.text.trim())
                    && k.source_message_seq == pref.source_message_seq
            }) {
                remove_ids.push(pref.id);
            } else {
                kept.push(pref);
            }
        }

        if remove_ids.is_empty() {
            tx.rollback().await?;
            return Ok(0);
        }
        for rid in &remove_ids {
            sqlx::query("DELETE FROM work_memories WHERE id=?")
                .bind(rid)
                .execute(&mut *tx)
                .await?;
            super::work_memory::sync_fts_delete(&mut tx, rid).await?;
        }
        emit(
            &mut tx,
            "work.memory_changed",
            json!({"deduped_preferences": remove_ids.len()}),
        )
        .await?;
        self.commit(tx).await?;
        Ok(remove_ids.len())
    }
}

mod recall;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mixed_cjk_ascii_query_matches_canvas_gis_quiz() {
        let terms = extract_query_terms("帮我完成下周二的GIS reading quiz");
        assert!(terms.contains(&"gis".to_owned()));
        assert!(terms.contains(&"reading".to_owned()));
        assert!(terms.contains(&"quiz".to_owned()));
        assert!(terms.iter().any(|t| t == "周二" || t == "下周二"));

        let relevant = "GIS Reading Quiz 3 (Chapter 2) 截止 12 月 8 日 23:59";
        let unrelated = "绝区零 3.4 离线协议回归测试通过 53 项";
        assert!(score_text_match(&terms, relevant) > 5.0);
        assert_eq!(score_text_match(&terms, unrelated), 0.0);
    }

    #[test]
    fn anti_poisoning_gate_blocks_patrol_bans_and_allows_user_preferences() {
        assert!(is_prohibited_preference_candidate(
            "仅只读巡检，不点测验标题或 Take/Resume，不提交或改变待办状态"
        ));
        assert!(is_prohibited_preference_candidate(
            "不能冒充真人或绕过人机验证"
        ));
        assert!(!is_prohibited_preference_candidate(
            "回复默认用简洁中文，时间统一按北京时间显示。"
        ));
        assert!(!is_prohibited_preference_candidate(
            "zzz-rev 项目默认使用 GPT-6.1-Sol xhigh。"
        ));
        assert!(is_prohibited_preference_candidate(
            "这部分我不能协助完成，请改用独立宿主"
        ));
        assert!(is_refusal_contaminated_episode(
            "原对话确认依赖加载模块，这部分我不能协助完成。"
        ));
        assert!(!is_refusal_contaminated_episode(
            "ValorantTrainer 离线本地服务器训练端已接通 PLAN v2 调度。"
        ));
    }

    #[test]
    fn dotted_version_tokens_and_near_duplicate_preferences() {
        let terms = extract_query_terms("用户明确要求继续使用GPT-6.1-Sol 3.4版本");
        assert!(terms.contains(&"gpt-6.1-sol".to_owned()), "terms={terms:?}");
        assert!(terms.contains(&"3.4".to_owned()), "terms={terms:?}");

        assert!(is_near_duplicate_preference(
            Some("pref-preferred-model"),
            "用户明确要求继续使用GPT-6.1-Sol。",
            Some("pref-project-model"),
            "希望项目执行助手使用 GPT-6.1-Sol。"
        ));
        assert!(!is_near_duplicate_preference(
            Some("pref-language"),
            "回复默认用简洁中文。",
            Some("pref-timezone"),
            "时间统一按北京时间显示。"
        ));
        assert!(!is_near_duplicate_preference(
            Some("pref-preferred-model"),
            "主对话默认使用 GPT-6.1-Sol。",
            Some("pref-fallback-model"),
            "备用模型优先选 Claude-4。"
        ));
    }

    #[tokio::test]
    async fn episode_pages_reach_older_rows_and_break_ties_after_filtering() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let store = Store::open(tmp.path().to_path_buf()).await?;
        // All rows have the same timestamp and end sequence. Row 000 has
        // an invalid source and must consume no space in either page.
        sqlx::query(
            "WITH RECURSIVE rows(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM rows WHERE i<203)
             INSERT INTO personal_episodes
                (id,chat_id,topic,summary,seq_start,seq_end,source_seqs,created_at,updated_at)
             SELECT printf('ep-%03d',i),'top','demo','summary',1,1,
                    CASE WHEN i=0 THEN '[1]' ELSE '[]' END,10,10 FROM rows",
        )
        .execute(&store.pool)
        .await?;
        let first = store.personal_episodes("top", 400).await?;
        assert_eq!(first.len(), 200);
        assert_eq!(first[0].id, "ep-001");
        assert_eq!(first[199].id, "ep-200");
        let tail = store.personal_episodes_page("top", 100, 200).await?;
        assert_eq!(
            tail.iter().map(|ep| ep.id.as_str()).collect::<Vec<_>>(),
            ["ep-201", "ep-202", "ep-203"]
        );
        assert!(
            store
                .personal_episodes_page("top", 100, 203)
                .await?
                .is_empty()
        );
        assert!(store.personal_episodes_page("top", 100, -1).await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn long_chinese_episode_fts_triggers_and_beyond_window_recall() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open(tmp.path().to_path_buf()).await.unwrap();
        let top = store.chat("top").await.unwrap();

        // 1. Long Chinese topic (85 chars = 255 bytes > old 160-byte cap) & summary (520 chars = 1560 bytes > old 1200-byte cap).
        let long_topic = "绝区零协议解析与离线服务回放工具链重构记录".repeat(4);
        let long_summary = "已完成核心协议解析器的字段校验与离线回归验证。".repeat(22);
        let saved = store
            .upsert_personal_episode(NewPersonalEpisode {
                episode_id: None,
                chat_id: "top".into(),
                topic: long_topic,
                entities: vec!["zzz-rev".into(), "3.4".into()],
                summary: long_summary,
                status: "active".into(),
                seq_start: 1,
                seq_end: 5,
            })
            .await
            .expect("long Chinese episode must not be rejected by UTF-8 byte cap");

        // 2. Deleting the episode must leave ZERO orphans in personal_episodes_fts (trigger + sync).
        store
            .delete_personal_episode(&saved.id, None)
            .await
            .unwrap();
        let health = store.memory_health_counts("top").await.unwrap();
        assert_eq!(health.personal_episodes_fts_orphans, 0);

        // 3. Seed one old distinct episode (older than the 80-row recency window) + 90 newer filler episodes.
        let old_ep = store
            .upsert_personal_episode(NewPersonalEpisode {
                episode_id: None,
                chat_id: "top".into(),
                topic: "Aurora Quantum Compiler Notes".into(),
                entities: vec!["AuroraQC".into(), "QASM".into()],
                summary: "AuroraQC QASM backend passed all 42 verification circuits.".into(),
                status: "resolved".into(),
                seq_start: 10,
                seq_end: 14,
            })
            .await
            .unwrap();
        // Push its updated_at far into the past so it falls strictly outside ORDER BY updated_at DESC LIMIT 80.
        sqlx::query("UPDATE personal_episodes SET updated_at=? WHERE id=?")
            .bind(old_ep.updated_at - 86_400_000 * 30)
            .bind(&old_ep.id)
            .execute(&store.pool)
            .await
            .unwrap();

        for i in 0..85 {
            store
                .upsert_personal_episode(NewPersonalEpisode {
                    episode_id: None,
                    chat_id: "top".into(),
                    topic: format!("Unrelated Daily Log #{i}"),
                    entities: vec![format!("LogItem{i}")],
                    summary: format!("Routine unrelated filler note number {i}."),
                    status: "resolved".into(),
                    seq_start: 100 + i * 2,
                    seq_end: 101 + i * 2,
                })
                .await
                .unwrap();
        }

        let recalled = store
            .hybrid_recall_for_turn(&top, "帮我找一下 AuroraQC QASM 的结果", 4096)
            .await
            .unwrap();
        assert!(
            recalled.contains("Aurora Quantum Compiler Notes"),
            "hybrid recall must reach older episodes beyond 80-row window via FTS5: {recalled}"
        );
    }

    #[test]
    fn score_text_match_handles_hyphenated_and_compact_ascii_tokens() {
        let terms = extract_query_terms("帮我再看一下今天要交的inclass任务");
        assert!(
            score_text_match(&terms, "GIS In-Class 4 制图练习") >= 3.0,
            "inclass should match In-Class 4: terms={terms:?}"
        );
        let hyphen_terms = extract_query_terms("看看 In-Class 作业");
        assert!(
            score_text_match(&hyphen_terms, "今天的 inclass 作业还没交") >= 3.0,
            "In-Class should match inclass: terms={hyphen_terms:?}"
        );
    }
}
