use super::Store;
use crate::error::{Fault, Result};
use crate::types::{Project, nonempty};
use sqlx::SqliteConnection;

async fn registered(db: &mut SqliteConnection) -> Result<Vec<Project>> {
    Ok(sqlx::query_as("SELECT * FROM projects ORDER BY title,id")
        .fetch_all(db)
        .await?)
}

impl Store {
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
