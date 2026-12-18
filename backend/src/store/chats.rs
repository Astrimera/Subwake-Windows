use super::{
    Store,
    paging::{Cursor, Page},
    require_chat,
};
use crate::agents::DelegationTarget;
use crate::error::{Fault, Result};
use crate::types::{Chat, ChatSettings, id, nonempty, now};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::SqliteConnection;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct NewChat {
    pub title: Option<String>,
    pub project_id: Option<String>,
    pub settings: ChatSettings,
    pub mode: ChatMode,
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChatMode {
    #[default]
    Workspace,
    Quick,
}

impl ChatMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Workspace => "workspace",
            Self::Quick => "quick",
        }
    }
}

#[derive(Default)]
pub struct ChatFilter<'a> {
    pub project: Option<&'a str>,
    pub unassigned: bool,
    pub chat_id: Option<&'a str>,
    pub search: &'a str,
    pub archived: bool,
    pub limit: Option<i64>,
    pub cursor: Option<&'a str>,
    pub scope: Option<&'a str>,
    pub managed_by: Option<&'a str>,
    pub active_only: bool,
    pub mode: Option<ChatMode>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChatChange {
    pub title: Option<String>,
    pub settings: Option<ChatSettings>,
    pub pinned: Option<bool>,
    pub archived: Option<bool>,
    pub read_through: Option<i64>,
}

macro_rules! chat_run_state { () => { "(SELECT r.state FROM runs r WHERE r.chat_id=c.id ORDER BY
                 (r.state IN ('succeeded','failed','cancelled')) ASC,
                 (r.awaiting_reports<>0) ASC,
                 CASE WHEN r.state NOT IN ('succeeded','failed','cancelled') THEN (r.started_at IS NULL) ELSE 0 END,
                 r.seq DESC LIMIT 1)" }; }

#[derive(Serialize, sqlx::FromRow)]
pub struct ChatListRow {
    #[sqlx(flatten)]
    #[serde(flatten)]
    pub chat: Chat,
    pub unread: i64,
    pub run_state: Option<String>,
    #[sqlx(skip)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search_match: Option<ChatSearchMatch>,
    #[serde(skip)]
    priority: i64,
}

#[derive(Serialize)]
pub struct ChatSearchMatch {
    pub seq: i64,
    pub before: String,
    pub matched: String,
    pub after: String,
}

#[test]
fn search_excerpt_preserves_unicode_and_hides_credentials_before_cutting() {
    let text = format!(
        "{} QA-Ω{} Bearer {} {}",
        "优".repeat(90),
        "中",
        "x".repeat(64),
        "🔎".repeat(90)
    );
    let hit = search_excerpt(12, &text, "qa-Ω中").unwrap();
    assert_eq!(hit.seq, 12);
    assert_eq!(hit.matched, "QA-Ω中");
    assert_eq!(hit.before.chars().count(), 41);
    assert!(hit.before.starts_with('…') && hit.after.ends_with('…'));
    assert!(!hit.after.contains("xxxx"));
    assert!(search_excerpt(12, &text, &"x".repeat(16)).is_none());
}

fn search_excerpt(seq: i64, text: &str, query: &str) -> Option<ChatSearchMatch> {
    // Redact the complete value before slicing. A credential could otherwise
    // straddle the snippet boundary. Mirror SQLite lower()'s ASCII folding.
    let cleaned = super::secret_history::scrub_inline_secrets(text);
    let text = cleaned.as_deref().unwrap_or(text);
    let at = text
        .to_ascii_lowercase()
        .find(&query.to_ascii_lowercase())?;
    let end = at + query.len();
    let start = text[..at]
        .char_indices()
        .rev()
        .nth(39)
        .map_or(0, |(i, _)| i);
    let finish = text[end..]
        .char_indices()
        .nth(72)
        .map_or(text.len(), |(i, _)| end + i);
    Some(ChatSearchMatch {
        seq,
        before: format!("{}{}", if start > 0 { "…" } else { "" }, &text[start..at]),
        matched: text[at..end].to_owned(),
        after: format!(
            "{}{}",
            &text[end..finish],
            if finish < text.len() { "…" } else { "" }
        ),
    })
}

pub(crate) async fn insert_chat(
    db: &mut SqliteConnection,
    new: NewChat,
    parent: Option<(&Chat, DelegationTarget)>,
) -> Result<Chat> {
    let worker = matches!(parent, Some((_, DelegationTarget::Worker)));
    let title = new
        .title
        .as_deref()
        .unwrap_or(if worker { "执行代理" } else { "新对话" });
    nonempty(title, 256, "chat title")?;
    let kind = if worker {
        "agent"
    } else if new.project_id.is_some() {
        "project"
    } else {
        "standalone"
    };
    if let Some(project) = &new.project_id {
        super::projects::require_registered(db, project).await?;
    }
    let identifier = id();
    sqlx::query(
        "INSERT INTO chats(id,kind,title,project_id,parent_id,depth,settings,created_at,updated_at,mode)
                 VALUES(?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(&identifier)
    .bind(kind)
    .bind(title)
    .bind(&new.project_id)
    .bind(parent.map(|(p, _)| &p.id))
    .bind(parent.map_or(0, |(p, _)| p.depth + 1))
    .bind(serde_json::to_string(&new.settings)?)
    .bind(now())
    .bind(now())
    .bind(new.mode.as_str())
    .execute(&mut *db)
    .await?;
    super::events::event(db, "chat.created", Some(&identifier), None, None, json!({})).await?;
    require_chat(db, &identifier).await
}

impl Store {
    pub async fn chat(&self, id: &str) -> Result<Chat> {
        require_chat(&mut *self.pool.acquire().await?, id).await
    }

    pub async fn create_chat(&self, new: NewChat) -> Result<Chat> {
        self.create_chat_once(new, None).await
    }

    pub(crate) async fn create_chat_once(
        &self,
        new: NewChat,
        request_id: Option<&str>,
    ) -> Result<Chat> {
        use crate::types::digest;
        let receipt = if let Some(key) = request_id {
            nonempty(key, 160, "request_id")?;
            let bytes = serde_json::to_vec(&(
                &new.title, &new.project_id, &new.settings, new.mode.as_str(),
            ))?;
            Some((digest(key.as_bytes()), digest(&bytes)))
        } else {
            None
        };
        let mut tx = self.write().await?;
        if let Some((key, hash)) = &receipt {
            let existing: Option<(String, String)> = sqlx::query_as(
                "SELECT request_hash, chat_id FROM chat_creation_receipts WHERE request_key=?",
            )
            .bind(key)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some((saved, chat_id)) = existing {
                if &saved != hash {
                    return Err(Fault::conflict("request_id already represents a different chat"));
                }
                let chat = require_chat(&mut tx, &chat_id).await?;
                if chat.settings.acp_worker_id != new.settings.acp_worker_id {
                    return Err(Fault::conflict("the original chat connection has changed"));
                }
                return Ok(chat);
            }
        }
        super::requests::validate_chat_settings(&mut tx, &new.settings).await?;
        let chat = if new.mode == ChatMode::Workspace
            && new.project_id.is_some()
            && new.settings.permission_ceiling.is_none()
            && new.settings.acp_worker_id.is_none()
        {
            super::projects::project_manager(&mut tx, new, None).await?
        } else {
            insert_chat(&mut tx, new, None).await?
        };
        if let Some((key, hash)) = receipt {
            sqlx::query("INSERT INTO chat_creation_receipts(request_key,request_hash,chat_id) VALUES(?,?,?)")
                .bind(key).bind(hash).bind(&chat.id).execute(&mut *tx).await?;
        }
        self.commit(tx).await?;
        Ok(chat)
    }

    pub async fn change_chat(&self, id: &str, change: ChatChange) -> Result<Chat> {
        let mut tx = self.write().await?;
        let mut chat = require_chat(&mut tx, id).await?;
        let previous_settings = chat.settings.clone();
        if let Some(title) = change.title {
            nonempty(&title, 256, "chat title")?;
            chat.title = title;
        }
        if let Some(mut settings) = change.settings {
            super::requests::validate_settings_for_chat(&mut tx, &settings, chat.kind == "top").await?;
            if (chat.kind == "top" || chat.is_responsibility) && settings.agent_mode.is_some() {
                // Coordinator and responsibility runners use their own independent Personal Memory /
                // Dreaming architecture and never use workspace `agent_mode` overrides.
                settings.agent_mode = None;
            }
            chat.settings = settings;
        }
        if change.archived == Some(true) && chat.kind == "top" {
            return Err(Fault::invalid("the top Subwake chat is always available"));
        }
        if let Some(through) = change.read_through {
            let last: i64 =
                sqlx::query_scalar("SELECT COALESCE(MAX(seq),0) FROM messages WHERE chat_id=?")
                    .bind(id)
                    .fetch_one(&mut *tx)
                    .await?;
            chat.read_seq = chat.read_seq.max(through.min(last));
        }
        chat.pinned = change.pinned.unwrap_or(chat.pinned);
        chat.archived = change.archived.unwrap_or(chat.archived);
        chat.updated_at = now();
        sqlx::query("UPDATE chats SET title=?,settings=?,pinned=?,archived=?,read_seq=?,updated_at=? WHERE id=?")
            .bind(&chat.title).bind(serde_json::to_string(&chat.settings)?).bind(chat.pinned)
            .bind(chat.archived).bind(chat.read_seq).bind(chat.updated_at).bind(id).execute(&mut *tx).await?;
        super::events::event(&mut tx, "chat.updated", Some(id), None, None, json!({})).await?;
        self.commit(tx).await?;
        let settings = &chat.settings;
        let ceiling = |s: &ChatSettings| s.permission_ceiling.as_ref().map(|p| (p.shell, p.write));
        if previous_settings.role_id != settings.role_id
            || previous_settings.collaboration_mode != settings.collaboration_mode
            || ceiling(&previous_settings) != ceiling(settings)
            || previous_settings.permissions.shell != settings.permissions.shell
            || previous_settings.permissions.write != settings.permissions.write {
            // Task and chat ancestors contribute to a worker's effective policy.
            self.terminal_grants.revoke(None);
        } else if previous_settings.sandbox_mode != settings.sandbox_mode
            || previous_settings.agent_mode != settings.agent_mode {
            self.terminal_grants.revoke(Some(id));
        }
        Ok(chat)
    }

    pub(crate) async fn chat_run_state(&self, id: &str) -> Result<Option<String>> {
        Ok(sqlx::query_scalar(concat!(
            "SELECT ", chat_run_state!(), " FROM chats c WHERE c.id=?"
        ))
        .bind(id)
        .fetch_one(&self.pool)
        .await?)
    }

    // Only the desktop history search opts in. Do not copy message bodies
    // into the startup snapshot, ordinary listings or model tool results.
    pub(crate) async fn add_chat_search_matches(
        &self,
        rows: &mut [ChatListRow],
        search: &str,
    ) -> Result<()> {
        use futures::TryStreamExt;
        if rows.is_empty() || search.is_empty() {
            return Ok(());
        }
        let ids: Vec<_> = rows.iter().map(|row| row.chat.id.as_str()).collect();
        let mut matches = sqlx::query_as::<_, (i64, i64, String)>(
            "SELECT page.key,m.seq,json_extract(m.item,'$.text')
             FROM json_each(?) page JOIN messages m ON m.seq=(
               SELECT hit.seq FROM messages hit WHERE hit.chat_id=page.value
               AND json_valid(hit.item)
               AND json_extract(hit.item,'$.type') IN ('user','assistant','notice')
               AND COALESCE(json_extract(hit.item,'$.text'),'') <> ''
               AND instr(lower(json_extract(hit.item,'$.text')),lower(?))>0
               ORDER BY hit.seq DESC LIMIT 1
             )",
        )
        .bind(serde_json::to_string(&ids)?)
        .bind(search)
        .fetch(&self.pool);
        while let Some((index, seq, text)) = matches.try_next().await? {
            if let Some(row) = rows.get_mut(index as usize) {
                row.search_match = search_excerpt(seq, &text, search);
            }
        }
        Ok(())
    }

    pub async fn find_chats(&self, filter: ChatFilter<'_>) -> Result<Page<ChatListRow>> {
        let ChatFilter {
            project,
            unassigned,
            chat_id,
            search,
            archived,
            limit,
            cursor,
            scope,
            managed_by,
            active_only,
            mode,
        } = filter;
        if search.len() > 512 {
            return Err(Fault::invalid("search is too long"));
        }
        let key = Cursor::decode(cursor)?;
        let limit = limit.unwrap_or(100).clamp(1, 200);
        let mode = mode.map(ChatMode::as_str);
        let rows: Vec<ChatListRow> = sqlx::query_as(concat!(
            "SELECT c.*, (4*(c.kind='top')+2*COALESCE(p.manager_chat_id=c.id,0)+c.pinned) AS priority,
             (SELECT COUNT(*) FROM messages m LEFT JOIN runs r ON r.id=m.run_id
               WHERE m.chat_id=c.id AND m.seq>c.read_seq
               AND COALESCE(r.silent, 0)=0
               AND json_valid(m.item)
               AND json_extract(m.item,'$.type') IN ('assistant','notice')
               AND COALESCE(json_extract(m.item,'$.text'),'') <> '') AS unread,
             ", chat_run_state!(), " AS run_state
             FROM chats c LEFT JOIN projects p ON p.id=c.project_id
             WHERE (? OR c.archived=0) AND (? IS NULL OR c.id=? OR c.parent_id=?)
             AND NOT EXISTS(SELECT 1 FROM preferences WHERE key='project_removed:'||c.project_id)
             AND (? IS NULL OR p.manager_chat_id=?)
             AND (NOT ? OR run_state NOT IN ('succeeded','failed','cancelled'))
             AND (? IS NOT NULL OR c.is_responsibility = 0)
             AND (? IS NULL OR c.mode=?)
             AND (? IS NULL OR ? != 'quick' OR ? IS NOT NULL OR c.kind != 'agent')
             AND (? IS NULL OR c.id=?)
             AND (NOT ? OR c.project_id IS NULL)
             AND (? IS NULL OR c.project_id=? OR p.root=? OR lower(p.title)=lower(?))
             AND (?='' OR instr(lower(c.title),lower(?))>0
                  OR instr(lower(p.title),lower(?))>0 OR instr(lower(p.root),lower(?))>0 OR EXISTS(
                 SELECT 1 FROM messages m WHERE m.chat_id=c.id
                 AND json_valid(m.item)
                 AND json_extract(m.item,'$.type') IN ('user','assistant','notice')
                 AND COALESCE(json_extract(m.item,'$.text'),'') <> ''
                 AND instr(lower(json_extract(m.item,'$.text')),lower(?))>0)
                 OR EXISTS(SELECT 1 FROM inputs i JOIN runs r ON i.run_id=r.id
                 WHERE r.chat_id=c.id AND i.rewound=0 AND i.message_seq IS NULL
                 AND instr(lower(json_extract(i.item,'$.text')),lower(?))>0))
             AND (? IS NULL OR (-priority,-c.updated_at,c.id) > (?,?,?))
             ORDER BY priority DESC,c.updated_at DESC,c.id LIMIT ?"))
            .bind(archived).bind(scope).bind(scope).bind(scope)
            .bind(managed_by).bind(managed_by).bind(active_only)
            .bind(scope.or(managed_by))
            .bind(mode).bind(mode)
            .bind(mode).bind(mode).bind(scope.or(managed_by))
            .bind(chat_id).bind(chat_id)
            .bind(unassigned).bind(project).bind(project).bind(project).bind(project)
            .bind(search).bind(search).bind(search).bind(search).bind(search).bind(search)
            .bind(cursor).bind(key.as_ref().map(|key|key.0)).bind(key.as_ref().map(|key|key.1))
            .bind(key.as_ref().map(|key|key.2.as_str())).bind(limit+1).fetch_all(&self.pool).await?;
        Page::from_rows(rows, limit, |row| {
            Cursor(-row.priority, -row.chat.updated_at, row.chat.id.clone())
        })
    }
}
