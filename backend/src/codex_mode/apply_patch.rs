//! 100% Codex-compatible `apply_patch` engine:
//! - Freeform Lark grammar tool spec (`type: "custom"`, `syntax: "lark"`)
//! - Lenient parser (`\r\n` normalization, accidental heredoc unwrapping,
//!   duplicate path rejection, `*** Add File:`, `*** Delete File:`,
//!   `*** Update File:` + `*** Move to:`, `@@`, `*** End of File`)
//! - 4-pass fuzzy `seek_sequence` (exact -> `trim_end` -> `trim` -> Unicode
//!   punctuation normalization) + EOF anchoring + line-ending preservation
//! - Atomic multi-file write with reverse-order rollback on failure
//! - Shell heredoc interception (`apply_patch <<'EOF'...`, `cd dir && apply_patch <<'EOF'...`)
//! - Exact Codex output format:
//!   `Exit code: 0\nWall time: <secs_1dp> seconds\nOutput:\nSuccess. Updated the following files:\nA/M/D ...`

use super::prompts::APPLY_PATCH_LARK_GRAMMAR;
use super::truncate::{TruncationPolicy, truncate_text};
use crate::error::{Fault, Result};
use crate::files::paths;
use crate::store::snapshots::FileEditRecord;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;
use std::time::Instant;

/// Exact Codex freeform `apply_patch` wire spec for Responses API.
pub fn freeform_tool_spec() -> Value {
    json!({
        "type": "custom",
        "name": "apply_patch",
        "description": "The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.",
        "format": {
            "type": "grammar",
            "syntax": "lark",
            "definition": APPLY_PATCH_LARK_GRAMMAR.replace("\r\n", "\n"),
        }
    })
}

/// Chat Completions fallback function spec (only used on non-Responses providers).
pub fn function_fallback_spec() -> Value {
    json!({
        "type": "function",
        "name": "apply_patch",
        "description": "Apply a Codex-format patch (`*** Begin Patch ... *** End Patch`) to add, update, move, or delete workspace files.",
        "strict": false,
        "parameters": {
            "type": "object",
            "properties": {
                "input": {
                    "type": "string",
                    "description": "The full patch text starting with `*** Begin Patch` and ending with `*** End Patch`."
                }
            },
            "required": ["input"],
            "additionalProperties": false
        }
    })
}

#[derive(Debug, Clone)]
enum Hunk {
    AddFile {
        path: String,
        contents: String,
    },
    DeleteFile {
        path: String,
    },
    UpdateFile {
        path: String,
        move_to: Option<String>,
        chunks: Vec<UpdateChunk>,
    },
}

#[derive(Debug, Clone)]
struct UpdateChunk {
    change_context: Option<String>,
    old_lines: Vec<String>,
    new_lines: Vec<String>,
    is_end_of_file: bool,
}

pub struct CodexPatchOutcome {
    pub model_output: String,
    pub summary: String,
    pub added: Vec<String>,
    pub modified: Vec<String>,
    pub deleted: Vec<String>,
    pub records: Vec<FileEditRecord>,
}

/// Detect shell heredoc `apply_patch` invocations (e.g. `apply_patch <<'EOF'\n*** Begin Patch...`
/// or `cd sub && apply_patch <<'EOF'\n...`) matching `codex-rs/apply-patch/src/invocation.rs`.
pub fn try_extract_shell_apply_patch(cmd: &str) -> Option<(Option<String>, String)> {
    let normalized = cmd.replace("\r\n", "\n");
    let first_line_end = normalized.find('\n')?;
    let header = normalized[..first_line_end].trim();
    let rest = &normalized[first_line_end + 1..];

    let (cd_dir, after_cd) = if let Some(idx) = header.find("&&") {
        let left = header[..idx].trim();
        let right = header[idx + 2..].trim();
        let dir = left.strip_prefix("cd ")?.trim();
        let unquoted = dir.trim_matches('\'').trim_matches('"').to_owned();
        (Some(unquoted), right)
    } else {
        (None, header)
    };

    let after_cmd = after_cd
        .strip_prefix("apply_patch")
        .or_else(|| after_cd.strip_prefix("applypatch"))?
        .trim_start();
    let delim_raw = after_cmd.strip_prefix("<<")?.trim();
    let delim = delim_raw
        .trim_start_matches('-')
        .trim()
        .trim_matches('\'')
        .trim_matches('"');
    if delim.is_empty() {
        return None;
    }

    let mut body_lines = Vec::new();
    let mut found_end = false;
    for line in rest.lines() {
        if line.trim() == delim {
            found_end = true;
            break;
        }
        body_lines.push(line);
    }
    if !found_end {
        return None;
    }
    let body = body_lines.join("\n");
    if !body.contains("*** Begin Patch") {
        return None;
    }
    Some((cd_dir, body))
}

/// Parse and atomically apply a Codex-format patch under `root`, formatting
/// exact Codex model-facing output (`Exit code: 0\nWall time: ... seconds\nOutput:\n...`).
pub fn apply_codex_patch(
    root: &Path,
    patch_text: &str,
    truncation: TruncationPolicy,
) -> Result<CodexPatchOutcome> {
    let started = Instant::now();
    if patch_text.len() > 2 * 1024 * 1024 {
        return Err(Fault::invalid("patch exceeds 2 MiB limit"));
    }
    let hunks = parse_codex_patch(patch_text)?;
    if hunks.len() > 64 {
        return Err(Fault::invalid("patch exceeds the file operation limit"));
    }

    const MAX_FILE: usize = 2 * 1024 * 1024;
    let root = dunce::canonicalize(root).map_err(Fault::internal)?;
    let mut records = Vec::new();
    let mut added = Vec::new();
    let mut modified = Vec::new();
    let mut deleted = Vec::new();

    let read = |rel: &str| -> Result<Option<Vec<u8>>> {
        let target = root.join(paths::relative(rel)?);
        match std::fs::symlink_metadata(&target) {
            Ok(_) => crate::files::workspace::read_scoped(&root, &target, MAX_FILE).map(Some),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(Fault::internal(error)),
        }
    };
    let mut stage =
        |rel_path: String, before: Option<Vec<u8>>, after: Option<Vec<u8>>| -> Result<()> {
            if after.as_ref().is_some_and(|bytes| bytes.len() > MAX_FILE) {
                return Err(Fault::invalid("patch result exceeds 2 MiB limit"));
            }
            let action = match (&before, &after) {
                (Some(_), None) => "delete",
                (None, Some(_)) => "add",
                _ => "update",
            };
            records.push(FileEditRecord {
                rel_path,
                before,
                after,
                action: action.to_owned(),
            });
            Ok(())
        };
    for hunk in hunks {
        match hunk {
            Hunk::AddFile { path, contents } => {
                let before = read(&path)?;
                added.push(path.clone());
                stage(path, before, Some(contents.into_bytes()))?;
            }
            Hunk::DeleteFile { path } => {
                let before = read(&path)?.ok_or_else(|| Fault::missing("patch source file"))?;
                deleted.push(path.clone());
                stage(path, Some(before), None)?;
            }
            Hunk::UpdateFile {
                path,
                move_to,
                chunks,
            } => {
                let original = read(&path)?.ok_or_else(|| Fault::missing("patch source file"))?;
                let text = std::str::from_utf8(&original)
                    .map_err(|_| Fault::invalid("patch source must be UTF-8"))?;
                let updated = if chunks.is_empty() {
                    text.to_owned()
                } else {
                    derive_updated_contents(text, &chunks, &path)?
                }
                .into_bytes();
                if let Some(dest) = move_to.filter(|dest| dest != &path) {
                    let before = read(&dest)?;
                    modified.push(dest.clone());
                    stage(dest, before, Some(updated))?;
                    stage(path, Some(original), None)?;
                } else {
                    modified.push(path.clone());
                    stage(path, Some(original), Some(updated))?;
                }
            }
        }
    }
    crate::files::patch::apply_changes(&root, &records)?;

    // Exact Codex `print_summary` ordering: A -> M -> D
    let mut summary = String::from("Success. Updated the following files:\n");
    for p in &added {
        summary.push_str(&format!("A {p}\n"));
    }
    for p in &modified {
        summary.push_str(&format!("M {p}\n"));
    }
    for p in &deleted {
        summary.push_str(&format!("D {p}\n"));
    }

    let duration_secs = ((started.elapsed().as_secs_f32()) * 10.0).round() / 10.0;
    let truncated_summary = truncate_text(&summary, truncation);
    let was_truncated = truncated_summary.len() != summary.len();
    let model_output = if was_truncated {
        let total_lines = summary.lines().count();
        format!(
            "Exit code: 0\nWall time: {duration_secs} seconds\nTotal output lines: {total_lines}\nOutput:\n{truncated_summary}"
        )
    } else {
        format!("Exit code: 0\nWall time: {duration_secs} seconds\nOutput:\n{summary}")
    };

    Ok(CodexPatchOutcome {
        model_output,
        summary,
        added,
        modified,
        deleted,
        records,
    })
}

fn parse_codex_patch(raw: &str) -> Result<Vec<Hunk>> {
    let normalized = raw.replace("\r\n", "\n");
    let mut lines: Vec<&str> = normalized.trim().lines().collect();
    // Lenient heredoc unwrapping matching `apply-patch/src/parser.rs`
    if lines.len() >= 4 {
        let first = lines[0].trim();
        let last = lines[lines.len() - 1].trim();
        if matches!(first, "<<EOF" | "<<'EOF'" | "<<\"EOF\"") && last == "EOF" {
            lines = lines[1..lines.len() - 1].to_vec();
        }
    }
    if lines.first().map(|s| s.trim()) != Some("*** Begin Patch") {
        return Err(Fault::invalid(
            "apply_patch verification failed: The first line of the patch must be '*** Begin Patch'",
        ));
    }
    if lines.last().map(|s| s.trim()) != Some("*** End Patch") {
        return Err(Fault::invalid(
            "apply_patch verification failed: The last line of the patch must be '*** End Patch'",
        ));
    }

    let body = &lines[1..lines.len() - 1];
    let mut idx = 0usize;
    let mut hunks = Vec::new();
    let mut seen_paths: HashSet<String> = HashSet::new();

    while idx < body.len() {
        let line = body[idx].trim();
        if line.is_empty() {
            idx += 1;
            continue;
        }
        if let Some(path) = line.strip_prefix("*** Add File:") {
            let path = path.trim().to_owned();
            if path.is_empty() || !seen_paths.insert(path.clone()) {
                return Err(Fault::invalid(format!(
                    "apply_patch verification failed: invalid or duplicate path '{path}'"
                )));
            }
            idx += 1;
            let mut contents = String::new();
            while idx < body.len() && !body[idx].starts_with("*** ") {
                let raw_line = body[idx];
                let Some(stripped) = raw_line.strip_prefix('+') else {
                    return Err(Fault::invalid(format!(
                        "apply_patch verification failed: Add File line must start with '+': {raw_line}"
                    )));
                };
                contents.push_str(stripped);
                contents.push('\n');
                idx += 1;
            }
            hunks.push(Hunk::AddFile { path, contents });
        } else if let Some(path) = line.strip_prefix("*** Delete File:") {
            let path = path.trim().to_owned();
            if path.is_empty() || !seen_paths.insert(path.clone()) {
                return Err(Fault::invalid(format!(
                    "apply_patch verification failed: invalid or duplicate path '{path}'"
                )));
            }
            idx += 1;
            hunks.push(Hunk::DeleteFile { path });
        } else if let Some(path) = line.strip_prefix("*** Update File:") {
            let path = path.trim().to_owned();
            if path.is_empty() || !seen_paths.insert(path.clone()) {
                return Err(Fault::invalid(format!(
                    "apply_patch verification failed: invalid or duplicate path '{path}'"
                )));
            }
            idx += 1;
            let move_to = if idx < body.len() {
                if let Some(dest) = body[idx].trim().strip_prefix("*** Move to:") {
                    idx += 1;
                    let d = dest.trim().to_owned();
                    if !d.is_empty() {
                        seen_paths.insert(d.clone());
                        Some(d)
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            };

            let mut chunks = Vec::new();
            let mut first_chunk = true;
            while idx < body.len() && !body[idx].starts_with("*** ") {
                if body[idx].trim().is_empty() && first_chunk {
                    idx += 1;
                    continue;
                }
                let change_context = if body[idx] == "@@" {
                    idx += 1;
                    None
                } else if let Some(ctx) = body[idx].strip_prefix("@@ ") {
                    idx += 1;
                    Some(ctx.to_owned())
                } else if first_chunk {
                    None
                } else {
                    return Err(Fault::invalid(format!(
                        "apply_patch verification failed: expected '@@' chunk header, found '{}'",
                        body[idx]
                    )));
                };
                first_chunk = false;

                let mut old_lines = Vec::new();
                let mut new_lines = Vec::new();
                let mut is_end_of_file = false;
                while idx < body.len() {
                    let l = body[idx];
                    if l == "*** End of File" {
                        is_end_of_file = true;
                        idx += 1;
                        break;
                    }
                    if l.starts_with("*** ") || l == "@@" || l.starts_with("@@ ") {
                        break;
                    }
                    if l.is_empty() {
                        old_lines.push(String::new());
                        new_lines.push(String::new());
                    } else if let Some(rest) = l.strip_prefix(' ') {
                        old_lines.push(rest.to_owned());
                        new_lines.push(rest.to_owned());
                    } else if let Some(rest) = l.strip_prefix('-') {
                        old_lines.push(rest.to_owned());
                    } else if let Some(rest) = l.strip_prefix('+') {
                        new_lines.push(rest.to_owned());
                    } else {
                        return Err(Fault::invalid(format!(
                            "apply_patch verification failed: unexpected line in update chunk: '{l}'"
                        )));
                    }
                    idx += 1;
                }
                chunks.push(UpdateChunk {
                    change_context,
                    old_lines,
                    new_lines,
                    is_end_of_file,
                });
            }
            if chunks.is_empty() && move_to.is_none() {
                return Err(Fault::invalid(format!(
                    "apply_patch verification failed: Update File '{path}' has no chunks"
                )));
            }
            hunks.push(Hunk::UpdateFile {
                path,
                move_to,
                chunks,
            });
        } else {
            return Err(Fault::invalid(format!(
                "apply_patch verification failed: unexpected hunk header '{line}'"
            )));
        }
    }

    if hunks.is_empty() {
        return Err(Fault::invalid(
            "apply_patch verification failed: patch contains no file operations",
        ));
    }
    Ok(hunks)
}

fn derive_updated_contents(original: &str, chunks: &[UpdateChunk], path: &str) -> Result<String> {
    let default_ending = if original.contains("\r\n") { "\r\n" } else { "\n" };
    let mut orig_lines: Vec<String> = original
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l).to_owned())
        .collect();
    if orig_lines.last().is_some_and(String::is_empty) {
        orig_lines.pop();
    }

    let mut replacements: Vec<(usize, usize, Vec<String>)> = Vec::new();
    let mut line_index = 0usize;

    for chunk in chunks {
        if let Some(ctx) = &chunk.change_context {
            let needle = vec![ctx.clone()];
            if let Some(found) = seek_sequence(&orig_lines, &needle, line_index, false) {
                line_index = found + 1;
            } else {
                return Err(Fault::invalid(format!(
                    "apply_patch verification failed: Failed to find context '{ctx}' in {path}"
                )));
            }
        }
        if chunk.old_lines.is_empty() {
            let insert_at = orig_lines.len();
            replacements.push((insert_at, 0, chunk.new_lines.clone()));
            continue;
        }
        let mut pattern = chunk.old_lines.as_slice();
        let mut new_slice = chunk.new_lines.as_slice();
        let mut found = seek_sequence(&orig_lines, pattern, line_index, chunk.is_end_of_file);
        if found.is_none() && pattern.last().is_some_and(String::is_empty) {
            pattern = &pattern[..pattern.len() - 1];
            if new_slice.last().is_some_and(String::is_empty) {
                new_slice = &new_slice[..new_slice.len() - 1];
            }
            found = seek_sequence(&orig_lines, pattern, line_index, chunk.is_end_of_file);
        }
        let Some(start) = found else {
            return Err(Fault::invalid(format!(
                "apply_patch verification failed: Failed to find expected lines in {path}:\n{}",
                chunk.old_lines.join("\n")
            )));
        };
        replacements.push((start, pattern.len(), new_slice.to_vec()));
        line_index = start + pattern.len();
    }

    replacements.sort_by_key(|(start, _, _)| *start);
    let mut out_lines = orig_lines;
    for (start, old_len, new_lines) in replacements.into_iter().rev() {
        out_lines.splice(start..start + old_len, new_lines);
    }

    let mut result = out_lines.join(default_ending);
    if !result.ends_with(default_ending) {
        result.push_str(default_ending);
    }
    Ok(result)
}

/// Exact 4-pass Codex fuzzy sequence search (`codex-rs/apply-patch/src/seek_sequence.rs`).
fn seek_sequence(lines: &[String], pattern: &[String], start: usize, eof: bool) -> Option<usize> {
    if pattern.is_empty() {
        return Some(start);
    }
    if pattern.len() > lines.len() {
        return None;
    }
    let search_start = if eof && lines.len() >= pattern.len() {
        lines.len() - pattern.len()
    } else {
        start
    };
    let last_possible = lines.len() - pattern.len();

    let passes: [fn(&str, &str) -> bool; 4] = [
        |a, b| a == b,
        |a, b| a.trim_end() == b.trim_end(),
        |a, b| a.trim() == b.trim(),
        |a, b| normalize_unicode_punct(a) == normalize_unicode_punct(b),
    ];

    for cmp in passes {
        for i in search_start..=last_possible {
            if (0..pattern.len()).all(|j| cmp(&lines[i + j], &pattern[j])) {
                return Some(i);
            }
        }
        if eof && search_start > start {
            for i in start..search_start {
                if (0..pattern.len()).all(|j| cmp(&lines[i + j], &pattern[j])) {
                    return Some(i);
                }
            }
        }
    }
    None
}

fn normalize_unicode_punct(s: &str) -> String {
    s.trim()
        .chars()
        .map(|c| match c {
            '\u{2010}'..='\u{2015}' | '\u{2212}' => '-',
            '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' => '\'',
            '\u{201C}' | '\u{201D}' | '\u{201E}' | '\u{201F}' => '"',
            '\u{00A0}' | '\u{2002}'..='\u{200A}' | '\u{202F}' | '\u{205F}' | '\u{3000}' => ' ',
            other => other,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(windows, unix))]
    #[test]
    fn refuses_writes_below_a_linked_directory() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("project");
        let outside = temp.path().join("outside");
        std::fs::create_dir(&root)?;
        std::fs::create_dir(&outside)?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, root.join("link"))?;
        #[cfg(windows)]
        {
            let cmd = crate::process::windows_system_dir()?.join("cmd.exe");
            let result = std::process::Command::new(cmd).current_dir(temp.path())
                .args(["/d", "/c", "mklink", "/J", r"project\link", "outside"]).output()?;
            anyhow::ensure!(result.status.success(), "could not create fixture junction");
        }
        let patch = "*** Begin Patch\n*** Add File: valid.txt\n+hello\n*** Add File: link/new.txt\n+hello\n*** End Patch";
        assert!(apply_codex_patch(&root, patch, TruncationPolicy::default()).is_err());
        assert!(!root.join("valid.txt").exists());
        assert!(!outside.join("new.txt").exists());
        Ok(())
    }

    #[test]
    fn rejects_unscoped_destinations_and_preserves_prior_files() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("project");
        std::fs::create_dir(&root)?;
        let patch = "*** Begin Patch\n*** Add File: valid.txt\n+hello\n*** Add File: ../outside.txt\n+hello\n*** End Patch";
        assert!(apply_codex_patch(&root, patch, TruncationPolicy::default()).is_err());
        assert!(!root.join("valid.txt").exists());
        assert!(!temp.path().join("outside.txt").exists());
        Ok(())
    }

    #[test]
    fn fuzzy_matches_unicode_and_formats_codex_output() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("hello.txt"),
            "const msg = \u{201C}hello\u{201D};\nconst b = 1;\n",
        )
        .unwrap();

        let patch = "*** Begin Patch\n*** Update File: hello.txt\n@@\n-const msg = \"hello\";\n+const msg = \"world\";\n const b = 1;\n*** Add File: extra.txt\n+line1\n*** End Patch";
        let outcome = apply_codex_patch(tmp.path(), patch, TruncationPolicy::default()).unwrap();
        assert!(outcome.model_output.starts_with("Exit code: 0\nWall time:"));
        assert!(outcome.model_output.contains("Success. Updated the following files:\nA extra.txt\nM hello.txt\n"));
        assert_eq!(
            std::fs::read_to_string(tmp.path().join("hello.txt")).unwrap(),
            "const msg = \"world\";\nconst b = 1;\n"
        );
    }

    #[test]
    fn extracts_shell_heredoc_apply_patch() {
        let cmd = "cd sub && apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch\nEOF";
        let (dir, body) = try_extract_shell_apply_patch(cmd).unwrap();
        assert_eq!(dir.as_deref(), Some("sub"));
        assert!(body.starts_with("*** Begin Patch"));
    }
}
