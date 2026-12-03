//! Pure-Rust unified diff generator for `TurnDiffTracker`.
//!
//! Computes compact unified diffs (`--- a/path`, `+++ b/path`, `@@ ... @@`)
//! between pre-edit and post-edit CAS snapshots without shelling out to `git`.

use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
pub struct FileDiff {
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
            path: path.to_owned(),
            status: status.to_owned(),
            lines_added: 0,
            lines_removed: 0,
            unified_diff: format!("Binary files a/{path} and b/{path} differ\n"),
        };
    }

    let old_lines: Vec<&str> = old_text.unwrap_or("").lines().collect();
    let new_lines: Vec<&str> = new_text.unwrap_or("").lines().collect();

    if old_lines == new_lines {
        return FileDiff {
            path: path.to_owned(),
            status: status.to_owned(),
            lines_added: 0,
            lines_removed: 0,
            unified_diff: String::new(),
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
    for line in &old_lines[ctx_before_start..prefix] {
        out.push(' ');
        out.push_str(line);
        out.push('\n');
    }
    const MAX_DIFF_LINES: usize = 600;
    for (idx, (kind, line)) in ops.iter().enumerate() {
        if idx >= MAX_DIFF_LINES {
            out.push_str(&format!("... ({} more diff lines truncated)\n", ops.len() - idx));
            break;
        }
        out.push(*kind);
        out.push_str(line);
        out.push('\n');
    }
    for line in &old_lines[old_lines.len() - suffix..ctx_after_end] {
        out.push(' ');
        out.push_str(line);
        out.push('\n');
    }

    FileDiff {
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
