//! External CLI / ACP (Agent Client Protocol) optional worker integration with
//! crash-safe `session/load` resumption before retry.

mod lifecycle;
mod protocol;

use crate::error::{Fault, Result};
use crate::store::{Store, emit};
use crate::types::{id, nonempty, now};
use serde::{Deserialize, Serialize};
use serde_json::json;

const VALID_KINDS: &[&str] = &["claude", "codex", "gemini", "opencode", "custom"];

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct AcpWorker {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub command: String,
    pub args_json: String,
    pub enabled: bool,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct AcpSessionRecord {
    pub task_id: String,
    pub worker_id: String,
    pub external_session_id: String,
    pub project_id: Option<String>,
    pub pending_prompt_hash: Option<String>,
    pub last_checkpoint: Option<String>,
    pub updated_at: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AcpWorkerInput {
    pub name: String,
    pub kind: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize)]
pub struct DetectedCliAgent {
    pub kind: String,
    pub name: String,
    pub command: String,
    pub available: bool,
}

/// Detects locally installed external coding CLI agents on PATH without executing user code.
pub fn detect_local_cli_agents() -> Vec<DetectedCliAgent> {
    let specs = [
        ("claude", "Claude Code CLI", "claude"),
        ("codex", "OpenAI Codex CLI", "codex"),
        ("gemini", "Gemini CLI", "gemini"),
        ("opencode", "OpenCode CLI", "opencode"),
    ];
    specs
        .into_iter()
        .map(|(kind, name, bin)| {
            let found = find_on_path(bin);
            let available = found.is_some();
            DetectedCliAgent {
                kind: kind.into(),
                name: name.into(),
                command: found.unwrap_or_else(|| bin.into()),
                available,
            }
        })
        .collect()
}

fn find_on_path(bin: &str) -> Option<String> {
    let path_var = std::env::var_os("PATH")?;
    let exts: &[&str] = if cfg!(windows) {
        &["", ".exe", ".cmd", ".bat"]
    } else {
        &[""]
    };
    for dir in std::env::split_paths(&path_var) {
        for ext in exts {
            let candidate = dir.join(format!("{bin}{ext}"));
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    None
}

#[derive(Clone, Debug, Serialize)]
pub struct AcpTurnOutcome {
    pub external_session_id: String,
    pub resumed_existing_session: bool,
    pub output_text: String,
}

impl Store {
    pub async fn acp_workers(&self) -> Result<Vec<AcpWorker>> {
        Ok(
            sqlx::query_as("SELECT * FROM acp_workers ORDER BY updated_at DESC, id")
                .fetch_all(&self.pool)
                .await?,
        )
    }

    pub(crate) async fn enabled_acp_worker(&self, id: &str) -> Result<AcpWorker> {
        sqlx::query_as("SELECT * FROM acp_workers WHERE id=? AND enabled=1")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(|| Fault::missing("enabled ACP worker"))
    }

    pub async fn save_acp_worker(&self, input: AcpWorkerInput) -> Result<AcpWorker> {
        let kind = input.kind.trim().to_ascii_lowercase();
        if !VALID_KINDS.contains(&kind.as_str()) {
            return Err(Fault::invalid(
                "ACP worker kind must be claude, codex, gemini, opencode, or custom",
            ));
        }
        nonempty(&input.name, 120, "worker name")?;
        nonempty(&input.command, 512, "worker command")?;
        let ts = now();
        let mut tx = self.write().await?;
        let row: AcpWorker = sqlx::query_as(
            "INSERT INTO acp_workers (id, name, kind, command, args_json, enabled, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *",
        )
        .bind(id())
        .bind(input.name.trim())
        .bind(&kind)
        .bind(input.command.trim())
        .bind(serde_json::to_string(&input.args)?)
        .bind(if input.enabled { 1 } else { 0 })
        .bind(ts)
        .fetch_one(&mut *tx)
        .await?;
        emit(&mut tx, "acp_workers.changed", json!({"id": row.id})).await?;
        self.commit(tx).await?;
        Ok(row)
    }

    pub async fn delete_acp_worker(&self, worker_id: &str) -> Result<()> {
        let mut tx = self.write().await?;
        let rows = sqlx::query("DELETE FROM acp_workers WHERE id = ?")
            .bind(worker_id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        if rows == 0 {
            return Err(Fault::missing("acp worker"));
        }
        emit(&mut tx, "acp_workers.changed", json!({"id": worker_id})).await?;
        self.commit(tx).await
    }

    pub async fn acp_session(&self, task_id: &str) -> Result<Option<AcpSessionRecord>> {
        Ok(
            sqlx::query_as("SELECT * FROM acp_sessions WHERE task_id = ?")
                .bind(task_id)
                .fetch_optional(&self.pool)
                .await?,
        )
    }
}
