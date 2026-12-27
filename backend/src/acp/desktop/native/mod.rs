//! Native session adapters. A binding is a typed desktop session identifier,
//! never a pathname, process argument, endpoint or authentication secret.
mod antigravity;
mod claude;
pub(crate) mod codex;
mod transport;

use crate::acp::CliTurnOptions;
use crate::error::{Fault, Result};
use crate::{store::Store, types::Run};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

const GPT: &str = "chatgpt-desktop";
const AG: &str = "antigravity-desktop";
const CLAUDE: &str = "claude-desktop";
const PAGE: usize = 40;
const HISTORY: usize = 60;
const MAX_MESSAGE: usize = 128 * 1024;
const OPEN_TIMEOUT: Duration = Duration::from_secs(18);

#[derive(Default, Deserialize)]
pub(crate) struct Query {
    pub cursor: Option<String>,
    pub search: Option<String>,
}

impl Query {
    fn check(&self) -> Result<()> {
        if self
            .cursor
            .as_deref()
            .is_some_and(|s| s.is_empty() || s.len() > 2048 || s.chars().any(char::is_control))
            || self
                .search
                .as_deref()
                .is_some_and(|s| s.len() > 512 || s.chars().any(char::is_control))
        {
            return Err(Fault::invalid("会话检索条件无效。"));
        }
        Ok(())
    }

    fn offset(&self) -> Result<usize> {
        self.cursor
            .as_deref()
            .unwrap_or("0")
            .parse::<usize>()
            .ok()
            .filter(|n| *n <= 10_000_000)
            .ok_or_else(|| Fault::invalid("分页位置无效，请刷新会话。"))
    }

    fn matches(&self, title: &str, id: &str) -> bool {
        let q = self.search.as_deref().unwrap_or("").trim().to_lowercase();
        q.is_empty() || title.to_lowercase().contains(&q) || id.contains(&q)
    }
}

pub(crate) fn is_target(command: &str) -> bool {
    command.starts_with("harness:")
}

/// The application is the worker. Individual conversations belong to its
/// tasks, and can never be used as process arguments or executable paths.
pub(crate) fn is_app(kind: &str, command: &str) -> bool {
    matches!(kind, GPT | AG | CLAUDE) && command == key(kind, "app")
}

// Two Desktop listing entries can point to the same Code transcript. Keep
// both identifiers for validation, but lease the underlying conversation.
pub(crate) fn channel_identity(command: &str) -> &str {
    if let Some((listing, transcript)) = command
        .strip_prefix("harness:claude-desktop:")
        .and_then(|id| id.split_once(':'))
        && valid_id(listing)
        && valid_id(transcript)
    {
        return transcript;
    }
    command
}

fn valid_id(id: &str) -> bool {
    id.len() == 36 && uuid::Uuid::try_parse(id).is_ok_and(|v| !v.is_nil() && v.to_string() == id)
}

fn key(kind: &str, id: &str) -> String {
    format!("harness:{kind}:{id}")
}

fn same_root(cwd: &std::path::Path, root: &str) -> bool {
    #[cfg(windows)]
    {
        let normalize = |s: &str| {
            s.trim_start_matches(r"\\?\")
                .replace('/', "\\")
                .trim_end_matches('\\')
                .to_lowercase()
        };
        normalize(&cwd.to_string_lossy()) == normalize(root)
    }
    #[cfg(not(windows))]
    {
        cwd == std::path::Path::new(root)
    }
}

fn session_id<'a>(kind: &str, command: &'a str) -> Result<&'a str> {
    let bad = || Fault::invalid("请选择与此应用匹配的本机会话。");
    let id = command.strip_prefix(&key(kind, "")).ok_or_else(bad)?;
    let valid = match kind {
        GPT | AG => valid_id(id),
        CLAUDE => id
            .split_once(':')
            .is_some_and(|(row, transcript)| valid_id(row) && valid_id(transcript)),
        _ => false,
    };
    valid.then_some(id).ok_or_else(bad)
}

fn compact_title(s: &str) -> String {
    let safe = crate::store::secret_history::scrub_inline_secrets(s);
    let title: String = safe
        .as_deref()
        .unwrap_or(s)
        .chars()
        .filter(|c| !c.is_control())
        .take(160)
        .collect();
    let title = title.trim();
    if title.is_empty() {
        "未命名会话".into()
    } else {
        title.into()
    }
}

fn message(role: &str, text: &str) -> Option<Value> {
    if text.trim().is_empty() {
        return None;
    }
    let end = text.floor_char_boundary(MAX_MESSAGE);
    Some(json!({"role":role, "text":&text[..end], "truncated":end<text.len()}))
}

fn history(messages: Vec<Value>, busy: bool, cursor: Option<String>) -> Value {
    json!({"direct":true,"online":true,"busy":busy,"messages":messages,"next_cursor":cursor})
}

fn page(mut items: Vec<Value>, query: &Query) -> Result<Value> {
    let start = query.offset()?.min(items.len());
    let end = (start + PAGE).min(items.len());
    let cursor = (end < items.len()).then(|| end.to_string());
    Ok(json!({"items":items.drain(start..end).collect::<Vec<_>>(), "next_cursor":cursor}))
}

fn missing() -> Fault {
    Fault::conflict("该会话不存在、已归档或不属于当前账号。请刷新后重新选择。")
}
fn busy() -> Fault {
    Fault::conflict("此会话已有任务在运行，请等它结束。未发送新消息。")
}
fn not_sent(message: &str) -> Fault {
    Fault::new(
        axum::http::StatusCode::CONFLICT,
        "desktop_not_delivered",
        message,
    )
}
fn uncertain() -> Fault {
    Fault::conflict("未确认桌面后端的投递结果。请核对原会话，不会自动重发。")
}
fn unsupported() -> Fault {
    Fault::invalid("当前安装不提供这个桌面会话接口。")
}

async fn bounded<T>(result: impl std::future::Future<Output = Result<T>>) -> Result<T> {
    tokio::time::timeout(OPEN_TIMEOUT, result)
        .await
        .map_err(|_| Fault::conflict("连接桌面后端超时。请检查应用和登录状态后刷新。"))?
}

pub(crate) async fn models(kind: &str) -> Result<Vec<Value>> {
    bounded(async {
        match kind {
            AG => antigravity::Hub::connect().await?.models().await,
            GPT => codex::Server::connect().await?.models().await,
            _ => Err(unsupported()),
        }
    })
    .await
}

pub(crate) async fn sessions(kind: &str, query: Query) -> Result<Value> {
    query.check()?;
    bounded(async {
        match kind {
            AG => antigravity::Hub::connect().await?.list(&query).await,
            GPT => codex::browse(codex::Browse::List(&query)).await,
            CLAUDE => claude::list(query).await,
            _ => Err(unsupported()),
        }
    })
    .await
}

pub(crate) async fn messages(kind: &str, command: &str, query: Query) -> Result<Value> {
    query.check()?;
    let id = session_id(kind, command)?;
    bounded(async {
        match kind {
            AG => {
                antigravity::Hub::connect()
                    .await?
                    .messages(id, &query)
                    .await
            }
            GPT => codex::browse(codex::Browse::History(id, &query)).await,
            CLAUDE => claude::messages(id, query).await,
            _ => Err(unsupported()),
        }
    })
    .await
}

pub(crate) async fn validate(kind: &str, command: &str) -> Result<()> {
    if is_app(kind, command) {
        return sessions(kind, Query::default()).await.map(|_| ());
    }
    let id = session_id(kind, command)?;
    bounded(async {
        match kind {
            AG => antigravity::Hub::connect()
                .await?
                .lookup(id)
                .await
                .map(|_| ()),
            GPT => codex::browse(codex::Browse::Lookup(id)).await.map(|_| ()),
            CLAUDE => claude::lookup(id).await.map(|_| ()),
            _ => Err(unsupported()),
        }
    })
    .await
}

// Prepare the exact session before the store records a possible delivery. A
// login, lookup or busy failure here must not leave the chat in doubt.
pub(crate) enum Ready {
    Antigravity(antigravity::Turn),
    Codex(codex::Turn),
    Claude(claude::Turn),
}

impl Ready {
    pub(crate) async fn start(
        kind: &str,
        cwd: &std::path::Path,
        opts: &CliTurnOptions,
    ) -> Result<(String, Self)> {
        if !cwd.is_absolute() || !cwd.is_dir() {
            return Err(Fault::invalid("项目目录不存在，无法新建桌面对话。"));
        }
        bounded(async {
            let (id, turn) = match kind {
                GPT => {
                    let (id, turn) = codex::Server::connect().await?.start(cwd).await?;
                    (id, Self::Codex(turn))
                }
                CLAUDE => {
                    let (id, turn) = claude::start(cwd, opts).await?;
                    (id, Self::Claude(turn))
                }
                AG => {
                    let (id, turn) = antigravity::Hub::connect().await?.start(cwd, opts).await?;
                    (id, Self::Antigravity(turn))
                }
                _ => return Err(unsupported()),
            };
            let command = key(kind, &id);
            session_id(kind, &command)?;
            Ok((command, turn))
        })
        .await
    }

    pub(crate) async fn open(kind: &str, command: &str, opts: &CliTurnOptions) -> Result<Self> {
        let id = session_id(kind, command)?;
        bounded(async {
            match kind {
                AG => antigravity::Hub::connect()
                    .await?
                    .prepare(id, opts)
                    .await
                    .map(Self::Antigravity),
                GPT => codex::Server::connect()
                    .await?
                    .prepare(id)
                    .await
                    .map(Self::Codex),
                CLAUDE => claude::prepare(id, opts).await.map(Self::Claude),
                _ => Err(unsupported()),
            }
        })
        .await
    }

    pub(crate) async fn send(
        self,
        text: &str,
        opts: &CliTurnOptions,
        store: &Store,
        run: Option<&Run>,
    ) -> Result<String> {
        match self {
            Self::Antigravity(turn) => turn.send(text).await,
            Self::Codex(turn) => turn.send(text, opts, store, run).await,
            Self::Claude(turn) => turn.send(text).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn app_workers_are_not_conversation_ids() {
        for kind in [GPT, CLAUDE, AG] {
            let app = key(kind, "app");
            assert!(is_app(kind, &app));
            assert!(session_id(kind, &app).is_err());
            assert!(!is_app(kind, &key(kind, &uuid::Uuid::new_v4().to_string())));
            assert!(!is_app(kind, "peer:app"));
        }
        assert!(!is_app(GPT, &key(AG, "app")));
        assert!(!is_app("custom", &key("custom", "app")));
    }

    #[test]
    fn typed_bindings_reject_cross_app_targets_and_paths() {
        let uid = "01234567-89ab-4cde-89ab-0123456789ab".to_owned();
        let other = uuid::Uuid::new_v4().to_string();
        let ag = key(AG, &uid);
        assert_eq!(session_id(AG, &ag).unwrap(), uid);
        assert!(session_id(GPT, &ag).is_err());
        assert!(session_id(CLAUDE, &key(CLAUDE, &format!("{uid}:{other}"))).is_ok());
        for command in [
            key(AG, "../bad"),
            key(AG, &format!("{uid}:x")),
            key(AG, &uid.to_uppercase()),
            "peer:test".into(),
            key(AG, &uuid::Uuid::nil().to_string()),
        ] {
            assert!(session_id(AG, &command).is_err());
        }
    }

    #[test]
    fn history_never_splits_utf8_or_returns_raw_items() {
        let msg = message("user", &"字".repeat(90000)).unwrap();
        assert_eq!(msg["truncated"], true);
        assert!(msg["text"].as_str().unwrap().len() <= MAX_MESSAGE);
        assert!(message("user", " ").is_none());
        let bad = Query {
            cursor: Some("-5".into()),
            search: None,
        };
        assert!(bad.offset().is_err());
    }
}
