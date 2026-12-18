//! Durable preferences are scoped defaults, never permissions. All source
//! checks and changes share the caller's SQLite write transaction.
use super::{MemoryDraft, MemoryKind, Store, WorkMemory, emit, sync_fts_upsert};
use crate::error::{Fault, Result};
use crate::store::{
    effects::assert_active, episodes::clear_derived_episodes, secret_history::scrub_inline_secrets,
};
use crate::types::{Run, id, nonempty, now};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::SqliteConnection;

fn preference_key(key: &str) -> Result<&str> {
    nonempty(key, 100, "preference key")?;
    let key = key.strip_prefix("pref-").unwrap_or(key);
    if key.is_empty()
        || !key
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
    {
        return Err(Fault::invalid(
            "use a short lowercase preference key (a-z, 0-9, hyphen)",
        ));
    }
    Ok(key)
}

pub(super) async fn locked_record(
    db: &mut SqliteConnection,
    id: &str,
    expected: Option<i64>,
) -> Result<WorkMemory> {
    let current: WorkMemory = sqlx::query_as("SELECT * FROM work_memories WHERE id=?")
        .bind(id)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| Fault::missing("work memory"))?;
    if expected.is_some_and(|rev| rev != current.revision) {
        return Err(Fault::conflict(
            "memory revision changed; reload before editing",
        ));
    }
    Ok(current)
}

pub(super) async fn check_manual_key(
    db: &mut SqliteConnection,
    draft: &MemoryDraft,
    previous: Option<&WorkMemory>,
) -> Result<()> {
    let Some(key) = draft.agent_key.as_deref() else {
        return Ok(());
    };
    if !matches!(draft.kind, MemoryKind::Preference)
        && previous.and_then(|m| m.agent_key.as_deref()) != Some(key)
    {
        return Err(Fault::invalid("only preferences accept a new key"));
    }
    let bare = preference_key(key)?;
    let duplicate: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM work_memories WHERE id IS NOT ? AND
         project_id IS ? AND scope_chat_id IS ? AND responsibility_id IS ?
         AND agent_key IN (?,?))",
    )
    .bind(previous.map(|m| m.id.as_str()))
    .bind(&draft.project_id)
    .bind(&draft.scope_chat_id)
    .bind(&draft.responsibility_id)
    .bind(bare)
    .bind(format!("pref-{bare}"))
    .fetch_one(db)
    .await?;
    if duplicate {
        return Err(Fault::conflict("memory key already exists in this scope"));
    }
    Ok(())
}

async fn exclude_source(db: &mut SqliteConnection, old: &WorkMemory) -> Result<()> {
    if let Some(seq) = old.source_message_seq {
        sqlx::query("INSERT OR IGNORE INTO work_memory_exclusions(source_message_seq) VALUES(?)")
            .bind(seq)
            .execute(&mut *db)
            .await?;
        clear_derived_episodes(db, seq).await?;
    }
    Ok(())
}

// The high water mark includes removed messages. Undoing a historical
// deletion must not turn its old input into a fresh user instruction.
pub(in crate::store) async fn remember_suppression(
    db: &mut SqliteConnection,
    old: &WorkMemory,
) -> Result<()> {
    if old.kind != "preference" {
        return Ok(());
    }
    exclude_source(db, old).await?;
    if let Some(key) = &old.agent_key {
        sqlx::query(
            "INSERT INTO work_memory_suppressions
             (chat_scope,project_scope,responsibility_scope,pref_key,cutoff_seq)
             VALUES(?,?,?, ?,MAX(COALESCE((SELECT MAX(seq) FROM messages),0),
                                 COALESCE((SELECT MAX(seq) FROM deleted_messages),0),?))
             ON CONFLICT(chat_scope,project_scope,responsibility_scope,pref_key)
             DO UPDATE SET cutoff_seq=MAX(cutoff_seq,excluded.cutoff_seq)",
        )
        .bind(old.scope_chat_id.as_deref().unwrap_or_default())
        .bind(old.project_id.as_deref().unwrap_or_default())
        .bind(old.responsibility_id.as_deref().unwrap_or_default())
        .bind(key.strip_prefix("pref-").unwrap_or(key))
        .bind(old.source_message_seq.unwrap_or_default())
        .execute(db)
        .await?;
    }
    Ok(())
}

pub(in crate::store) async fn invalidate_missing_sources(db: &mut SqliteConnection) -> Result<()> {
    let removed: Vec<WorkMemory> = sqlx::query_as(
        "SELECT m.* FROM work_memories m WHERE m.source_message_seq IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM messages s JOIN inputs i ON i.message_seq=s.seq
             WHERE s.seq=m.source_message_seq AND s.chat_id=m.source_chat_id
             AND i.user_authored=1 AND i.rewound=0 AND i.deleted_item_hash IS NULL)",
    )
    .fetch_all(&mut *db)
    .await?;
    for old in removed {
        remember_suppression(db, &old).await?;
        sqlx::query("DELETE FROM work_memories WHERE id=?")
            .bind(&old.id)
            .execute(&mut *db)
            .await?;
        emit(
            db,
            "work.memory_changed",
            json!({"id":old.id,"removed":true}),
        )
        .await?;
    }
    Ok(())
}

async fn source(db: &mut SqliteConnection, run: &Run) -> Result<i64> {
    if run.chat_id != "top" || run.task_id.is_some() {
        return Err(Fault::invalid(
            "a direct user request in the coordinator is required",
        ));
    }
    assert_active(db, run).await?;
    latest_user_source(db, run).await?.ok_or_else(|| {
        Fault::conflict("a current applied user message is required for a preference")
    })
}

async fn latest_user_source(db: &mut SqliteConnection, run: &Run) -> Result<Option<i64>> {
    // A report received after an earlier user message is advisory. Do not
    // attribute its proposed edits to that earlier user. A pending steer must
    // be applied before it can count as a new source.
    let seq: Option<i64> = sqlx::query_scalar(
        "SELECT i.message_seq FROM inputs i JOIN messages m ON m.seq=i.message_seq
          JOIN runs r ON r.id=i.run_id
          WHERE i.seq=(SELECT MAX(seq) FROM inputs WHERE run_id=? AND rewound=0
               AND (user_authored=1 OR request_key GLOB 'delegation-report:*'))
          AND i.user_authored=1 AND i.deleted_item_hash IS NULL AND m.chat_id=?
          AND m.run_id=r.id AND r.silent=0 AND json_extract(m.item,'$.type')='user'
          AND NOT EXISTS(SELECT 1 FROM responsibility_run_context WHERE run_id=r.id)",
    )
    .bind(&run.id)
    .bind(&run.chat_id)
    .fetch_optional(db)
    .await?;
    Ok(seq)
}

/// Reuse precise source handles for existing scoped memories. Procedures can
/// be generated by an autonomous job. A user preference requires user input.
pub(in crate::store) async fn scoped_agent_source(
    db: &mut SqliteConnection,
    run: &Run,
    draft: &MemoryDraft,
    key: &str,
) -> Result<Option<i64>> {
    let seq = latest_user_source(db, run).await?;
    if matches!(draft.kind, MemoryKind::Preference) {
        let Some(seq) = seq else {
            return Err(Fault::invalid(
                "a current direct user message is required for a preference",
            ));
        };
        let bare = preference_key(key)?;
        let blocked:bool=sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM work_memory_suppressions WHERE chat_scope=?1
                 AND project_scope=?2 AND responsibility_scope=?3 AND pref_key=?4 AND cutoff_seq>=?5)
              OR EXISTS(SELECT 1 FROM work_memories WHERE COALESCE(scope_chat_id,'')=?1
                 AND COALESCE(project_id,'')=?2 AND COALESCE(responsibility_id,'')=?3
                 AND agent_key IN (?4,'pref-'||?4) AND agent_key<>?6)"
        ).bind(draft.scope_chat_id.as_deref().unwrap_or_default())
         .bind(draft.project_id.as_deref().unwrap_or_default())
         .bind(draft.responsibility_id.as_deref().unwrap_or_default())
         .bind(bare).bind(seq).bind(key).fetch_one(db).await?;
        if blocked {
            return Err(Fault::conflict(
                "preference changed or already exists under an alias",
            ));
        }
    }
    Ok(seq)
}

async fn keyed(
    db: &mut SqliteConnection,
    key: &str,
    project: Option<&str>,
) -> Result<Option<WorkMemory>> {
    let matches: Vec<WorkMemory> = sqlx::query_as(
        "SELECT * FROM work_memories WHERE project_id IS ? AND scope_chat_id IS NULL
         AND responsibility_id IS NULL AND agent_key IN (?,?)",
    )
    .bind(project)
    .bind(key)
    .bind(format!("pref-{key}"))
    .fetch_all(db)
    .await?;
    if matches.len() > 1 {
        return Err(Fault::conflict(
            "ambiguous preference key; select the specific memory in the desktop",
        ));
    }
    Ok(matches.into_iter().next())
}

pub(in crate::store) async fn validate_forget_source(
    db: &mut SqliteConnection,
    run: &Run,
    old: &WorkMemory,
) -> Result<()> {
    let seq = source(db, run).await?;
    if old.source_message_seq.is_some_and(|s| s > seq) {
        return Err(Fault::conflict("preference changed after that message"));
    }
    if let Some(key) = old.agent_key.as_deref()
        && old.scope_chat_id.is_none()
        && old.responsibility_id.is_none()
        && suppressed(db, preference_key(key)?, old.project_id.as_deref(), seq).await?
    {
        return Err(Fault::conflict("preference changed after that message"));
    }
    Ok(())
}

async fn suppressed(
    db: &mut SqliteConnection,
    key: &str,
    project: Option<&str>,
    seq: i64,
) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM work_memory_suppressions
          WHERE pref_key=? AND chat_scope='' AND responsibility_scope='' AND project_scope=? AND cutoff_seq>=?)"
    ).bind(key).bind(project.unwrap_or_default()).bind(seq).fetch_one(db).await?)
}

struct Preference<'a> {
    key: &'a str,
    text: &'a str,
    project: Option<&'a str>,
    expires: Option<i64>,
    seq: i64,
    run: &'a str,
    explicit: bool,
}

async fn publish(
    db: &mut SqliteConnection,
    pref: Preference<'_>,
    prior: Option<WorkMemory>,
) -> Result<WorkMemory> {
    let (authority, label) = if pref.explicit {
        ("direct", "User preference via Subwake")
    } else {
        ("dream", "Sleep-time consolidator")
    };
    let ts = now();
    let record: WorkMemory = if let Some(old) = prior {
        if old.source_message_seq != Some(pref.seq) {
            exclude_source(db, &old).await?;
        }
        sqlx::query_as(
            "UPDATE work_memories SET text=?,authority=?,source=?,source_chat_id='top',
             source_run_id=?,source_message_seq=?,revision=revision+1,expires_at=?,updated_at=?
             WHERE id=? RETURNING *",
        )
        .bind(pref.text)
        .bind(authority)
        .bind(label)
        .bind(pref.run)
        .bind(pref.seq)
        .bind(pref.expires)
        .bind(ts)
        .bind(&old.id)
        .fetch_one(&mut *db)
        .await?
    } else {
        let mid = id();
        sqlx::query_as(
            "INSERT INTO work_memories
             (id,request_key,create_hash,kind,text,project_id,agent_key,source,source_chat_id,source_run_id,
              source_message_seq,authority,expires_at,created_at,updated_at)
             VALUES(?,?,'','preference',?,?,?,?,'top',?,?,?,?,?,?) RETURNING *"
        ).bind(&mid).bind(format!("preference:{mid}")).bind(pref.text).bind(pref.project)
         .bind(pref.key).bind(label).bind(pref.run).bind(pref.seq).bind(authority)
         .bind(pref.expires).bind(ts).bind(ts).fetch_one(&mut *db).await?
    };
    sync_fts_upsert(db, &record.id, &record.kind, &record.text, &record.source).await?;
    emit(
        db,
        "work.memory_changed",
        json!({"id":record.id,"revision":record.revision}),
    )
    .await?;
    Ok(record)
}

/// Called under the dream batch writer lock. A recommendation may only
/// replace an older automatic entry with the same stable key and scope.
pub(in crate::store) async fn write_dream_preference(
    db: &mut SqliteConnection,
    key: &str,
    text: &str,
    seq: i64,
) -> Result<bool> {
    let bare = preference_key(key)?;
    let run:Option<String>=sqlx::query_scalar(
        "SELECT i.run_id FROM inputs i JOIN messages m ON m.seq=i.message_seq JOIN runs r ON r.id=i.run_id
         WHERE i.message_seq=? AND i.user_authored=1 AND i.rewound=0 AND i.deleted_item_hash IS NULL
         AND m.chat_id='top' AND m.run_id=r.id AND r.silent=0 AND json_extract(m.item,'$.type')='user'
         AND NOT EXISTS(SELECT 1 FROM work_memory_exclusions WHERE source_message_seq=m.seq)"
    ).bind(seq).fetch_optional(&mut *db).await?;
    let Some(run) = run else { return Ok(false) };
    if suppressed(db, bare, None, seq).await? {
        return Ok(false);
    }
    let existing = keyed(db, bare, None).await?;
    if existing.as_ref().is_some_and(|old| {
        old.kind != "preference"
            || old.authority != "dream"
            || old.source_message_seq.is_none_or(|old_seq| old_seq >= seq)
    }) {
        return Ok(false);
    }
    publish(
        db,
        Preference {
            key,
            text,
            project: None,
            expires: None,
            seq,
            run: &run,
            explicit: false,
        },
        existing,
    )
    .await?;
    Ok(true)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreferenceRequest {
    action: String,
    key: String,
    text: Option<String>,
    project_id: Option<String>,
    expires_at: Option<i64>,
}

impl Store {
    pub(crate) async fn manage_preference(&self, run: &Run, args: Value) -> Result<Value> {
        let req: PreferenceRequest = serde_json::from_value(args)
            .map_err(|e| Fault::invalid(format!("invalid preference: {e}")))?;
        let bare = preference_key(&req.key)?;
        match req.action.as_str() {
            "set" => {
                let text = req
                    .text
                    .as_deref()
                    .ok_or_else(|| Fault::invalid("set needs text"))?;
                let record = self
                    .save_user_preference(
                        run,
                        bare,
                        text,
                        req.project_id.as_deref(),
                        req.expires_at,
                        false,
                    )
                    .await?;
                Ok(
                    json!({"ok":true,"id":record.id,"revision":record.revision,"source_message_seq":record.source_message_seq}),
                )
            }
            "forget" if req.text.is_none() && req.expires_at.is_none() => {
                let mut tx = self.write().await?;
                let seq = source(&mut tx, run).await?;
                let old = keyed(&mut tx, bare, req.project_id.as_deref())
                    .await?
                    .filter(|m| m.kind == "preference")
                    .ok_or_else(|| Fault::missing("preference in this scope"))?;
                if old.source_message_seq.is_some_and(|s| s > seq)
                    || suppressed(&mut tx, bare, old.project_id.as_deref(), seq).await?
                {
                    return Err(Fault::conflict("preference changed after that message"));
                }
                remember_suppression(&mut tx, &old).await?;
                sqlx::query("DELETE FROM work_memories WHERE id=?")
                    .bind(&old.id)
                    .execute(&mut *tx)
                    .await?;
                emit(
                    &mut tx,
                    "work.memory_changed",
                    json!({"id":old.id,"removed":true}),
                )
                .await?;
                self.commit(tx).await?;
                Ok(json!({"ok":true,"id":old.id}))
            }
            _ => Err(Fault::invalid(
                "use set with text or forget with just a key and scope",
            )),
        }
    }

    pub(in crate::store) async fn save_user_preference(
        &self,
        run: &Run,
        key: &str,
        text: &str,
        project: Option<&str>,
        expires_at: Option<i64>,
        keep_expiry: bool,
    ) -> Result<WorkMemory> {
        let key = preference_key(key)?;
        let text = text.trim();
        nonempty(text, 1800, "preference")?;
        if scrub_inline_secrets(text).is_some() {
            return Err(Fault::invalid("do not store credentials in a preference"));
        }
        let mut tx = self.write().await?;
        let seq = source(&mut tx, run).await?;
        if let Some(project) = project {
            let exists: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM projects WHERE id=?)")
                    .bind(project)
                    .fetch_one(&mut *tx)
                    .await?;
            if !exists {
                return Err(Fault::missing("project"));
            }
        }
        let prior = keyed(&mut tx, key, project).await?;
        if suppressed(&mut tx, key, project, seq).await?
            || prior.as_ref().is_some_and(|m| {
                m.kind != "preference" || m.source_message_seq.is_some_and(|s| s > seq)
            })
        {
            return Err(Fault::conflict("preference changed after that message"));
        }
        let expires = if keep_expiry {
            prior.as_ref().and_then(|m| m.expires_at)
        } else {
            expires_at
        };
        if expires.is_some_and(|t| t <= now()) {
            return Err(Fault::invalid("preference expiry must be in the future"));
        }
        if let Some(old) = prior.as_ref()
            && old.source_message_seq == Some(seq)
            && old.authority == "direct"
        {
            if old.text != text || old.expires_at != expires {
                return Err(Fault::conflict(
                    "conflicting preference for this user message",
                ));
            }
            return Ok(prior.unwrap());
        }
        let record = publish(
            &mut tx,
            Preference {
                key,
                text,
                project,
                expires,
                seq,
                run: &run.id,
                explicit: true,
            },
            prior,
        )
        .await?;
        self.commit(tx).await?;
        Ok(record)
    }
}
