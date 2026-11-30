use super::{Store, effects::assert_active, emit, require_chat};
use crate::agents::Tier;
use crate::error::{Fault, Result};
use crate::provider::secret;
use crate::types::{Chat, Item, Run, id, nonempty, now};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqliteConnection;
use std::collections::BTreeSet;

pub const TOOL_NAME: &str = "agent_credentials";
const REDACTED: &str = "[REDACTED]";
const VALID_KINDS: &[&str] = &["login", "api_token", "cookie", "env", "other"];

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct CredentialSummary {
    pub id: String,
    pub cred_key: String,
    pub label: String,
    pub kind: String,
    pub service_url: Option<String>,
    pub username: Option<String>,
    pub has_secret: bool,
    pub notes: String,
    pub project_id: Option<String>,
    pub scope_chat_id: Option<String>,
    pub source: String,
    pub source_chat_id: Option<String>,
    pub source_run_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_used_at: Option<i64>,
}

#[derive(sqlx::FromRow)]
struct CredentialRow {
    id: String,
    cred_key: String,
    label: String,
    kind: String,
    service_url: Option<String>,
    username: Option<String>,
    secret_blob: Option<Vec<u8>>,
    notes: String,
    project_id: Option<String>,
    scope_chat_id: Option<String>,
    source: String,
    source_chat_id: Option<String>,
    source_run_id: Option<String>,
    created_at: i64,
    updated_at: i64,
    last_used_at: Option<i64>,
}

impl CredentialRow {
    fn summary(&self) -> CredentialSummary {
        CredentialSummary {
            id: self.id.clone(),
            cred_key: self.cred_key.clone(),
            label: self.label.clone(),
            kind: self.kind.clone(),
            service_url: self.service_url.clone(),
            username: self.username.clone(),
            has_secret: self.secret_blob.as_ref().is_some_and(|b| !b.is_empty()),
            notes: self.notes.clone(),
            project_id: self.project_id.clone(),
            scope_chat_id: self.scope_chat_id.clone(),
            source: self.source.clone(),
            source_chat_id: self.source_chat_id.clone(),
            source_run_id: self.source_run_id.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at,
            last_used_at: self.last_used_at,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CredentialUpsert {
    pub key: String,
    pub label: Option<String>,
    pub kind: Option<String>,
    pub service_url: Option<String>,
    pub username: Option<String>,
    pub secret: Option<String>,
    #[serde(default)]
    pub clear_secret: bool,
    pub notes: Option<String>,
    pub project_id: Option<String>,
    pub scope_chat_id: Option<String>,
    pub source: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CredentialPatch {
    pub key: Option<String>,
    pub label: Option<String>,
    pub kind: Option<String>,
    pub service_url: Option<String>,
    pub username: Option<String>,
    pub secret: Option<String>,
    #[serde(default)]
    pub clear_secret: bool,
    pub notes: Option<String>,
    pub project_id: Option<String>,
    pub scope_chat_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ToolInput {
    action: String,
    key: Option<String>,
    label: Option<String>,
    kind: Option<String>,
    service_url: Option<String>,
    username: Option<String>,
    secret: Option<String>,
    clear_secret: Option<bool>,
    notes: Option<String>,
    scope: Option<String>,
    project_id: Option<String>,
    id: Option<String>,
    query: Option<String>,
    limit: Option<usize>,
}

pub(crate) fn normalize_key(raw: &str) -> Result<String> {
    let key = raw.trim().to_ascii_lowercase();
    if key.is_empty()
        || key.len() > 80
        || key == "."
        || key == ".."
        || !key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(Fault::invalid(
            "credential key must be 1-80 characters using lowercase letters, digits, dots, hyphens, or underscores",
        ));
    }
    Ok(key)
}

fn normalize_kind(raw: Option<&str>) -> Result<String> {
    let kind = raw.unwrap_or("login").trim().to_ascii_lowercase();
    if VALID_KINDS.contains(&kind.as_str()) {
        Ok(kind)
    } else {
        Err(Fault::invalid(
            "credential kind must be one of login, api_token, cookie, env, or other",
        ))
    }
}

fn opt_trimmed(raw: Option<String>, max: usize, field: &str) -> Result<Option<String>> {
    match raw {
        None => Ok(None),
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                nonempty(trimmed, max, field)?;
                Ok(Some(trimmed.to_owned()))
            }
        }
    }
}

fn encrypt_optional_secret(raw: Option<String>) -> Result<Option<Vec<u8>>> {
    match raw {
        None => Ok(None),
        Some(value) => {
            if value.is_empty() {
                return Ok(None);
            }
            if value.len() > 16 * 1024 {
                return Err(Fault::invalid("credential secret is too large"));
            }
            Ok(Some(secret::protect(&value)?))
        }
    }
}

async fn validate_scope(
    db: &mut SqliteConnection,
    project_id: &mut Option<String>,
    scope_chat_id: &Option<String>,
) -> Result<()> {
    if let Some(chat_id) = scope_chat_id {
        let chat = require_chat(db, chat_id).await?;
        if project_id.is_some() && *project_id != chat.project_id {
            return Err(Fault::invalid(
                "credential scope does not match the conversation",
            ));
        }
        *project_id = chat.project_id;
    }
    if let Some(project) = project_id.as_deref() {
        let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM projects WHERE id=?)")
            .bind(project)
            .fetch_one(&mut *db)
            .await?;
        if !exists {
            return Err(Fault::missing("project"));
        }
    }
    Ok(())
}

const SUMMARY_SELECT: &str = "SELECT id, cred_key, label, kind, service_url, username,
    (secret_blob IS NOT NULL AND length(secret_blob) > 0) AS has_secret,
    notes, project_id, scope_chat_id, source, source_chat_id, source_run_id,
    created_at, updated_at, last_used_at
    FROM agent_credentials";

async fn responsibility_bound_keys(
    db: &mut SqliteConnection,
    chat: &Chat,
) -> Result<Vec<String>> {
    let mut keys = Vec::new();
    let mut chat_ids = vec![chat.id.as_str()];
    if let Some(parent) = chat.parent_id.as_deref() {
        chat_ids.push(parent);
    }
    for cid in chat_ids {
        let plans: Vec<String> =
            sqlx::query_scalar("SELECT plan FROM responsibilities WHERE chat_id=? ORDER BY updated_at DESC")
                .bind(cid)
                .fetch_all(&mut *db)
                .await?;
        for raw in plans {
            if let Ok(plan) = serde_json::from_str::<super::responsibilities::WorkPlan>(&raw) {
                for k in plan.credential_keys {
                    if !keys.contains(&k) {
                        keys.push(k);
                    }
                }
            }
        }
    }
    Ok(keys)
}

async fn is_read_only_worker(db: &mut SqliteConnection, run: &Run, chat: &Chat) -> Result<bool> {
    if chat.settings.permission_ceiling.is_some() {
        return Ok(true);
    }
    if let Some(task_id) = &run.task_id {
        let spec_json: Option<String> =
            sqlx::query_scalar("SELECT spec FROM tasks WHERE id=?")
                .bind(task_id)
                .fetch_optional(&mut *db)
                .await?;
        if let Some(raw) = spec_json
            && let Ok(spec) = serde_json::from_str::<super::TaskSpec>(&raw)
            && (spec.read_only
                || matches!(
                    spec.task_kind,
                    Some(
                        crate::orchestration::TaskKind::AdvisorPlan
                            | crate::orchestration::TaskKind::AdvisorCopy
                            | crate::orchestration::TaskKind::CodeReview
                    )
                ))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

impl Store {
    pub async fn credentials(&self, chat_id: Option<&str>) -> Result<Vec<CredentialSummary>> {
        if let Some(cid) = chat_id {
            let chat = self.chat(cid).await?;
            let rows: Vec<CredentialSummary> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "{SUMMARY_SELECT}
                 WHERE (scope_chat_id IS NULL AND project_id IS NULL)
                    OR (scope_chat_id IS NULL AND project_id = ?)
                    OR scope_chat_id = ?
                 ORDER BY (scope_chat_id IS NOT NULL) DESC, (project_id IS NOT NULL) DESC, updated_at DESC, cred_key"
            )))
            .bind(&chat.project_id)
            .bind(&chat.id)
            .fetch_all(&self.pool)
            .await?;
            return Ok(rows);
        }
        let rows: Vec<CredentialSummary> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{SUMMARY_SELECT} ORDER BY updated_at DESC, cred_key"
        )))
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    pub async fn upsert_credential(&self, input: CredentialUpsert) -> Result<CredentialSummary> {
        let cred_key = normalize_key(&input.key)?;
        let kind = normalize_kind(input.kind.as_deref())?;
        let label = match opt_trimmed(input.label, 160, "credential label")? {
            Some(value) => value,
            None => cred_key.clone(),
        };
        let service_url = opt_trimmed(input.service_url, 512, "service URL")?;
        let username = opt_trimmed(input.username, 256, "username")?;
        let notes = opt_trimmed(input.notes, 1200, "credential notes")?.unwrap_or_default();
        let source = opt_trimmed(input.source, 160, "credential source")?
            .unwrap_or_else(|| "User".to_owned());
        let encrypted = if input.clear_secret {
            None
        } else {
            encrypt_optional_secret(input.secret)?
        };

        let mut project_id = input.project_id.filter(|s| !s.trim().is_empty());
        let scope_chat_id = input.scope_chat_id.filter(|s| !s.trim().is_empty());

        let mut tx = self.write().await?;
        validate_scope(&mut tx, &mut project_id, &scope_chat_id).await?;
        let ts = now();

        let existing: Option<(String, Option<Vec<u8>>)> = sqlx::query_as(
            "SELECT id, secret_blob FROM agent_credentials
             WHERE COALESCE(scope_chat_id,'')=? AND COALESCE(project_id,'')=? AND cred_key=?",
        )
        .bind(scope_chat_id.as_deref().unwrap_or(""))
        .bind(project_id.as_deref().unwrap_or(""))
        .bind(&cred_key)
        .fetch_optional(&mut *tx)
        .await?;

        let record_id = if let Some((existing_id, prev_blob)) = existing {
            let final_blob = if input.clear_secret {
                None
            } else {
                encrypted.or(prev_blob)
            };
            sqlx::query(
                "UPDATE agent_credentials
                 SET label=?, kind=?, service_url=?, username=?, secret_blob=?, notes=?, source=?, updated_at=?
                 WHERE id=?",
            )
            .bind(&label)
            .bind(&kind)
            .bind(&service_url)
            .bind(&username)
            .bind(&final_blob)
            .bind(&notes)
            .bind(&source)
            .bind(ts)
            .bind(&existing_id)
            .execute(&mut *tx)
            .await?;
            existing_id
        } else {
            let new_id = id();
            sqlx::query(
                "INSERT INTO agent_credentials
                 (id, cred_key, label, kind, service_url, username, secret_blob, notes,
                  project_id, scope_chat_id, source, source_chat_id, source_run_id, created_at, updated_at)
                 VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?)",
            )
            .bind(&new_id)
            .bind(&cred_key)
            .bind(&label)
            .bind(&kind)
            .bind(&service_url)
            .bind(&username)
            .bind(&encrypted)
            .bind(&notes)
            .bind(&project_id)
            .bind(&scope_chat_id)
            .bind(&source)
            .bind(ts)
            .bind(ts)
            .execute(&mut *tx)
            .await?;
            new_id
        };

        let summary: CredentialSummary = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{SUMMARY_SELECT} WHERE id=?"
        )))
        .bind(&record_id)
        .fetch_one(&mut *tx)
        .await?;
        emit(
            &mut tx,
            "credentials.changed",
            json!({"id": summary.id, "key": summary.cred_key}),
        )
        .await?;
        self.commit(tx).await?;
        Ok(summary)
    }

    pub async fn update_credential(
        &self,
        record_id: &str,
        patch: CredentialPatch,
    ) -> Result<CredentialSummary> {
        let mut tx = self.write().await?;
        let existing: CredentialRow =
            sqlx::query_as("SELECT * FROM agent_credentials WHERE id=?")
                .bind(record_id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(|| Fault::missing("credential"))?;

        let cred_key = match patch.key {
            Some(k) => normalize_key(&k)?,
            None => existing.cred_key,
        };
        let label = match patch.label {
            Some(v) => opt_trimmed(Some(v), 160, "credential label")?.unwrap_or_else(|| cred_key.clone()),
            None => existing.label,
        };
        let kind = match patch.kind {
            Some(k) => normalize_kind(Some(&k))?,
            None => existing.kind,
        };
        let service_url = match patch.service_url {
            Some(v) => opt_trimmed(Some(v), 512, "service URL")?,
            None => existing.service_url,
        };
        let username = match patch.username {
            Some(v) => opt_trimmed(Some(v), 256, "username")?,
            None => existing.username,
        };
        let notes = match patch.notes {
            Some(v) => opt_trimmed(Some(v), 1200, "credential notes")?.unwrap_or_default(),
            None => existing.notes,
        };
        let secret_blob = if patch.clear_secret {
            None
        } else if let Some(raw_secret) = patch.secret {
            if raw_secret.is_empty() {
                existing.secret_blob
            } else {
                encrypt_optional_secret(Some(raw_secret))?
            }
        } else {
            existing.secret_blob
        };

        let mut project_id = match patch.project_id {
            Some(v) if v.trim().is_empty() => None,
            Some(v) => Some(v),
            None => existing.project_id,
        };
        let scope_chat_id = match patch.scope_chat_id {
            Some(v) if v.trim().is_empty() => None,
            Some(v) => Some(v),
            None => existing.scope_chat_id,
        };
        validate_scope(&mut tx, &mut project_id, &scope_chat_id).await?;

        let conflict: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM agent_credentials
             WHERE id<>? AND COALESCE(scope_chat_id,'')=? AND COALESCE(project_id,'')=? AND cred_key=?)",
        )
        .bind(record_id)
        .bind(scope_chat_id.as_deref().unwrap_or(""))
        .bind(project_id.as_deref().unwrap_or(""))
        .bind(&cred_key)
        .fetch_one(&mut *tx)
        .await?;
        if conflict {
            return Err(Fault::conflict(
                "another credential in this scope already uses that key",
            ));
        }

        let ts = now();
        sqlx::query(
            "UPDATE agent_credentials
             SET cred_key=?, label=?, kind=?, service_url=?, username=?, secret_blob=?, notes=?,
                 project_id=?, scope_chat_id=?, updated_at=?
             WHERE id=?",
        )
        .bind(&cred_key)
        .bind(&label)
        .bind(&kind)
        .bind(&service_url)
        .bind(&username)
        .bind(&secret_blob)
        .bind(&notes)
        .bind(&project_id)
        .bind(&scope_chat_id)
        .bind(ts)
        .bind(record_id)
        .execute(&mut *tx)
        .await?;

        let summary: CredentialSummary = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{SUMMARY_SELECT} WHERE id=?"
        )))
        .bind(record_id)
        .fetch_one(&mut *tx)
        .await?;
        emit(
            &mut tx,
            "credentials.changed",
            json!({"id": summary.id, "key": summary.cred_key}),
        )
        .await?;
        self.commit(tx).await?;
        Ok(summary)
    }

    pub async fn delete_credential(&self, record_id: &str) -> Result<()> {
        let mut tx = self.write().await?;
        sqlx::query("DELETE FROM agent_credentials WHERE id=?")
            .bind(record_id)
            .execute(&mut *tx)
            .await?;
        emit(&mut tx, "credentials.changed", json!({"id": record_id})).await?;
        self.commit(tx).await
    }

    pub async fn agent_credentials(&self, run: &Run, args: Value) -> Result<Value> {
        let input: ToolInput = serde_json::from_value(args)
            .map_err(|err| Fault::invalid(format!("invalid agent_credentials arguments: {err}")))?;
        let mut tx = self.write().await?;
        assert_active(&mut tx, run).await?;
        let chat = require_chat(&mut tx, &run.chat_id).await?;
        let tier = Tier::of(&chat);
        let bound_keys = responsibility_bound_keys(&mut tx, &chat).await?;

        match input.action.as_str() {
            "save" => {
                if tier == Tier::Worker && is_read_only_worker(&mut tx, run, &chat).await? {
                    return Err(Fault::invalid(
                        "read-only workers cannot save or modify credentials",
                    ));
                }
                let cred_key = normalize_key(
                    input
                        .key
                        .as_deref()
                        .ok_or_else(|| Fault::invalid("key is required to save a credential"))?,
                )?;
                let kind = normalize_kind(input.kind.as_deref())?;
                let label = match opt_trimmed(input.label, 160, "credential label")? {
                    Some(v) => v,
                    None => cred_key.clone(),
                };
                let service_url = opt_trimmed(input.service_url, 512, "service URL")?;
                let username = opt_trimmed(input.username, 256, "username")?;
                let notes = opt_trimmed(input.notes, 1200, "credential notes")?.unwrap_or_default();
                let clear_secret = input.clear_secret.unwrap_or(false);
                let encrypted = if clear_secret {
                    None
                } else {
                    encrypt_optional_secret(input.secret)?
                };

                let (mut project_id, scope_chat_id) =
                    resolve_write_scope(&chat, tier, input.scope.as_deref(), input.project_id)?;
                validate_scope(&mut tx, &mut project_id, &scope_chat_id).await?;
                let ts = now();
                let source = match tier {
                    Tier::Coordinator => "AI Coordinator",
                    Tier::Manager => "Project Manager",
                    Tier::Worker => "Execution Worker",
                    Tier::Quick => "Quick Chat",
                };

                let existing: Option<(String, Option<Vec<u8>>, Option<String>, Option<String>, String)> =
                    sqlx::query_as(
                        "SELECT id, secret_blob, service_url, username, notes FROM agent_credentials
                         WHERE COALESCE(scope_chat_id,'')=? AND COALESCE(project_id,'')=? AND cred_key=?",
                    )
                    .bind(scope_chat_id.as_deref().unwrap_or(""))
                    .bind(project_id.as_deref().unwrap_or(""))
                    .bind(&cred_key)
                    .fetch_optional(&mut *tx)
                    .await?;

                let (record_id, updated) = if let Some((
                    existing_id,
                    prev_blob,
                    prev_url,
                    prev_user,
                    prev_notes,
                )) = existing
                {
                    let final_blob = if clear_secret {
                        None
                    } else {
                        encrypted.or(prev_blob)
                    };
                    let final_url = service_url.or(prev_url);
                    let final_user = username.or(prev_user);
                    let final_notes = if notes.is_empty() { prev_notes } else { notes };
                    sqlx::query(
                        "UPDATE agent_credentials
                         SET label=?, kind=?, service_url=?, username=?, secret_blob=?, notes=?,
                             source=?, source_chat_id=?, source_run_id=?, updated_at=?
                         WHERE id=?",
                    )
                    .bind(&label)
                    .bind(&kind)
                    .bind(&final_url)
                    .bind(&final_user)
                    .bind(&final_blob)
                    .bind(&final_notes)
                    .bind(source)
                    .bind(&chat.id)
                    .bind(&run.id)
                    .bind(ts)
                    .bind(&existing_id)
                    .execute(&mut *tx)
                    .await?;
                    (existing_id, true)
                } else {
                    let new_id = id();
                    sqlx::query(
                        "INSERT INTO agent_credentials
                         (id, cred_key, label, kind, service_url, username, secret_blob, notes,
                          project_id, scope_chat_id, source, source_chat_id, source_run_id, created_at, updated_at)
                         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    )
                    .bind(&new_id)
                    .bind(&cred_key)
                    .bind(&label)
                    .bind(&kind)
                    .bind(&service_url)
                    .bind(&username)
                    .bind(&encrypted)
                    .bind(&notes)
                    .bind(&project_id)
                    .bind(&scope_chat_id)
                    .bind(source)
                    .bind(&chat.id)
                    .bind(&run.id)
                    .bind(ts)
                    .bind(ts)
                    .execute(&mut *tx)
                    .await?;
                    (new_id, false)
                };

                let summary: CredentialSummary = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                    "{SUMMARY_SELECT} WHERE id=?"
                )))
                .bind(&record_id)
                .fetch_one(&mut *tx)
                .await?;
                emit(
                    &mut tx,
                    "credentials.changed",
                    json!({"id": summary.id, "key": summary.cred_key}),
                )
                .await?;
                self.commit(tx).await?;
                Ok(json!({
                    "ok": true,
                    "action": "save",
                    "updated": updated,
                    "credential": summary,
                    "note": "Stored encrypted in Subwake's credential vault. Reference this entry by cred_key (never paste raw secrets into responsibilities or memory)."
                }))
            }
            "list" => {
                let limit = input.limit.unwrap_or(24).clamp(1, 50) as i64;
                let query = input.query.unwrap_or_default().trim().to_ascii_lowercase();
                let all_rows = accessible_credentials(&mut tx, &chat, tier, &bound_keys).await?;
                let items: Vec<CredentialSummary> = all_rows
                    .into_iter()
                    .filter(|row| {
                        if query.is_empty() {
                            return true;
                        }
                        row.cred_key.to_ascii_lowercase().contains(&query)
                            || row.label.to_ascii_lowercase().contains(&query)
                            || row
                                .service_url
                                .as_deref()
                                .unwrap_or("")
                                .to_ascii_lowercase()
                                .contains(&query)
                            || row
                                .username
                                .as_deref()
                                .unwrap_or("")
                                .to_ascii_lowercase()
                                .contains(&query)
                            || row.notes.to_ascii_lowercase().contains(&query)
                    })
                    .take(limit as usize)
                    .map(|row| row.summary())
                    .collect();
                tx.rollback().await?;
                Ok(json!({
                    "ok": true,
                    "action": "list",
                    "bound_keys": bound_keys,
                    "credentials": items,
                }))
            }
            "get" => {
                let target_key = match input.key.as_deref() {
                    Some(k) if !k.trim().is_empty() => Some(normalize_key(k)?),
                    _ => None,
                };
                let target_id = input.id.as_deref().map(str::trim).filter(|s| !s.is_empty());
                if target_key.is_none() && target_id.is_none() {
                    return Err(Fault::invalid(
                        "provide key or id when getting a credential",
                    ));
                }
                let accessible = accessible_credentials(&mut tx, &chat, tier, &bound_keys).await?;
                let found = accessible
                    .into_iter()
                    .find(|row| {
                        target_id.is_some_and(|tid| row.id == tid)
                            || target_key.as_deref().is_some_and(|tk| row.cred_key == tk)
                    })
                    .ok_or_else(|| Fault::missing("accessible credential"))?;

                let decrypted = match &found.secret_blob {
                    Some(blob) if !blob.is_empty() => Some(secret::unprotect(blob)?),
                    _ => None,
                };
                let ts = now();
                sqlx::query("UPDATE agent_credentials SET last_used_at=? WHERE id=?")
                    .bind(ts)
                    .bind(&found.id)
                    .execute(&mut *tx)
                    .await?;
                let mut summary = found.summary();
                summary.last_used_at = Some(ts);
                self.commit(tx).await?;
                Ok(json!({
                    "ok": true,
                    "action": "get",
                    "credential": {
                        "id": summary.id,
                        "cred_key": summary.cred_key,
                        "label": summary.label,
                        "kind": summary.kind,
                        "service_url": summary.service_url,
                        "username": summary.username,
                        "has_secret": summary.has_secret,
                        "secret": decrypted,
                        "notes": summary.notes,
                    },
                    "security_notice": "Use this secret directly for authentication and do not echo the raw secret back into user-facing replies, memory, or responsibility text."
                }))
            }
            "delete" => {
                if tier == Tier::Worker {
                    return Err(Fault::invalid("workers cannot delete stored credentials"));
                }
                let target_key = match input.key.as_deref() {
                    Some(k) if !k.trim().is_empty() => Some(normalize_key(k)?),
                    _ => None,
                };
                let target_id = input.id.as_deref().map(str::trim).filter(|s| !s.is_empty());
                if target_key.is_none() && target_id.is_none() {
                    return Err(Fault::invalid(
                        "provide key or id when deleting a credential",
                    ));
                }
                let accessible = accessible_credentials(&mut tx, &chat, tier, &bound_keys).await?;
                let found = accessible
                    .into_iter()
                    .find(|row| {
                        let matches = target_id.is_some_and(|tid| row.id == tid)
                            || target_key.as_deref().is_some_and(|tk| row.cred_key == tk);
                        if !matches {
                            return false;
                        }
                        if tier == Tier::Coordinator {
                            return true;
                        }
                        row.scope_chat_id.as_deref() == Some(chat.id.as_str())
                            || (row.scope_chat_id.is_none()
                                && row.project_id.is_some()
                                && row.project_id == chat.project_id)
                            || (tier == Tier::Quick
                                && row.scope_chat_id.is_none()
                                && row.project_id.is_none())
                    })
                    .ok_or_else(|| Fault::missing("credential in writable scope"))?;
                sqlx::query("DELETE FROM agent_credentials WHERE id=?")
                    .bind(&found.id)
                    .execute(&mut *tx)
                    .await?;
                emit(
                    &mut tx,
                    "credentials.changed",
                    json!({"id": found.id, "key": found.cred_key}),
                )
                .await?;
                self.commit(tx).await?;
                Ok(json!({
                    "ok": true,
                    "action": "delete",
                    "deleted_id": found.id,
                    "deleted_key": found.cred_key,
                }))
            }
            _ => Err(Fault::invalid(
                "agent_credentials action must be save, list, get, or delete",
            )),
        }
    }

    pub async fn active_credentials_prompt(&self, chat: &Chat) -> Result<String> {
        let mut conn = self.pool.acquire().await?;
        let tier = Tier::of(chat);
        let bound_keys = responsibility_bound_keys(&mut conn, chat).await?;
        let rows = accessible_credentials(&mut conn, chat, tier, &bound_keys).await?;
        if rows.is_empty() && bound_keys.is_empty() {
            return Ok(String::new());
        }
        let bound_set: BTreeSet<&str> = bound_keys.iter().map(String::as_str).collect();
        let mut entries = Vec::new();
        for row in rows.into_iter().take(16) {
            let bound = bound_set.contains(row.cred_key.as_str());
            entries.push(json!({
                "key": row.cred_key,
                "label": row.label,
                "kind": row.kind,
                "service_url": row.service_url,
                "username": row.username,
                "has_secret": row.secret_blob.as_ref().is_some_and(|b| !b.is_empty()),
                "bound": bound,
                "notes": row.notes.chars().take(160).collect::<String>(),
            }));
        }
        let mut out = String::from(
            "\nSaved encrypted credentials metadata for this scope (secrets are encrypted via Windows DPAPI and omitted here; call agent_credentials with action=\"get\" and key only when actively authenticating):\n",
        );
        if !bound_keys.is_empty() {
            out.push_str(&format!(
                "Bound responsibility credential keys: {}\n",
                bound_keys.join(", ")
            ));
        }
        if !entries.is_empty() {
            out.push_str(&serde_json::to_string(&entries)?);
        }
        Ok(out)
    }
}

fn resolve_write_scope(
    chat: &Chat,
    tier: Tier,
    scope: Option<&str>,
    requested_project: Option<String>,
) -> Result<(Option<String>, Option<String>)> {
    let default_scope = match tier {
        Tier::Coordinator | Tier::Quick => "global",
        Tier::Manager | Tier::Worker => {
            if chat.project_id.is_some() {
                "project"
            } else {
                "chat"
            }
        }
    };
    let chosen = scope.unwrap_or(default_scope);
    match chosen {
        "global" => {
            if !matches!(tier, Tier::Coordinator | Tier::Quick) {
                return Err(Fault::invalid(
                    "only the coordinator or quick chat can save global credentials; use project or chat scope",
                ));
            }
            Ok((None, None))
        }
        "project" => {
            let pid = if tier == Tier::Coordinator {
                requested_project.or_else(|| chat.project_id.clone())
            } else {
                chat.project_id.clone()
            };
            let Some(project_id) = pid.filter(|s| !s.trim().is_empty()) else {
                return Err(Fault::invalid(
                    "project scope requires a project_id",
                ));
            };
            Ok((Some(project_id), None))
        }
        "chat" => Ok((chat.project_id.clone(), Some(chat.id.clone()))),
        _ => Err(Fault::invalid(
            "credential scope must be global, project, or chat",
        )),
    }
}

async fn accessible_credentials(
    db: &mut SqliteConnection,
    chat: &Chat,
    tier: Tier,
    bound_keys: &[String],
) -> Result<Vec<CredentialRow>> {
    let rows: Vec<CredentialRow> = if tier == Tier::Coordinator {
        sqlx::query_as(
            "SELECT * FROM agent_credentials
             ORDER BY (scope_chat_id = ?) DESC, (scope_chat_id IS NULL AND project_id IS NULL) DESC, updated_at DESC, cred_key",
        )
        .bind(&chat.id)
        .fetch_all(&mut *db)
        .await?
    } else {
        sqlx::query_as(
            "SELECT * FROM agent_credentials
             WHERE (scope_chat_id IS NULL AND project_id IS NULL)
                OR (scope_chat_id IS NULL AND project_id = ?)
                OR scope_chat_id = ?
                OR (? IS NOT NULL AND scope_chat_id = ?)
             ORDER BY (scope_chat_id = ?) DESC, (project_id IS NOT NULL) DESC, updated_at DESC, cred_key",
        )
        .bind(&chat.project_id)
        .bind(&chat.id)
        .bind(&chat.parent_id)
        .bind(&chat.parent_id)
        .bind(&chat.id)
        .fetch_all(&mut *db)
        .await?
    };

    if bound_keys.is_empty() {
        return Ok(rows);
    }

    let bound_set: BTreeSet<&str> = bound_keys.iter().map(String::as_str).collect();
    let mut existing_ids: BTreeSet<String> = rows.iter().map(|r| r.id.clone()).collect();
    let mut combined = rows;

    // Also include any bound responsibility keys if stored under another scope.
    let all_candidates: Vec<CredentialRow> = sqlx::query_as(
        "SELECT * FROM agent_credentials ORDER BY updated_at DESC, cred_key",
    )
    .fetch_all(&mut *db)
    .await?;
    for row in all_candidates {
        if bound_set.contains(row.cred_key.as_str()) && existing_ids.insert(row.id.clone()) {
            combined.push(row);
        }
    }
    combined.sort_by_key(|row| {
        let is_bound = if bound_set.contains(row.cred_key.as_str()) {
            0
        } else {
            1
        };
        let scope_rank = if row.scope_chat_id.as_deref() == Some(chat.id.as_str()) {
            0
        } else if row.project_id.is_some() && row.project_id == chat.project_id {
            1
        } else if row.scope_chat_id.is_none() && row.project_id.is_none() {
            2
        } else {
            3
        };
        (is_bound, scope_rank, -row.updated_at)
    });
    Ok(combined)
}

fn redact_arguments_json(raw: &str) -> Option<String> {
    let mut parsed: Value = serde_json::from_str(raw).ok()?;
    let obj = parsed.as_object_mut()?;
    let mut changed = false;
    if let Some(slot) = obj.get_mut("secret")
        && !slot.is_null()
        && slot.as_str() != Some(REDACTED)
    {
        *slot = Value::String(REDACTED.to_owned());
        changed = true;
    }
    changed.then(|| parsed.to_string())
}

fn redact_output_value(output: &mut Value) -> bool {
    let mut changed = false;
    if let Some(obj) = output.as_object_mut() {
        if let Some(slot) = obj.get_mut("secret")
            && !slot.is_null()
            && slot.as_str() != Some(REDACTED)
        {
            *slot = Value::String(REDACTED.to_owned());
            changed = true;
        }
        if let Some(cred) = obj.get_mut("credential").and_then(Value::as_object_mut)
            && let Some(slot) = cred.get_mut("secret")
            && !slot.is_null()
            && slot.as_str() != Some(REDACTED)
        {
            *slot = Value::String(REDACTED.to_owned());
            changed = true;
        }
    }
    changed
}

pub fn redact_item_secrets(item: &mut Item) -> bool {
    match item {
        Item::Assistant { calls, .. } => {
            let mut changed = false;
            for call in calls {
                if call.name == TOOL_NAME
                    && let Some(scrubbed) = redact_arguments_json(&call.arguments)
                {
                    call.arguments = scrubbed;
                    changed = true;
                }
            }
            changed
        }
        Item::Tool { name, output, .. } if name == TOOL_NAME => redact_output_value(output),
        _ => false,
    }
}

pub(crate) async fn scrub_call_arguments(
    db: &mut SqliteConnection,
    run_id: &str,
    call_id: &str,
) -> Result<()> {
    if let Some(raw_call) =
        sqlx::query_scalar::<_, String>("SELECT call FROM calls WHERE id=? AND run_id=?")
            .bind(call_id)
            .bind(run_id)
            .fetch_optional(&mut *db)
            .await?
        && let Ok(mut call) = serde_json::from_str::<crate::types::Call>(&raw_call)
        && call.name == TOOL_NAME
        && let Some(scrubbed) = redact_arguments_json(&call.arguments)
    {
        call.arguments = scrubbed;
        sqlx::query("UPDATE calls SET call=? WHERE id=?")
            .bind(serde_json::to_string(&call)?)
            .bind(call_id)
            .execute(&mut *db)
            .await?;
    }

    let rows: Vec<(i64, String)> = sqlx::query_as(
        "SELECT seq, item FROM messages WHERE run_id=? AND json_extract(item,'$.type')='assistant'",
    )
    .bind(run_id)
    .fetch_all(&mut *db)
    .await?;
    for (seq, raw) in rows {
        if let Ok(mut item) = serde_json::from_str::<Item>(&raw)
            && redact_item_secrets(&mut item)
        {
            sqlx::query("UPDATE messages SET item=? WHERE seq=?")
                .bind(serde_json::to_string(&item)?)
                .bind(seq)
                .execute(&mut *db)
                .await?;
        }
    }
    Ok(())
}

pub(crate) async fn scrub_run_secrets(db: &mut SqliteConnection, run_id: &str) -> Result<()> {
    let call_rows: Vec<(String, String, Option<String>)> =
        sqlx::query_as("SELECT id, call, output FROM calls WHERE run_id=?")
            .bind(run_id)
            .fetch_all(&mut *db)
            .await?;
    for (cid, raw_call, raw_output) in call_rows {
        let Ok(mut call) = serde_json::from_str::<crate::types::Call>(&raw_call) else {
            continue;
        };
        if call.name != TOOL_NAME {
            continue;
        }
        let mut call_changed = false;
        if let Some(scrubbed) = redact_arguments_json(&call.arguments) {
            call.arguments = scrubbed;
            call_changed = true;
        }
        let mut next_output = raw_output.clone();
        let mut output_changed = false;
        if let Some(raw_out) = raw_output
            && let Ok(mut out_val) = serde_json::from_str::<Value>(&raw_out)
            && redact_output_value(&mut out_val)
        {
            next_output = Some(out_val.to_string());
            output_changed = true;
        }
        if call_changed || output_changed {
            sqlx::query("UPDATE calls SET call=?, output=? WHERE id=?")
                .bind(serde_json::to_string(&call)?)
                .bind(next_output)
                .bind(&cid)
                .execute(&mut *db)
                .await?;
        }
    }

    let msg_rows: Vec<(i64, String)> =
        sqlx::query_as("SELECT seq, item FROM messages WHERE run_id=?")
            .bind(run_id)
            .fetch_all(&mut *db)
            .await?;
    for (seq, raw) in msg_rows {
        if let Ok(mut item) = serde_json::from_str::<Item>(&raw)
            && redact_item_secrets(&mut item)
        {
            sqlx::query("UPDATE messages SET item=? WHERE seq=?")
                .bind(serde_json::to_string(&item)?)
                .bind(seq)
                .execute(&mut *db)
                .await?;
        }
    }
    Ok(())
}
