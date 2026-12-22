use super::{NewChat, Store, effects::assert_active, events::event, insert_chat, require_chat};
use crate::agents::DelegationTarget;
use crate::error::{Fault, Result};
use crate::files::paths::{absolute_directory, approved_directory};
use crate::types::{Chat, Input, Project, Run, id, nonempty};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::SqliteConnection;

pub(super) async fn project_manager(
    db: &mut SqliteConnection,
    mut new: NewChat,
    coordinator: Option<&Chat>,
) -> Result<Chat> {
    let project = new
        .project_id
        .clone()
        .ok_or_else(|| Fault::invalid("choose a project"))?;
    let record = require_registered(db, &project).await?;
    let (existing, title) = (record.manager_chat_id, record.title);
    if let Some(id) = existing {
        let mut chat = require_chat(db, &id).await?;
        if chat.archived {
            sqlx::query("UPDATE chats SET archived=0 WHERE id=?")
                .bind(&id)
                .execute(&mut *db)
                .await?;
            event(db, "chat.updated", Some(&id), None, None, json!({})).await?;
            chat.archived = false;
        }
        return Ok(chat);
    }
    new.title.get_or_insert(title);
    let chat = insert_chat(
        db,
        new,
        coordinator.map(|parent| (parent, DelegationTarget::Manager)),
    )
    .await?;
    sqlx::query("UPDATE projects SET manager_chat_id=? WHERE id=?")
        .bind(&chat.id)
        .bind(&project)
        .execute(&mut *db)
        .await?;
    event(
        db,
        "project.saved",
        None,
        None,
        None,
        json!({"project_id":project}),
    )
    .await?;
    Ok(chat)
}

// Keep the project as the owner of its chats and history. Only explicit
// registration of the same root can bring it back into the live catalog.
pub(super) async fn require_registered(db: &mut SqliteConnection, id: &str) -> Result<Project> {
    find_registered(db, id).await?.ok_or_else(|| Fault::missing("registered project"))
}

async fn find_registered(db: &mut SqliteConnection, id: &str) -> Result<Option<Project>> {
    Ok(sqlx::query_as("SELECT p.* FROM projects p WHERE p.id=? AND NOT EXISTS
        (SELECT 1 FROM preferences WHERE key='project_removed:'||p.id)")
        .bind(id)
        .fetch_optional(db)
        .await?)
}

async fn registered(db: &mut SqliteConnection) -> Result<Vec<Project>> {
    Ok(sqlx::query_as("SELECT p.* FROM projects p WHERE NOT EXISTS
        (SELECT 1 FROM preferences WHERE key='project_removed:'||p.id) ORDER BY title,id")
        .fetch_all(db)
        .await?)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ProjectChatMessage {
    chat_id: String,
    text: String,
    #[serde(default)]
    delivery: MessageDelivery,
}

#[derive(Default, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum MessageDelivery {
    #[default]
    Now,
    NextTurn,
}

pub(super) async fn managed_chat(
    db: &mut SqliteConnection,
    manager: &str,
    target: &str,
) -> Result<Chat> {
    sqlx::query_as(
        "SELECT c.* FROM chats c JOIN projects p ON p.id=c.project_id
                    WHERE p.manager_chat_id=? AND c.id=?",
    )
    .bind(manager)
    .bind(target)
    .fetch_optional(db)
    .await?
    .ok_or_else(|| Fault::missing("accessible project chat"))
}

async fn ensure_idle(db: &mut SqliteConnection, key: &str) -> Result<()> {
    let busy: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM runs r JOIN chats c ON c.id=r.chat_id
            WHERE c.project_id=?1 AND r.state NOT IN ('succeeded','failed','cancelled'))
         OR EXISTS(SELECT 1 FROM responsibility_probe_slots s JOIN responsibilities w ON w.id=s.responsibility_id
            WHERE w.project_id=?1 AND s.state='running' AND s.checked_at>?2)
         OR EXISTS(SELECT 1 FROM task_worktrees wt JOIN tasks t ON wt.task_id=t.id
            JOIN chats c ON c.id=t.target_chat_id WHERE c.project_id=?1
            AND wt.state='active' AND t.state IN ('open','review'))",
    )
    .bind(key)
    .bind(crate::types::now().saturating_sub(60_000))
    .fetch_one(db)
    .await?;
    if busy {
        return Err(Fault::conflict("finish active project work before changing its folder"));
    }
    Ok(())
}

impl Store {
    pub(crate) async fn is_project_manager(&self, chat_id: &str) -> Result<bool> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM chats c JOIN projects p ON p.id=c.project_id
                                             WHERE c.id=? AND p.manager_chat_id=c.id)",
        )
        .bind(chat_id)
        .fetch_one(&self.pool)
        .await?)
    }

    pub(crate) async fn managed_chat(&self, manager: &str, target: &str) -> Result<Chat> {
        managed_chat(&mut *self.pool.acquire().await?, manager, target).await
    }

    pub(crate) async fn message_project_chat(
        &self,
        actor: &Run,
        call_id: &str,
        message: ProjectChatMessage,
    ) -> Result<Value> {
        let mut tx = self.write().await?;
        assert_active(&mut tx, actor).await?;
        let target = managed_chat(&mut tx, &actor.chat_id, &message.chat_id).await?;
        if target.id == actor.chat_id {
            return Err(Fault::invalid(
                "choose another conversation in this project",
            ));
        }
        let key = format!("project-message:{call_id}");
        let input = Input {
            text: message.text,
            files: Vec::new(),
            injected_prefix: None,
        };
        input.validate()?;
        // A retry can arrive after the steered turn has already finished.
        let prior: Option<(String, bool, String, Option<String>)> = sqlx::query_as(
            "SELECT r.id, r.request_key<>i.request_key, json_extract(i.item,'$.text'), i.deleted_item_hash
             FROM inputs i JOIN runs r ON r.id=i.run_id
             WHERE r.chat_id=? AND i.request_key=?",
        )
        .bind(&target.id)
        .bind(&key)
        .fetch_optional(&mut *tx)
        .await?;
        let (run_id, steered) = if let Some((id, steered, text, deleted)) = prior {
            let mismatch = if let Some(hash) = deleted {
                crate::types::digest(&serde_json::to_vec(&crate::types::Item::from(input.clone()))?) != hash
            } else {
                text != input.text
            };
            if mismatch {
                return Err(Fault::conflict(
                    "this dispatch already represents different input",
                ));
            }
            (id, steered)
        } else {
            if target.archived {
                return Err(Fault::conflict("unarchive the chat before sending"));
            }
            let active: Option<Run> = if message.delivery == MessageDelivery::Now {
                sqlx::query_as(
                    "SELECT * FROM runs WHERE chat_id=? AND cancel_requested=0
                                AND state NOT IN ('succeeded','failed','cancelled')
                                ORDER BY awaiting_reports, (started_at IS NULL), seq LIMIT 1",
                )
                .bind(&target.id)
                .fetch_optional(&mut *tx)
                .await?
            } else {
                None
            };
            if let Some(run) = active {
                super::steer(&mut tx, &run, &key, input, false).await?;
                (run.id, true)
            } else {
                let run = super::insert_submission(
                    &mut tx,
                    &target,
                    None,
                    false,
                    super::Submission {
                        request_id: key,
                        input,
                        model_id: None,
                        effort: None,
                        max_steps: None,
                        step_budget: None,
                    },
                )
                .await?;
                (run.id, false)
            }
        };
        let run = super::runs::require_run(&mut tx, &run_id).await?;
        self.commit(tx).await?;
        Ok(
            json!({"ok":true,"chat_id":target.id,"run_id":run.id,"run_state":run.state,
                  "delivery":if steered { "steered" } else { "queued" }}),
        )
    }

    pub async fn create_project(&self, title: String, root: String) -> Result<Project> {
        self.save_project(root, Some(&title), None, None)
            .await
            .map(|(project, _)| project)
    }

    pub(crate) async fn open_project_folder(
        &self,
        root: String,
        restore_id: Option<&str>,
    ) -> Result<Project> {
        self.save_project(root, None, None, restore_id)
            .await
            .map(|(project, _)| project)
    }

    pub(crate) async fn register_project(
        &self,
        run: &Run,
        call: &super::PendingCall,
        root: String,
        title: Option<&str>,
    ) -> Result<(Project, bool)> {
        if !call.approved && !self.global_permissions().await?.full_access {
            return Err(Fault::conflict("project registration requires user approval"));
        }
        self.save_project(root, title, Some(run), None).await
    }

    async fn save_project(
        &self,
        root: String,
        title: Option<&str>,
        coordinator: Option<&Run>,
        restore_id: Option<&str>,
    ) -> Result<(Project, bool)> {
        let model_selected = coordinator.is_some();
        let root = tokio::task::spawn_blocking(move || if model_selected {
            approved_directory(&root)
        } else {
            absolute_directory(&root)
        })
            .await
            .map_err(Fault::internal)??;
        if root.starts_with(&self.root) || self.root.starts_with(&root) {
            return Err(Fault::invalid(
                "project and Subwake storage must be separate directories",
            ));
        }
        let path = root
            .to_str()
            .ok_or_else(|| Fault::invalid("project path must be Unicode"))?;
        // A folder selection supplies no new name. Reuse an existing title,
        // including on restore. Explicit titles still support renaming via API.
        let preserve_title = title.is_none() || model_selected;
        let title = title.unwrap_or_else(|| {
            root.file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(path)
        });
        nonempty(title, 256, "project title")?;
        let mut tx = self.write().await?;
        if let Some(run) = coordinator {
            assert_active(&mut tx, run).await?;
        }
        let existing = if preserve_title {
            sqlx::query_as::<_, Project>("SELECT * FROM projects WHERE root=?")
                .bind(path)
                .fetch_optional(&mut *tx)
                .await?
        } else {
            None
        };
        // A stale Undo must not register a new folder or trust a different project.
        if let Some(expected) = restore_id {
            let removed: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM preferences WHERE key=?)")
                .bind(format!("project_removed:{expected}"))
                .fetch_one(&mut *tx)
                .await?;
            if !removed || existing.as_ref().is_none_or(|p| p.id != expected) {
                return Err(Fault::conflict("project folder changed since removal"));
            }
        }
        if let Some(project) = existing.as_ref().filter(|p| p.workspace_trusted) {
            return Ok((project.clone(), false));
        }
        let title = existing.as_ref().map_or(title, |project| project.title.as_str());
        let project: Project = sqlx::query_as(
            "INSERT INTO projects(id,title,root) VALUES(?,?,?)
             ON CONFLICT(root) DO UPDATE SET title=excluded.title,workspace_trusted=1 RETURNING *",
        )
        .bind(id())
        .bind(title)
        .bind(path)
        .fetch_one(&mut *tx)
        .await?;
        let restored = sqlx::query("DELETE FROM preferences WHERE key=?")
            .bind(format!("project_removed:{}", project.id))
            .execute(&mut *tx)
            .await?
            .rows_affected() != 0;
        event(
            &mut tx,
            "project.saved",
            coordinator.map(|run| run.chat_id.as_str()),
            coordinator.map(|run| run.id.as_str()),
            None,
            json!({"project_id":project.id,"restored":restored}),
        )
        .await?;
        self.commit(tx).await?;
        Ok((project, existing.is_none()))
    }

    pub(crate) async fn remove_project(&self, key: &str, previous_root: Option<&str>) -> Result<()> {
        let mut tx = self.write().await?;
        // A client may retry a successful removal after losing its response.
        let Some(project) = find_registered(&mut tx, key).await? else {
            return Ok(());
        };
        // The folder may already be gone. Compare the stored path without
        // touching the filesystem or requiring the old directory to exist.
        if previous_root.is_some_and(|root| root != project.root) {
            return Err(Fault::conflict("project folder changed since selection"));
        }
        ensure_idle(&mut tx, key).await?;
        super::project_goals::stop_project(&mut tx, key).await?;
        let scheduled: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM responsibilities WHERE project_id=? AND paused=0)",
        )
        .bind(key)
        .fetch_one(&mut *tx)
        .await?;
        if scheduled {
            return Err(Fault::conflict("pause project responsibilities before removing it"));
        }
        sqlx::query("INSERT INTO preferences(key,value) VALUES(?, '1')")
            .bind(format!("project_removed:{key}"))
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE projects SET workspace_trusted=0 WHERE id=?")
            .bind(key)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM project_mcp_consents WHERE project_id=?")
            .bind(key)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM preferences WHERE key=?")
            .bind(format!("project_hooks:{key}:{}", project.root))
            .execute(&mut *tx)
            .await?;
        event(&mut tx, "project.removed", None, None, None, json!({"project_id":key})).await?;
        self.commit(tx).await
    }

    /// A folder picker and explicit confirmation authorize the replacement root.
    /// Keep the project, chats and history. Folder-specific grants don't transfer.
    pub(crate) async fn relocate_project(
        &self,
        key: &str,
        previous_root: &str,
        root: String,
    ) -> Result<Project> {
        let root = tokio::task::spawn_blocking(move || absolute_directory(&root))
            .await
            .map_err(Fault::internal)??;
        if root.starts_with(&self.root) || self.root.starts_with(&root) {
            return Err(Fault::invalid("project and Subwake storage must be separate directories"));
        }
        let path = root.to_str().ok_or_else(|| Fault::invalid("project path must be Unicode"))?;
        let mut tx = self.write().await?;
        let old = require_registered(&mut tx, key).await?;
        if path == old.root {
            return Ok(old);
        }
        if old.root != previous_root {
            return Err(Fault::conflict("project folder changed since selection"));
        }
        let taken: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM projects WHERE root=?)")
            .bind(path)
            .fetch_one(&mut *tx)
            .await?;
        if taken {
            return Err(Fault::conflict("folder belongs to another project"));
        }
        ensure_idle(&mut tx, key).await?;
        super::project_goals::stop_project(&mut tx, key).await?;
        sqlx::query("DELETE FROM project_mcp_consents WHERE project_id=?")
            .bind(key)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM preferences WHERE key IN (?,?)")
            .bind(format!("project_hooks:{key}:{}", old.root))
            .bind(format!("project_hooks:{key}:{path}"))
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM responsibility_probe_slots WHERE responsibility_id IN
                       (SELECT id FROM responsibilities WHERE project_id=?)")
            .bind(key)
            .execute(&mut *tx)
            .await?;
        // Invalidate any outstanding scheduler observations for the old folder.
        sqlx::query("UPDATE responsibilities SET revision=revision+1,updated_at=? WHERE project_id=?")
            .bind(crate::types::now())
            .bind(key)
            .execute(&mut *tx)
            .await?;
        let project: Project = sqlx::query_as(
            "UPDATE projects SET root=?,workspace_trusted=1 WHERE id=? RETURNING *",
        )
        .bind(path)
        .bind(key)
        .fetch_one(&mut *tx)
        .await?;
        event(&mut tx, "project.saved", None, None, None, json!({"project_id":key,"relocated":true})).await?;
        super::emit(&mut tx, "responsibility.changed", json!({"project_id":key})).await?;
        self.commit(tx).await?;
        Ok(project)
    }

    pub async fn projects(&self) -> Result<Vec<Project>> {
        registered(&mut *self.pool.acquire().await?).await
    }

    pub async fn search_projects(&self, query: &str, scope: Option<&str>) -> Result<Vec<Project>> {
        if query.len() > 1024 {
            return Err(Fault::invalid("project search is too long"));
        }
        let projects = self
            .projects()
            .await?
            .into_iter()
            .filter(|project| scope.is_none_or(|id| project.id == id));
        Ok(matches(projects, query)
            .into_iter()
            .take(32)
            .map(|(_, project)| project)
            .collect())
    }
}

pub(super) async fn resolve_project_id(
    db: &mut SqliteConnection,
    reference: &str,
) -> Result<String> {
    nonempty(reference, 1024, "project reference")?;
    let mut exact = matches(registered(db).await?, reference)
        .into_iter()
        .filter(|(rank, _)| *rank < 3);
    let Some((rank, project)) = exact.next() else {
        return Err(Fault::missing("registered project"));
    };
    if exact
        .next()
        .is_some_and(|(other_rank, _)| other_rank == rank)
    {
        return Err(Fault::conflict(
            "multiple registered projects match; use a project ID or full path",
        ));
    }
    Ok(project.id)
}

fn matches(projects: impl IntoIterator<Item = Project>, text: &str) -> Vec<(u8, Project)> {
    let query = normalize(text);
    let mut selected: Vec<_> = projects
        .into_iter()
        .filter_map(|project| rank(&project, &query).map(|rank| (rank, project)))
        .collect();
    selected.sort_by_key(|(rank, _)| *rank);
    selected
}

fn rank(project: &Project, query: &str) -> Option<u8> {
    if project.id.eq_ignore_ascii_case(query) {
        return Some(0);
    }
    let root = normalize(&project.root);
    if root == query {
        return Some(1);
    }
    let title = normalize(&project.title);
    let folder = root.rsplit('/').next().unwrap_or(&root);
    if title == query || folder == query {
        Some(2)
    } else if title.contains(query) || root.contains(query) {
        Some(3)
    } else {
        None
    }
}

fn normalize(value: &str) -> String {
    value
        .trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}
