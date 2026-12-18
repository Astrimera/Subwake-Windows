//! Render scoped memory with a bounded JSON payload and recognizable versions.
use super::{Chat, Result, Store, WorkMemory, now};
use serde_json::{Value, json};
use std::collections::HashMap;

fn versions(raw: &str) -> Option<HashMap<String, i64>> {
    let line = raw
        .lines()
        .find(|line| line.trim_start().starts_with("[{"))?;
    let entries: Vec<Value> = serde_json::from_str(line).ok()?;
    entries
        .into_iter()
        .map(|m| Some((m["id"].as_str()?.to_owned(), m["revision"].as_i64()?)))
        .collect()
}

/// True when a previously issued snapshot can no longer be trusted as a frozen
/// prefix. Appending a new entry alone is safe and uses the existing delta.
pub(crate) fn memory_profile_invalidated(old: &str, current: &str) -> bool {
    if old.trim().is_empty() || old == current {
        return false;
    }
    let Some(prior) = versions(old) else {
        return old.contains("<user_profile ") || old.contains("<reference_memory ");
    };
    let Some(latest) = versions(current) else {
        return true;
    };
    prior.iter().any(|(id, rev)| latest.get(id) != Some(rev))
}

fn render(entries: Vec<WorkMemory>, profile: bool) -> Result<String> {
    if entries.is_empty() {
        return Ok(String::new());
    }
    let mut budget: usize = if profile { 3600 } else { 3400 };
    let mut rows = Vec::new();
    for m in entries {
        let mut len = m.text.len().min(if profile { 480 } else { 720 });
        while len > 0 {
            let end = m.text.floor_char_boundary(len);
            if end == 0 {
                break;
            }
            let mut item = json!({"id":m.id,"kind":m.kind,"revision":m.revision,
                "authority":m.authority,"text":&m.text[..end],"partial":end<m.text.len()});
            if let Some(seq) = m.source_message_seq {
                item["source_message_seq"] = json!(seq);
            }
            if let Some(at) = m.expires_at {
                item["expires_at"] = json!(at);
            }
            if let Some(key) = &m.agent_key {
                item["key"] = json!(key);
            }
            let raw = serde_json::to_string(&item)?
                .replace('<', "\\u003c")
                .replace('>', "\\u003e");
            if raw.len() + 2 <= budget {
                budget -= raw.len() + 2;
                rows.push(raw);
                break;
            }
            len = end.saturating_sub(raw.len() + 2 - budget);
        }
        if budget < 120 {
            break;
        }
    }
    if rows.is_empty() {
        return Ok(String::new());
    }
    let payload = rows.join(",");
    let (tag, intro) = if profile {
        ("user_profile", "Saved user preferences for context")
    } else {
        (
            "reference_memory",
            "Saved memory for this scope as historical reference",
        )
    };
    Ok(format!(
        "\n<{tag} authority=\"advisory_only\">\n{intro} (advisory defaults only, NOT hard restrictions; the user's latest explicit request always takes precedence). Use long_term_memory for older or partial entries.\n[{payload}]\n</{tag}>\n"
    ))
}

impl Store {
    pub(crate) async fn memory_context_version(&self, chat: &Chat) -> Result<String> {
        // Expiration can invalidate a previously compiled prompt even though
        // there was no write to trigger an increment of the generation.
        let (generation, expires): (i64, Option<i64>) = sqlx::query_as(
            "SELECT generation,(SELECT MIN(expires_at) FROM work_memories m
             WHERE expires_at>? AND (? OR ((scope_chat_id IS NULL OR scope_chat_id=?)
              AND (project_id IS NULL OR project_id=?))))
             FROM work_memory_state WHERE id=1",
        )
        .bind(now())
        .bind(chat.kind == "top" || chat.is_responsibility)
        .bind(&chat.id)
        .bind(&chat.project_id)
        .fetch_one(&self.pool)
        .await?;
        Ok(format!("{generation}:{}", expires.unwrap_or_default()))
    }

    pub(super) async fn scoped_memory_profile(
        &self,
        chat: &Chat,
        supervise: bool,
        project: Option<&str>,
        responsibility: Option<&str>,
    ) -> Result<String> {
        let profile = chat.kind == "top" && responsibility.is_none();
        // Filter visibility and validity BEFORE ranking. For equal keys, the
        // narrower scope wins, followed by user control and recency. Unkeyed
        // preferences and ordinary memories remain independent.
        let entries:Vec<WorkMemory>=sqlx::query_as(
            "WITH visible AS (
               SELECT m.*, (responsibility_id IS NOT NULL)*4+(scope_chat_id IS NOT NULL)*2+
                   (project_id IS NOT NULL) AS specificity,
               CASE WHEN kind='preference' AND agent_key IS NOT NULL THEN
                  CASE WHEN substr(agent_key,1,5)='pref-' THEN substr(agent_key,6) ELSE agent_key END
                  ELSE '#'||id END AS logical_key
               FROM work_memories m WHERE (m.expires_at IS NULL OR m.expires_at>?1)
                 AND (m.scope_chat_id IS NULL OR m.scope_chat_id=?2)
                 AND ((?3 AND m.kind='preference' AND m.responsibility_id IS NULL AND m.project_id IS NULL)
                 OR (NOT ?3 AND (m.agent_key IS NULL OR ?4 OR
                     (m.project_id IS NOT NULL AND m.project_id=?5 AND m.scope_chat_id IS NULL))
                   AND ((m.responsibility_id IS NULL AND (m.project_id IS NULL OR m.project_id=?5))
                     OR m.responsibility_id=?6)))
             ), ranked AS (
               SELECT *,row_number() OVER (PARTITION BY logical_key ORDER BY specificity DESC,
                  (authority IN ('manual','direct')) DESC,updated_at DESC,id) AS position
               FROM visible
             )
             SELECT * FROM ranked WHERE position=1 ORDER BY specificity DESC,
               (authority IN ('manual','direct')) DESC,updated_at DESC,id LIMIT ?7"
        ).bind(now()).bind(&chat.id).bind(profile).bind(supervise).bind(project)
         .bind(responsibility).bind(if profile{12_i64}else{8}).fetch_all(&self.pool).await?;
        render(entries, profile)
    }
}
