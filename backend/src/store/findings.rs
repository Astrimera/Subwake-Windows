//! Structured Code Review Finding Ledger (`review_findings`) for enforcing verifiable
//! 2-round review gates: every blocking finding has a stable code (`F-01`, `F-02`, ...),
//! requires an explicit resolution note (`处理：...`), and final acceptance binds a real
//! Git HEAD commit SHA so unchanged commits cannot rubber-stamp unresolved blocking items.

use super::Store;
use crate::error::Result;
use crate::types::{id, nonempty, now};
use serde::{Deserialize, Serialize};
use sqlx::SqliteConnection;
use std::path::Path;

#[derive(Clone, Debug, Serialize, Deserialize, sqlx::FromRow)]
pub struct ReviewFinding {
    pub id: String,
    pub task_id: String,
    pub finding_code: String,
    pub severity: String, // "blocking" | "major" | "minor"
    pub location: String,
    pub summary: String,
    pub status: String, // "open" | "resolved" | "deferred" | "false_positive"
    pub resolution_note: Option<String>,
    pub resolved_commit: Option<String>,
    pub round: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct FindingDraft {
    pub code: String,
    pub severity: String,
    #[serde(default)]
    pub location: String,
    pub summary: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct FindingResolution {
    pub code: String,
    pub status: String, // "resolved" | "deferred" | "false_positive"
    pub note: String,
}

/// Parses structured finding lines from review replies:
/// Example: `[F-01][blocking] backend/src/foo.rs:42 - Unchecked unwrap on user input`
pub fn parse_findings_from_text(text: &str) -> Vec<FindingDraft> {
    let mut out = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim().trim_start_matches(['-', '*', ' ']).trim();
        if !trimmed.starts_with('[') {
            continue;
        }
        let Some(end_code) = trimmed.find(']') else {
            continue;
        };
        let code = trimmed[1..end_code].trim();
        if !code.starts_with("F-") && !code.starts_with("f-") {
            continue;
        }
        let rest = trimmed[end_code + 1..].trim();
        if !rest.starts_with('[') {
            continue;
        }
        let Some(end_sev) = rest.find(']') else {
            continue;
        };
        let raw_sev = rest[1..end_sev].trim().to_ascii_lowercase();
        let severity = match raw_sev.as_str() {
            "blocking" | "blocker" | "critical" | "high" | "p0" => "blocking",
            "major" | "medium" | "p1" => "major",
            "minor" | "low" | "nit" | "p2" => "minor",
            _ => continue,
        };
        let body = rest[end_sev + 1..].trim();
        if body.is_empty() {
            continue;
        }
        let (location, summary) = if let Some((loc, sum)) = body.split_once(" - ") {
            (loc.trim().to_owned(), sum.trim().to_owned())
        } else if let Some((loc, sum)) = body.split_once("：") {
            (loc.trim().to_owned(), sum.trim().to_owned())
        } else {
            (String::new(), body.to_owned())
        };
        if !summary.is_empty() {
            out.push(FindingDraft {
                code: code.to_ascii_uppercase(),
                severity: severity.into(),
                location,
                summary,
            });
        }
    }
    out
}

/// Parses resolution entries from follow-up / review notes:
/// Example: `处理：F-01 已修复，补充了空值检查与回归测试` or `Resolution: F-01 resolved - ...`
pub fn parse_resolutions_from_text(text: &str) -> Vec<FindingResolution> {
    let mut out = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim().trim_start_matches(['-', '*', ' ']).trim();
        let rest = trimmed
            .strip_prefix("处理：")
            .or_else(|| trimmed.strip_prefix("处理:"))
            .or_else(|| trimmed.strip_prefix("Resolution:"))
            .or_else(|| trimmed.strip_prefix("resolution:"));
        let Some(rest) = rest.map(str::trim) else {
            continue;
        };
        let mut parts = rest.splitn(2, |c: char| c.is_whitespace() || c == ':' || c == '：');
        let raw_code = parts
            .next()
            .unwrap_or("")
            .trim_matches(['[', ']', '(', ')']);
        let note = parts.next().unwrap_or("").trim();
        if !(raw_code.starts_with("F-") || raw_code.starts_with("f-")) || note.is_empty() {
            continue;
        }
        let lower = note.to_ascii_lowercase();
        let status = if lower.contains("误报") || lower.contains("false_positive") || lower.contains("false positive") {
            "false_positive"
        } else if lower.contains("延期") || lower.contains("deferred") || lower.contains("defer") {
            "deferred"
        } else {
            "resolved"
        };
        out.push(FindingResolution {
            code: raw_code.to_ascii_uppercase(),
            status: status.into(),
            note: note.to_owned(),
        });
    }
    out
}

/// Reads current Git HEAD SHA inside `workspace` if it is a Git repository.
/// Uses a fast pure-Rust `.git/HEAD` lookup first (works even without `git` on `PATH`)
/// and falls back to `git rev-parse HEAD` for packed refs / worktrees / parent repos.
pub fn workspace_git_head(workspace: &Path) -> Option<String> {
    if let Some(sha) = read_git_head_fast(workspace) {
        return Some(sha);
    }
    let mut cmd = std::process::Command::new("git");
    cmd.args(["rev-parse", "HEAD"])
        .current_dir(workspace)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    normalize_git_sha(&String::from_utf8_lossy(&output.stdout))
}

fn read_git_head_fast(workspace: &Path) -> Option<String> {
    let git_dir = workspace.join(".git");
    let head_raw = std::fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let trimmed = head_raw.trim();
    if let Some(sha) = normalize_git_sha(trimmed) {
        return Some(sha);
    }
    let rel_ref = trimmed.strip_prefix("ref:")?.trim();
    if rel_ref.contains("..") || rel_ref.starts_with('/') || rel_ref.starts_with('\\') {
        return None;
    }
    if let Ok(ref_val) = std::fs::read_to_string(git_dir.join(rel_ref))
        && let Some(sha) = normalize_git_sha(&ref_val)
    {
        return Some(sha);
    }
    if let Ok(packed) = std::fs::read_to_string(git_dir.join("packed-refs")) {
        for line in packed.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') || line.starts_with('^') {
                continue;
            }
            if let Some((sha_part, name_part)) = line.split_once(' ')
                && name_part.trim() == rel_ref
                && let Some(sha) = normalize_git_sha(sha_part)
            {
                return Some(sha);
            }
        }
    }
    None
}

fn normalize_git_sha(raw: &str) -> Option<String> {
    let sha = raw.trim();
    if sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(sha.to_ascii_lowercase())
    } else {
        None
    }
}

pub(crate) async fn record_parsed_findings(
    db: &mut SqliteConnection,
    task_id: &str,
    round: i64,
    text: &str,
) -> Result<usize> {
    let drafts = parse_findings_from_text(text);
    if drafts.is_empty() {
        return Ok(0);
    }
    let ts = now();
    let mut count = 0usize;
    for item in drafts {
        sqlx::query(
            "INSERT INTO review_findings
             (id, task_id, finding_code, severity, location, summary, status, round, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
             ON CONFLICT(task_id, finding_code) DO UPDATE SET
                 severity=excluded.severity,
                 location=CASE WHEN excluded.location <> '' THEN excluded.location ELSE review_findings.location END,
                 summary=excluded.summary,
                 round=excluded.round,
                 updated_at=excluded.updated_at",
        )
        .bind(id())
        .bind(task_id)
        .bind(&item.code)
        .bind(&item.severity)
        .bind(&item.location)
        .bind(&item.summary)
        .bind(round.max(1))
        .bind(ts)
        .bind(ts)
        .execute(&mut *db)
        .await?;
        count += 1;
    }
    Ok(count)
}

pub(crate) async fn apply_resolutions_in_tx(
    db: &mut SqliteConnection,
    task_id: &str,
    text: &str,
    commit_sha: Option<&str>,
) -> Result<usize> {
    let resolutions = parse_resolutions_from_text(text);
    if resolutions.is_empty() {
        return Ok(0);
    }
    let ts = now();
    let mut updated = 0usize;
    for res in resolutions {
        nonempty(&res.note, 2000, "finding resolution")?;
        let rows = sqlx::query(
            "UPDATE review_findings
             SET status = ?, resolution_note = ?, resolved_commit = COALESCE(?, resolved_commit), updated_at = ?
             WHERE task_id = ? AND finding_code = ?",
        )
        .bind(&res.status)
        .bind(&res.note)
        .bind(commit_sha)
        .bind(ts)
        .bind(task_id)
        .bind(&res.code)
        .execute(&mut *db)
        .await?
        .rows_affected();
        updated += rows as usize;
    }
    Ok(updated)
}

pub(crate) async fn open_blocking_findings(
    db: &mut SqliteConnection,
    task_id: &str,
) -> Result<Vec<ReviewFinding>> {
    Ok(sqlx::query_as(
        "SELECT * FROM review_findings
         WHERE task_id = ? AND severity = 'blocking' AND status = 'open'
         ORDER BY finding_code ASC",
    )
    .bind(task_id)
    .fetch_all(&mut *db)
    .await?)
}

impl Store {
    pub async fn review_findings(&self, task_id: &str) -> Result<Vec<ReviewFinding>> {
        Ok(sqlx::query_as(
            "SELECT * FROM review_findings WHERE task_id = ? ORDER BY finding_code ASC",
        )
        .bind(task_id)
        .fetch_all(&self.pool)
        .await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_findings_and_resolutions() {
        let review = "\
            - [F-01][blocking] backend/src/http.rs:95 - Missing constant-time check\n\
            - [F-02][minor] desktop/App.tsx:12 - Unused helper\n";
        let findings = parse_findings_from_text(review);
        assert_eq!(findings.len(), 2);
        assert_eq!(findings[0].code, "F-01");
        assert_eq!(findings[0].severity, "blocking");
        assert_eq!(findings[0].location, "backend/src/http.rs:95");

        let fix = "处理：F-01 已改用 subtle::ConstantTimeEq 并补充单测\n处理：F-02 延期至下个清理 PR";
        let res = parse_resolutions_from_text(fix);
        assert_eq!(res.len(), 2);
        assert_eq!(res[0].code, "F-01");
        assert_eq!(res[0].status, "resolved");
        assert_eq!(res[1].code, "F-02");
        assert_eq!(res[1].status, "deferred");
    }
}
