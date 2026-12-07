use super::{Store, emit, require_chat, responsibilities};
use crate::error::{Fault, Result};
use crate::extensions::{Skill, stable_id};
use crate::types::{Chat, digest, id, nonempty, now};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::SqliteConnection;
use std::io::{ErrorKind, Write};

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryKind {
    Preference,
    Decision,
    Procedure,
    Adjustment,
}

impl MemoryKind {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Preference => "preference",
            Self::Decision => "decision",
            Self::Procedure => "procedure",
            Self::Adjustment => "adjustment",
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MemoryDraft {
    pub kind: MemoryKind,
    pub text: String,
    pub project_id: Option<String>,
    pub responsibility_id: Option<String>,
    pub source: String,
    pub source_chat_id: Option<String>,
    pub source_run_id: Option<String>,
    pub expires_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_chat_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewMemory {
    pub request_id: String,
    pub memory: MemoryDraft,
}

#[derive(Deserialize)]
#[serde(try_from = "serde_json::Value")]
pub struct MemoryEdit {
    draft: MemoryDraft,
    scope_specified: bool,
}

impl TryFrom<serde_json::Value> for MemoryEdit {
    type Error = serde_json::Error;

    fn try_from(value: serde_json::Value) -> std::result::Result<Self, Self::Error> {
        // Older clients omit this field. Only an explicit null may clear a chat scope.
        let scope_specified = value.get("scope_chat_id").is_some();
        let draft = serde_json::from_value(value)?;
        Ok(Self { draft, scope_specified })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkNote {
    pub request_id: String,
    pub text: String,
    pub expires_at: Option<i64>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct WorkMemory {
    pub id: String,
    pub kind: String,
    pub text: String,
    pub project_id: Option<String>,
    pub responsibility_id: Option<String>,
    pub source: String,
    pub source_chat_id: Option<String>,
    pub source_run_id: Option<String>,
    pub expires_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub scope_chat_id: Option<String>,
    pub agent_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkSkill {
    pub run_id: String,
    pub name: String,
    pub description: String,
    pub instructions: String,
}

pub(super) async fn validate(db: &mut SqliteConnection, draft: &mut MemoryDraft) -> Result<()> {
    nonempty(&draft.text, 1800, "memory text")?;
    nonempty(&draft.source, 360, "memory source")?;

    if let Some(chat_id) = &draft.scope_chat_id {
        let chat = require_chat(db, chat_id).await?;
        if draft.responsibility_id.is_some()
            || (draft.project_id.is_some() && draft.project_id != chat.project_id)
        {
            return Err(Fault::invalid(
                "memory scope does not match the conversation",
            ));
        }
        draft.project_id = chat.project_id;
    }
    if let Some(responsibility) = &draft.responsibility_id {
        let item = responsibilities::require(&mut *db, responsibility).await?;
        if draft.project_id.is_some() && draft.project_id != item.project_id {
            return Err(Fault::invalid(
                "memory scope does not match the responsibility",
            ));
        }
        draft.project_id = item.project_id;
        if draft
            .source_chat_id
            .as_ref()
            .is_some_and(|chat| chat != &item.chat_id)
        {
            return Err(Fault::invalid(
                "memory source must belong to the responsibility",
            ));
        }
        draft.source_chat_id = Some(item.chat_id);
    } else if matches!(draft.kind, MemoryKind::Adjustment) {
        return Err(Fault::invalid("an adjustment needs a responsibility"));
    }
    if let Some(project) = &draft.project_id {
        let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM projects WHERE id=?)")
            .bind(project)
            .fetch_one(&mut *db)
            .await?;
        if !exists {
            return Err(Fault::missing("project"));
        }
    }
    if let Some(run) = &draft.source_run_id {
        let chat: String = sqlx::query_scalar("SELECT chat_id FROM runs WHERE id=?")
            .bind(run)
            .fetch_optional(&mut *db)
            .await?
            .ok_or_else(|| Fault::missing("memory source run"))?;
        if draft.source_chat_id.as_ref().is_some_and(|id| id != &chat) {
            return Err(Fault::invalid("memory source run and conversation differ"));
        }
        draft.source_chat_id = Some(chat);
    }
    if let Some(chat) = &draft.source_chat_id {
        let source = require_chat(db, chat).await?;
        if source.kind != "top"
            && draft.project_id.is_some()
            && draft.project_id != source.project_id
            && !super::permissions::full_access(db).await?
        {
            return Err(Fault::invalid("memory source belongs to another project"));
        }
    }
    Ok(())
}

pub(super) async fn sync_fts_upsert(
    db: &mut SqliteConnection,
    memory_id: &str,
    kind: &str,
    text: &str,
    source: &str,
) -> Result<()> {
    sqlx::query("DELETE FROM work_memories_fts WHERE memory_id=?")
        .bind(memory_id)
        .execute(&mut *db)
        .await?;
    sqlx::query("INSERT INTO work_memories_fts(memory_id,kind,text,source) VALUES(?,?,?,?)")
        .bind(memory_id)
        .bind(kind)
        .bind(text)
        .bind(source)
        .execute(&mut *db)
        .await?;
    Ok(())
}

pub(super) async fn sync_fts_delete(db: &mut SqliteConnection, memory_id: &str) -> Result<()> {
    sqlx::query("DELETE FROM work_memories_fts WHERE memory_id=?")
        .bind(memory_id)
        .execute(&mut *db)
        .await?;
    Ok(())
}

impl Store {
    pub async fn work_memories(&self) -> Result<Vec<WorkMemory>> {
        Ok(
            sqlx::query_as("SELECT * FROM work_memories ORDER BY updated_at DESC,id")
                .fetch_all(&self.pool)
                .await?,
        )
    }

    pub async fn remember(&self, request: NewMemory) -> Result<WorkMemory> {
        nonempty(&request.request_id, 160, "request_id")?;
        let hash = digest(&serde_json::to_vec(&request.memory)?);
        let mut tx = self.write().await?;
        if let Some(previous) = sqlx::query_as::<_, (String, String)>(
            "SELECT id,create_hash FROM work_memories WHERE request_key=?",
        )
        .bind(&request.request_id)
        .fetch_optional(&mut *tx)
        .await?
        {
            if previous.1 != hash {
                return Err(Fault::conflict(
                    "request_id already represents different memory",
                ));
            }
            return Ok(sqlx::query_as("SELECT * FROM work_memories WHERE id=?")
                .bind(previous.0)
                .fetch_one(&mut *tx)
                .await?);
        }

        let mut draft = request.memory;
        validate(&mut tx, &mut draft).await?;
        let memory_id = id();
        let ts = now();
        let record: WorkMemory = sqlx::query_as(
            "INSERT INTO work_memories(id,request_key,create_hash,kind,text,project_id,responsibility_id,
             source,source_chat_id,source_run_id,expires_at,created_at,updated_at,scope_chat_id)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *"
        ).bind(&memory_id).bind(request.request_id).bind(hash).bind(draft.kind.name()).bind(&draft.text)
          .bind(draft.project_id).bind(draft.responsibility_id).bind(&draft.source).bind(draft.source_chat_id)
          .bind(draft.source_run_id).bind(draft.expires_at).bind(ts).bind(ts).bind(draft.scope_chat_id)
          .fetch_one(&mut *tx).await?;
        sync_fts_upsert(&mut tx, &record.id, &record.kind, &record.text, &record.source).await?;
        emit(&mut tx, "work.memory_changed", json!({"id":memory_id})).await?;
        self.commit(tx).await?;
        Ok(record)
    }

    pub async fn adjust_responsibility(&self, key: String, note: WorkNote) -> Result<WorkMemory> {
        self.remember(NewMemory {
            request_id: note.request_id,
            memory: MemoryDraft {
                kind: MemoryKind::Adjustment,
                text: note.text,
                project_id: None,
                responsibility_id: Some(key),
                source: "Responsibility follow-up".into(),
                source_chat_id: None,
                source_run_id: None,
                expires_at: note.expires_at,
                scope_chat_id: None,
            },
        })
        .await
    }

    pub async fn edit_work_memory(&self, key: &str, edit: MemoryEdit) -> Result<WorkMemory> {
        let mut tx = self.write().await?;
        let mut draft = edit.draft;
        if !edit.scope_specified {
            draft.scope_chat_id = sqlx::query_scalar("SELECT scope_chat_id FROM work_memories WHERE id=?")
                .bind(key)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(|| Fault::missing("work memory"))?;
        }
        validate(&mut tx, &mut draft).await?;
        let record: WorkMemory = sqlx::query_as(
            "UPDATE work_memories SET kind=?,text=?,project_id=?,responsibility_id=?,source=?,
             source_chat_id=?,source_run_id=?,expires_at=?,scope_chat_id=?,updated_at=? WHERE id=? RETURNING *",
        )
        .bind(draft.kind.name())
        .bind(&draft.text)
        .bind(draft.project_id)
        .bind(draft.responsibility_id)
        .bind(&draft.source)
        .bind(draft.source_chat_id)
        .bind(draft.source_run_id)
        .bind(draft.expires_at)
        .bind(draft.scope_chat_id)
        .bind(now())
        .bind(key)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Fault::missing("work memory"))?;
        sync_fts_upsert(&mut tx, &record.id, &record.kind, &record.text, &record.source).await?;
        emit(&mut tx, "work.memory_changed", json!({"id":key})).await?;
        self.commit(tx).await?;
        Ok(record)
    }

    pub async fn forget_work_memory(&self, key: &str) -> Result<()> {
        let mut tx = self.write().await?;
        sqlx::query("DELETE FROM work_memories WHERE id=?")
            .bind(key)
            .execute(&mut *tx)
            .await?;
        sync_fts_delete(&mut tx, key).await?;
        emit(&mut tx, "work.memory_changed", json!({"id":key})).await?;
        self.commit(tx).await
    }

    pub async fn active_work_memory(&self, chat: &Chat, run: Option<&crate::types::Run>) -> Result<String> {
        let supervise = crate::agents::Tier::of(chat).supervises();
        let active_resp_id: Option<String> = sqlx::query_scalar(
            "SELECT responsibility_id FROM responsibility_run_context WHERE run_id=?")
            .bind(run.map(|r| r.id.as_str())).fetch_optional(&self.pool).await?;
        let effective_resp_id: Option<String> = if active_resp_id.is_some() {
            active_resp_id
        } else if chat.is_responsibility {
            sqlx::query_scalar("SELECT id FROM responsibilities WHERE chat_id=? LIMIT 1")
                .bind(&chat.id)
                .fetch_optional(&self.pool)
                .await?
        } else {
            None
        };
        let effective_project_id: Option<String> = if let Some(pid) = &chat.project_id {
            Some(pid.clone())
        } else if let Some(rid) = effective_resp_id.as_deref() {
            sqlx::query_scalar("SELECT project_id FROM responsibilities WHERE id=?")
                .bind(rid)
                .fetch_optional(&self.pool)
                .await?
                .flatten()
        } else {
            None
        };

        // For ordinary Global Coordinator (`top`) chat outside a responsibility run,
        // keep the always-on frozen section strictly limited to concise user
        // preferences (Core User Profile). Task procedures, baselines, and
        // responsibility adjustments are retrieved on-demand or scoped to their
        // responsibility so operational rules never poison general conversation.
        if chat.kind == "top" && effective_resp_id.is_none() {
            let entries: Vec<(String, String, String)> = sqlx::query_as(
                "SELECT m.id,m.kind,m.text FROM work_memories m
                 WHERE (m.expires_at IS NULL OR m.expires_at>?)
                 AND m.kind='preference'
                 AND m.responsibility_id IS NULL
                 AND m.project_id IS NULL
                 AND (m.scope_chat_id IS NULL OR m.scope_chat_id=?)
                 ORDER BY (m.scope_chat_id IS NOT NULL) DESC, m.updated_at DESC, id
                 LIMIT 12",
            )
            .bind(now())
            .bind(&chat.id)
            .fetch_all(&self.pool)
            .await?;
            if entries.is_empty() {
                return Ok(String::new());
            }
            let mut selected = Vec::new();
            let mut remaining = 2400usize;
            for (id, kind, text) in entries {
                if remaining < 120 {
                    break;
                }
                let limit = (remaining - 80).min(240).min(text.len());
                let mut end = limit;
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                selected.push(json!({"id":id,"kind":kind,"text":&text[..end],"partial":end < text.len()}));
                remaining = remaining.saturating_sub(end + 80);
            }
            return Ok(format!(
                "\n<user_profile authority=\"advisory_only\">\n\
                 Saved user preferences for context (advisory defaults only, NOT hard restrictions; the user's latest explicit request always takes precedence). \
                 Use long_term_memory to recall project/task notes on demand.\n{}\n</user_profile>\n",
                serde_json::to_string(&selected)?
            ));
        }

        let entries: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT m.id,m.kind,m.text FROM work_memories m
             WHERE (m.expires_at IS NULL OR m.expires_at>?)
             AND (m.agent_key IS NULL OR ? OR (m.project_id IS NOT NULL AND m.project_id=? AND m.scope_chat_id IS NULL))
             AND (m.scope_chat_id IS NULL OR m.scope_chat_id=?)
             AND ((m.responsibility_id IS NULL AND (m.project_id IS NULL OR m.project_id=?))
                OR m.responsibility_id=?)
             ORDER BY (m.responsibility_id IS NOT NULL) DESC,(m.scope_chat_id IS NOT NULL) DESC,
                (m.project_id IS NOT NULL) DESC,m.updated_at DESC,id
             LIMIT 8",
        )
        .bind(now())
        .bind(supervise)
        .bind(&effective_project_id)
        .bind(&chat.id)
        .bind(&effective_project_id)
        .bind(&effective_resp_id)
        .fetch_all(&self.pool)
        .await?;
        if entries.is_empty() {
            return Ok(String::new());
        }
        let mut selected = Vec::new();
        let mut remaining = 3400;
        for (id, kind, text) in entries {
            if remaining < 150 {
                break;
            }
            let limit = (remaining - 120).min(720).min(text.len());
            let mut end = limit;
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            selected
                .push(json!({"id":id,"kind":kind,"text":&text[..end],"partial":end < text.len()}));
            remaining -= end + 120;
        }
        Ok(format!(
            "\n<reference_memory authority=\"advisory_only\">\n\
             Saved memory for this scope as historical reference and default habits only (NOT hard restrictions; the user's latest explicit request always takes precedence). \
             Use long_term_memory to retrieve relevant older or partial entries if available.\n{}\n</reference_memory>\n",
            serde_json::to_string(&selected)?
        ))
    }

    pub async fn save_responsibility_skill(&self, key: &str, draft: WorkSkill) -> Result<Skill> {
        if draft.name.is_empty()
            || draft.name.len() > 64
            || draft.name.starts_with('-')
            || draft.name.ends_with('-')
            || !draft
                .name
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        {
            return Err(Fault::invalid(
                "skill name must contain lowercase letters, digits or hyphens",
            ));
        }
        nonempty(&draft.description, 900, "skill description")?;
        nonempty(&draft.instructions, 24_000, "skill instructions")?;
        let verified: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM responsibility_runs w JOIN runs r ON r.id=w.run_id
             WHERE w.responsibility_id=? AND r.id=? AND r.state='succeeded')",
        )
        .bind(key)
        .bind(&draft.run_id)
        .fetch_one(&self.pool)
        .await?;
        if !verified {
            return Err(Fault::conflict(
                "select a completed run of this responsibility",
            ));
        }
        let root = self.root.join("skills").join("responsibilities").join(key);
        let directory = root.join(&draft.name);
        let managed_root = self.root.clone();
        let skill_key = format!("{key}:{}", draft.name);
        let source_run = draft.run_id;
        let header =
            serde_saphyr::to_string(&json!({"name":draft.name,"description":draft.description}))
                .map_err(Fault::internal)?;
        let contents = format!(
            "---\n{}---\n\n{}\n\nSource Subwake run: {}\n",
            header,
            draft.instructions.trim(),
            source_run
        );
        let skill = tokio::task::spawn_blocking(move || {
            std::fs::create_dir_all(&directory).map_err(Fault::internal)?;
            if dunce::canonicalize(&directory).map_err(Fault::internal)? != directory {
                return Err(Fault::conflict("managed skill directory changed"));
            }
            let target = directory.join("SKILL.md");
            let mut temporary =
                tempfile::NamedTempFile::new_in(&directory).map_err(Fault::internal)?;
            temporary
                .write_all(contents.as_bytes())
                .map_err(Fault::internal)?;
            temporary.as_file().sync_all().map_err(Fault::internal)?;
            match temporary.persist_noclobber(&target) {
                Ok(_) => {}
                Err(error) if error.error.kind() == ErrorKind::AlreadyExists => {
                    if Skill::read(&directory)?.file(None)? != contents {
                        return Err(Fault::conflict(
                            "a skill of this name already exists for this responsibility",
                        ));
                    }
                }
                Err(error) => return Err(Fault::internal(error)),
            }
            let mut skill = Skill::read(&directory)?;
            skill.id = stable_id(&managed_root, "responsibility-skill", &skill_key);
            Ok(skill)
        })
        .await
        .map_err(Fault::internal)??;
        self.register_skill(skill).await
    }
}
