//! Read-only lightweight indexes for explicitly enabled native CLIs. An open
//! revalidates the opaque session id. No paths or executable arguments come
//! from the renderer, and enumeration never sends a prompt to the CLI.
use super::{
    AcpWorker,
    adapters::{EffectiveProtocol, effective_protocol},
};
use crate::error::{Fault, Result};
use serde_json::{Value, json};
use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Duration;

// An imported directory belongs to the chat. Its live external session can be
// discarded on a reset or history edit without discarding this association.
pub(crate) async fn ensure_chat_workspaces(db: &mut SqliteConnection) -> Result<()> {
    sqlx::raw_sql(
        "CREATE TABLE IF NOT EXISTS cli_chat_workspaces (
            chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
            cwd TEXT NOT NULL
         );
         INSERT OR IGNORE INTO cli_chat_workspaces(chat_id,cwd)
         SELECT c.id,o.cwd FROM cli_session_origins o
         JOIN chats c ON c.id=substr(o.task_id,6)
         WHERE substr(o.task_id,1,5)='chat:';",
    )
    .execute(db)
    .await?;
    Ok(())
}

impl crate::store::Store {
    pub(crate) async fn cli_chat_workspace(
        &self,
        chat: &crate::types::Chat,
        worker: &AcpWorker,
    ) -> Result<PathBuf> {
        if chat.project_id.is_some() {
            return self.workspace(chat).await;
        }
        if worker.protocol == "desktop" {
            return Ok(PathBuf::new());
        }
        let cwd: Option<String> = sqlx::query_scalar(
            "SELECT cwd FROM cli_chat_workspaces WHERE chat_id=?",
        )
        .bind(&chat.id)
        .fetch_optional(&self.pool)
        .await?;
        if let Some(cwd) = cwd.as_deref().filter(|s| !s.is_empty()) {
            let folder = Path::new(cwd);
            if !folder.is_absolute() || !folder.is_dir() {
                return Err(Fault::conflict("原 CLI 工作目录已不可用，请重新选择项目目录。"));
            }
            return Ok(folder.to_owned());
        }
        // The library uses an empty path for CLI sessions without a workspace.
        // New projectless chats get a dedicated directory, never the backend cwd.
        let key = if cwd.is_some() { &worker.id } else { &chat.id };
        let folder = self.root.join("cli-workspaces").join(key);
        tokio::fs::create_dir_all(&folder).await.map_err(Fault::internal)?;
        Ok(folder)
    }
}

#[derive(Default)]
pub(crate) struct Entry {
    pub id: String,
    pub cwd: String,
    title: String,
    updated: i64,
    transcript: Option<PathBuf>,
    busy: bool,
}
fn checked_id(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok_and(|v| v.to_string() == value.to_ascii_lowercase())
}
fn root(worker: &AcpWorker) -> Result<PathBuf> {
    if effective_protocol(&worker.kind, &worker.protocol) != EffectiveProtocol::Cli {
        return Err(Fault::invalid("请选择已连接的 CLI。"));
    }
    let (key, default) = match worker.kind.as_str() {
        "codex" => ("CODEX_HOME", ".codex"),
        "claude" => ("CLAUDE_CONFIG_DIR", ".claude"),
        "antigravity" => ("ANTIGRAVITY_CLI_HOME", ".gemini/antigravity-cli"),
        _ => return Err(Fault::invalid("此 CLI 未开放本地会话目录。")),
    };
    let path = worker
        .parsed_env()
        .get(key)
        .map(PathBuf::from)
        .or_else(|| std::env::var_os(key).map(Into::into))
        .or_else(|| std::env::home_dir().map(|h| h.join(default)))
        .ok_or_else(|| Fault::missing("CLI home"))?;
    if !path.is_absolute() {
        return Err(Fault::invalid("请配置完整的 CLI 目录。"));
    }
    Ok(path)
}
fn label(text: &str) -> String {
    let clean = crate::store::secret_history::scrub_inline_secrets(text);
    clean
        .as_deref()
        .unwrap_or(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(180)
        .collect()
}
fn local_child(root: &Path, path: &Path) -> Option<PathBuf> {
    let child = path.canonicalize().ok()?;
    (child.starts_with(root.canonicalize().ok()?) && child.is_file()).then_some(child)
}
fn read_lines(path: &Path, tail: bool, mut visit: impl FnMut(Value) -> bool) {
    let Ok(mut f) = std::fs::File::open(path) else {
        return;
    };
    let bytes = if tail { 4 * 1024 * 1024 } else { 48 * 1024 };
    let start = if tail {
        f.metadata().map_or(0, |m| m.len().saturating_sub(bytes))
    } else {
        0
    };
    if f.seek(SeekFrom::Start(start)).is_err() {
        return;
    }
    for data in BufReader::new(f.take(bytes))
        .split(b'\n')
        .map_while(|r| r.ok())
        .skip(usize::from(start > 0))
    {
        if let Ok(v) = serde_json::from_slice::<Value>(&data)
            && !visit(v)
        {
            break;
        }
    }
}
fn text_for(v: &Value, kind: &str, id: &str) -> Option<(String, String)> {
    let (role, content) = if kind == "claude" {
        if v["sessionId"] != id
            || v["isMeta"] == true
            || v["isCompactSummary"] == true
            || v["isSidechain"] == true
            || v["type"] != v["message"]["role"]
        {
            return None;
        }
        (v["type"].as_str()?, &v["message"]["content"])
    } else {
        if v["type"] != "response_item" || v["payload"]["type"] != "message" {
            return None;
        }
        (v["payload"]["role"].as_str()?, &v["payload"]["content"])
    };
    if !matches!(role, "user" | "assistant") {
        return None;
    }
    let text = if let Some(s) = content.as_str() {
        s.to_owned()
    } else {
        content
            .as_array()?
            .iter()
            .filter(|b| {
                matches!(
                    b["type"].as_str(),
                    Some("text" | "input_text" | "output_text")
                )
            })
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
    };
    let s = text.trim();
    if s.is_empty()
        || s.starts_with("<environment_context>")
        || s.starts_with("# AGENTS.md")
        || s.starts_with("<permissions instructions>")
    {
        return None;
    }
    Some((role.into(), s.chars().take(16000).collect()))
}
fn claude_index(root: &Path, target: Option<&str>) -> Vec<Entry> {
    let mut files = vec![];
    for dir in root.read_dir().into_iter().flatten().flatten().take(500) {
        if !dir.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        for f in dir
            .path()
            .read_dir()
            .into_iter()
            .flatten()
            .flatten()
            .take(2000)
        {
            let p = f.path();
            if p.extension().and_then(|v| v.to_str()) != Some("jsonl") {
                continue;
            }
            let Some(id) = p
                .file_stem()
                .and_then(|v| v.to_str())
                .filter(|v| checked_id(v))
            else {
                continue;
            };
            if target.is_some_and(|s| s != id) || !f.file_type().is_ok_and(|t| t.is_file()) {
                continue;
            }
            let ts = f
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|x| x.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_millis() as i64);
            files.push((ts, id.to_string(), p));
        }
    }
    files.sort_unstable_by_key(|r| std::cmp::Reverse(r.0));
    let mut items = vec![];
    for (updated, id, path) in files.into_iter().take(300) {
        let Some(p) = local_child(root, &path) else {
            continue;
        };
        let mut e = Entry {
            id,
            updated,
            transcript: Some(p.clone()),
            ..Entry::default()
        };
        read_lines(&p, false, |v| {
            if v["sessionId"] == e.id && v["isSidechain"] != true {
                if let Some(cwd) = v["cwd"].as_str() {
                    e.cwd = cwd.to_owned();
                }
                if let Some((role, text)) = text_for(&v, "claude", &e.id)
                    && role == "user"
                {
                    e.title = label(&text);
                }
            }
            e.title.is_empty() || e.cwd.is_empty()
        });
        if !e.cwd.is_empty() {
            items.push(e);
        }
    }
    items
}
fn agy_path(raw: &str) -> String {
    let parsed = serde_json::from_str::<Value>(raw).unwrap_or_default();
    let s = parsed[0]
        .as_str()
        .or_else(|| parsed.as_str())
        .unwrap_or(raw);
    reqwest::Url::parse(s)
        .ok()
        .filter(|v| v.scheme() == "file")
        .and_then(|v| v.to_file_path().ok())
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}
async fn load(worker: &AcpWorker, target: Option<&str>) -> Result<Vec<Entry>> {
    let home = root(worker)?;
    if worker.kind == "claude" {
        let id = target.map(str::to_owned);
        return tokio::task::spawn_blocking(move || {
            claude_index(&home.join("projects"), id.as_deref())
        })
        .await
        .map_err(Fault::internal);
    }
    let is_codex = worker.kind == "codex";
    let path = home.join(if is_codex {
        "state_5.sqlite"
    } else {
        "conversation_summaries.db"
    });
    if !path.is_file() {
        return Ok(vec![]);
    }
    let opt = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .create_if_missing(false)
        .busy_timeout(Duration::from_millis(300));
    let mut db = SqliteConnection::connect_with(&opt).await?;
    let mut out = vec![];
    if is_codex {
        let rows:Vec<(String,String,String,i64,String)>=sqlx::query_as(
    "SELECT id,substr(title,1,400),cwd,updated_at,rollout_path FROM threads
     WHERE archived=0 AND source IN ('cli','\"cli\"') AND (? IS NULL OR id=?) ORDER BY updated_at DESC LIMIT 500")
     .bind(target).bind(target).fetch_all(&mut db).await?;
        for (id, title, cwd, updated, path) in rows {
            if !checked_id(&id) {
                continue;
            }
            let transcript = target
                .and_then(|_| local_child(&home.join("sessions"), Path::new(&path)))
                .filter(|file| {
                    file.file_name()
                        .and_then(|f| f.to_str())
                        .is_some_and(|s| s.ends_with(&format!("{id}.jsonl")))
                });
            out.push(Entry {
                id,
                cwd,
                title: label(&title),
                updated: updated.saturating_mul(1000),
                transcript,
                busy: false,
            });
        }
    } else {
        let rows:Vec<(String,String,String,i64,bool)>=sqlx::query_as(
   "SELECT conversation_id,coalesce(substr(title,1,400),''),coalesce(workspace_uris,''),
    coalesce(CAST(strftime('%s',last_modified_time) AS INTEGER),0),coalesce(not_fully_idle,0)
    FROM conversation_summaries WHERE coalesce(parent_conversation_id,'')='' AND (? IS NULL OR conversation_id=?)
    ORDER BY last_modified_time DESC LIMIT 500").bind(target).bind(target).fetch_all(&mut db).await?;
        for (id, title, uri, ts, busy) in rows {
            if checked_id(&id) {
                out.push(Entry {
                    id,
                    title: label(&title),
                    cwd: agy_path(&uri),
                    updated: ts.saturating_mul(1000),
                    busy,
                    transcript: None,
                });
            }
        }
    }
    Ok(out)
}
pub(crate) async fn list(worker: &AcpWorker) -> Result<Value> {
    let rows = load(worker, None).await?;
    Ok(json!({"items":rows.into_iter().map(|e|json!({
  "command":e.id,"title":e.title,"cwd":e.cwd,"updated":e.updated,"busy":e.busy
 })).collect::<Vec<_>>()}))
}
pub(crate) async fn open(worker: &AcpWorker, id: &str) -> Result<(String, Value)> {
    if !checked_id(id) {
        return Err(Fault::invalid("无效 CLI 会话标识。"));
    }
    let mut entries = load(worker, Some(id)).await?;
    if entries.len() != 1 {
        return Err(Fault::conflict(
            "该 CLI 会话已不可用或存在多个副本，请刷新。",
        ));
    }
    let e = entries.pop().unwrap();
    if e.busy {
        return Err(Fault::conflict("此 CLI 会话正在运行，请等待原任务结束。"));
    }
    if !e.cwd.is_empty() && (!Path::new(&e.cwd).is_absolute() || !Path::new(&e.cwd).is_dir()) {
        return Err(Fault::conflict("原 CLI 工作目录已不存在。"));
    }
    let kind = worker.kind.clone();
    let messages = tokio::task::spawn_blocking(move || {
        let mut out = std::collections::VecDeque::new();
        if let Some(p) = e.transcript {
            read_lines(&p, true, |v| {
                if let Some((role, text)) = text_for(&v, &kind, &e.id) {
                    let clean = crate::store::secret_history::scrub_inline_secrets(&text);
                    out.push_back(json!({"role":role,"text":clean.as_deref().unwrap_or(&text)}));
                    if out.len() > 30 {
                        out.pop_front();
                    }
                }
                true
            });
        }
        out
    })
    .await
    .map_err(Fault::internal)?;
    Ok((e.cwd, json!({"messages":messages})))
}
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn imported_directory_survives_reset_and_legacy_backfill() -> anyhow::Result<()> {
        let fixture = tempfile::tempdir()?;
        let root = dunce::canonicalize(fixture.path())?;
        let original = root.join("unregistered");
        let cli_home = root.join("fixture-cli");
        let project = cli_home.join("projects").join("sample");
        std::fs::create_dir_all(&project)?;
        std::fs::create_dir(&original)?;
        let external_id = uuid::Uuid::new_v4().to_string();
        std::fs::write(
            project.join(format!("{external_id}.jsonl")),
            json!({"type":"user","sessionId":external_id,"cwd":original,
                   "message":{"role":"user","content":"sample"}}).to_string(),
        )?;
        let store_dir = root.join("store");
        std::fs::create_dir(&store_dir)?;
        let store = crate::store::Store::open(store_dir).await?;
        let worker = store.save_acp_worker(serde_json::from_value(json!({
            "kind":"claude","name":"Fixture","command":"offline","protocol":"cli",
            "env":{"CLAUDE_CONFIG_DIR":cli_home}
        }))?).await?;
        let chat = store.open_desktop_chat(&worker.id, &external_id, "Test").await?;
        assert!(chat.project_id.is_none());
        assert_eq!(store.cli_chat_workspace(&chat, &worker).await?, original);

        // Simulate an install with only the pre-upgrade session origin.
        let mut db = store.pool.acquire().await?;
        sqlx::query("DELETE FROM cli_chat_workspaces WHERE chat_id=?")
            .bind(&chat.id).execute(&mut *db).await?;
        ensure_chat_workspaces(&mut db).await?;
        ensure_chat_workspaces(&mut db).await?;
        drop(db);
        assert!(store.reset_acp_session(&format!("chat:{}", chat.id)).await?);
        assert_eq!(store.cli_chat_workspace(&chat, &worker).await?, original);

        use crate::store::history::{Action, change};
        let edited = store.open_desktop_chat(&worker.id, &external_id, "Edit").await?;
        let mut tx = store.write().await?;
        let delete = |confirmation: Value| serde_json::from_value(json!({
            "range":"all", "history_revision":edited.history_revision, "confirmation":confirmation
        })).map(Action::Delete);
        let preview = change(&mut tx, &edited.id, delete(Value::Null)?).await?;
        let result = change(&mut tx, &edited.id, delete(preview["confirmation"].clone())?).await?;
        assert_eq!(result["reset_sessions"], 1);
        store.commit(tx).await?;
        assert_eq!(store.cli_chat_workspace(&edited, &worker).await?, original);
        std::fs::remove_dir(&original)?;
        let err = store.cli_chat_workspace(&chat, &worker).await.unwrap_err();
        assert_eq!(err.code, "conflict");
        assert!(!original.exists());
        Ok(())
    }

    #[test]
    fn ignores_tool_frames_and_cross_thread_messages() {
        assert!(text_for(&json!({"type":"response_item","payload":{"type":"function_call","role":"assistant"}}),"codex","a").is_none());
        assert!(text_for(&json!({"type":"assistant","sessionId":"b","message":{"role":"assistant","content":"private"}}),"claude","a").is_none());
        assert!(checked_id("44444444-5555-4444-9999-777777777777"));
        assert!(!checked_id("../profile"));
    }
}
