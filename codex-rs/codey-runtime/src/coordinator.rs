mod delivery;
mod observe;

use crate::media;
use crate::supervisor::Supervisor;
use crate::{database, id, items, key, now, str_field};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sqlx::sqlite::SqliteRow;
use sqlx::{Column, Row, Sqlite, SqliteConnection, SqlitePool, TypeInfo, ValueRef};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;
use tokio::sync::{Mutex, watch};

pub const RECOVERY_MESSAGE: &str = "CodeY runtime recovery: the backend process restarted while this task was active. Review the persisted conversation, agent task board, and execution receipts. Reconcile the results of interrupted tools before repeating operations with side effects. Resume the user's outstanding task and restore dependent agents as needed.";
const NATIVE_SETTINGS: [&str; 7] = [
    "approvalPolicy",
    "approvalsReviewer",
    "sandboxPolicy",
    "permissions",
    "serviceTier",
    "disabledPluginIds",
    "cwd",
];

pub(crate) fn active(status: &str) -> bool {
    matches!(
        status,
        "model" | "tool" | "waiting_agents" | "waiting_user" | "inProgress"
    )
}

fn intensity(name: &str) -> Option<&'static str> {
    Some(match name {
        "light" => "Light (轻度)",
        "basic" => "Basic (基础)",
        "standard" => "Standard (标准)",
        "deep" => "Deep (深入)",
        "very_high" => "Very high (超高)",
        "extreme" => "Extreme (极致)",
        _ => return None,
    })
}

pub(crate) fn row(value: SqliteRow) -> Value {
    Value::Object(
        value
            .columns()
            .iter()
            .map(|column| {
                let index = column.ordinal();
                let raw = value.try_get_raw(index).ok();
                let data = match raw
                    .filter(|raw| !raw.is_null())
                    .as_ref()
                    .map(|raw| raw.type_info())
                    .as_deref()
                    .map(TypeInfo::name)
                {
                    Some("INTEGER" | "BOOLEAN" | "INT4") => {
                        json!(value.try_get::<i64, _>(index).ok())
                    }
                    Some("REAL" | "FLOAT") => json!(value.try_get::<f64, _>(index).ok()),
                    Some(_) => json!(value.try_get::<String, _>(index).ok()),
                    None => Value::Null,
                };
                (column.name().to_owned(), data)
            })
            .collect(),
    )
}

fn decoded(value: &Value, field: &str) -> Value {
    serde_json::from_str(str_field(value, field)).unwrap_or_else(|_| json!({}))
}

fn excerpt(text: &str) -> String {
    let mut chars = text.trim().chars();
    let mut part: String = chars.by_ref().take(1600).collect();
    if chars.next().is_some() {
        part.push('…');
    }
    part
}

pub struct Coordinator {
    pub db: SqlitePool,
    directory: PathBuf,
    revision: watch::Sender<i64>,
    started_revision: i64,
    clock: AtomicI64,
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    request_lock: Mutex<()>,
    svg_save_lock: Arc<Mutex<()>>,
    loaded: Mutex<HashMap<String, String>>,
}

impl Coordinator {
    pub async fn open(directory: &Path) -> Result<Self> {
        let db = database(&directory.join("coordinator.sqlite3")).await?;
        let mut transaction = db.begin().await?;
        sqlx::raw_sql(include_str!("coordinator/schema.sql"))
            .execute(&mut *transaction)
            .await?;
        for (table, columns) in [
            (
                "sessions",
                &[
                    ("options", "TEXT NOT NULL DEFAULT '{}'"),
                    ("task_intensity", "TEXT NOT NULL DEFAULT 'standard'"),
                    ("pinned", "INTEGER NOT NULL DEFAULT 0"),
                    ("updated", "REAL NOT NULL DEFAULT 0"),
                    ("scope", "TEXT NOT NULL DEFAULT 'project'"),
                    ("message_sequence", "INTEGER NOT NULL DEFAULT 0"),
                    ("last_read_sequence", "INTEGER NOT NULL DEFAULT 0"),
                ][..],
            ),
            ("inbox", &[("context", "TEXT")]),
            (
                "messages",
                &[
                    ("updated_revision", "INTEGER NOT NULL DEFAULT 0"),
                    ("notification_sequence", "INTEGER NOT NULL DEFAULT 0"),
                    ("phase", "TEXT"),
                    ("prompt_input", "INTEGER NOT NULL DEFAULT 1"),
                ],
            ),
        ] {
            let available: Vec<String> =
                sqlx::query_scalar("SELECT name FROM pragma_table_info(?)")
                    .bind(table)
                    .fetch_all(&mut *transaction)
                    .await?;
            for &(name, spec) in columns {
                if !available.iter().any(|column| column == name) {
                    // The table name and column definitions are fixed by this migration.
                    sqlx::query(sqlx::AssertSqlSafe(format!(
                        "ALTER TABLE {table} ADD COLUMN {name} {spec}"
                    )))
                    .execute(&mut *transaction)
                    .await?;
                }
            }
        }
        sqlx::raw_sql("
            CREATE UNIQUE INDEX IF NOT EXISTS sessions_global_unique ON sessions(scope) WHERE scope='global';
            CREATE INDEX IF NOT EXISTS messages_session_created ON messages(session_id,created);
            CREATE INDEX IF NOT EXISTS messages_session_revision ON messages(session_id,updated_revision);
            CREATE INDEX IF NOT EXISTS worker_latest_reply ON messages(session_id,thread_id,created DESC)
                WHERE role='worker' AND status='completed' AND text<>'';
            CREATE INDEX IF NOT EXISTS messages_session_notifications ON messages(session_id,notification_sequence)
                WHERE notification_sequence>0;
            CREATE INDEX IF NOT EXISTS messages_worker_progress ON messages(session_id,created DESC) WHERE role='progress';
            CREATE INDEX IF NOT EXISTS events_session_visible ON events(session_id,seq DESC) WHERE text<>'';
            CREATE INDEX IF NOT EXISTS inbox_session_status ON inbox(session_id,status,created);
            CREATE INDEX IF NOT EXISTS requests_session_resolved ON requests(session_id,resolved);
            CREATE INDEX IF NOT EXISTS agents_session ON agents(session_id);
            UPDATE sessions SET updated=max(updated,created,coalesce(
                (SELECT max(created) FROM messages WHERE session_id=sessions.id AND role='user'),created));
            UPDATE inbox SET status='uncertain' WHERE status='dispatching';
            UPDATE requests SET resolved=1 WHERE resolved=0;
            UPDATE prompt_summaries SET status='pending' WHERE status='running';
            UPDATE messages SET status='failed' WHERE id IN (SELECT id FROM inbox WHERE status='error');
        ").execute(&mut *transaction).await?;
        transaction.commit().await?;
        let started_revision = (now() * 1_000_000.0) as i64;
        let (revision, _) = watch::channel(started_revision);
        Ok(Self {
            db,
            directory: directory.into(),
            revision,
            started_revision,
            clock: AtomicI64::new(started_revision),
            locks: Mutex::default(),
            request_lock: Mutex::default(),
            svg_save_lock: Arc::default(),
            loaded: Mutex::default(),
        })
    }

    pub fn touch(&self) {
        self.publish(self.next_revision());
    }

    fn next_revision(&self) -> i64 {
        self.clock.fetch_add(1, Ordering::Relaxed) + 1
    }

    fn publish(&self, revision: i64) {
        self.revision
            .send_modify(|published| *published = (*published).max(revision));
    }

    async fn revision(&self, runtime: &Supervisor, after: Option<i64>) -> i64 {
        let mut revisions = self.revision.subscribe();
        if after == Some(*revisions.borrow_and_update()) {
            tokio::select! {
                _ = runtime.stop.cancelled() => {},
                _ = tokio::time::timeout(Duration::from_secs(15), revisions.changed()) => {},
            }
        }
        let result = *revisions.borrow();
        result
    }

    async fn mutex(&self, session_id: &str) -> Arc<Mutex<()>> {
        self.locks
            .lock()
            .await
            .entry(session_id.into())
            .or_default()
            .clone()
    }

    pub async fn session(&self, session_id: &str) -> Result<Value> {
        Ok(row(sqlx::query("SELECT * FROM sessions WHERE id=?")
            .bind(session_id)
            .fetch_optional(&self.db)
            .await?
            .context("会话不存在")?))
    }

    pub async fn global(&self, body: &Value) -> Result<Value> {
        let mut tx = self.db.begin().await?;
        let existing: Option<String> =
            sqlx::query_scalar("SELECT id FROM sessions WHERE scope='global'")
                .fetch_optional(&mut *tx)
                .await?;
        if let Some(existing) = existing {
            return Ok(json!({"id":existing}));
        }
        let cwd = self.directory.join("global-workspace");
        std::fs::create_dir_all(&cwd)?;
        let identifier = id();
        sqlx::query("INSERT INTO sessions(id,title,cwd,model,effort,created,updated,scope) VALUES(?,'顶层 CodeY',?,?,?,?,?,'global')")
            .bind(&identifier).bind(cwd.to_string_lossy().as_ref()).bind(body["model"].as_str())
            .bind(body["effort"].as_str()).bind(now()).bind(now()).execute(&mut *tx).await?;
        tx.commit().await?;
        self.touch();
        Ok(json!({"id":identifier}))
    }

    pub async fn create(&self, body: &Value) -> Result<Value> {
        let cwd = directory(&key(body, "cwd")?)?;
        let identifier = id();
        sqlx::query(
            "INSERT INTO sessions(id,title,cwd,model,effort,created,updated) VALUES(?,?,?,?,?,?,?)",
        )
        .bind(&identifier)
        .bind(
            cwd.file_name()
                .unwrap_or(cwd.as_os_str())
                .to_string_lossy()
                .as_ref(),
        )
        .bind(cwd.to_string_lossy().as_ref())
        .bind(body["model"].as_str())
        .bind(body["effort"].as_str())
        .bind(now())
        .bind(now())
        .execute(&self.db)
        .await?;
        self.touch();
        Ok(json!({"id":identifier}))
    }

    pub async fn message(&self, session_id: &str, body: &Value, human: bool) -> Result<Value> {
        let text = key(body, "text")?;
        ensure!(
            !text.trim().is_empty() && text.chars().count() <= 48000,
            "消息需要包含 1 至 48000 个字符"
        );
        let identifier = uuid::Uuid::parse_str(&key(body, "id")?)?.to_string();
        let context = &body["context"];
        ensure!(
            context.is_null() || context.is_object(),
            "原生输入上下文格式无效"
        );
        if let Some(value) = context.get("taskIntensity") {
            ensure!(
                value.as_str().and_then(intensity).is_some(),
                "请选择有效的任务强度"
            );
        }
        let payload = (!context.is_null()).then(|| context.to_string());
        let mut tx = self.db.begin().await?;
        let scope: String = sqlx::query_scalar("SELECT scope FROM sessions WHERE id=?")
            .bind(session_id)
            .fetch_optional(&mut *tx)
            .await?
            .context("会话不存在")?;
        if let Some(existing) =
            sqlx::query("SELECT session_id,text,context,status FROM inbox WHERE id=?")
                .bind(&identifier)
                .fetch_optional(&mut *tx)
                .await?
                .map(row)
        {
            let old = existing["context"]
                .as_str()
                .and_then(|value| serde_json::from_str::<Value>(value).ok());
            ensure!(
                existing["session_id"] == session_id
                    && existing["text"] == text
                    && old.as_ref().unwrap_or(&Value::Null) == context,
                "消息标识与已有内容冲突"
            );
            return Ok(json!({"id":identifier,"status":existing["status"]}));
        }
        let time = now();
        let revision = self.next_revision();
        sqlx::query(
            "INSERT INTO inbox(id,session_id,kind,text,context,created) VALUES(?,?,'user',?,?,?)",
        )
        .bind(&identifier)
        .bind(session_id)
        .bind(&text)
        .bind(payload)
        .bind(time)
        .execute(&mut *tx)
        .await?;
        sqlx::query("INSERT INTO messages(id,session_id,role,text,status,created,prompt_input,updated_revision)
            VALUES(?,?,'user',?,'queued',?,?,?)")
            .bind(&identifier).bind(session_id).bind(&text).bind(time).bind(human).bind(revision).execute(&mut *tx).await?;
        sqlx::query("UPDATE sessions SET updated=?,error=NULL WHERE id=?")
            .bind(time)
            .bind(session_id)
            .execute(&mut *tx)
            .await?;
        if scope != "global" {
            let title = text
                .trim()
                .lines()
                .next()
                .unwrap_or_default()
                .chars()
                .take(60)
                .collect::<String>();
            sqlx::query(
                "UPDATE sessions SET title=? WHERE id=? AND NOT EXISTS(
                SELECT 1 FROM messages WHERE session_id=? AND role='user' AND id<>?)",
            )
            .bind(title)
            .bind(session_id)
            .bind(session_id)
            .bind(&identifier)
            .execute(&mut *tx)
            .await?;
        }
        if human {
            crate::prompts::enqueue(&mut tx, session_id, time).await?;
        }
        if let Some(caller) = body["caller_thread_id"].as_str()
            && !human
            && scope != "global"
        {
            sqlx::query(
                "INSERT OR IGNORE INTO session_links(parent_id,child_id,created)
                SELECT id,?,? FROM sessions WHERE thread_id=? AND scope='global' AND id<>?",
            )
            .bind(session_id)
            .bind(time)
            .bind(caller)
            .bind(session_id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        self.publish(revision);
        Ok(json!({"id":identifier,"status":"queued"}))
    }

    pub async fn retry(&self, session: &str, identifier: &str) -> Result<Value> {
        let mut tx = self.db.begin().await?;
        let result = sqlx::query("UPDATE inbox SET status='queued',error=NULL WHERE id=? AND session_id=? AND kind='user' AND status='error'")
            .bind(identifier).bind(session).execute(&mut *tx).await?;
        ensure!(
            result.rows_affected() == 1,
            "只有明确发送失败的消息可以重新发送"
        );
        let revision = self.next_revision();
        sqlx::query("UPDATE messages SET status='queued',updated_revision=? WHERE id=?")
            .bind(revision)
            .bind(identifier)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE sessions SET error=NULL WHERE id=?")
            .bind(session)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        self.publish(revision);
        Ok(json!({"id":identifier,"status":"queued"}))
    }

    pub async fn read_messages(&self, session: &str, through: &Value) -> Result<Value> {
        let through = through.as_i64().context("已读位置无效")?;
        let mut tx = self.db.begin().await?;
        let (previous, sequence): (i64, i64) =
            sqlx::query_as("SELECT last_read_sequence,message_sequence FROM sessions WHERE id=?")
                .bind(session)
                .fetch_optional(&mut *tx)
                .await?
                .context("会话不存在")?;
        ensure!(
            (0..=sequence).contains(&through),
            "已读位置无效，请使用会话快照中的消息序号"
        );
        let read = previous.max(through);
        if read != previous {
            sqlx::query("UPDATE sessions SET last_read_sequence=? WHERE id=?")
                .bind(read)
                .bind(session)
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
            self.touch();
        }
        Ok(json!({"ok":true,"last_read_sequence":read,"unread_count":sequence-read}))
    }

    pub async fn reply(&self, runtime: &Supervisor, body: &Value) -> Result<Value> {
        let _serial = self.request_lock.lock().await;
        let identifier = key(body, "request_id")?;
        let request = sqlx::query("SELECT * FROM requests WHERE id=? AND resolved=0")
            .bind(&identifier)
            .fetch_optional(&self.db)
            .await?
            .map(row)
            .context("此请求已结束，请查看最新状态")?;
        ensure!(
            request["generation"] == runtime.run_id().await,
            "此请求已结束，请查看最新状态"
        );
        let response = request_result(
            str_field(&request, "method"),
            &decoded(&request, "params"),
            body,
        )?;
        runtime
            .answer(
                serde_json::from_str(str_field(&request, "native_id"))?,
                response,
            )
            .await?;
        sqlx::query("UPDATE requests SET resolved=1 WHERE id=?")
            .bind(identifier)
            .execute(&self.db)
            .await?;
        self.touch();
        Ok(json!({"ok":true}))
    }

    pub async fn interrupt_pending(&self) -> Result<()> {
        let mut tx = self.db.begin().await?;
        let revision = self.next_revision();
        sqlx::raw_sql(
            "UPDATE inbox SET status='uncertain' WHERE status='dispatching';
            UPDATE requests SET resolved=1 WHERE resolved=0;
            UPDATE prompt_summaries SET status='pending' WHERE status='running';",
        )
        .execute(&mut *tx)
        .await?;
        let streaming: Vec<(String, String)> = sqlx::query_as(
            "UPDATE messages SET status='interrupted',updated_revision=?
            WHERE status='streaming' RETURNING session_id,id",
        )
        .bind(revision)
        .fetch_all(&mut *tx)
        .await?;
        for (session, id) in streaming {
            observe::register_reply(&mut tx, &session, &id).await?;
        }
        tx.commit().await?;
        self.publish(revision);
        Ok(())
    }

    async fn sessions(
        &self,
        runtime: &Supervisor,
        connection: &mut SqliteConnection,
    ) -> Result<Vec<Value>> {
        let threads = runtime.threads().await;
        let run = runtime.run_id().await;
        let mut agents: HashMap<String, Vec<Value>> = HashMap::new();
        for row in sqlx::query("SELECT session_id,data FROM agents")
            .fetch_all(&mut *connection)
            .await?
        {
            let owner: String = row.get(0);
            let data: String = row.get(1);
            let mut agent: Value = serde_json::from_str(&data)?;
            update_agent(&mut agent, &threads, &run);
            agents.entry(owner).or_default().push(agent);
        }
        let rows = sqlx::query("SELECT s.*,
            (SELECT count(*) FROM inbox WHERE session_id=s.id AND status IN ('queued','uncertain','dispatching')) AS pending_count,
            EXISTS (SELECT 1 FROM requests WHERE session_id=s.id AND resolved=0) AS awaiting_input,
            p.text AS summary_text,p.model_name AS summary_model,p.status AS summary_status,p.error AS summary_error
            FROM sessions s LEFT JOIN prompt_summaries p ON p.session_id=s.id ORDER BY s.updated DESC,s.created DESC")
            .fetch_all(&mut *connection).await?;
        Ok(rows
            .into_iter()
            .map(row)
            .map(|mut session| {
                let members = agents
                    .get(str_field(&session, "id"))
                    .map_or(&[][..], Vec::as_slice);
                let root = members
                    .iter()
                    .find(|agent| agent["thread_id"] == session["thread_id"]);
                let root_status = root
                    .map(|agent| str_field(agent, "status"))
                    .unwrap_or_default();
                let workers = members
                    .iter()
                    .filter(|agent| {
                        agent["thread_id"] != session["thread_id"]
                            && active(str_field(agent, "status"))
                    })
                    .count();
                let paused = session["paused"] == 1;
                if !paused {
                    if session["awaiting_input"] == 1 {
                        session["status"] = json!("waiting_user");
                    } else if active(root_status) {
                        session["status"] = json!(root_status);
                    } else if workers > 0 {
                        session["status"] = json!("waiting_agents");
                    }
                }
                session["running"] = json!(workers > 0 || (!paused && active(root_status)));
                session["active_agent_count"] = json!(workers);
                session["unread_count"] = json!(
                    session["message_sequence"].as_i64().unwrap_or_default()
                        - session["last_read_sequence"].as_i64().unwrap_or_default()
                );
                session["prompt_summary"] = if session["summary_status"].is_null() {
                    Value::Null
                } else {
                    json!({"text":session["summary_text"],"model":session["summary_model"],
                    "status":session["summary_status"],"error":session["summary_error"]})
                };
                if let Some(fields) = session.as_object_mut() {
                    for name in [
                        "awaiting_input",
                        "summary_text",
                        "summary_model",
                        "summary_status",
                        "summary_error",
                    ] {
                        fields.remove(name);
                    }
                }
                session
            })
            .collect())
    }

    pub async fn sidebar(&self, runtime: &Supervisor, after: Option<i64>) -> Result<Value> {
        let revision = self.revision(runtime, after).await;
        let mut connection = self.db.acquire().await?;
        let sessions = self.sessions(runtime, &mut connection).await?;
        Ok(json!({"revision":revision,"sessions":sessions}))
    }

    pub async fn snapshot(
        &self,
        runtime: &Supervisor,
        session: Option<&str>,
        after: Option<i64>,
    ) -> Result<Value> {
        let revision = self.revision(runtime, after).await;
        let state = runtime.snapshot().await;
        let threads = runtime.threads().await;
        let run = runtime.run_id().await;
        let mut db = self.db.begin().await?;
        let sessions = self.sessions(runtime, &mut db).await?;
        let selected = sessions
            .iter()
            .find(|entry| entry["id"].as_str() == session)
            .or_else(|| {
                sessions.iter().max_by(|a, b| {
                    a["created"]
                        .as_f64()
                        .unwrap_or_default()
                        .total_cmp(&b["created"].as_f64().unwrap_or_default())
                })
            });
        let selection = selected.map(|entry| str_field(entry, "id"));
        let root = selected.and_then(|entry| entry["thread_id"].as_str());
        let tasks: Vec<_> = items(&state["tasks"])
            .iter()
            .filter(|task| root.is_some() && task["root_thread_id"].as_str() == root)
            .collect();
        let full = after.is_none_or(|after| after < self.started_revision || after > revision);
        let mut messages = Vec::new();
        if full || after != Some(revision) {
            let rows = sqlx::query("SELECT * FROM (SELECT m.*,i.context FROM messages m LEFT JOIN inbox i ON i.id=m.id
                WHERE m.session_id=? AND (? OR m.updated_revision>?) ORDER BY m.created DESC,m.rowid DESC LIMIT 500) ORDER BY created")
                .bind(selection).bind(full).bind(after.unwrap_or_default()).fetch_all(&mut *db).await?;
            for mut message in rows.into_iter().map(row) {
                let entries =
                    media::references(str_field(&message, "text"), &decoded(&message, "context"));
                message["attachments"] = json!(entries.iter().enumerate().map(|(index, entry)|
                    json!({"index":index,"name":entry.name,"kind":entry.kind()})).collect::<Vec<_>>());
                message
                    .as_object_mut()
                    .expect("database row")
                    .remove("context");
                messages.push(message);
            }
        }
        let mut agents = Vec::new();
        for record in sqlx::query("SELECT data,(SELECT substr(text,1,1601) FROM messages
            WHERE session_id=agents.session_id AND thread_id=agents.thread_id AND role='worker'
            AND status='completed' AND text<>'' ORDER BY created DESC,id DESC LIMIT 1) AS latest_reply
            FROM agents WHERE session_id=?").bind(selection).fetch_all(&mut *db).await?.into_iter().map(row)
        {
            let mut agent = decoded(&record, "data");
            update_agent(&mut agent, &threads, &run);
            if agent["thread_id"].as_str() != root {
                if let Some(reply) = record["latest_reply"].as_str() { agent["latest_reply"] = json!(excerpt(reply)); }
                if agent["task_summary"].as_str().is_none_or(str::is_empty)
                    && let Some(task) = tasks.iter().rev().find(|task| task["owner"] == agent["thread_id"])
                { agent["task_summary"] = json!(excerpt(str_field(task,"title"))); }
            }
            agents.push(agent);
        }
        let requests: Vec<_> =
            sqlx::query("SELECT id,method,params FROM requests WHERE session_id=? AND resolved=0")
                .bind(selection)
                .fetch_all(&mut *db)
                .await?
                .into_iter()
                .map(row)
                .map(|mut request| {
                    request["params"] = decoded(&request, "params");
                    request
                })
                .collect();
        let inbox: Vec<_> = sqlx::query("SELECT id,kind,status,error FROM inbox WHERE session_id=? AND status IN ('queued','uncertain','error')")
            .bind(selection).fetch_all(&mut *db).await?.into_iter().map(row).collect();
        let events: Vec<_> = sqlx::query(
            "SELECT * FROM events WHERE session_id=? AND text<>'' ORDER BY seq DESC LIMIT 40",
        )
        .bind(selection)
        .fetch_all(&mut *db)
        .await?
        .into_iter()
        .map(row)
        .collect();
        let (last_user, last_reply): (Option<f64>, Option<f64>) = sqlx::query_as(
            "SELECT
            max(CASE WHEN role='user' AND status<>'failed' THEN created END),
            max(CASE WHEN role='assistant' AND text<>'' THEN created END)
            FROM messages WHERE session_id=?",
        )
        .bind(selection)
        .fetch_one(&mut *db)
        .await?;
        let activity = items(&state["threads"])
            .iter()
            .find(|thread| root.is_some() && thread["id"].as_str() == root)
            .cloned()
            .unwrap_or_else(|| json!({}));
        Ok(
            json!({"revision":revision,"full":full,"stateToken":revision.to_string(),"sessions":sessions,"selected":selection,
            "tasks":tasks,"messages":messages,"agents":agents,"requests":requests,"inbox":inbox,"events":events,
            "runtime":state["status"],"activity":activity,"models":state["models"],
            "awaitingReplySince":last_user.filter(|created| *created > last_reply.unwrap_or_default())}),
        )
    }

    async fn attachment(&self, body: &Value) -> Result<media::Attachment> {
        let message = sqlx::query(
            "SELECT m.text,i.context FROM messages m LEFT JOIN inbox i ON i.id=m.id
            WHERE m.session_id=? AND m.id=?",
        )
        .bind(key(body, "session_id")?)
        .bind(key(body, "message_id")?)
        .fetch_optional(&self.db)
        .await?
        .map(row)
        .context("附件不属于当前会话")?;
        let index = body["index"].as_u64().context("附件不存在")?;
        let entries = media::references(str_field(&message, "text"), &decoded(&message, "context"));
        entries
            .into_iter()
            .nth(usize::try_from(index)?)
            .context("附件不存在")
    }

    pub async fn media(&self, body: &Value, open: bool) -> Result<Value> {
        let entry = self.attachment(body).await?;
        tokio::task::spawn_blocking(move || entry.preview(open)).await?
    }

    async fn artifact_digest(
        &self,
        runtime: &Supervisor,
        session: &str,
        path: &str,
    ) -> Result<String> {
        let root = key(&self.session(session).await?, "thread_id")?;
        ensure!(
            Path::new(&root)
                .file_name()
                .and_then(|value| value.to_str())
                == Some(root.as_str()),
            "产物不属于当前会话"
        );
        let plan = tokio::fs::read(runtime.directory.join("tasks").join(format!("{root}.json")))
            .await
            .context("产物不属于当前会话")?;
        let plan: Value = serde_json::from_slice(&plan)?;
        let output = items(&plan["tasks"])
            .iter()
            .flat_map(|task| items(&task["outputs"]))
            .find(|entry| entry["path"] == path)
            .context("产物不属于当前会话")?;
        key(output, "sha1")
    }

    pub async fn artifact(&self, runtime: &Supervisor, session: &str, path: &str) -> Result<Value> {
        let digest = self.artifact_digest(runtime, session, path).await?;
        let file = PathBuf::from(path);
        tokio::task::spawn_blocking(move || media::artifact(file, &digest)).await?
    }

    pub async fn svg(&self, runtime: &Supervisor, body: &Value, save: bool) -> Result<Value> {
        let source = &body["document"];
        let path = if source["message_id"].is_string() {
            self.attachment(source).await?.svg_path()?
        } else {
            let session = key(source, "session_id")?;
            let path = key(source, "path")?;
            self.artifact_digest(runtime, &session, &path).await?;
            PathBuf::from(path)
        };
        let revision = body["revision"].as_str().map(str::to_owned);
        if save {
            let revision = revision.context("缺少 SVG 文件版本")?;
            let text = key(body, "text")?;
            let guard = self.svg_save_lock.clone().lock_owned().await;
            tokio::task::spawn_blocking(move || {
                let _guard = guard;
                crate::svg::save(&path, &revision, &text)
            })
            .await?
        } else {
            tokio::task::spawn_blocking(move || crate::svg::read(&path, revision.as_deref()))
                .await?
        }
    }

    pub async fn preferences(&self) -> Result<Vec<Option<String>>> {
        let mut result = vec![None; 5];
        for (rank, identifier) in
            sqlx::query_as::<Sqlite, (i64, String)>("SELECT rank,model_id FROM model_preferences")
                .fetch_all(&self.db)
                .await?
        {
            result[(rank - 1) as usize] = Some(identifier);
        }
        Ok(result)
    }

    pub async fn save_preferences(&self, runtime: &Supervisor, body: &Value) -> Result<Value> {
        let choices = body["preferences"]
            .as_array()
            .context("偏好设置需要 5 个优先位")?;
        ensure!(choices.len() == 5, "偏好设置需要 5 个优先位");
        let options = runtime.preference_models(true).await?;
        let old = self.preferences().await?;
        let mut selected = std::collections::HashSet::new();
        for entry in choices.iter().filter(|entry| !entry.is_null()) {
            let identifier = entry.as_str().context("请选择有效的模型或留空")?;
            ensure!(selected.insert(identifier), "每个模型只能占用一个优先位");
            ensure!(
                options.iter().any(|entry| entry["id"] == identifier)
                    || old.iter().flatten().any(|old| old == identifier),
                "部分模型已不可用，请刷新后重新选择"
            );
        }
        let mut tx = self.db.begin().await?;
        sqlx::query("DELETE FROM model_preferences")
            .execute(&mut *tx)
            .await?;
        for (index, choice) in choices.iter().enumerate() {
            if let Some(identifier) = choice.as_str() {
                sqlx::query("INSERT INTO model_preferences VALUES(?,?)")
                    .bind(index as i64 + 1)
                    .bind(identifier)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        tx.commit().await?;
        self.touch();
        Ok(json!({"modelPreferences":choices}))
    }
}

fn update_agent(agent: &mut Value, threads: &HashMap<String, Value>, run: &str) {
    if let Some(current) = threads.get(str_field(agent, "thread_id")) {
        for field in [
            "status",
            "name",
            "model",
            "activity",
            "retrying",
            "retries",
            "retry_error",
            "started_at",
            "updated_at",
        ] {
            if let Some(value) = current.get(field).filter(|value| !value.is_null()) {
                agent[field] = value.clone();
            }
        }
        if let Some(value) = current
            .get("effort")
            .or_else(|| current.get("reasoningEffort"))
        {
            agent["reasoningEffort"] = value.clone();
        }
        if let Some(value) = current["turn"].get("id") {
            agent["turn_id"] = value.clone();
        }
    } else if active(str_field(agent, "status")) && agent["runtime_instance"] != run {
        agent["status"] = json!("interrupted");
    }
}

fn directory(path: &str) -> Result<PathBuf> {
    let dir = PathBuf::from(path);
    ensure!(
        dir.is_absolute() && dir.is_dir(),
        "请选择已有的绝对项目路径"
    );
    Ok(std::path::absolute(dir)?)
}

pub(crate) fn request_result(method: &str, params: &Value, body: &Value) -> Result<Value> {
    if method.ends_with("requestUserInput") {
        let answers = body["answers"].as_object().context("请回答每个问题")?;
        let expected = items(&params["questions"]);
        ensure!(answers.len() == expected.len(), "请回答每个问题");
        let mut formatted = serde_json::Map::new();
        for question in expected {
            let name = key(question, "id")?;
            let answer = answers
                .get(&name)
                .and_then(Value::as_str)
                .context("请回答每个问题")?;
            formatted.insert(name, json!({"answers":[answer]}));
        }
        return Ok(json!({"answers":formatted}));
    }
    let decision = str_field(body, "decision");
    ensure!(
        method.contains("requestApproval") && matches!(decision, "accept" | "decline"),
        "请选择批准本次或拒绝"
    );
    Ok(json!({"decision":decision}))
}

pub(crate) fn composer_context(native: &Value) -> Value {
    let mut extra = native["additionalContext"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    for (field, name) in [
        ("attachments", "codey_attachments"),
        ("responseItems", "codey_response_items"),
        (
            "additionalDeveloperInstructions",
            "codey_developer_instructions",
        ),
    ] {
        if let Some(value) = native.get(field).filter(|value| !value.is_null()) {
            extra.insert(
                name.into(),
                json!({"kind":"untrusted","name":name,"value":value.to_string()}),
            );
        }
    }
    Value::Object(extra)
}

pub(crate) fn receipt(history: &Value, identifier: &str) -> bool {
    match history {
        Value::Object(fields) => {
            history["clientUserMessageId"] == identifier
                || history["client_id"] == identifier
                || (history["type"] == "userMessage" && history["id"] == identifier)
                || fields.values().any(|value| receipt(value, identifier))
        }
        Value::Array(entries) => entries.iter().any(|value| receipt(value, identifier)),
        Value::String(text) => {
            text.contains(&format!("[CodeY message {identifier}]"))
                || text.contains(&format!("[CodeY worker event {identifier}]"))
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn migrates_legacy_messages_and_deduplicates_retries() -> Result<()> {
        let home = tempfile::tempdir()?;
        let file = home.path().join("coordinator.sqlite3");
        let db = database(&file).await?;
        sqlx::raw_sql("CREATE TABLE sessions (id TEXT PRIMARY KEY,title TEXT NOT NULL,cwd TEXT NOT NULL,
            thread_id TEXT,model TEXT,effort TEXT,paused INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'idle',turn_id TEXT,error TEXT,created REAL NOT NULL);
            CREATE TABLE messages (id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES sessions(id),
                thread_id TEXT,role TEXT NOT NULL,text TEXT NOT NULL,status TEXT NOT NULL,created REAL NOT NULL);
            INSERT INTO sessions(id,title,cwd,created) VALUES('legacy','Legacy','example',100);
            INSERT INTO messages(id,session_id,role,text,status,created)
                VALUES('legacy-input','legacy','user','original','delivered',200);").execute(&db).await?;
        db.close().await;
        let coordinator = Coordinator::open(home.path()).await?;
        let existing = coordinator.session("legacy").await?;
        assert_eq!(existing["updated"], json!(200.0));
        assert_eq!(existing["message_sequence"], 0);
        assert_eq!(
            crate::prompts::request(&coordinator, &json!({"session_id":"legacy"})).await?["queued"],
            true
        );
        let payload = json!({"text":"follow-up","id":id()});
        assert_eq!(
            coordinator.message("legacy", &payload, true).await?["status"],
            "queued"
        );
        assert_eq!(
            coordinator.message("legacy", &payload, true).await?["status"],
            "queued"
        );
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM messages WHERE session_id='legacy' AND prompt_input=1",
        )
        .fetch_one(&coordinator.db)
        .await?;
        assert_eq!(count, 2);
        coordinator.db.close().await;
        Ok(())
    }
}
