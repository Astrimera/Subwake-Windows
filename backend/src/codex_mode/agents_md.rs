//! 100% Codex-compatible AGENTS.md discovery & formatting.
//!
//! Mirrors `codex-rs/core/src/agents_md.rs`, `codex-home/src/instructions/mod.rs`,
//! and `core/src/context/user_instructions.rs`:
//! 1. Global user instructions: `~/.subwake/AGENTS.override.md` -> `~/.subwake/AGENTS.md` (and `<data_dir>/AGENTS*.md`)
//!    (first non-empty regular file wins).
//! 2. Project docs: walk `project_root -> cwd` inclusive (skip if untrusted or
//!    `project_doc_max_bytes == 0`), picking at most ONE regular file per directory
//!    in priority order: `AGENTS.override.md`, `AGENTS.md`, then
//!    `config.project_doc_fallback_filenames`.
//! 3. Byte cap `project_doc_max_bytes` (default 32 KiB) across project entries.
//! 4. Join user instructions and project docs with `\n\n--- project-doc ---\n\n`,
//!    wrapped in `# AGENTS.md instructions for <cwd>\n\n<INSTRUCTIONS>\n...\n</INSTRUCTIONS>`.

use super::config::{CodexConfig, ancestor_chain_root_to_cwd};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

pub const LOCAL_AGENTS_MD_FILENAME: &str = "AGENTS.override.md";
pub const DEFAULT_AGENTS_MD_FILENAME: &str = "AGENTS.md";
pub const AGENTS_MD_SEPARATOR: &str = "\n\n--- project-doc ---\n\n";

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct DiscoveredAgentsMd {
    pub sources: Vec<PathBuf>,
    pub directory: Option<PathBuf>,
    pub combined_text: String,
    pub warnings: Vec<String>,
}

impl DiscoveredAgentsMd {
    /// Render as Codex `UserInstructions` (`role = "user"`).
    #[cfg(test)]
    pub fn render_fragment(&self) -> Option<String> {
        if self.combined_text.trim().is_empty() {
            return None;
        }
        Some(format_user_instructions(
            self.directory.as_deref(),
            &self.combined_text,
        ))
    }
}

pub fn format_user_instructions(directory: Option<&Path>, text: &str) -> String {
    match directory {
        Some(dir) => format!(
            "# AGENTS.md instructions for {}\n\n<INSTRUCTIONS>\n{}\n</INSTRUCTIONS>",
            dir.display(),
            text
        ),
        None => format!("# AGENTS.md instructions\n\n<INSTRUCTIONS>\n{text}\n</INSTRUCTIONS>"),
    }
}

pub fn format_replacement_diff(directory: Option<&Path>, text: &str) -> String {
    format_user_instructions(
        directory,
        &format!(
            "These AGENTS.md instructions replace all previously provided AGENTS.md instructions.\n\n{text}"
        ),
    )
}

pub fn format_removal_diff() -> String {
    format_user_instructions(
        None,
        "The previously provided AGENTS.md instructions no longer apply.",
    )
}

pub fn discover_agents_md(cwd: Option<&Path>, cfg: &CodexConfig) -> DiscoveredAgentsMd {
    let mut out = DiscoveredAgentsMd::default();

    // 1. Subwake global user instructions: ~/.subwake/AGENTS(.override).md -> <data_dir>/AGENTS(.override).md
    // Strictly decoupled from external `~/.codex`.
    let mut user_instructions: Option<String> = None;
    let mut global_dirs = vec![cfg.subwake_home.clone()];
    if let Some(data_dir) = &cfg.data_dir {
        global_dirs.push(data_dir.clone());
    }
    'global: for dir in global_dirs {
        for filename in [LOCAL_AGENTS_MD_FILENAME, DEFAULT_AGENTS_MD_FILENAME] {
            let candidate = dir.join(filename);
            if let Some(content) = read_nonempty_regular_file(&candidate) {
                out.sources.push(candidate);
                user_instructions = Some(content.trim().to_owned());
                break 'global;
            }
        }
    }

    // 2. Project instructions: root -> cwd inclusive (only when trusted & max_bytes > 0)
    let mut project_entries: Vec<String> = Vec::new();
    if cfg.project_trusted && cfg.project_doc_max_bytes > 0
        && let Some(cwd_path) = cwd
    {
        let root = cfg
            .project_root
            .clone()
            .unwrap_or_else(|| cwd_path.to_path_buf());
        let candidates = candidate_filenames(&cfg.project_doc_fallback_filenames);
        let mut remaining = cfg.project_doc_max_bytes.min(1024 * 1024);

        for dir in ancestor_chain_root_to_cwd(cwd_path, &root) {
            if remaining == 0 {
                break;
            }
            for filename in &candidates {
                let path = dir.join(filename);
                let Some((bytes, full_len)) = read_instruction(&root, &path, remaining) else { continue; };
                let text = String::from_utf8_lossy(&bytes).into_owned();
                if text.trim().is_empty() {
                    // Whitespace-only files do not consume budget; still counts as directory's file.
                    break;
                }
                if full_len > remaining as u64 {
                    out.warnings.push(format!(
                        "Loaded only {remaining} of {full_len} bytes from {}",
                        path.display()
                    ));
                    remaining = 0;
                } else {
                    remaining = remaining.saturating_sub(bytes.len());
                }
                out.sources.push(path);
                project_entries.push(text);
                break; // At most one file per directory
            }
        }
        if !project_entries.is_empty() {
            out.directory = Some(cwd_path.to_path_buf());
        }
    }

    // 3. Exact Codex concatenation (`legacy_text`)
    let mut combined = String::new();
    if let Some(user) = user_instructions {
        combined.push_str(&user);
    }
    if !project_entries.is_empty() {
        if !combined.is_empty() {
            combined.push_str(AGENTS_MD_SEPARATOR);
        }
        combined.push_str(&project_entries.join("\n\n"));
    }
    out.combined_text = combined;
    out
}

fn candidate_filenames(fallbacks: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for name in [LOCAL_AGENTS_MD_FILENAME, DEFAULT_AGENTS_MD_FILENAME] {
        seen.insert(name.to_owned());
        out.push(name.to_owned());
    }
    for raw in fallbacks {
        let name = raw.trim();
        if name.is_empty()
            || name == "."
            || name == ".."
            || name.contains('/')
            || name.contains('\\')
            || name.contains(':')
            || name.contains('\0')
        {
            continue;
        }
        if seen.insert(name.to_owned()) {
            out.push(name.to_owned());
        }
    }
    out
}

fn read_instruction(root: &Path, path: &Path, limit: usize) -> Option<(Vec<u8>, u64)> {
    use std::io::Read;
    let relative_parent = path.parent()?.strip_prefix(root).ok()?;
    let root = dunce::canonicalize(root).ok()?;
    let parent = crate::files::Directory::pin(&root, &root.join(relative_parent), false).ok()?;
    let file = parent.open_file(path.file_name()?).ok()?;
    let full_len = file.metadata().ok()?.len();
    let mut bytes = Vec::new();
    file.take(limit as u64).read_to_end(&mut bytes).ok()?;
    Some((bytes, full_len))
}

fn read_nonempty_regular_file(path: &Path) -> Option<String> {
    let (bytes, _) = read_instruction(path.parent()?, path, 1024 * 1024)?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if text.trim().is_empty() {
        None
    } else {
        Some(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instruction_budget_is_applied_before_reading_the_file() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = dunce::canonicalize(temp.path())?;
        let path = root.join("AGENTS.md");
        std::fs::write(&path, "1234567890")?;
        assert_eq!(read_instruction(&root, &path, 4), Some((b"1234".to_vec(), 10)));
        Ok(())
    }

    #[test]
    fn walks_root_to_cwd_with_override_priority_and_separator() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        let codex_home = root.join("home");
        let repo = root.join("repo");
        let sub = repo.join("crates").join("api");
        std::fs::create_dir_all(&codex_home).unwrap();
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::create_dir_all(&sub).unwrap();

        std::fs::write(codex_home.join("AGENTS.md"), "global rule").unwrap();
        std::fs::write(repo.join("AGENTS.md"), "root rule").unwrap();
        std::fs::write(repo.join("AGENTS.override.md"), "root override").unwrap();
        std::fs::write(sub.join("AGENTS.md"), "sub rule").unwrap();

        let cfg = CodexConfig {
            subwake_home: codex_home,
            project_root: Some(repo.clone()),
            project_trusted: true,
            ..CodexConfig::default()
        };
        let found = discover_agents_md(Some(&sub), &cfg);
        let frag = found.render_fragment().unwrap();
        assert!(frag.starts_with(&format!("# AGENTS.md instructions for {}\n\n<INSTRUCTIONS>\n", sub.display())));
        assert!(frag.contains("global rule\n\n--- project-doc ---\n\nroot override\n\nsub rule"));
        assert!(!frag.contains("root rule"));
        assert!(frag.ends_with("\n</INSTRUCTIONS>"));
    }
}
