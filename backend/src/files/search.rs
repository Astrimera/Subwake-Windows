//! Built-in read-only workspace text search (`grep_files`) and path finder (`find_files`).
//!
//! Runs directly in Rust with zero shell startup overhead, skips symlinks and
//! common build/VCS directories, and bounds output to keep context clean.

use super::{guard::Directory, paths};
use crate::error::{Fault, Result};
use serde_json::{Value, json};
use std::io::Read;
use std::path::{Path, PathBuf};

const MAX_FILES_VISITED: usize = 8_000;
const MAX_FILE_SCAN_BYTES: usize = 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 48 * 1024;
const MAX_LINE_BYTES: usize = 400;

const IGNORED_DIRS: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".idea",
    ".vs",
];

pub fn grep(
    root: &Path,
    pattern: &str,
    subpath: Option<&str>,
    glob: Option<&str>,
    case_sensitive: bool,
    max_results: usize,
) -> Result<Value> {
    if pattern.is_empty() || pattern.len() > 1024 {
        return Err(Fault::invalid("pattern must be 1..=1024 bytes"));
    }
    let start_dir = resolve_search_root(root, subpath)?;
    let max_results = max_results.clamp(1, 200);
    let needle = if case_sensitive {
        pattern.to_owned()
    } else {
        pattern.to_lowercase()
    };
    let glob_pattern = glob.map(str::trim).filter(|g| !g.is_empty());

    let mut matches = Vec::new();
    let mut searched_files = 0usize;
    let mut visited = 0usize;
    let mut output_bytes = 0usize;
    let mut truncated = false;

    let mut stack = vec![start_dir];
    while let Some(dir) = stack.pop() {
        let entries = read_dir_sorted(root, &dir)?;
        let mut subdirs = Vec::new();
        for (entry_path, rel, is_dir) in entries {
            visited += 1;
            if visited > MAX_FILES_VISITED {
                truncated = true;
                break;
            }
            if is_dir {
                if let Some(name) = entry_path.file_name().and_then(|s| s.to_str())
                    && IGNORED_DIRS.contains(&name)
                {
                    continue;
                }
                subdirs.push(entry_path);
                continue;
            }
            if let Some(glob) = glob_pattern
                && !matches_glob(glob, &rel)
            {
                continue;
            }
            let Ok(meta) = std::fs::symlink_metadata(&entry_path) else {
                continue;
            };
            if !meta.is_file() || meta.len() as usize > MAX_FILE_SCAN_BYTES {
                continue;
            }
            let Ok(file) = super::workspace::open_regular(&entry_path) else {
                continue;
            };
            let mut buf = Vec::new();
            if file
                .take(MAX_FILE_SCAN_BYTES as u64 + 1)
                .read_to_end(&mut buf)
                .is_err()
                || buf.len() > MAX_FILE_SCAN_BYTES
                || buf.contains(&0)
            {
                continue;
            }
            let Ok(text) = std::str::from_utf8(&buf) else {
                continue;
            };
            searched_files += 1;
            for (idx, line) in text.lines().enumerate() {
                let matched = if case_sensitive {
                    line.contains(&needle)
                } else {
                    line.to_lowercase().contains(&needle)
                };
                if !matched {
                    continue;
                }
                let clipped = clip_line(line, MAX_LINE_BYTES);
                output_bytes += rel.len() + clipped.len() + 32;
                if matches.len() >= max_results || output_bytes > MAX_OUTPUT_BYTES {
                    truncated = true;
                    break;
                }
                matches.push(json!({
                    "path": rel,
                    "line": idx + 1,
                    "text": clipped,
                }));
            }
            if truncated {
                break;
            }
        }
        if truncated {
            break;
        }
        for subdir in subdirs.into_iter().rev() {
            stack.push(subdir);
        }
    }

    Ok(json!({
        "ok": true,
        "pattern": pattern,
        "matches": matches,
        "searched_files": searched_files,
        "truncated": truncated,
    }))
}

pub fn find(
    root: &Path,
    pattern: Option<&str>,
    subpath: Option<&str>,
    max_results: usize,
) -> Result<Value> {
    let start_dir = resolve_search_root(root, subpath)?;
    let max_results = max_results.clamp(1, 500);
    let pat = pattern.map(str::trim).filter(|p| !p.is_empty());
    let has_glob_meta = pat.is_some_and(|p| p.contains('*') || p.contains('?'));
    let lower_sub = pat.map(|p| p.replace('\\', "/").to_lowercase());

    let mut files = Vec::new();
    let mut visited = 0usize;
    let mut truncated = false;
    let mut stack = vec![start_dir];

    while let Some(dir) = stack.pop() {
        let entries = read_dir_sorted(root, &dir)?;
        let mut subdirs = Vec::new();
        for (entry_path, rel, is_dir) in entries {
            visited += 1;
            if visited > MAX_FILES_VISITED {
                truncated = true;
                break;
            }
            if is_dir {
                if let Some(name) = entry_path.file_name().and_then(|s| s.to_str())
                    && IGNORED_DIRS.contains(&name)
                {
                    continue;
                }
                subdirs.push(entry_path);
                continue;
            }
            let matched = match pat {
                None => true,
                Some(glob) if has_glob_meta => matches_glob(glob, &rel),
                Some(_) => rel
                    .to_lowercase()
                    .contains(lower_sub.as_deref().unwrap_or_default()),
            };
            if matched {
                if files.len() >= max_results {
                    truncated = true;
                    break;
                }
                files.push(rel);
            }
        }
        if truncated {
            break;
        }
        for subdir in subdirs.into_iter().rev() {
            stack.push(subdir);
        }
    }

    Ok(json!({
        "ok": true,
        "files": files,
        "truncated": truncated,
    }))
}

/// Names only. A path suggestion is not permission to read or upload that file.
/// Keep just the best few matches and bound work even for very wide directories.
pub(crate) fn mention_candidates(root: &Path, query: &str) -> Result<Value> {
    use std::collections::{BTreeSet, VecDeque};

    const LIMIT: usize = 8;
    const MAX_ENTRIES: usize = 24_000;
    const MAX_DIRS: usize = 1_000;
    let query = query.replace('\\', "/").to_lowercase();
    let mut ranked = BTreeSet::new();
    let mut pending = VecDeque::from([PathBuf::new()]);
    let mut remaining = MAX_ENTRIES;
    let mut directories = 1;
    let mut truncated = false;
    'scan: while let Some(relative) = pending.pop_front() {
        let pinned = match Directory::pin(root, &root.join(&relative), false) {
            Ok(dir) => dir,
            Err(error) if relative.as_os_str().is_empty() => return Err(error),
            Err(_) => continue,
        };
        let Ok(entries) = std::fs::read_dir(pinned.path()) else {
            truncated = true;
            continue;
        };
        let mut children = Vec::new();
        for entry in entries {
            if remaining == 0 {
                truncated = true;
                break 'scan;
            }
            remaining -= 1;
            let Ok(entry) = entry else { continue };
            let Ok(name) = entry.file_name().into_string() else { continue };
            if name.starts_with('.') || name.contains('\\') {
                continue;
            }
            let Ok(kind) = entry.file_type() else { continue };
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
                if !entry.metadata().is_ok_and(|m| m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0) {
                    continue;
                }
            }
            let lower = name.to_lowercase();
            if kind.is_dir() {
                if IGNORED_DIRS.contains(&lower.as_str()) || matches!(lower.as_str(), "out" | "coverage") {
                    continue;
                }
                if directories < MAX_DIRS {
                    directories += 1;
                    children.push(relative.join(name));
                } else {
                    truncated = true;
                }
                continue;
            }
            if !kind.is_file() {
                continue;
            }
            let path = relative.join(&name).to_string_lossy().replace('\\', "/");
            let score = if lower == query {
                0
            } else if lower.starts_with(&query) {
                1
            } else if lower.contains(&query) {
                2
            } else if path.to_lowercase().contains(&query) {
                3
            } else {
                continue;
            };
            if paths::relative(&path).is_err() {
                continue;
            }
            ranked.insert((score, path.matches('/').count(), path.chars().count(), path));
            if ranked.len() > LIMIT {
                ranked.pop_last();
                truncated = true;
            }
        }
        children.sort_unstable();
        pending.extend(children);
    }
    let files: Vec<_> = ranked.into_iter().map(|(_, _, _, path)| path).collect();
    Ok(json!({ "files": files, "truncated": truncated }))
}

#[cfg(test)]
mod mention_tests {
    use super::*;

    #[test]
    fn suggests_relative_names_only_and_prefers_exact_over_partial() -> anyhow::Result<()> {
        let project = tempfile::tempdir()?;
        let root = dunce::canonicalize(project.path())?;
        for dir in ["文档", "target", ".git", "node_modules"] {
            std::fs::create_dir(root.join(dir))?;
            std::fs::write(root.join(dir).join("日报 文件.md"), "private contents")?;
        }
        std::fs::write(root.join("旧日报 文件.md"), "")?;
        std::fs::write(root.join(".env"), "")?;
        let matches = mention_candidates(&root, "日报 文件.MD")?;
        assert_eq!(matches["files"], json!(["文档/日报 文件.md", "旧日报 文件.md"]));
        assert_eq!(matches["truncated"], false);
        assert_eq!(mention_candidates(&root, "文档\\日")?["files"], json!(["文档/日报 文件.md"]));
        assert_eq!(mention_candidates(&root, "")?["files"].as_array().unwrap().len(), 2);
        for i in 0..15 {
            std::fs::write(root.join(format!("example{i}.txt")), "")?;
        }
        let result = mention_candidates(&root, "EXAMPLE")?;
        assert_eq!(result["files"].as_array().unwrap().len(), 8);
        assert_eq!(result["truncated"], true);
        Ok(())
    }
}

fn resolve_search_root(root: &Path, subpath: Option<&str>) -> Result<PathBuf> {
    let dir = match subpath.map(str::trim).filter(|s| !s.is_empty()) {
        Some(rel) => paths::existing(root, rel)?,
        None => root.to_path_buf(),
    };
    if !dir.is_dir() {
        return Err(Fault::invalid("search path must be an existing directory"));
    }
    Directory::pin(root, &dir, false)?;
    Ok(dir)
}

fn read_dir_sorted(root: &Path, dir: &Path) -> Result<Vec<(PathBuf, String, bool)>> {
    let pinned = Directory::pin(root, dir, false)?;
    let Ok(read) = std::fs::read_dir(pinned.path()) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for entry in read.flatten() {
        let path = dir.join(entry.file_name());
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let Ok(rel_path) = path.strip_prefix(root) else {
            continue;
        };
        let rel = rel_path.to_string_lossy().replace('\\', "/");
        out.push((path, rel, meta.is_dir()));
    }
    out.sort_by(|a, b| a.1.cmp(&b.1));
    Ok(out)
}

fn clip_line(line: &str, limit: usize) -> String {
    if line.len() <= limit {
        return line.to_owned();
    }
    let end = line.floor_char_boundary(limit);
    format!("{}…", &line[..end])
}

/// Match a relative slash-separated path against a glob pattern (`*`, `?`, `**`).
/// If the pattern contains no `/`, it also matches against the file basename.
pub(crate) fn matches_glob(pattern: &str, rel_path: &str) -> bool {
    let norm_pat = pattern.replace('\\', "/");
    let norm_path = rel_path.replace('\\', "/");
    if glob_match(&norm_pat, &norm_path) {
        return true;
    }
    if !norm_pat.contains('/')
        && let Some(base) = norm_path.rsplit('/').next()
    {
        return glob_match(&norm_pat, base);
    }
    false
}

fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    glob_dp(&p, &t)
}

fn glob_dp(p: &[char], t: &[char]) -> bool {
    let (m, n) = (p.len(), t.len());
    let mut dp = vec![vec![false; n + 1]; m + 1];
    dp[0][0] = true;
    for i in 1..=m {
        if p[i - 1] == '*' {
            dp[i][0] = dp[i - 1][0];
        } else if i >= 3 && p[i - 1] == '/' && p[i - 2] == '*' && p[i - 3] == '*' {
            dp[i][0] = dp[i - 3][0];
        }
    }
    for i in 1..=m {
        let is_double_star = p[i - 1] == '*' && i >= 2 && p[i - 2] == '*';
        for j in 1..=n {
            if is_double_star {
                dp[i][j] = dp[i - 1][j] || dp[i][j - 1];
            } else if p[i - 1] == '*' {
                // Single '*' matches anything except '/'
                dp[i][j] = dp[i - 1][j] || (t[j - 1] != '/' && dp[i][j - 1]);
            } else if p[i - 1] == '?' {
                dp[i][j] = t[j - 1] != '/' && dp[i - 1][j - 1];
            } else {
                dp[i][j] = p[i - 1].eq_ignore_ascii_case(&t[j - 1]) && dp[i - 1][j - 1];
            }
        }
    }
    dp[m][n]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grep_and_find_locate_matches_and_skip_ignored_dirs() -> Result<()> {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("target/debug")).unwrap();
        std::fs::write(root.join("src/main.rs"), "fn main() {\n    println!(\"Needle\");\n}\n")
            .unwrap();
        std::fs::write(root.join("src/notes.md"), "needle in docs\n").unwrap();
        std::fs::write(root.join("target/debug/out.rs"), "Needle in ignored target\n").unwrap();

        let rs_only = grep(&root, "needle", None, Some("*.rs"), false, 20)?;
        let matches = rs_only["matches"].as_array().unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0]["path"], "src/main.rs");
        assert_eq!(matches[0]["line"], 2);

        let found = find(&root, Some("*.md"), None, 50)?;
        assert_eq!(found["files"], json!(["src/notes.md"]));

        let all = find(&root, None, None, 50)?;
        assert_eq!(all["files"], json!(["src/main.rs", "src/notes.md"]));
        Ok(())
    }
}
