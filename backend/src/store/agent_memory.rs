use super::{
    Store,
    effects::assert_active,
    emit,
    work_memory::{MemoryDraft, MemoryKind, WorkMemory, validate},
};
use crate::agents::Tier;
use crate::error::{Fault, Result};
use crate::types::{Chat, Run, id, nonempty, now};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{QueryBuilder, Sqlite};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Remember {
        key: String,
        kind: MemoryKind,
        text: String,
        scope: Option<Scope>,
        project_id: Option<String>,
        responsibility_id: Option<String>,
    },
    Recall {
        query: Option<String>,
        project_id: Option<String>,
        limit: Option<u32>,
    },
    Forget {
        id: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Scope {
    Global,
    Project,
    Chat,
    Responsibility,
}

impl Store {
    pub async fn memory_for_chat(&self, chat_id: &str) -> Result<Vec<WorkMemory>> {
        let chat = self.chat(chat_id).await?;
        self.recall_memory(&chat, None, None, None).await
    }

    pub(crate) async fn agent_memory(&self, run: &Run, args: Value) -> Result<Value> {
        let action: Action = serde_json::from_value(args)
            .map_err(|error| Fault::invalid(format!("invalid memory request: {error}")))?;
        let chat = self.chat(&run.chat_id).await?;
        let tier = Tier::of(&chat);
        let full_access = self.global_permissions().await?.full_access;
        let is_recall = matches!(action, Action::Recall { .. });
        if !tier.supervises() && !full_access && !is_recall {
            return Err(Fault::invalid("writing long-term memory is for Subwake supervisors"));
        }
        match action {
            Action::Recall {
                query,
                project_id,
                limit,
            } => {
                let rows = self
                    .recall_memory(
                        &chat,
                        query.as_deref(),
                        project_id.as_deref(),
                        Some(limit.unwrap_or(6).clamp(1, 12)),
                    )
                    .await?;
                Ok(json!({"ok":true,"items":rows}))
            }
            Action::Remember {
                key,
                kind,
                text,
                scope,
                project_id,
                responsibility_id,
            } => {
                nonempty(&key, 100, "memory key")?;
                if !key
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                {
                    return Err(Fault::invalid(
                        "memory key must use lowercase letters, digits or hyphens",
                    ));
                }
                let active_resp_id: Option<String> = sqlx::query_scalar(
                    "SELECT responsibility_id FROM responsibility_run_context WHERE run_id=?",
                )
                .bind(&run.id)
                .fetch_optional(&self.pool)
                .await?;
                let effective_chat_resp: Option<String> = if active_resp_id.is_some() {
                    active_resp_id
                } else if chat.is_responsibility {
                    sqlx::query_scalar("SELECT id FROM responsibilities WHERE chat_id=? LIMIT 1")
                        .bind(&chat.id)
                        .fetch_optional(&self.pool)
                        .await?
                } else {
                    None
                };
                // Guardrail against self-editing memory poisoning: operational
                // procedures/adjustments written during a responsibility run must stay
                // scoped to that responsibility instead of leaking into global scope.
                let mut resolved_resp_id = responsibility_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let in_responsibility = effective_chat_resp.is_some();
                let requested_scope = scope.unwrap_or_else(|| {
                    if resolved_resp_id.is_some()
                        || (in_responsibility
                            && matches!(kind, MemoryKind::Procedure | MemoryKind::Adjustment))
                    {
                        Scope::Responsibility
                    } else {
                        match (tier, chat.project_id.is_some(), project_id.is_some()) {
                            (Tier::Coordinator, _, false) => Scope::Global,
                            (_, true, _) | (Tier::Coordinator, _, true) => Scope::Project,
                            _ => Scope::Chat,
                        }
                    }
                });
                let effective_scope = if in_responsibility
                    && matches!(requested_scope, Scope::Global)
                    && matches!(kind, MemoryKind::Procedure | MemoryKind::Adjustment)
                {
                    Scope::Responsibility
                } else {
                    requested_scope
                };
                let (project_id, scope_chat_id, responsibility_id) = match effective_scope {
                    Scope::Responsibility => {
                        let rid = resolved_resp_id
                            .take()
                            .or(effective_chat_resp.clone())
                            .ok_or_else(|| {
                                Fault::invalid("a responsibility memory needs a responsibility_id")
                            })?;
                        (None, None, Some(rid))
                    }
                    Scope::Global
                        if (tier == Tier::Coordinator || full_access)
                            && project_id.is_none()
                            && resolved_resp_id.is_none() =>
                    {
                        (None, None, None)
                    }
                    Scope::Chat if project_id.is_none() => {
                        (chat.project_id.clone(), Some(chat.id.clone()), None)
                    }
                    Scope::Project => {
                        let project_id = project_id
                            .or_else(|| chat.project_id.clone())
                            .ok_or_else(|| Fault::invalid("a project memory needs a project ID"))?;
                        if !full_access
                            && tier != Tier::Coordinator
                            && Some(&project_id) != chat.project_id.as_ref()
                        {
                            return Err(Fault::invalid(
                                "memory project is outside this manager's scope",
                            ));
                        }
                        (Some(project_id), None, None)
                    }
                    _ => return Err(Fault::invalid("invalid memory scope for this conversation")),
                };
                if tier == Tier::Coordinator && matches!(kind, MemoryKind::Preference)
                    && scope_chat_id.is_none() && responsibility_id.is_none() {
                    // Legacy tool calls share the direct-user source check. A legacy
                    // update cannot silently remove a manually selected expiration.
                    let record = self.save_user_preference(run, &key, &text, project_id.as_deref(), None, true).await?;
                    return Ok(json!({"ok":true,"memory":record}));
                }
                let mut draft = MemoryDraft {
                    kind,
                    agent_key: None,
                    text,
                    project_id,
                    scope_chat_id,
                    responsibility_id,
                    source: match tier {
                        Tier::Coordinator => "Subwake coordinator",
                        Tier::Responsibility => "Subwake responsibility",
                        Tier::Manager => "Subwake manager",
                        Tier::Worker => "Subwake worker",
                        Tier::Quick => "Subwake quick chat",
                    }
                    .into(),
                    source_chat_id: Some(chat.id),
                    source_run_id: Some(run.id.clone()),
                    expires_at: None,
                };
                let mut tx = self.write().await?;
                assert_active(&mut tx, run).await?;
                validate(&mut tx, &mut draft).await?;
                let source_seq = super::work_memory::scoped_agent_source(&mut tx, run, &draft, &key).await?;
                let memory_id = id();
                let time = now();
                let record: WorkMemory = sqlx::query_as(
                    "INSERT INTO work_memories(id,request_key,create_hash,kind,text,project_id,
                     responsibility_id,scope_chat_id,agent_key,source,source_chat_id,source_run_id,
                     created_at,updated_at,authority,source_message_seq)
                     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'agent',?)
                     ON CONFLICT(COALESCE(scope_chat_id,''),COALESCE(project_id,''),COALESCE(responsibility_id,''),agent_key)
                     WHERE agent_key IS NOT NULL DO UPDATE SET kind=excluded.kind,
                     text=excluded.text,responsibility_id=excluded.responsibility_id,
                     source=excluded.source,source_chat_id=excluded.source_chat_id,
                     source_run_id=excluded.source_run_id,updated_at=excluded.updated_at,
                     authority='agent',revision=work_memories.revision+1,source_message_seq=excluded.source_message_seq
                     WHERE work_memories.authority NOT IN ('direct','manual','dream')
                     RETURNING *",
                )
                .bind(&memory_id)
                .bind(format!("agent-memory:{memory_id}"))
                .bind("")
                .bind(kind.name())
                .bind(draft.text.trim())
                .bind(&draft.project_id)
                .bind(&draft.responsibility_id)
                .bind(&draft.scope_chat_id)
                .bind(&key)
                .bind(&draft.source)
                .bind(&draft.source_chat_id)
                .bind(&draft.source_run_id)
                .bind(time)
                .bind(time)
                .bind(source_seq)
                .fetch_optional(&mut *tx)
                .await?.ok_or_else(||Fault::conflict("this memory is protected from automatic replacement"))?;
                super::work_memory::sync_fts_upsert(&mut tx, &record.id, &record.kind, &record.text, &record.source).await?;
                emit(&mut tx, "work.memory_changed", json!({"id":record.id})).await?;
                self.commit(tx).await?;
                Ok(json!({"ok":true,"memory":record}))
            }
            Action::Forget { id } => {
                let mut tx = self.write().await?;
                assert_active(&mut tx, run).await?;
                let previous: WorkMemory = sqlx::query_as("SELECT * FROM work_memories WHERE id=?")
                    .bind(&id).fetch_optional(&mut *tx).await?
                    .ok_or_else(|| Fault::missing("memory in this conversation's scope"))?;
                if previous.kind == "preference" {
                    if tier == Tier::Coordinator {
                        super::work_memory::validate_forget_source(&mut tx,run,&previous).await?;
                    } else if previous.authority != "agent" {
                        return Err(Fault::invalid("only the user's coordinator can forget this preference"));
                    }
                    super::work_memory::remember_suppression(&mut tx,&previous).await?;
                }
                let changed = sqlx::query(
                    "DELETE FROM work_memories WHERE id=?
                     AND (? OR scope_chat_id=? OR (scope_chat_id IS NULL
                         AND project_id IS NOT NULL AND project_id=? AND responsibility_id IS NULL))"
                ).bind(&id).bind(tier == Tier::Coordinator || full_access).bind(&chat.id).bind(&chat.project_id)
                    .execute(&mut *tx).await?.rows_affected();
                if changed == 0 {
                    return Err(Fault::missing("memory in this conversation's scope"));
                }
                super::work_memory::sync_fts_delete(&mut tx, &id).await?;
                emit(&mut tx, "work.memory_changed", json!({"id":id})).await?;
                self.commit(tx).await?;
                Ok(json!({"ok":true,"id":id}))
            }
        }
    }

    async fn recall_memory(
        &self,
        chat: &Chat,
        query: Option<&str>,
        project_id: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Vec<WorkMemory>> {
        let trimmed_query = query.map(str::trim).filter(|text| !text.is_empty());
        let mut fts_hits: Vec<WorkMemory> = Vec::new();
        if let Some(q) = trimmed_query {
            nonempty(q, 300, "memory search")?;
            let has_cjk = q.chars().any(super::episodes::is_cjk_char);
            if let Some(fts_expr) = build_fts5_query(q)
                && let Ok(rows) = self
                    .recall_memory_fts(
                        chat,
                        &fts_expr,
                        project_id,
                        if has_cjk { Some(24) } else { limit },
                    )
                    .await
                && !rows.is_empty()
            {
                if !has_cjk {
                    return Ok(rows);
                }
                // Mixed CJK+ASCII query: blend FTS5 hits with CJK/ASCII term-scored candidates
                // so entries matching BOTH Chinese and English terms outrank ASCII-only hits.
                fts_hits = rows;
            }
        }
        let mut sql = QueryBuilder::<Sqlite>::new(
            "SELECT m.* FROM work_memories m WHERE (m.expires_at IS NULL OR m.expires_at>",
        );
        sql.push_bind(now()).push(")");
        if Tier::of(chat) == Tier::Coordinator || self.global_permissions().await?.full_access {
            if let Some(project_id) = project_id {
                sql.push(" AND m.project_id=").push_bind(project_id);
            }
        } else {
            if project_id.is_some() && project_id != chat.project_id.as_deref() {
                return Err(Fault::invalid(
                    "memory project is outside this conversation's scope",
                ));
            }
            sql.push(" AND (m.scope_chat_id IS NULL OR m.scope_chat_id=").push_bind(&chat.id)
                .push(") AND ((m.responsibility_id IS NULL AND (m.project_id IS NULL OR m.project_id=")
                .push_bind(&chat.project_id)
                .push(")) OR m.responsibility_id IN (SELECT id FROM responsibilities WHERE chat_id=")
                .push_bind(&chat.id).push("))");
        }
        if let Some(query) = trimmed_query {
            let terms = super::episodes::extract_query_terms(query);
            if !terms.is_empty() {
                sql.push(" ORDER BY (m.scope_chat_id=")
                    .push_bind(&chat.id)
                    .push(") DESC,m.updated_at DESC,m.id LIMIT 120");
                let mut candidates: Vec<WorkMemory> =
                    sql.build_query_as().fetch_all(&self.pool).await?;
                if !fts_hits.is_empty() {
                    let mut seen_ids: std::collections::HashSet<String> =
                        candidates.iter().map(|m| m.id.clone()).collect();
                    for hit in fts_hits {
                        if seen_ids.insert(hit.id.clone()) {
                            candidates.push(hit);
                        }
                    }
                }
                let mut scored: Vec<(f64, WorkMemory)> = candidates
                    .into_iter()
                    .filter_map(|m| {
                        let hay = format!(
                            "{} {}",
                            m.agent_key.as_deref().unwrap_or(""),
                            m.text
                        );
                        let score = super::episodes::score_text_match(&terms, &hay);
                        (score > 0.0).then_some((score, m))
                    })
                    .collect();
                scored.sort_by(|a, b| {
                    b.0.partial_cmp(&a.0)
                        .unwrap_or(std::cmp::Ordering::Equal)
                        .then_with(|| b.1.updated_at.cmp(&a.1.updated_at))
                });
                let max = limit.unwrap_or(6) as usize;
                return Ok(scored.into_iter().take(max).map(|(_, m)| m).collect());
            }
            if !fts_hits.is_empty() {
                let max = limit.unwrap_or(6) as usize;
                return Ok(fts_hits.into_iter().take(max).collect());
            }
            for word in query.split_whitespace().take(6) {
                sql.push(" AND instr(lower(m.text || ' ' || COALESCE(m.agent_key,'')),lower(")
                    .push_bind(word)
                    .push("))>0");
            }
        }
        sql.push(" ORDER BY (m.scope_chat_id=")
            .push_bind(&chat.id)
            .push(") DESC,m.updated_at DESC,m.id");
        if let Some(limit) = limit {
            sql.push(" LIMIT ").push_bind(limit);
        }
        Ok(sql.build_query_as().fetch_all(&self.pool).await?)
    }

    async fn recall_memory_fts(
        &self,
        chat: &Chat,
        fts_expr: &str,
        project_id: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Vec<WorkMemory>> {
        let mut sql = QueryBuilder::<Sqlite>::new(
            "SELECT m.* FROM work_memories_fts f JOIN work_memories m ON m.id=f.memory_id WHERE f.work_memories_fts MATCH ",
        );
        sql.push_bind(fts_expr)
            .push(" AND (m.expires_at IS NULL OR m.expires_at>")
            .push_bind(now())
            .push(")");
        if Tier::of(chat) == Tier::Coordinator || self.global_permissions().await?.full_access {
            if let Some(project_id) = project_id {
                sql.push(" AND m.project_id=").push_bind(project_id);
            }
        } else {
            if project_id.is_some() && project_id != chat.project_id.as_deref() {
                return Err(Fault::invalid(
                    "memory project is outside this conversation's scope",
                ));
            }
            sql.push(" AND (m.scope_chat_id IS NULL OR m.scope_chat_id=")
                .push_bind(&chat.id)
                .push(") AND ((m.responsibility_id IS NULL AND (m.project_id IS NULL OR m.project_id=")
                .push_bind(&chat.project_id)
                .push(")) OR m.responsibility_id IN (SELECT id FROM responsibilities WHERE chat_id=")
                .push_bind(&chat.id)
                .push("))");
        }
        sql.push(" ORDER BY bm25(work_memories_fts) ASC, (m.scope_chat_id=")
            .push_bind(&chat.id)
            .push(") DESC, m.updated_at DESC");
        if let Some(limit) = limit {
            sql.push(" LIMIT ").push_bind(limit);
        }
        Ok(sql.build_query_as().fetch_all(&self.pool).await?)
    }
}

fn build_fts5_query(raw: &str) -> Option<String> {
    let mut terms = Vec::new();
    for token in raw.split_whitespace().take(6) {
        let clean: String = token
            .chars()
            .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        if clean.len() >= 2 && clean.is_ascii() {
            terms.push(format!("\"{clean}\"*"));
        }
    }
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" AND "))
    }
}
