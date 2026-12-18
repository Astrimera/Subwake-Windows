use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::Chat;
use std::path::{Path, PathBuf};

pub(crate) fn absolute_directory(raw: &str) -> Result<PathBuf> {
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(Fault::invalid("use an absolute directory path"));
    }
    let path =
        dunce::canonicalize(path).map_err(|_| Fault::invalid("directory cannot be opened"))?;
    if !path.is_dir() {
        return Err(Fault::invalid("path must be an existing directory"));
    }
    if path.to_str().is_none() {
        return Err(Fault::invalid("directory path must be Unicode"));
    }
    Ok(path)
}

/// Keep a model-supplied path bound to the directory name shown in the approval card.
pub(crate) fn approved_directory(raw: &str) -> Result<PathBuf> {
    let canonical = absolute_directory(raw)?;
    if canonical != Path::new(raw) {
        return Err(Fault::invalid("select the canonical directory path for approval"));
    }
    Ok(canonical)
}

pub fn relative(input: &str) -> Result<String> {
    let normalized = input.replace('\\', "/");
    let bad = normalized.is_empty()
        || normalized.len() > 4096
        || normalized.split('/').any(|segment| {
            if segment.is_empty()
                || segment == "."
                || segment == ".."
                || segment.ends_with([' ', '.'])
                || segment.chars().any(|ch| {
                    ch.is_control() || matches!(ch, ':' | '*' | '?' | '"' | '<' | '>' | '|')
                })
            {
                return true;
            }
            let stem = segment
                .split('.')
                .next()
                .unwrap_or_default()
                .to_ascii_uppercase();
            matches!(
                stem.as_str(),
                "CON" | "CONIN$" | "CONOUT$" | "PRN" | "AUX" | "NUL"
            ) || ["COM", "LPT"].iter().any(|prefix| {
                stem.strip_prefix(prefix).is_some_and(|suffix| {
                    matches!(
                        suffix,
                        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                    )
                })
            })
        });
    if bad {
        return Err(Fault::invalid("use a regular, relative workspace path"));
    }
    Ok(normalized)
}

pub fn existing(root: &Path, name: &str) -> Result<PathBuf> {
    let path = dunce::canonicalize(root.join(relative(name)?))
        .map_err(|_| Fault::missing("workspace path"))?;
    if !path.starts_with(root) {
        return Err(Fault::invalid("workspace path leaves the project root"));
    }
    Ok(path)
}

impl Store {
    pub async fn workspace(&self, chat: &Chat) -> Result<PathBuf> {
        Ok(self.workspace_with_lease(chat).await?.0)
    }

    pub(crate) async fn workspace_with_lease(&self, chat: &Chat) -> Result<(PathBuf, Option<tokio::sync::OwnedMutexGuard<()>>)> {
        let project = chat
            .project_id
            .as_deref()
            .ok_or_else(|| Fault::invalid("select a project for workspace tools"))?;
        let root = self.project_root(project).await?;
        if chat.kind == "agent"
            && let Some((worktree, lease)) = self.locked_chat_worktree(&chat.id, &root).await?
        {
            return Ok((worktree, Some(lease)));
        }
        Ok((root, None))
    }

    pub(crate) async fn project_root(&self, project: &str) -> Result<PathBuf> {
        let (root, trusted): (String, bool) = sqlx::query_as(
            "SELECT root,workspace_trusted FROM projects p WHERE id=? AND NOT EXISTS
             (SELECT 1 FROM preferences WHERE key='project_removed:'||p.id)")
            .bind(project)
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(|| Fault::missing("project"))?;
        if !trusted && !self.global_permissions().await?.full_access {
            return Err(Fault::conflict("approve this project directory again to enable workspace access"));
        }
        let path = dunce::canonicalize(&root)
            .map_err(|_| Fault::invalid("project directory is unavailable"))?;
        if path != Path::new(&root)
            || !path.is_dir()
            || path.starts_with(&self.root)
            || self.root.starts_with(&path)
        {
            return Err(Fault::conflict(
                "project directory changed; register its current location",
            ));
        }
        Ok(path)
    }
}
