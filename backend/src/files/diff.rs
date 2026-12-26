//! Pure-Rust unified diff generator for `TurnDiffTracker`.
//!
//! Computes compact unified diffs (`--- a/path`, `+++ b/path`, `@@ ... @@`)
//! between pre-edit and post-edit CAS snapshots without shelling out to `git`.

use serde::Serialize;

const MAX_INDEXED_LINES: usize = 100_000;
const MAX_DIFF_BYTES: usize = 256 * 1024;

#[derive(Clone, Debug, Serialize)]
pub struct FileDiff {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_root: Option<String>,
    pub path: String,
    pub status: String, // "added" | "modified" | "deleted"
    pub lines_added: usize,
    pub lines_removed: usize,
    pub unified_diff: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct TurnDiffSummary {
    pub run_id: String,
    pub files: Vec<FileDiff>,
    pub total_added: usize,
    pub total_removed: usize,
    pub unified_diff: String,
}

/// Produce a unified diff between `before` and `after` UTF-8 text (or empty
/// slices for added/deleted files). Falls back to a concise summary when files
/// exceed the line budget to keep diff computation fast and bounded.
pub fn unified_file_diff(path: &str, before: Option<&[u8]>, after: Option<&[u8]>) -> FileDiff {
    let status = match (before, after) {
        (None, Some(_)) => "added",
        (Some(_), None) => "deleted",
        _ => "modified",
    };
    let old_text = before.and_then(|b| std::str::from_utf8(b).ok());
    let new_text = after.and_then(|b| std::str::from_utf8(b).ok());
    if (before.is_some() && old_text.is_none()) || (after.is_some() && new_text.is_none()) {
        return FileDiff {
            workspace_root: None,
            path: path.to_owned(),
            status: status.to_owned(),
            lines_added: 0,
            lines_removed: 0,
            unified_diff: format!("Binary files a/{path} and b/{path} differ\n"),
        };
    }

    let old = old_text.unwrap_or("");
    let new = new_text.unwrap_or("");
    // A file of tiny lines can require many times its own size in slices
    // and LCS operations. Count the changed region without indexing it.
    if old.len().saturating_add(new.len()) > MAX_INDEXED_LINES {
        let m = old.lines().count();
        let n = new.lines().count();
        if m + n > MAX_INDEXED_LINES {
            let prefix = old
                .lines()
                .zip(new.lines())
                .take_while(|(a, b)| a == b)
                .count();
            let suffix = old
                .lines()
                .rev()
                .zip(new.lines().rev())
                .take(m.min(n) - prefix)
                .take_while(|(a, b)| a == b)
                .count();
            return FileDiff {
                workspace_root: None,
                path: path.into(),
                status: status.into(),
                lines_added: n - prefix - suffix,
                lines_removed: m - prefix - suffix,
                unified_diff: format!("... {path} (large file, diff truncated)\n"),
            };
        }
    }
    let old_lines: Vec<&str> = old.lines().collect();
    let new_lines: Vec<&str> = new.lines().collect();

    if old_lines == new_lines {
        return FileDiff {
            workspace_root: None,
            path: path.to_owned(),
            status: status.to_owned(),
            lines_added: 0,
            lines_removed: 0,
            unified_diff: if before == after {
                String::new()
            } else if before.is_none() || after.is_none() {
                format!("Empty file {status}: {path}\n")
            } else {
                format!("Line endings changed: {path}\n")
            },
        };
    }

    let mut out = String::new();
    let a_header = if before.is_none() {
        "/dev/null".to_owned()
    } else {
        format!("a/{path}")
    };
    let b_header = if after.is_none() {
        "/dev/null".to_owned()
    } else {
        format!("b/{path}")
    };
    out.push_str(&format!("--- {a_header}\n+++ {b_header}\n"));

    // Fast prefix/suffix trim before LCS so typical small edits in big files stay O(changed^2).
    let mut prefix = 0;
    while prefix < old_lines.len()
        && prefix < new_lines.len()
        && old_lines[prefix] == new_lines[prefix]
    {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < (old_lines.len() - prefix)
        && suffix < (new_lines.len() - prefix)
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }

    let old_mid = &old_lines[prefix..old_lines.len() - suffix];
    let new_mid = &new_lines[prefix..new_lines.len() - suffix];

    let mut ops: Vec<(char, &str)> = Vec::new();
    if old_mid.len().saturating_mul(new_mid.len()) <= 400_000 {
        // Exact DP LCS on the changed middle window.
        let m = old_mid.len();
        let n = new_mid.len();
        let mut dp = vec![0u32; (m + 1) * (n + 1)];
        let stride = n + 1;
        for i in (0..m).rev() {
            for j in (0..n).rev() {
                dp[i * stride + j] = if old_mid[i] == new_mid[j] {
                    dp[(i + 1) * stride + (j + 1)] + 1
                } else {
                    dp[(i + 1) * stride + j].max(dp[i * stride + (j + 1)])
                };
            }
        }
        let (mut i, mut j) = (0, 0);
        while i < m && j < n {
            if old_mid[i] == new_mid[j] {
                ops.push((' ', old_mid[i]));
                i += 1;
                j += 1;
            } else if dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)] {
                ops.push(('-', old_mid[i]));
                i += 1;
            } else {
                ops.push(('+', new_mid[j]));
                j += 1;
            }
        }
        while i < m {
            ops.push(('-', old_mid[i]));
            i += 1;
        }
        while j < n {
            ops.push(('+', new_mid[j]));
            j += 1;
        }
    } else {
        for &l in old_mid {
            ops.push(('-', l));
        }
        for &l in new_mid {
            ops.push(('+', l));
        }
    }

    let lines_added = ops.iter().filter(|(k, _)| *k == '+').count();
    let lines_removed = ops.iter().filter(|(k, _)| *k == '-').count();

    let ctx_before_start = prefix.saturating_sub(3);
    let ctx_after_end = (old_lines.len() - suffix + 3).min(old_lines.len());
    let old_start = ctx_before_start + 1;
    let new_start = ctx_before_start + 1;
    let old_count = (prefix - ctx_before_start) + old_mid.len() + (ctx_after_end - (old_lines.len() - suffix));
    let new_count = (prefix - ctx_before_start) + new_mid.len() + (ctx_after_end - (old_lines.len() - suffix));
    out.push_str(&format!(
        "@@ -{},{} +{},{} @@\n",
        if old_count == 0 { 0 } else { old_start },
        old_count,
        if new_count == 0 { 0 } else { new_start },
        new_count
    ));
    const MAX_DIFF_LINES: usize = 600;
    let leading = old_lines[ctx_before_start..prefix]
        .iter()
        .map(|line| (' ', *line));
    let trailing = old_lines[old_lines.len() - suffix..ctx_after_end]
        .iter()
        .map(|line| (' ', *line));
    for (idx, (kind, line)) in leading.chain(ops).chain(trailing).enumerate() {
        if idx >= MAX_DIFF_LINES || out.len() + line.len() + 2 > MAX_DIFF_BYTES - 32 {
            out.push_str("... (diff truncated)\n");
            break;
        }
        out.push(kind);
        out.push_str(line);
        out.push('\n');
    }

    FileDiff {
        workspace_root: None,
        path: path.to_owned(),
        status: status.to_owned(),
        lines_added,
        lines_removed,
        unified_diff: out,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_bounds_long_lines_and_many_tiny_lines_without_losing_counts() {
        let text = "行".repeat(MAX_DIFF_BYTES);
        let diff = unified_file_diff("long", None, Some(text.as_bytes()));
        assert_eq!(diff.lines_added, 1);
        assert!(
            diff.unified_diff.contains("truncated") && diff.unified_diff.len() <= MAX_DIFF_BYTES
        );
        let prefix = "\n".repeat(MAX_INDEXED_LINES);
        let old = format!("{prefix}old\nend");
        let new = format!("{prefix}new\nmore\nend");
        let diff = unified_file_diff("many", Some(old.as_bytes()), Some(new.as_bytes()));
        assert_eq!((diff.lines_added, diff.lines_removed), (2, 1));
        assert!(diff.unified_diff.contains("truncated"));
        assert!(
            !unified_file_diff("lf", Some(b"data\r\n"), Some(b"data\n"))
                .unified_diff
                .is_empty()
        );
    }

    #[test]
    fn computes_unified_diff_with_line_counts() {
        let diff = unified_file_diff(
            "src/lib.rs",
            Some(b"fn a() {}\nfn b() { 1 }\nfn c() {}\n"),
            Some(b"fn a() {}\nfn b() { 2 }\nfn d() {}\nfn c() {}\n"),
        );
        assert_eq!(diff.status, "modified");
        assert_eq!(diff.lines_added, 2);
        assert_eq!(diff.lines_removed, 1);
        assert!(diff.unified_diff.contains("-fn b() { 1 }"));
        assert!(diff.unified_diff.contains("+fn b() { 2 }"));
        assert!(diff.unified_diff.contains("+fn d() {}"));
    }
}
