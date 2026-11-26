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
        let project = chat
            .project_id
            .as_deref()
            .ok_or_else(|| Fault::invalid("select a project for workspace tools"))?;
        let root: String = sqlx::query_scalar("SELECT root FROM projects WHERE id=?")
            .bind(project)
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(|| Fault::missing("project"))?;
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
