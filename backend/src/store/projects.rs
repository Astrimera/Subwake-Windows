use super::{Store, effects::assert_active, events::event};
use crate::error::{Fault, Result};
use crate::files::paths::absolute_directory;
use crate::types::{Project, Run, id, nonempty};
use serde_json::json;
use sqlx::SqliteConnection;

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
        root: String,
        title: Option<&str>,
    ) -> Result<(Project, bool)> {
        self.save_project(root, title, Some(run)).await
    }

    async fn save_project(
        &self,
        root: String,
        title: Option<&str>,
        coordinator: Option<&Run>,
    ) -> Result<(Project, bool)> {
        let root = tokio::task::spawn_blocking(move || absolute_directory(&root))
            .await
            .map_err(Fault::internal)??;
        if root.starts_with(&self.root) || self.root.starts_with(&root) {
            return Err(Fault::invalid(
                "project and CodeY storage must be separate directories",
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
        if let Some(run) = coordinator {
            assert_active(&mut tx, run).await?;
            if let Some(project) = sqlx::query_as("SELECT * FROM projects WHERE root=?")
                .bind(path)
                .fetch_optional(&mut *tx)
                .await?
            {
                return Ok((project, false));
            }
        }
        let project: Project = sqlx::query_as(
            "INSERT INTO projects(id,title,root) VALUES(?,?,?)
             ON CONFLICT(root) DO UPDATE SET title=excluded.title RETURNING *",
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
        Ok((project, true))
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
