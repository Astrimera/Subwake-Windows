use super::{NewChat, Store, effects::assert_active, events::event, insert_chat, require_chat};
use crate::agents::DelegationTarget;
use crate::error::{Fault, Result};
use crate::files::paths::{absolute_directory, approved_directory};
use crate::types::{Chat, Project, Run, id, nonempty};
use serde_json::json;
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
    let (existing, title): (Option<String>, String) =
        sqlx::query_as("SELECT manager_chat_id,title FROM projects WHERE id=?")
            .bind(&project)
            .fetch_optional(&mut *db)
            .await?
            .ok_or_else(|| Fault::missing("project"))?;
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

async fn registered(db: &mut SqliteConnection) -> Result<Vec<Project>> {
    Ok(sqlx::query_as("SELECT * FROM projects ORDER BY title,id")
        .fetch_all(db)
        .await?)
}

impl Store {
    pub async fn create_project(&self, title: String, root: String) -> Result<Project> {
        self.save_project(root, Some(&title), None)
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
        self.save_project(root, title, Some(run)).await
    }

    async fn save_project(
        &self,
        root: String,
        title: Option<&str>,
        coordinator: Option<&Run>,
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
        let title = title.unwrap_or_else(|| {
            root.file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(path)
        });
        nonempty(title, 256, "project title")?;
        let mut tx = self.write().await?;
        let existing = if let Some(run) = coordinator {
            assert_active(&mut tx, run).await?;
            sqlx::query_as::<_, Project>("SELECT * FROM projects WHERE root=?")
                .bind(path)
                .fetch_optional(&mut *tx)
                .await?
        } else {
            None
        };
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
        event(
            &mut tx,
            "project.saved",
            coordinator.map(|run| run.chat_id.as_str()),
            coordinator.map(|run| run.id.as_str()),
            None,
            json!({"project_id":project.id}),
        )
        .await?;
        self.commit(tx).await?;
        Ok((project, existing.is_none()))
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
