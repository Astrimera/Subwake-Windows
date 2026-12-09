//! External CLI / ACP (Agent Client Protocol) multi-agent worker integration.
//!
//! Supports both:
//! - Native headless streaming CLI protocols (Claude Code, Codex CLI, Gemini CLI,
//!   OpenCode, Kilo, Qwen Code, Cline, Copilot, Amp, Auggie, Droid, Pi, iFlow,
//!   Crush, Aider, Mistral Vibe, Kimi, Goose, Cursor, Kiro, Roo Code, OpenHands)
//! - Standard ACP JSON-RPC 2.0 stdio workers with crash-safe `session/load` resumption.

pub mod adapters;
mod lifecycle;
mod protocol;
pub mod stream_parser;

pub(crate) use lifecycle::CliTurnOptions;

use crate::error::{Fault, Result};
use crate::store::{Store, emit};
use crate::types::{id, nonempty, now};
use adapters::{CLI_CATALOG, CliProbeResult, detect_entry_command, normalize_kind, normalize_protocol};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeMap;

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct AcpWorker {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub command: String,
    pub args_json: String,
    pub enabled: bool,
    pub protocol: String,
    pub model: Option<String>,
    pub env_json: String,
    pub read_only_supported: bool,
    pub updated_at: i64,
}

impl AcpWorker {
    pub fn parsed_env(&self) -> BTreeMap<String, String> {
        serde_json::from_str(&self.env_json).unwrap_or_default()
    }

    pub fn parsed_args(&self) -> Vec<String> {
        serde_json::from_str(&self.args_json).unwrap_or_default()
    }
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
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub protocol: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AcpWorkerUpdate {
    pub name: Option<String>,
    pub kind: Option<String>,
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub protocol: Option<String>,
    pub model: Option<String>,
    pub env: Option<BTreeMap<String, String>>,
    pub enabled: Option<bool>,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize)]
pub struct DetectedCliAgent {
    pub kind: String,
    pub name: String,
    pub vendor: String,
    pub description: String,
    pub command: String,
    pub available: bool,
    pub default_protocol: String,
    pub supports_acp: bool,
    pub supports_stream_json: bool,
    pub supports_resume: bool,
    pub supports_read_only: bool,
    pub install_hint: String,
}

/// Detects locally installed external coding CLI agents across `F:\ai-clis\bin`,
/// `PATH`, npm/uv/local shims without executing user code.
pub fn detect_local_cli_agents() -> Vec<DetectedCliAgent> {
    CLI_CATALOG
        .iter()
        .filter(|entry| entry.kind != "custom")
        .map(|entry| {
            let found = detect_entry_command(entry);
            let available = found.is_some();
            DetectedCliAgent {
                kind: entry.kind.into(),
                name: entry.name.into(),
                vendor: entry.vendor.into(),
                description: entry.description.into(),
                command: found.unwrap_or_else(|| entry.binaries.first().copied().unwrap_or(entry.kind).into()),
                available,
                default_protocol: entry.default_protocol.into(),
                supports_acp: entry.supports_acp,
                supports_stream_json: entry.supports_stream_json,
                supports_resume: entry.supports_resume,
                supports_read_only: entry.supports_read_only,
                install_hint: entry.install_hint.into(),
            }
        })
        .collect()
}

#[derive(Clone, Debug, Serialize)]
pub struct AcpTurnOutcome {
    pub external_session_id: String,
    pub resumed_existing_session: bool,
    pub output_text: String,
    pub protocol_used: String,
}

fn sanitize_env_map(env: &BTreeMap<String, String>) -> Result<BTreeMap<String, String>> {
    if env.len() > 32 {
        return Err(Fault::invalid("at most 32 custom environment variables allowed per CLI worker"));
    }
    let mut clean = BTreeMap::new();
    for (k, v) in env {
        let key = k.trim();
        if key.is_empty() || key.len() > 128 || key.contains('=') || key.contains('\0') {
            return Err(Fault::invalid(format!("invalid environment variable name: {k}")));
        }
        if v.len() > 4096 || v.contains('\0') {
            return Err(Fault::invalid(format!("invalid environment variable value for {key}")));
        }
        clean.insert(key.to_owned(), v.clone());
    }
    Ok(clean)
}

impl Store {
    pub async fn acp_workers(&self) -> Result<Vec<AcpWorker>> {
        Ok(
            sqlx::query_as("SELECT * FROM acp_workers ORDER BY updated_at DESC, id")
                .fetch_all(&self.pool)
                .await?,
        )
    }

    pub async fn acp_worker(&self, id: &str) -> Result<AcpWorker> {
        sqlx::query_as("SELECT * FROM acp_workers WHERE id=?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(|| Fault::missing("ACP worker"))
    }

    pub(crate) async fn enabled_acp_worker(&self, id: &str) -> Result<AcpWorker> {
        sqlx::query_as("SELECT * FROM acp_workers WHERE id=? AND enabled=1")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(|| Fault::missing("enabled ACP worker"))
    }

    /// Resolve a CLI reference (exact worker ID, case-insensitive worker name, or CLI kind/alias
    /// like `"claude"`, `"codex"`, `"gemini"`, `"opencode"`, `"aider"`, `"qwen"`, `"vibe"`, etc.).
    /// If the reference is a known installed CLI kind not yet registered in `acp_workers`, it is
    /// automatically registered and enabled so agents can dispatch immediately by CLI name.
    pub async fn resolve_cli_worker_ref(&self, reference: &str) -> Result<AcpWorker> {
        let raw = reference.trim();
        if raw.is_empty() {
            return Err(Fault::invalid("cli worker reference cannot be empty"));
        }
        let workers = self.acp_workers().await?;

        // 1. Exact ID match
        if let Some(found) = workers.iter().find(|w| w.id == raw) {
            if !found.enabled {
                return Err(Fault::missing("enabled ACP worker"));
            }
            return Ok(found.clone());
        }

        // 2. Exact case-insensitive name match
        if let Some(found) = workers.iter().find(|w| w.name.eq_ignore_ascii_case(raw)) {
            if !found.enabled {
                return Err(Fault::missing("enabled ACP worker"));
            }
            return Ok(found.clone());
        }

        // 3. Canonical CLI kind / alias match
        if let Some(kind) = normalize_kind(raw) {
            if let Some(found) = workers.iter().find(|w| w.kind == kind && w.enabled) {
                return Ok(found.clone());
            }
            if workers.iter().any(|w| w.kind == kind && !w.enabled) {
                return Err(Fault::missing(&format!(
                    "CLI worker '{kind}' is registered but currently disabled"
                )));
            }
            // Auto-register if installed locally on disk (e.g. in F:\ai-clis\bin or PATH)
            if let Some(entry) = adapters::catalog_entry(kind)
                && let Some(cmd_path) = detect_entry_command(entry)
            {
                return self
                    .save_acp_worker(AcpWorkerInput {
                        name: entry.name.into(),
                        kind: entry.kind.into(),
                        command: Some(cmd_path),
                        args: Vec::new(),
                        protocol: Some(entry.default_protocol.into()),
                        model: None,
                        env: BTreeMap::new(),
                        enabled: true,
                    })
                    .await;
            }
            return Err(Fault::missing(&format!(
                "CLI '{kind}' is not installed locally or registered as an enabled CLI worker"
            )));
        }

        Err(Fault::missing(&format!("enabled CLI/ACP worker '{raw}'")))
    }

    pub async fn save_acp_worker(&self, input: AcpWorkerInput) -> Result<AcpWorker> {
        let kind = normalize_kind(&input.kind).ok_or_else(|| {
            Fault::invalid(
                "unsupported CLI worker kind; choose a supported CLI (claude, codex, gemini, opencode, kilo, qwen, cline, copilot, amp, auggie, droid, pi, iflow, crush, aider, vibe, kimi, goose, cursor, kiro, roocode, openhands) or custom",
            )
        })?;
        nonempty(&input.name, 120, "worker name")?;
        let protocol = normalize_protocol(input.protocol.as_deref())?;
        let command = match input.command.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(c) => c.to_owned(),
            None => adapters::catalog_entry(kind)
                .and_then(detect_entry_command)
                .or_else(|| {
                    adapters::catalog_entry(kind)
                        .and_then(|e| e.binaries.first().copied())
                        .map(str::to_owned)
                })
                .ok_or_else(|| Fault::invalid("worker command is required"))?,
        };
        nonempty(&command, 512, "worker command")?;
        let model = input
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| {
                nonempty(s, 160, "worker model")?;
                Ok::<_, Fault>(s.to_owned())
            })
            .transpose()?;
        let clean_env = sanitize_env_map(&input.env)?;
        let read_only_supported = adapters::catalog_entry(kind)
            .map(|e| e.supports_read_only)
            .unwrap_or(false);
        let ts = now();
        let mut tx = self.write().await?;
        let row: AcpWorker = sqlx::query_as(
            "INSERT INTO acp_workers (id, name, kind, command, args_json, enabled, protocol, model, env_json, read_only_supported, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
        )
        .bind(id())
        .bind(input.name.trim())
        .bind(kind)
        .bind(command.trim())
        .bind(serde_json::to_string(&input.args)?)
        .bind(if input.enabled { 1 } else { 0 })
        .bind(protocol)
        .bind(model)
        .bind(serde_json::to_string(&clean_env)?)
        .bind(if read_only_supported { 1 } else { 0 })
        .bind(ts)
        .fetch_one(&mut *tx)
        .await?;
        emit(&mut tx, "acp_workers.changed", json!({"id": row.id})).await?;
        self.commit(tx).await?;
        Ok(row)
    }

    pub async fn update_acp_worker(
        &self,
        worker_id: &str,
        patch: AcpWorkerUpdate,
    ) -> Result<AcpWorker> {
        let existing = self.acp_worker(worker_id).await?;
        let kind = match patch.kind.as_deref() {
            Some(k) => normalize_kind(k)
                .ok_or_else(|| Fault::invalid("unsupported CLI worker kind"))?
                .to_owned(),
            None => existing.kind.clone(),
        };
        let name = match patch.name.as_deref() {
            Some(n) => {
                nonempty(n, 120, "worker name")?;
                n.trim().to_owned()
            }
            None => existing.name.clone(),
        };
        let command = match patch.command.as_deref() {
            Some(c) => {
                nonempty(c, 512, "worker command")?;
                c.trim().to_owned()
            }
            None => existing.command.clone(),
        };
        let args_json = match patch.args {
            Some(args) => serde_json::to_string(&args)?,
            None => existing.args_json.clone(),
        };
        let protocol = match patch.protocol.as_deref() {
            Some(p) => normalize_protocol(Some(p))?.to_owned(),
            None => existing.protocol.clone(),
        };
        let model = match patch.model {
            Some(m) => {
                let t = m.trim();
                if t.is_empty() {
                    None
                } else {
                    nonempty(t, 160, "worker model")?;
                    Some(t.to_owned())
                }
            }
            None => existing.model.clone(),
        };
        let env_json = match patch.env {
            Some(env) => serde_json::to_string(&sanitize_env_map(&env)?)?,
            None => existing.env_json.clone(),
        };
        let enabled = patch.enabled.unwrap_or(existing.enabled);
        let read_only_supported = adapters::catalog_entry(&kind)
            .map(|e| e.supports_read_only)
            .unwrap_or(false);
        let ts = now();
        let mut tx = self.write().await?;
        let row: AcpWorker = sqlx::query_as(
            "UPDATE acp_workers
             SET name=?, kind=?, command=?, args_json=?, enabled=?, protocol=?, model=?, env_json=?, read_only_supported=?, updated_at=?
             WHERE id=? RETURNING *",
        )
        .bind(&name)
        .bind(&kind)
        .bind(&command)
        .bind(&args_json)
        .bind(if enabled { 1 } else { 0 })
        .bind(&protocol)
        .bind(&model)
        .bind(&env_json)
        .bind(if read_only_supported { 1 } else { 0 })
        .bind(ts)
        .bind(worker_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Fault::missing("acp worker"))?;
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

    /// One-click register every locally installed coding CLI not yet present in `acp_workers`.
    pub async fn sync_detected_cli_workers(&self) -> Result<Vec<AcpWorker>> {
        let existing = self.acp_workers().await?;
        let detected = tokio::task::spawn_blocking(detect_local_cli_agents)
            .await
            .map_err(Fault::internal)?;
        let mut created = Vec::new();
        for item in detected {
            if !item.available {
                continue;
            }
            if existing.iter().any(|w| w.kind == item.kind) {
                continue;
            }
            let row = self
                .save_acp_worker(AcpWorkerInput {
                    name: item.name,
                    kind: item.kind,
                    command: Some(item.command),
                    args: Vec::new(),
                    protocol: Some(item.default_protocol),
                    model: None,
                    env: BTreeMap::new(),
                    enabled: true,
                })
                .await?;
            created.push(row);
        }
        Ok(created)
    }

    pub async fn probe_acp_worker(&self, worker_id: &str) -> Result<CliProbeResult> {
        let worker = self.acp_worker(worker_id).await?;
        let env = worker.parsed_env();
        Ok(adapters::probe_cli_worker(&worker.kind, &worker.command, &worker.protocol, &env).await)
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
