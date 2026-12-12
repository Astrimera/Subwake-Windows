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
    #[serde(skip)]
    priority: i64,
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
        let exists: i64 = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM projects WHERE id=?)")
            .bind(project)
            .fetch_one(&mut *db)
            .await?;
        if exists == 0 {
            return Err(Fault::missing("project"));
        }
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
        let mut tx = self.write().await?;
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
            super::requests::validate_chat_settings(&mut tx, &settings).await?;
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

    pub async fn find_chats(&self, filter: ChatFilter<'_>) -> Result<Page<ChatListRow>> {
        let ChatFilter {
            project,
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
               AND json_extract(m.item,'$.type') IN ('assistant','notice')
               AND COALESCE(json_extract(m.item,'$.text'),'') <> '') AS unread,
             ", chat_run_state!(), " AS run_state
             FROM chats c LEFT JOIN projects p ON p.id=c.project_id
             WHERE (? OR c.archived=0) AND (? IS NULL OR c.id=? OR c.parent_id=?)
             AND (? IS NULL OR p.manager_chat_id=?)
             AND (NOT ? OR run_state NOT IN ('succeeded','failed','cancelled'))
             AND (? IS NOT NULL OR c.is_responsibility = 0)
             AND (? IS NULL OR c.mode=?)
             AND (? IS NULL OR ? != 'quick' OR ? IS NOT NULL OR c.kind != 'agent')
             AND (? IS NULL OR c.project_id=? OR p.root=? OR lower(p.title)=lower(?))
             AND (?='' OR instr(lower(c.title),lower(?))>0
                  OR instr(lower(p.title),lower(?))>0 OR instr(lower(p.root),lower(?))>0 OR EXISTS(
                 SELECT 1 FROM messages m WHERE m.chat_id=c.id
                 AND json_extract(m.item,'$.type') IN ('user','assistant','notice')
                 AND instr(lower(json_extract(m.item,'$.text')),lower(?))>0)
                 OR EXISTS(SELECT 1 FROM inputs i JOIN runs r ON i.run_id=r.id
                 WHERE r.chat_id=c.id AND instr(lower(json_extract(i.item,'$.text')),lower(?))>0))
             AND (? IS NULL OR (-priority,-c.updated_at,c.id) > (?,?,?))
             ORDER BY priority DESC,c.updated_at DESC,c.id LIMIT ?"))
            .bind(archived).bind(scope).bind(scope).bind(scope)
            .bind(managed_by).bind(managed_by).bind(active_only)
            .bind(scope.or(managed_by))
            .bind(mode).bind(mode)
            .bind(mode).bind(mode).bind(scope.or(managed_by))
            .bind(project).bind(project).bind(project).bind(project)
            .bind(search).bind(search).bind(search).bind(search).bind(search).bind(search)
            .bind(cursor).bind(key.as_ref().map(|key|key.0)).bind(key.as_ref().map(|key|key.1))
            .bind(key.as_ref().map(|key|key.2.as_str())).bind(limit+1).fetch_all(&self.pool).await?;
        Page::from_rows(rows, limit, |row| {
            Cursor(-row.priority, -row.chat.updated_at, row.chat.id.clone())
        })
    }
}
