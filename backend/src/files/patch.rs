//! Structured multi-file patch application (Codex `apply_patch` grammar).
//!
//! Grammar:
//! ```text
//! *** Begin Patch
//! *** Add File: path/to/new.txt
//! +line 1
//! +line 2
//! *** Update File: path/to/existing.txt
//! *** Move to: path/to/moved.txt
//! @@ optional context header
//!  unchanged line
//! -removed line
//! +added line
//! *** End of File
//! *** Delete File: path/to/old.txt
//! *** End Patch
//! ```
//!
//! All file operations and hunks are validated in memory before any file is
//! written or deleted on disk. Path validation uses `paths::relative` and
//! `Directory::pin` to prevent symlink escapes and traversal.

use super::{guard::Directory, paths, workspace};
use crate::error::{Fault, Result};
use crate::types::digest;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::Path;

const MAX_PATCH_BYTES: usize = 2 * 1024 * 1024;
const MAX_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_OPS: usize = 64;

#[derive(Debug, Clone)]
enum FileOp {
    Add {
        path: String,
        lines: Vec<String>,
    },
    Delete {
        path: String,
    },
    Update {
        path: String,
        move_to: Option<String>,
        hunks: Vec<Hunk>,
    },
}

#[derive(Debug, Clone)]
struct Hunk {
    header: Option<String>,
    lines: Vec<HunkLine>,
    end_of_file: bool,
}

#[derive(Debug, Clone)]
enum HunkLine {
    Context(String),
    Remove(String),
    Add(String),
}

enum PlannedWrite {
    Write {
        rel_path: String,
        action: &'static str,
        before: Option<Vec<u8>>,
        content: Vec<u8>,
        expected_sha: Option<String>,
        lines_added: usize,
        lines_removed: usize,
        from_path: Option<String>,
    },
    Delete {
        rel_path: String,
        before: Vec<u8>,
        expected_sha: String,
    },
}

#[cfg(test)]
pub fn apply(root: &Path, patch_text: &str, expected_sha: Option<&Value>) -> Result<Value> {
    apply_with_records(root, patch_text, expected_sha).map(|(value, _)| value)
}

pub fn apply_with_records(
    root: &Path,
    patch_text: &str,
    expected_sha: Option<&Value>,
) -> Result<(Value, Vec<crate::store::FileEditRecord>)> {
    if patch_text.len() > MAX_PATCH_BYTES {
        return Err(Fault::invalid("patch exceeds 2 MiB limit"));
    }
    let ops = parse_patch(patch_text)?;
    if ops.is_empty() {
        return Err(Fault::invalid("patch contains no file operations"));
    }
    if ops.len() > MAX_OPS {
        return Err(Fault::invalid(format!(
            "patch exceeds maximum of {MAX_OPS} file operations"
        )));
    }

    let expected_map = parse_expected_sha(expected_sha, &ops)?;
    let mut touched = HashSet::new();
    let mut plan = Vec::new();

    // Phase 1: Validate every path, read current contents, and compute every patched output in memory.
    for op in ops {
        match op {
            FileOp::Add { path, lines } => {
                let rel = paths::relative(&path)?;
                if !touched.insert(rel.clone()) {
                    return Err(Fault::invalid(format!(
                        "patch modifies '{rel}' more than once"
                    )));
                }
                let dest = root.join(&rel);
                if std::fs::symlink_metadata(&dest).is_ok() {
                    return Err(Fault::conflict(format!(
                        "cannot add '{rel}': file already exists (use *** Update File)"
                    )));
                }
                let mut text = lines.join("\n");
                if !lines.is_empty() {
                    text.push('\n');
                }
                let content = text.into_bytes();
                if content.len() > MAX_FILE_BYTES {
                    return Err(Fault::invalid(format!(
                        "added file '{rel}' exceeds 2 MiB limit"
                    )));
                }
                plan.push(PlannedWrite::Write {
                    rel_path: rel,
                    action: "added",
                    before: None,
                    content,
                    expected_sha: None,
                    lines_added: lines.len(),
                    lines_removed: 0,
                    from_path: None,
                });
            }
            FileOp::Delete { path } => {
                let rel = paths::relative(&path)?;
                if !touched.insert(rel.clone()) {
                    return Err(Fault::invalid(format!(
                        "patch modifies '{rel}' more than once"
                    )));
                }
                let existing_path = paths::existing(root, &rel)?;
                let current = workspace::read_scoped(root, &existing_path, MAX_FILE_BYTES)?;
                let current_sha = digest(&current);
                if let Some(want) = expected_map.get(&rel)
                    && want != &current_sha
                {
                    return Err(Fault::conflict(format!(
                        "sha256 mismatch for '{rel}': file changed since last read"
                    )));
                }
                plan.push(PlannedWrite::Delete {
                    rel_path: rel,
                    before: current,
                    expected_sha: current_sha,
                });
            }
            FileOp::Update {
                path,
                move_to,
                hunks,
            } => {
                let rel = paths::relative(&path)?;
                if !touched.insert(rel.clone()) {
                    return Err(Fault::invalid(format!(
                        "patch modifies '{rel}' more than once"
                    )));
                }
                let target_rel = match move_to {
                    Some(dest) => {
                        let dest_rel = paths::relative(&dest)?;
                        if dest_rel != rel && !touched.insert(dest_rel.clone()) {
                            return Err(Fault::invalid(format!(
                                "patch target '{dest_rel}' is modified more than once"
                            )));
                        }
                        if dest_rel != rel && std::fs::symlink_metadata(root.join(&dest_rel)).is_ok()
                        {
                            return Err(Fault::conflict(format!(
                                "cannot move '{rel}' to '{dest_rel}': destination already exists"
                            )));
                        }
                        dest_rel
                    }
                    None => rel.clone(),
                };
                let existing_path = paths::existing(root, &rel)?;
                let current = workspace::read_scoped(root, &existing_path, MAX_FILE_BYTES)?;
                let current_sha = digest(&current);
                if let Some(want) = expected_map.get(&rel)
                    && want != &current_sha
                {
                    return Err(Fault::conflict(format!(
                        "sha256 mismatch for '{rel}': file changed since last read"
                    )));
                }
                let current_text = std::str::from_utf8(&current)
                    .map_err(|_| Fault::invalid(format!("file '{rel}' is not UTF-8 text")))?;
                let (patched_text, added, removed) = apply_hunks(&rel, current_text, &hunks)?;
                let content = patched_text.into_bytes();
                if content.len() > MAX_FILE_BYTES {
                    return Err(Fault::invalid(format!(
                        "updated file '{target_rel}' exceeds 2 MiB limit"
                    )));
                }
                let moved = target_rel != rel;
                if moved {
                    plan.push(PlannedWrite::Write {
                        rel_path: target_rel,
                        action: "moved",
                        before: None,
                        content,
                        expected_sha: None,
                        lines_added: added,
                        lines_removed: removed,
                        from_path: Some(rel.clone()),
                    });
                    plan.push(PlannedWrite::Delete {
                        rel_path: rel,
                        before: current,
                        expected_sha: current_sha,
                    });
                } else {
                    plan.push(PlannedWrite::Write {
                        rel_path: rel,
                        action: "updated",
                        before: Some(current),
                        content,
                        expected_sha: Some(current_sha),
                        lines_added: added,
                        lines_removed: removed,
                        from_path: None,
                    });
                }
            }
        }
    }

    // Phase 2: Commit validated changes atomically via Directory::pin, with
    // full rollback of already-committed files if any write/delete fails.
    let _guard = super::workspace_write_guard();
    let mut results = Vec::new();
    let mut records = Vec::new();
    let mut move_sources: HashSet<String> = HashSet::new();
    for item in &plan {
        if let PlannedWrite::Write {
            from_path: Some(src),
            ..
        } = item
        {
            move_sources.insert(src.clone());
        }
    }


    for item in plan {
        match item {
            PlannedWrite::Write {
                rel_path,
                action,
                before,
                content,
                expected_sha,
                lines_added,
                lines_removed,
                from_path,
            } => {
                let sha = match write_pinned(root, &rel_path, &content, expected_sha.as_deref()) {
                    Ok(sha) => sha,
                    Err(err) => {
                        return Err(rollback_changes(root, &records, err));
                    }
                };
                records.push(crate::store::FileEditRecord {
                    rel_path: rel_path.clone(),
                    action: action.to_owned(),
                    before,
                    after: Some(content.clone()),
                });
                let mut entry = json!({
                    "action": action,
                    "path": rel_path,
                    "sha256": sha,
                    "bytes": content.len(),
                    "lines_added": lines_added,
                    "lines_removed": lines_removed,
                });
                if let Some(src) = from_path {
                    entry["from_path"] = json!(src);
                }
                results.push(entry);
            }
            PlannedWrite::Delete {
                rel_path,
                before,
                expected_sha,
            } => {
                if let Err(err) = delete_pinned(root, &rel_path, &expected_sha) {
                    return Err(rollback_changes(root, &records, err));
                }
                records.push(crate::store::FileEditRecord {
                    rel_path: rel_path.clone(),
                    action: "deleted".to_owned(),
                    before: Some(before),
                    after: None,
                });
                if !move_sources.contains(&rel_path) {
                    results.push(json!({
                        "action": "deleted",
                        "path": rel_path,
                    }));
                }
            }
        }
    }

    Ok((
        json!({
            "ok": true,
            "files": results,
        }),
        records,
    ))
}

fn parse_expected_sha(
    expected_sha: Option<&Value>,
    ops: &[FileOp],
) -> Result<HashMap<String, String>> {
    let mut map = HashMap::new();
    let Some(val) = expected_sha.filter(|v| !v.is_null()) else {
        return Ok(map);
    };
    match val {
        Value::String(sha) => {
            let trimmed = sha.trim();
            if trimmed.is_empty() {
                return Ok(map);
            }
            let targets: Vec<&str> = ops
                .iter()
                .filter_map(|op| match op {
                    FileOp::Update { path, .. } | FileOp::Delete { path } => Some(path.as_str()),
                    FileOp::Add { .. } => None,
                })
                .collect();
            if targets.len() != 1 {
                return Err(Fault::invalid(
                    "string expected_sha256 only applies to single-file update/delete patches; pass an object mapping path -> sha256 for multi-file patches",
                ));
            }
            map.insert(paths::relative(targets[0])?, trimmed.to_owned());
        }
        Value::Object(obj) => {
            for (path, sha) in obj {
                let sha_str = sha
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        Fault::invalid(format!("expected_sha256['{path}'] must be a non-empty string"))
                    })?;
                map.insert(paths::relative(path)?, sha_str.to_owned());
            }
        }
        _ => {
            return Err(Fault::invalid(
                "expected_sha256 must be a string or an object mapping relative path to sha256",
            ));
        }
    }
    Ok(map)
}

fn parse_patch(raw: &str) -> Result<Vec<FileOp>> {
    let lines: Vec<&str> = raw
        .lines()
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let start = lines
        .iter()
        .position(|l| l.trim() == "*** Begin Patch")
        .ok_or_else(|| Fault::invalid("patch must begin with '*** Begin Patch'"))?;
    let end = lines[start + 1..]
        .iter()
        .position(|l| l.trim() == "*** End Patch")
        .map(|offset| start + 1 + offset)
        .ok_or_else(|| Fault::invalid("patch must end with '*** End Patch'"))?;

    let body = &lines[start + 1..end];
    let mut ops = Vec::new();
    let mut i = 0;

    while i < body.len() {
        let line = body[i];
        if line.trim().is_empty() {
            i += 1;
            continue;
        }
        if let Some(path) = line.strip_prefix("*** Add File:") {
            let path = path.trim();
            if path.is_empty() {
                return Err(Fault::invalid("*** Add File requires a relative path"));
            }
            i += 1;
            let mut added = Vec::new();
            while i < body.len() && !is_file_header(body[i]) {
                let Some(content) = body[i].strip_prefix('+') else {
                    return Err(Fault::invalid(format!(
                        "*** Add File '{path}': every content line must start with '+' (got: {:?})",
                        body[i]
                    )));
                };
                added.push(content.to_owned());
                i += 1;
            }
            ops.push(FileOp::Add {
                path: path.to_owned(),
                lines: added,
            });
        } else if let Some(path) = line.strip_prefix("*** Delete File:") {
            let path = path.trim();
            if path.is_empty() {
                return Err(Fault::invalid("*** Delete File requires a relative path"));
            }
            i += 1;
            ops.push(FileOp::Delete {
                path: path.to_owned(),
            });
        } else if let Some(path) = line.strip_prefix("*** Update File:") {
            let path = path.trim();
            if path.is_empty() {
                return Err(Fault::invalid("*** Update File requires a relative path"));
            }
            i += 1;
            let mut move_to = None;
            if i < body.len()
                && let Some(dest) = body[i].strip_prefix("*** Move to:")
            {
                let dest = dest.trim();
                if dest.is_empty() {
                    return Err(Fault::invalid("*** Move to requires a destination path"));
                }
                move_to = Some(dest.to_owned());
                i += 1;
            }
            let mut hunks = Vec::new();
            while i < body.len() && !is_file_header(body[i]) {
                let header = if body[i] == "@@" {
                    i += 1;
                    None
                } else if let Some(rest) = body[i].strip_prefix("@@ ") {
                    i += 1;
                    let trimmed = rest.trim();
                    if trimmed.is_empty() {
                        None
                    } else {
                        Some(trimmed.to_owned())
                    }
                } else if body[i].starts_with("@@") {
                    let rest = body[i].trim_start_matches('@').trim();
                    i += 1;
                    if rest.is_empty() {
                        None
                    } else {
                        Some(rest.to_owned())
                    }
                } else if hunks.is_empty() {
                    // Allow implicit first hunk when the model omits an opening `@@`.
                    None
                } else {
                    return Err(Fault::invalid(format!(
                        "*** Update File '{path}': expected '@@' hunk header, got {:?}",
                        body[i]
                    )));
                };
                let mut hunk_lines = Vec::new();
                let mut end_of_file = false;
                while i < body.len() && !is_file_header(body[i]) && !body[i].starts_with("@@") {
                    if body[i].trim() == "*** End of File" {
                        end_of_file = true;
                        i += 1;
                        break;
                    }
                    if let Some(rest) = body[i].strip_prefix(' ') {
                        hunk_lines.push(HunkLine::Context(rest.to_owned()));
                    } else if let Some(rest) = body[i].strip_prefix('-') {
                        hunk_lines.push(HunkLine::Remove(rest.to_owned()));
                    } else if let Some(rest) = body[i].strip_prefix('+') {
                        hunk_lines.push(HunkLine::Add(rest.to_owned()));
                    } else if body[i].is_empty() {
                        // Treat a bare blank line inside a hunk as a blank context line.
                        hunk_lines.push(HunkLine::Context(String::new()));
                    } else {
                        return Err(Fault::invalid(format!(
                            "*** Update File '{path}': invalid hunk line {:?} (must start with ' ', '+', or '-')",
                            body[i]
                        )));
                    }
                    i += 1;
                }
                if hunk_lines.is_empty() {
                    return Err(Fault::invalid(format!(
                        "*** Update File '{path}': empty hunk"
                    )));
                }
                hunks.push(Hunk {
                    header,
                    lines: hunk_lines,
                    end_of_file,
                });
            }
            if hunks.is_empty() && move_to.is_none() {
                return Err(Fault::invalid(format!(
                    "*** Update File '{path}': expected at least one hunk or '*** Move to:'"
                )));
            }
            ops.push(FileOp::Update {
                path: path.to_owned(),
                move_to,
                hunks,
            });
        } else {
            return Err(Fault::invalid(format!(
                "unexpected line in patch header: {:?}",
                line
            )));
        }
    }
    Ok(ops)
}

fn is_file_header(line: &str) -> bool {
    line.starts_with("*** Add File:")
        || line.starts_with("*** Delete File:")
        || line.starts_with("*** Update File:")
}

fn apply_hunks(path: &str, original: &str, hunks: &[Hunk]) -> Result<(String, usize, usize)> {
    let eol = if original.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let had_trailing_newline = original.ends_with('\n');
    let mut lines: Vec<String> = original
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l).to_owned())
        .collect();
    if had_trailing_newline && lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }

    let mut cursor = 0usize;
    let mut total_added = 0usize;
    let mut total_removed = 0usize;

    for (idx, hunk) in hunks.iter().enumerate() {
        let old_seq: Vec<&str> = hunk
            .lines
            .iter()
            .filter_map(|line| match line {
                HunkLine::Context(s) | HunkLine::Remove(s) => Some(s.as_str()),
                HunkLine::Add(_) => None,
            })
            .collect();
        let new_seq: Vec<String> = hunk
            .lines
            .iter()
            .filter_map(|line| match line {
                HunkLine::Context(s) | HunkLine::Add(s) => Some(s.clone()),
                HunkLine::Remove(_) => None,
            })
            .collect();
        let added = hunk
            .lines
            .iter()
            .filter(|l| matches!(l, HunkLine::Add(_)))
            .count();
        let removed = hunk
            .lines
            .iter()
            .filter(|l| matches!(l, HunkLine::Remove(_)))
            .count();

        if old_seq.is_empty() {
            // Pure insertion hunk: insert at anchor or end of file.
            let insert_at = if hunk.end_of_file {
                lines.len()
            } else if let Some(anchor) = &hunk.header {
                find_anchor(&lines, anchor, cursor)
                    .map(|pos| pos + 1)
                    .unwrap_or(lines.len())
            } else {
                lines.len()
            };
            lines.splice(insert_at..insert_at, new_seq);
            cursor = insert_at + added;
            total_added += added;
            continue;
        }

        let search_start = hunk
            .header
            .as_deref()
            .and_then(|anchor| find_anchor(&lines, anchor, cursor))
            .unwrap_or(cursor);

        let pos = find_sequence(&lines, &old_seq, search_start, hunk.end_of_file)
            .or_else(|| {
                if search_start > 0 {
                    find_sequence(&lines, &old_seq, 0, hunk.end_of_file)
                } else {
                    None
                }
            })
            .ok_or_else(|| {
                let preview: Vec<&str> = old_seq.iter().copied().take(3).collect();
                Fault::conflict(format!(
                    "patch hunk #{} failed to match in '{}'; expected lines starting with: {}",
                    idx + 1,
                    path,
                    preview.join(" | ")
                ))
            })?;

        let new_len = new_seq.len();
        lines.splice(pos..pos + old_seq.len(), new_seq);
        cursor = pos + new_len;
        total_added += added;
        total_removed += removed;
    }

    let mut out = lines.join(eol);
    if !lines.is_empty() && (had_trailing_newline || !original.is_empty()) {
        out.push_str(eol);
    }
    Ok((out, total_added, total_removed))
}

fn find_anchor(lines: &[String], anchor: &str, from: usize) -> Option<usize> {
    let trimmed = anchor.trim();
    if trimmed.is_empty() {
        return None;
    }
    for (idx, line) in lines.iter().enumerate().skip(from) {
        if line.trim() == trimmed || line.contains(trimmed) {
            return Some(idx);
        }
    }
    for (idx, line) in lines.iter().enumerate().take(from) {
        if line.trim() == trimmed || line.contains(trimmed) {
            return Some(idx);
        }
    }
    None
}

fn find_sequence(lines: &[String], pattern: &[&str], from: usize, eof: bool) -> Option<usize> {
    if pattern.is_empty() || pattern.len() > lines.len() {
        return None;
    }
    let last_valid = lines.len() - pattern.len();
    let start = if eof { last_valid } else { from.min(last_valid) };

    // Pass 1: exact match
    if let Some(pos) = scan(lines, pattern, start, |a, b| a == b) {
        return Some(pos);
    }
    // Pass 2: trailing whitespace normalized
    if let Some(pos) = scan(lines, pattern, start, |a, b| a.trim_end() == b.trim_end()) {
        return Some(pos);
    }
    // Pass 3: leading & trailing whitespace normalized
    scan(lines, pattern, start, |a, b| a.trim() == b.trim())
}

fn scan<F>(lines: &[String], pattern: &[&str], start: usize, eq: F) -> Option<usize>
where
    F: Fn(&str, &str) -> bool,
{
    let last_valid = lines.len().checked_sub(pattern.len())?;
    for i in start..=last_valid {
        if pattern
            .iter()
            .enumerate()
            .all(|(j, pat)| eq(&lines[i + j], pat))
        {
            return Some(i);
        }
    }
    None
}

pub(crate) fn apply_changes(root: &Path, records: &[crate::store::FileEditRecord]) -> Result<()> {
    let _guard = super::workspace_write_guard();
    apply_changes_locked(root, records)
}

pub(crate) fn apply_changes_locked(
    root: &Path,
    records: &[crate::store::FileEditRecord],
) -> Result<()> {
    apply_changes_checked_locked(root, records, || Ok(()))
}

pub(crate) fn apply_changes_checked_locked(
    root: &Path,
    records: &[crate::store::FileEditRecord],
    before_change: impl Fn() -> Result<()>,
) -> Result<()> {
    for (index, record) in records.iter().enumerate() {
        if let Err(error) = before_change().and_then(|()| change_file(root, record, false)) {
            return Err(rollback_changes(root, &records[..index], error));
        }
    }
    Ok(())
}

pub(crate) fn rollback_changes(
    root: &Path,
    records: &[crate::store::FileEditRecord],
    error: Fault,
) -> Fault {
    let mut conflicts = Vec::new();
    for record in records.iter().rev() {
        if change_file(root, record, true).is_err() {
            conflicts.push(record.rel_path.as_str());
        }
    }
    if conflicts.is_empty() {
        error
    } else {
        Fault::conflict(format!(
            "{error}; could not roll back: {}",
            conflicts.join(", ")
        ))
    }
}

fn change_file(root: &Path, record: &crate::store::FileEditRecord, undo: bool) -> Result<()> {
    let rel = paths::relative(&record.rel_path)?;
    let (before, after) = if undo {
        (&record.after, &record.before)
    } else {
        (&record.before, &record.after)
    };
    let expected = before.as_ref().map(|bytes| digest(bytes));
    match after {
        Some(content) => write_pinned(root, &rel, content, expected.as_deref()).map(|_| ()),
        None => delete_pinned(
            root,
            &rel,
            expected
                .as_deref()
                .ok_or_else(|| Fault::invalid("missing file precondition"))?,
        ),
    }
}

fn write_pinned(
    root: &Path,
    rel_path: &str,
    content: &[u8],
    expected_sha: Option<&str>,
) -> Result<String> {
    let destination = root.join(rel_path);
    let name = destination
        .file_name()
        .ok_or_else(|| Fault::invalid("expected a file path"))?;
    let directory = Directory::pin(root, destination.parent().unwrap_or(root), true)?;
    let target = directory.child(name);
    let exists = match std::fs::symlink_metadata(&target) {
        Ok(meta) if meta.is_file() => true,
        Ok(_) => return Err(Fault::invalid("workspace write requires a regular file")),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(err) => return Err(Fault::internal(err)),
    };
    if exists && expected_sha.is_none() {
        return Err(Fault::conflict(format!("file '{rel_path}' appeared during save")));
    }
    if exists {
        let current = pinned_digest(&directory, name)?;
        if let Some(want) = expected_sha
            && want != current.as_str()
        {
            return Err(Fault::conflict(format!(
                "file '{rel_path}' changed during patch application"
            )));
        }
        workspace::check_writable(&target)
            .map_err(|_| Fault::invalid(format!("file '{rel_path}' is read-only")))?;
    } else if expected_sha.is_some() {
        return Err(Fault::conflict(format!(
            "file '{rel_path}' no longer exists"
        )));
    }
    let mut staged = tempfile::NamedTempFile::new_in(directory.path()).map_err(Fault::internal)?;
    staged.write_all(content).map_err(Fault::internal)?;
    if exists {
        staged
            .as_file()
            .set_permissions(
                directory
                    .open_file(name)?
                    .metadata()
                    .map_err(Fault::internal)?
                    .permissions(),
            )
            .map_err(Fault::internal)?;
    }
    staged.as_file().sync_all().map_err(Fault::internal)?;
    directory.verify()?;
    if exists {
        if let Some(want) = expected_sha {
            let current = pinned_digest(&directory, name)?;
            if want != current.as_str() {
                return Err(Fault::conflict(format!(
                    "file '{rel_path}' changed during save"
                )));
            }
        }
        staged
            .persist(&target)
            .map_err(|e| Fault::internal(e.error))?;
    } else {
        staged.persist_noclobber(&target).map_err(|e| {
            if e.error.kind() == std::io::ErrorKind::AlreadyExists {
                Fault::conflict(format!("file '{rel_path}' was created concurrently"))
            } else {
                Fault::internal(e.error)
            }
        })?;
    }
    Ok(digest(content))
}

fn delete_pinned(root: &Path, rel_path: &str, expected_sha: &str) -> Result<()> {
    let destination = root.join(rel_path);
    let name = destination
        .file_name()
        .ok_or_else(|| Fault::invalid("expected a file path"))?;
    let directory = Directory::pin(root, destination.parent().unwrap_or(root), false)?;
    let current = pinned_digest(&directory, name)?;
    if current != expected_sha {
        return Err(Fault::conflict(format!(
            "file '{rel_path}' changed before deletion"
        )));
    }
    directory.verify()?;
    std::fs::remove_file(directory.child(name)).map_err(Fault::internal)?;
    Ok(())
}

fn pinned_digest(directory: &Directory, name: &std::ffi::OsStr) -> Result<String> {
    use sha2::{Digest, Sha256};
    let mut file = directory.open_file(name)?;
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).map_err(Fault::internal)?;
    Ok(format!("{:x}", hash.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_between_file_writes_rolls_back_the_previous_write() -> anyhow::Result<()> {
        let project = tempfile::tempdir()?;
        let root = dunce::canonicalize(project.path())?;
        let records = ["one.txt", "two.txt"].map(|name| crate::store::FileEditRecord {
            rel_path: name.to_owned(), action:"add".into(), before:None, after:Some(b"fixture".to_vec()),
        });
        let _guard = crate::files::workspace_write_guard();
        let cancel_after_first_write = || {
            if root.join("one.txt").exists() { Err(Fault::conflict("command cancelled")) } else { Ok(()) }
        };
        assert!(apply_changes_checked_locked(&root, &records, cancel_after_first_write).is_err());
        assert!(!root.join("one.txt").exists() && !root.join("two.txt").exists());
        Ok(())
    }

    #[test]
    fn applies_add_update_move_and_delete_patches() -> Result<()> {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(
            root.join("src/lib.rs"),
            "fn alpha() -> i32 {\n    1\n}\n\nfn beta() -> i32 {\n    2\n}\n",
        )
        .unwrap();
        std::fs::write(root.join("src/old.txt"), "obsolete\n").unwrap();

        let patch = "\
*** Begin Patch
*** Update File: src/lib.rs
@@ fn beta() -> i32 {
 fn beta() -> i32 {
-    2
+    42
 }
*** Add File: src/new.rs
+pub fn hello() -> &'static str {
+    \"world\"
+}
*** Delete File: src/old.txt
*** End Patch
";
        let res = apply(&root, patch, None)?;
        assert_eq!(res["ok"], true);
        assert_eq!(res["files"].as_array().unwrap().len(), 3);
        let lib = std::fs::read_to_string(root.join("src/lib.rs")).unwrap();
        assert!(lib.contains("42"));
        assert!(!lib.contains("    2\n"));
        assert_eq!(
            std::fs::read_to_string(root.join("src/new.rs")).unwrap(),
            "pub fn hello() -> &'static str {\n    \"world\"\n}\n"
        );
        assert!(!root.join("src/old.txt").exists());
        Ok(())
    }

    #[test]
    fn preserves_crlf_and_validates_all_hunks_before_writing() -> Result<()> {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        std::fs::write(root.join("a.txt"), "one\r\ntwo\r\nthree\r\n").unwrap();
        std::fs::write(root.join("b.txt"), "keep\r\n").unwrap();

        // Second file fails to match -> first file must remain untouched!
        let bad_patch = "\
*** Begin Patch
*** Update File: a.txt
@@
 one
-two
+TWO
 three
*** Update File: b.txt
@@
-nonexistent
+changed
*** End Patch
";
        assert!(apply(&root, bad_patch, None).is_err());
        assert_eq!(
            std::fs::read_to_string(root.join("a.txt")).unwrap(),
            "one\r\ntwo\r\nthree\r\n"
        );

        // Valid CRLF patch preserves CRLF endings.
        let good_patch = "\
*** Begin Patch
*** Update File: a.txt
@@
 one
-two
+TWO
 three
*** End Patch
";
        let res = apply(&root, good_patch, None)?;
        assert_eq!(res["ok"], true);
        assert_eq!(
            std::fs::read_to_string(root.join("a.txt")).unwrap(),
            "one\r\nTWO\r\nthree\r\n"
        );
        Ok(())
    }

    #[test]
    fn enforces_expected_sha256_and_supports_move() -> Result<()> {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        std::fs::write(root.join("orig.rs"), "pub const X: i32 = 1;\n").unwrap();
        let good_sha = digest(b"pub const X: i32 = 1;\n");

        let patch = "\
*** Begin Patch
*** Update File: orig.rs
*** Move to: moved/renamed.rs
@@
-pub const X: i32 = 1;
+pub const X: i32 = 9;
*** End Patch
";
        assert!(apply(&root, patch, Some(&json!("wrong_sha"))).is_err());
        assert!(root.join("orig.rs").exists());

        let res = apply(&root, patch, Some(&json!(good_sha)))?;
        assert_eq!(res["ok"], true);
        assert!(!root.join("orig.rs").exists());
        assert_eq!(
            std::fs::read_to_string(root.join("moved/renamed.rs")).unwrap(),
            "pub const X: i32 = 9;\n"
        );
        Ok(())
    }
}
