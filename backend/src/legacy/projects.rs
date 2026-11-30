use super::Entry;
use crate::error::{Fault, Result};
use crate::store::emit;
use crate::types::{id, nonempty};
use serde_json::{Value, json};
use sqlx::SqliteConnection;
use std::path::Path;

pub(super) async fn apply(
    db: &mut SqliteConnection,
    data: &Path,
    item: &Value,
    preview: bool,
) -> Result<Entry> {
    let cwd = item["cwd"]
        .as_str()
        .ok_or_else(|| Fault::invalid("legacy project cwd is missing"))?;
    if !Path::new(cwd).is_absolute() {
        return Err(Fault::invalid("legacy project cwd must be absolute"));
    }
    let root = dunce::canonicalize(cwd)
        .map_err(|_| Fault::invalid("old project directory is unavailable"))?;
    if !root.is_dir() || root.starts_with(data) || data.starts_with(&root) {
        return Err(Fault::invalid(
            "project and Subwake storage must be separate directories",
        ));
    }
    let name = item["label"]
        .as_str()
        .filter(|label| !label.trim().is_empty())
        .or_else(|| root.file_name().and_then(|name| name.to_str()))
        .unwrap_or("Imported project");
    nonempty(name, 256, "project label")?;
    let root = root
        .to_str()
        .ok_or_else(|| Fault::invalid("project path must be Unicode"))?;
    let existing: Option<String> = sqlx::query_scalar("SELECT id FROM projects WHERE root=?")
        .bind(root)
        .fetch_optional(&mut *db)
        .await?;
    if existing.is_some() {
        return Ok(Entry::new(name, "already_registered", existing, root));
    }
    if preview {
        return Ok(Entry::new(name, "ready", None, root));
    }
    let key = id();
    sqlx::query("INSERT INTO projects(id,title,root) VALUES(?,?,?)")
        .bind(&key)
        .bind(name)
        .bind(root)
        .execute(&mut *db)
        .await?;
    emit(db, "project.saved", json!({"project_id":key})).await?;
    Ok(Entry::new(name, "imported", Some(key), root))
}
