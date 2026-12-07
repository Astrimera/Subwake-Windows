use super::{Store, emit};
use crate::error::Result;
use crate::types::{Chat, id, nonempty, now};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::SqliteConnection;
use std::collections::HashSet;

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
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug)]
pub struct NewPersonalEpisode {
    pub chat_id: String,
    pub topic: String,
    pub entities: Vec<String>,
    pub summary: String,
    pub status: String,
    pub seq_start: i64,
    pub seq_end: i64,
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
    ];
    BANNED_MARKERS.iter().any(|needle| lower.contains(needle))
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0xF900..=0xFAFF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
    )
}

/// Extract deterministic mixed CJK + ASCII search terms from a user turn or query.
/// Produces lowercase ASCII words (`>=2` chars) plus CJK 2-grams/3-grams while
/// filtering ultra-common filler words so mixed queries like
/// `"帮我完成下周二的GIS reading quiz"` match both English entities and Chinese topics.
pub(crate) fn extract_query_terms(raw: &str) -> Vec<String> {
    const ASCII_STOP: &[&str] = &[
        "the", "and", "for", "with", "that", "this", "from", "have", "what", "when", "where",
        "how", "can", "you", "your", "please", "help", "just", "about", "into", "then",
    ];
    const CJK_STOP: &[&str] = &[
        "帮我", "请你", "一下", "一个", "这个", "那个", "什么", "怎么", "为什么", "可以",
        "现在", "今天", "明天", "一下吧", "是不是", "有没有", "不要", "还是", "或者", "因为",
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
        if buf.len() >= 2 {
            let low = buf.to_ascii_lowercase();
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

    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            flush_cjk(&mut cjk_run, &mut push_term);
            ascii_buf.push(ch);
        } else if is_cjk(ch) {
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

/// Score a candidate text against extracted query terms (weighted higher for
/// distinctive ASCII tokens / 3-grams and entity matches).
pub(crate) fn score_text_match(terms: &[String], haystack: &str) -> f64 {
    if terms.is_empty() || haystack.is_empty() {
        return 0.0;
    }
    let lower = haystack.to_ascii_lowercase();
    let mut score = 0.0;
    for term in terms {
        if lower.contains(term.as_str()) {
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
    ["巡检", "定时", "长期事项", "规则", "responsibility", "schedule", "cron"]
        .iter()
        .any(|needle| lower.contains(needle))
}

async fn sync_episode_fts_upsert(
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
        let raw: Option<String> =
            sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
                .bind(DREAM_PREF_KEY)
                .fetch_optional(&self.pool)
                .await?;
        Ok(match raw {
            Some(v) => serde_json::from_str(&v).unwrap_or_default(),
            None => DreamSettings::default(),
        })
    }

    pub async fn update_dream_settings(&self, update: DreamSettingsUpdate) -> Result<DreamSettings> {
        let mut tx = self.write().await?;
        let raw: Option<String> =
            sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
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

    pub(crate) async fn advance_dream_watermark(&self, seq: i64, ts: i64) -> Result<DreamSettings> {
        let mut tx = self.write().await?;
        let raw: Option<String> =
            sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
                .bind(DREAM_PREF_KEY)
                .fetch_optional(&mut *tx)
                .await?;
        let mut current: DreamSettings = raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        current.last_processed_seq = current.last_processed_seq.max(seq);
        current.last_run_at = ts;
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

    pub async fn personal_episodes(
        &self,
        chat_id: &str,
        limit: i64,
    ) -> Result<Vec<PersonalEpisode>> {
        Ok(sqlx::query_as(
            "SELECT * FROM personal_episodes WHERE chat_id=? ORDER BY updated_at DESC, seq_end DESC LIMIT ?",
        )
        .bind(chat_id)
        .bind(limit.clamp(1, 100))
        .fetch_all(&self.pool)
        .await?)
    }

    pub async fn upsert_personal_episode(
        &self,
        draft: NewPersonalEpisode,
    ) -> Result<PersonalEpisode> {
        nonempty(&draft.topic, 160, "episode topic")?;
        nonempty(&draft.summary, 1200, "episode summary")?;
        let status = match draft.status.trim().to_ascii_lowercase().as_str() {
            "resolved" => "resolved",
            _ => "active",
        };
        let entities: Vec<String> = draft
            .entities
            .into_iter()
            .map(|e| e.trim().to_owned())
            .filter(|e| !e.is_empty() && e.chars().count() <= 80)
            .take(12)
            .collect();
        let ts = now();
        let mut tx = self.write().await?;

        // Merge into an existing active episode with the same normalized topic if present.
        let existing: Option<PersonalEpisode> = sqlx::query_as(
            "SELECT * FROM personal_episodes
             WHERE chat_id=? AND lower(topic)=lower(?) AND status='active'
             ORDER BY updated_at DESC LIMIT 1",
        )
        .bind(&draft.chat_id)
        .bind(draft.topic.trim())
        .fetch_optional(&mut *tx)
        .await?;

        let record: PersonalEpisode = if let Some(prev) = existing {
            let mut merged_entities = prev.entities;
            for ent in entities {
                if !merged_entities
                    .iter()
                    .any(|e| e.eq_ignore_ascii_case(&ent))
                    && merged_entities.len() < 12
                {
                    merged_entities.push(ent);
                }
            }
            sqlx::query_as(
                "UPDATE personal_episodes
                 SET entities=?, summary=?, status=?, seq_start=MIN(seq_start, ?),
                     seq_end=MAX(seq_end, ?), updated_at=?
                 WHERE id=? RETURNING *",
            )
            .bind(serde_json::to_string(&merged_entities)?)
            .bind(draft.summary.trim())
            .bind(status)
            .bind(draft.seq_start)
            .bind(draft.seq_end)
            .bind(ts)
            .bind(&prev.id)
            .fetch_one(&mut *tx)
            .await?
        } else {
            let ep_id = id();
            sqlx::query_as(
                "INSERT INTO personal_episodes
                 (id, chat_id, topic, entities, summary, status, seq_start, seq_end, created_at, updated_at)
                 VALUES(?,?,?,?,?,?,?,?,?,?) RETURNING *",
            )
            .bind(&ep_id)
            .bind(&draft.chat_id)
            .bind(draft.topic.trim())
            .bind(serde_json::to_string(&entities)?)
            .bind(draft.summary.trim())
            .bind(status)
            .bind(draft.seq_start)
            .bind(draft.seq_end)
            .bind(ts)
            .bind(ts)
            .fetch_one(&mut *tx)
            .await?
        };

        sync_episode_fts_upsert(&mut tx, &record).await?;
        emit(&mut tx, "work.memory_changed", json!({"episode_id": record.id})).await?;
        self.commit(tx).await?;
        Ok(record)
    }

    /// Upsert a distilled global user preference from Sleep-Time Dreaming, enforcing
    /// the anti-poisoning gate and keeping global preferences concise (`<= 12` rows).
    pub(crate) async fn upsert_dream_preference(&self, key: &str, text: &str) -> Result<bool> {
        if is_prohibited_preference_candidate(text) {
            return Ok(false);
        }
        let clean_key: String = key
            .trim()
            .to_ascii_lowercase()
            .chars()
            .map(|c| {
                if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' {
                    c
                } else {
                    '-'
                }
            })
            .take(64)
            .collect();
        let clean_key = clean_key.trim_matches('-');
        if clean_key.is_empty() {
            return Ok(false);
        }
        let pref_key = if clean_key.starts_with("pref-") {
            clean_key.to_owned()
        } else {
            format!("pref-{clean_key}")
        };

        let mut tx = self.write().await?;
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM work_memories
             WHERE kind='preference' AND responsibility_id IS NULL AND project_id IS NULL
               AND scope_chat_id IS NULL AND (expires_at IS NULL OR expires_at>?)",
        )
        .bind(now())
        .fetch_one(&mut *tx)
        .await?;
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM work_memories
             WHERE agent_key=? AND responsibility_id IS NULL AND project_id IS NULL AND scope_chat_id IS NULL)",
        )
        .bind(&pref_key)
        .fetch_one(&mut *tx)
        .await?;
        if !exists && count >= 12 {
            tx.rollback().await?;
            return Ok(false);
        }
        let ts = now();
        let memory_id = id();
        let record: super::work_memory::WorkMemory = sqlx::query_as(
            "INSERT INTO work_memories
             (id, request_key, create_hash, kind, text, project_id, scope_chat_id, agent_key, source, created_at, updated_at)
             VALUES(?,?,?,'preference',?,NULL,NULL,?,'Sleep-time consolidator',?,?)
             ON CONFLICT(COALESCE(scope_chat_id,''),COALESCE(project_id,''),agent_key)
             WHERE agent_key IS NOT NULL DO UPDATE
             SET kind='preference', text=excluded.text, responsibility_id=NULL, source=excluded.source, updated_at=excluded.updated_at
             RETURNING *",
        )
        .bind(&memory_id)
        .bind(format!("dream-pref:{memory_id}"))
        .bind("")
        .bind(text.trim())
        .bind(&pref_key)
        .bind(ts)
        .bind(ts)
        .fetch_one(&mut *tx)
        .await?;
        super::work_memory::sync_fts_upsert(
            &mut tx,
            &record.id,
            &record.kind,
            &record.text,
            &record.source,
        )
        .await?;
        emit(&mut tx, "work.memory_changed", json!({"id": record.id})).await?;
        self.commit(tx).await?;
        Ok(true)
    }

    /// Layer 2 (Active Workstreams Index): deterministic, zero-LLM 1-line summary
    /// of active registered projects and active responsibilities so `top` sees all
    /// ongoing areas cleanly instead of one stale coding project monopolizing `Current objective`.
    pub(crate) async fn active_workstreams_index(&self) -> Result<String> {
        let projects: Vec<(String, String, String, Option<String>)> = sqlx::query_as(
            "SELECT p.id, p.title, p.root,
                (SELECT r.state FROM chats c JOIN runs r ON r.chat_id=c.id
                 WHERE c.project_id=p.id AND c.archived=0 ORDER BY r.seq DESC LIMIT 1) AS last_state
             FROM projects p
             ORDER BY p.title ASC LIMIT 12",
        )
        .fetch_all(&self.pool)
        .await?;

        let responsibilities: Vec<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT w.id, json_extract(w.plan, '$.title') AS title,
                (SELECT rr.payload_summary FROM responsibility_runs rr
                 WHERE rr.responsibility_id=w.id AND COALESCE(rr.payload_summary,'')<>''
                 ORDER BY rr.seq DESC LIMIT 1) AS last_summary,
                (SELECT r.state FROM responsibility_runs rr JOIN runs r ON r.id=rr.run_id
                 WHERE rr.responsibility_id=w.id ORDER BY rr.seq DESC LIMIT 1) AS last_state
             FROM responsibilities w
             WHERE w.paused = 0
             ORDER BY w.updated_at DESC LIMIT 12",
        )
        .fetch_all(&self.pool)
        .await?;

        if projects.is_empty() && responsibilities.is_empty() {
            return Ok(String::new());
        }

        let mut lines = Vec::new();
        if !projects.is_empty() {
            lines.push("Projects:".to_owned());
            for (pid, title, root, state) in projects {
                let st = state.as_deref().unwrap_or("idle");
                lines.push(format!("- {title} (id={pid}, root={root}, latest={st})"));
            }
        }
        if !responsibilities.is_empty() {
            lines.push("Active responsibilities (isolated background jobs):".to_owned());
            for (rid, title, summary, state) in responsibilities {
                let st = state.as_deref().unwrap_or("scheduled");
                let note = summary
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| {
                        let clipped: String = s.chars().take(120).collect();
                        format!(" — {clipped}")
                    })
                    .unwrap_or_default();
                lines.push(format!("- {title} (id={rid}, latest={st}){note}"));
            }
        }
        let mut body = lines.join("\n");
        if body.len() > 1600 {
            let end = body.floor_char_boundary(1600);
            body.truncate(end);
        }
        Ok(format!(
            "<active_workstreams authority=\"advisory_only\">\n{body}\n</active_workstreams>"
        ))
    }

    /// Layer 3 (Turn-Time Hybrid Recall): retrieves topic-relevant episodic digests,
    /// non-global memories, and recent responsibility factual summaries for the
    /// latest user message. Responsibility operational procedures (`responsibility_id IS NOT NULL`)
    /// are excluded unless the user explicitly asks about patrol/schedule rules.
    pub(crate) async fn hybrid_recall_for_turn(
        &self,
        chat: &Chat,
        query: &str,
        max_bytes: usize,
    ) -> Result<String> {
        let terms = extract_query_terms(query);
        if terms.is_empty() {
            return Ok(String::new());
        }
        let allow_patrol_rules = query_asks_about_patrol_rules(query);
        let ts = now();

        struct Candidate {
            score: f64,
            line: String,
        }
        let mut candidates: Vec<Candidate> = Vec::new();

        // 1. Personal episodic topic digests (Dot Chronicle style).
        let episodes: Vec<PersonalEpisode> = sqlx::query_as(
            "SELECT * FROM personal_episodes WHERE chat_id=? ORDER BY updated_at DESC LIMIT 60",
        )
        .bind(&chat.id)
        .fetch_all(&self.pool)
        .await?;
        for ep in episodes {
            let entity_str = ep.entities.join(" ");
            let base = score_text_match(&terms, &ep.topic) * 1.6
                + score_text_match(&terms, &entity_str) * 1.8
                + score_text_match(&terms, &ep.summary);
            if base >= 2.0 {
                let age_days = ((ts - ep.updated_at).max(0) as f64) / 86_400_000.0;
                let recency = 1.0 / (1.0 + age_days * 0.08);
                let snippet: String = ep.summary.chars().take(280).collect();
                candidates.push(Candidate {
                    score: base * recency + if ep.status == "active" { 0.4 } else { 0.0 },
                    line: format!(
                        "- [episode · {} · {}] {} (msgs #{}..#{})",
                        ep.topic, ep.status, snippet, ep.seq_start, ep.seq_end
                    ),
                });
            }
        }

        // 2. Scoped/archival work memories (skip global preferences already in Layer 1,
        //    and skip responsibility patrol rules unless explicitly requested).
        let memories: Vec<super::work_memory::WorkMemory> = sqlx::query_as(
            "SELECT * FROM work_memories
             WHERE (expires_at IS NULL OR expires_at>?)
               AND NOT (kind='preference' AND responsibility_id IS NULL AND project_id IS NULL AND scope_chat_id IS NULL)
             ORDER BY updated_at DESC LIMIT 80",
        )
        .bind(ts)
        .fetch_all(&self.pool)
        .await?;
        for mem in memories {
            if mem.responsibility_id.is_some() && !allow_patrol_rules {
                continue;
            }
            let key_str = mem.agent_key.as_deref().unwrap_or("");
            let base = score_text_match(&terms, key_str) * 1.4 + score_text_match(&terms, &mem.text);
            if base >= 2.2 {
                let age_days = ((ts - mem.updated_at).max(0) as f64) / 86_400_000.0;
                let recency = 1.0 / (1.0 + age_days * 0.05);
                let snippet: String = mem.text.chars().take(280).collect();
                candidates.push(Candidate {
                    score: base * recency,
                    line: format!("- [memory · {} · {}] {}", mem.kind, mem.id, snippet),
                });
            }
        }

        // 3. Latest factual outcomes from active responsibilities (`payload_summary` only—
        //    NEVER their read-only patrol objectives/restrictions).
        let resp_facts: Vec<(String, String, i64)> = sqlx::query_as(
            "SELECT json_extract(w.plan, '$.title') AS title, rr.payload_summary, rr.created_at
             FROM responsibilities w
             JOIN responsibility_runs rr ON rr.seq = (
                 SELECT MAX(x.seq) FROM responsibility_runs x
                 WHERE x.responsibility_id=w.id AND COALESCE(x.payload_summary,'')<>''
             )
             WHERE w.paused = 0
             ORDER BY rr.created_at DESC LIMIT 20",
        )
        .fetch_all(&self.pool)
        .await?;
        for (title, summary, created_at) in resp_facts {
            let base =
                score_text_match(&terms, &title) * 1.3 + score_text_match(&terms, &summary);
            if base >= 2.0 {
                let age_days = ((ts - created_at).max(0) as f64) / 86_400_000.0;
                let recency = 1.0 / (1.0 + age_days * 0.1);
                let snippet: String = summary.chars().take(240).collect();
                candidates.push(Candidate {
                    score: base * recency,
                    line: format!("- [recent_check · {}] {}", title, snippet),
                });
            }
        }

        if candidates.is_empty() {
            return Ok(String::new());
        }
        candidates.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
        });

        let header = "<recalled_context authority=\"advisory_only\">\n\
                      Topic-matched historical reference for this turn (non-binding background facts only; the user's explicit request below always takes precedence):\n";
        let footer = "</recalled_context>";
        let mut out = String::from(header);
        let budget = max_bytes.saturating_sub(header.len() + footer.len());
        let mut used = 0usize;
        for cand in candidates.into_iter().take(6) {
            if used + cand.line.len() + 1 > budget {
                break;
            }
            out.push_str(&cand.line);
            out.push('\n');
            used += cand.line.len() + 1;
        }
        if used == 0 {
            return Ok(String::new());
        }
        out.push_str(footer);
        Ok(out)
    }
}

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
    }
}
