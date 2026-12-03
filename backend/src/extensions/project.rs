use crate::error::{Fault, Result};
use crate::extensions::{Skill, stable_id};
use crate::files::{paths, workspace};
use crate::store::Store;
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Serialize)]
pub struct Instruction {
    pub path: String,
    pub text: String,
}

#[derive(Serialize)]
pub struct ProjectContext {
    pub instructions: Vec<Instruction>,
    pub skills: Vec<Skill>,
    pub skipped: Vec<String>,
}

pub fn inspect(root: &Path, directory: Option<&str>) -> Result<ProjectContext> {
    let instructions = instructions(root, directory)?;
    let (skills, skipped) = skills(root)?;
    Ok(ProjectContext {
        instructions,
        skills,
        skipped,
    })
}

pub fn skills(root: &Path) -> Result<(Vec<Skill>, Vec<String>)> {
    let mut skills = Vec::new();
    let mut skipped = Vec::new();
    if root.join(".agents/skills").exists() {
        let skill_root = paths::existing(root, ".agents/skills")?;
        let listing = workspace::list(&skill_root, None)?;
        let entries = listing["entries"]
            .as_array()
            .ok_or_else(|| Fault::internal("invalid workspace listing"))?;
        for entry in entries {
            if entry["kind"] != "directory" {
                continue;
            }
            let Some(name) = entry["path"].as_str() else {
                continue;
            };
            let path = paths::existing(&skill_root, name)?;
            if !path.join("SKILL.md").is_file() {
                continue;
            }
            if skills.len() >= 32 {
                skipped.push("project skill limit reached".into());
                break;
            }
            match Skill::read(&path) {
                Ok(mut skill) => {
                    skill.id = stable_id(root, "project-skill", &skill.root.to_string_lossy());
                    skills.push(skill);
                }
                Err(_) => skipped.push(name.into()),
            }
        }
    }
    Ok((skills, skipped))
}

pub fn instructions(root: &Path, directory: Option<&str>) -> Result<Vec<Instruction>> {
    let directory = directory
        .filter(|value| !value.is_empty())
        .map(paths::relative)
        .transpose()?;
    let mut dirs = vec![PathBuf::new()];
    if let Some(ref path) = directory {
        let target = paths::existing(root, path)?;
        if !target.is_dir() {
            return Err(Fault::invalid(
                "project instruction target must be a directory",
            ));
        }
        let relative = target.strip_prefix(root).map_err(Fault::internal)?;
        let mut current = PathBuf::new();
        for part in relative.components() {
            current.push(part);
            dirs.push(current.clone());
        }
    }
    let mut sections = vec![];
    let mut budget = 40 * 1024;
    // Also check optional user-global instructions (~/.subwake/AGENTS.md) on root load.
    if directory.is_none()
        && let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))
    {
        let global_path = PathBuf::from(home).join(".subwake").join("AGENTS.md");
        if global_path.is_file()
            && let Ok(bytes) = std::fs::read(&global_path)
            && bytes.len() <= 32 * 1024
            && let Ok(text) = std::str::from_utf8(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
            && !text.trim().is_empty()
        {
            let limit = text.floor_char_boundary(budget.min(text.len()));
            sections.push(Instruction {
                path: "~/.subwake/AGENTS.md".into(),
                text: text[..limit].to_owned(),
            });
            budget = budget.saturating_sub(limit);
        }
    }
    for dir in dirs {
        for filename in ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"] {
            let relative = dir.join(filename).to_string_lossy().replace('\\', "/");
            if !root.join(&relative).exists() {
                continue;
            }
            let path = paths::existing(root, &relative)?;
            let bytes = workspace::read_scoped(root, &path, 96 * 1024)?;
            let text =
                std::str::from_utf8(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
                    .map_err(|_| Fault::invalid("project instructions must be UTF-8"))?;
            let limit = text.floor_char_boundary(budget.min(text.len()));
            let mut excerpt = text[..limit].to_owned();
            if limit < text.len() {
                excerpt.push_str("\n[Project instruction limit reached.]")
            }
            sections.push(Instruction {
                path: relative,
                text: excerpt,
            });
            budget -= limit;
            break;
        }
        if budget == 0 {
            break;
        }
    }
    Ok(sections)
}

/// Read instructions strictly inside a nested subdirectory (excluding the root,
/// which is already loaded in the frozen baseline) for cache-safe auto-injection.
pub fn nested_instructions(root: &Path, directory: &str) -> Result<Vec<Instruction>> {
    let all = instructions(root, Some(directory))?;
    Ok(all
        .into_iter()
        .filter(|entry| entry.path.contains('/') && !entry.path.starts_with("~/"))
        .collect())
}

impl Store {
    pub async fn project_context(
        &self,
        id: &str,
        directory: Option<String>,
    ) -> Result<ProjectContext> {
        let root = self.project_root(id).await?;
        tokio::task::spawn_blocking(move || inspect(&root, directory.as_deref()))
            .await
            .map_err(Fault::internal)?
    }

    pub async fn project_instructions(&self, id: &str) -> Result<Vec<Instruction>> {
        let root = self.project_root(id).await?;
        tokio::task::spawn_blocking(move || instructions(&root, None))
            .await
            .map_err(Fault::internal)?
    }

}
