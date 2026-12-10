//! External CLI / ACP (Agent Client Protocol) multi-agent worker integration.
//!
//! Supports both:
//! - Native headless streaming CLI protocols (Claude Code, Codex CLI, Gemini CLI,
//!   Antigravity CLI, OpenCode, Kilo, Qwen Code, Cline, Copilot, Amp, Auggie, Droid,
//!   Pi, iFlow, Crush, Aider, Mistral Vibe, Kimi, Goose, Cursor, Kiro, Roo Code, OpenHands)
//! - Standard ACP JSON-RPC 2.0 stdio workers with crash-safe `session/load` resumption.

pub mod adapters;
mod lifecycle;
mod protocol;
pub mod stream_parser;

pub(crate) use lifecycle::CliTurnOptions;

use crate::error::{Fault, Result};
use crate::store::{Store, emit};
use crate::types::{id, nonempty, now};
use adapters::{
    CLI_CATALOG, CliProbeResult, detect_entry_command, is_synthetic_session_id, normalize_kind,
    normalize_protocol,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex as StdMutex;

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

#[derive(Clone, Debug, Serialize)]
pub struct CliActiveTurn {
    pub task_id: String,
    pub worker_id: String,
    pub worker_name: String,
    pub worker_kind: String,
    pub protocol: String,
    pub run_id: Option<String>,
    pub chat_id: Option<String>,
    pub project_id: Option<String>,
    pub external_session_id: Option<String>,
    pub started_at: i64,
    pub last_activity_at: i64,
    pub idle_timeout_secs: u64,
    pub max_timeout_secs: u64,
    pub activity: String,
    pub step_count: u64,
    pub output_chars: usize,
    pub recent_steps: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct CachedCliProbe {
    #[serde(flatten)]
    pub probe: CliProbeResult,
    pub probed_at: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct CliSessionOverview {
    pub task_id: String,
    pub worker_id: String,
    pub worker_name: String,
    pub worker_kind: String,
    pub external_session_id: String,
    pub session_verified: bool,
    pub chat_id: Option<String>,
    pub chat_title: Option<String>,
    pub project_id: Option<String>,
    pub project_title: Option<String>,
    pub run_id: Option<String>,
    pub run_state: Option<String>,
    pub run_error: Option<String>,
    pub interrupted: bool,
    pub active: bool,
    pub last_checkpoint: Option<String>,
    pub updated_at: i64,
}

#[derive(Default)]
struct CliRuntimeState {
    active_turns: BTreeMap<String, CliActiveTurn>,
    cached_probes: HashMap<String, CachedCliProbe>,
}

#[derive(Default)]
pub(crate) struct CliRuntimeTracker {
    state: StdMutex<CliRuntimeState>,
}

impl CliRuntimeTracker {
    pub(crate) fn start_turn(&self, turn: CliActiveTurn) {
        if let Ok(mut guard) = self.state.lock() {
            guard.active_turns.insert(turn.task_id.clone(), turn);
        }
    }

    pub(crate) fn update_turn(
        &self,
        task_id: &str,
        activity: Option<&str>,
        session_id: Option<&str>,
        added_output_chars: usize,
    ) -> Option<CliActiveTurn> {
        let mut guard = self.state.lock().ok()?;
        let turn = guard.active_turns.get_mut(task_id)?;
        turn.last_activity_at = now();
        if added_output_chars > 0 {
            turn.output_chars = turn.output_chars.saturating_add(added_output_chars);
        }
        if let Some(sid) = session_id
            && !sid.trim().is_empty()
        {
            turn.external_session_id = Some(sid.to_owned());
        }
        if let Some(act) = activity
            && !act.trim().is_empty()
        {
            let clean = act.trim().to_owned();
            if turn.activity != clean {
                turn.activity = clean.clone();
                turn.step_count += 1;
                if turn.recent_steps.last().map(String::as_str) != Some(clean.as_str()) {
                    turn.recent_steps.push(clean);
                    if turn.recent_steps.len() > 8 {
                        turn.recent_steps.remove(0);
                    }
                }
            }
        }
        Some(turn.clone())
    }

    pub(crate) fn snapshot_turn(&self, task_id: &str) -> Option<CliActiveTurn> {
        self.state.lock().ok()?.active_turns.get(task_id).cloned()
    }

    pub(crate) fn finish_turn(&self, task_id: &str) -> Option<CliActiveTurn> {
        self.state.lock().ok()?.active_turns.remove(task_id)
    }

    pub(crate) fn active_turns(&self) -> Vec<CliActiveTurn> {
        self.state
            .lock()
            .map(|g| g.active_turns.values().cloned().collect())
            .unwrap_or_default()
    }

    pub(crate) fn is_active(&self, task_id: &str) -> bool {
        self.state
            .lock()
            .map(|g| g.active_turns.contains_key(task_id))
            .unwrap_or(false)
    }

    pub(crate) fn record_probe(&self, worker_id: &str, probe: CliProbeResult) -> CachedCliProbe {
        let entry = CachedCliProbe {
            probe,
            probed_at: now(),
        };
        if let Ok(mut guard) = self.state.lock() {
            guard.cached_probes.insert(worker_id.to_owned(), entry.clone());
        }
        entry
    }

    pub(crate) fn cached_probes(&self) -> BTreeMap<String, CachedCliProbe> {
        self.state
            .lock()
            .map(|g| {
                g.cached_probes
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub(crate) fn remove_probe(&self, worker_id: &str) {
        if let Ok(mut guard) = self.state.lock() {
            guard.cached_probes.remove(worker_id);
        }
    }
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
                "unsupported CLI worker kind; choose a supported CLI (claude, codex, gemini, antigravity, opencode, kilo, qwen, cline, copilot, amp, auggie, droid, pi, iflow, crush, aider, vibe, kimi, goose, cursor, kiro, roocode, openhands) or custom",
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
        self.commit(tx).await?;
        self.cli_runtime.remove_probe(worker_id);
        Ok(())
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
        let probe =
            adapters::probe_cli_worker(&worker.kind, &worker.command, &worker.protocol, &env).await;
        self.cli_runtime.record_probe(worker_id, probe.clone());
        Ok(probe)
    }

    /// Probe all enabled CLI workers concurrently (bounded to 4 parallel probes) and cache results.
    pub async fn probe_all_acp_workers(&self) -> Result<BTreeMap<String, CachedCliProbe>> {
        let workers: Vec<AcpWorker> = self
            .acp_workers()
            .await?
            .into_iter()
            .filter(|w| w.enabled)
            .collect();
        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(4));
        let mut set = tokio::task::JoinSet::new();
        for w in workers {
            let permit = sem.clone().acquire_owned().await.map_err(Fault::internal)?;
            let store = self.clone();
            set.spawn(async move {
                let _permit = permit;
                let env = w.parsed_env();
                let res = adapters::probe_cli_worker(&w.kind, &w.command, &w.protocol, &env).await;
                let cached = store.cli_runtime.record_probe(&w.id, res);
                (w.id, cached)
            });
        }
        let mut out = BTreeMap::new();
        while let Some(joined) = set.join_next().await {
            if let Ok((wid, cached)) = joined {
                out.insert(wid, cached);
            }
        }
        Ok(out)
    }

    pub fn cli_active_turns(&self) -> Vec<CliActiveTurn> {
        self.cli_runtime.active_turns()
    }

    pub fn cli_cached_probes(&self) -> BTreeMap<String, CachedCliProbe> {
        self.cli_runtime.cached_probes()
    }

    pub async fn recent_cli_sessions(&self, limit: i64) -> Result<Vec<CliSessionOverview>> {
        #[derive(sqlx::FromRow)]
        struct SessionJoinRow {
            task_id: String,
            worker_id: String,
            worker_name: String,
            worker_kind: String,
            external_session_id: String,
            chat_id: Option<String>,
            chat_title: Option<String>,
            project_id: Option<String>,
            project_title: Option<String>,
            run_id: Option<String>,
            run_state: Option<String>,
            run_error: Option<String>,
            pending_prompt_hash: Option<String>,
            last_checkpoint: Option<String>,
            updated_at: i64,
        }

        let rows: Vec<SessionJoinRow> = sqlx::query_as(
            "SELECT
                s.task_id,
                s.worker_id,
                COALESCE(w.name, s.worker_id) AS worker_name,
                COALESCE(w.kind, 'custom') AS worker_kind,
                s.external_session_id,
                COALESCE(t.target_chat_id, CASE WHEN s.task_id LIKE 'chat:%' THEN substr(s.task_id, 6) ELSE NULL END) AS chat_id,
                c.title AS chat_title,
                COALESCE(s.project_id, c.project_id) AS project_id,
                p.title AS project_title,
                r.id AS run_id,
                r.state AS run_state,
                r.error AS run_error,
                s.pending_prompt_hash,
                s.last_checkpoint,
                s.updated_at
             FROM acp_sessions s
             LEFT JOIN acp_workers w ON w.id = s.worker_id
             LEFT JOIN tasks t ON t.id = s.task_id
             LEFT JOIN chats c ON c.id = COALESCE(t.target_chat_id, CASE WHEN s.task_id LIKE 'chat:%' THEN substr(s.task_id, 6) ELSE NULL END)
             LEFT JOIN projects p ON p.id = COALESCE(s.project_id, c.project_id)
             LEFT JOIN runs r ON r.id = COALESCE(
                t.active_run_id,
                (SELECT r2.id FROM runs r2 WHERE r2.chat_id = c.id ORDER BY r2.seq DESC LIMIT 1)
             )
             ORDER BY s.updated_at DESC
             LIMIT ?",
        )
        .bind(limit.clamp(1, 100))
        .fetch_all(&self.pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(|r| {
                let active = self.cli_runtime.is_active(&r.task_id);
                let session_verified =
                    !is_synthetic_session_id(&r.worker_kind, &r.task_id, &r.external_session_id);
                let interrupted = !active && r.pending_prompt_hash.is_some();
                CliSessionOverview {
                    task_id: r.task_id,
                    worker_id: r.worker_id,
                    worker_name: r.worker_name,
                    worker_kind: r.worker_kind,
                    external_session_id: r.external_session_id,
                    session_verified,
                    chat_id: r.chat_id,
                    chat_title: r.chat_title,
                    project_id: r.project_id,
                    project_title: r.project_title,
                    run_id: r.run_id,
                    run_state: r.run_state,
                    run_error: r.run_error,
                    interrupted,
                    active,
                    last_checkpoint: r.last_checkpoint,
                    updated_at: r.updated_at,
                }
            })
            .collect())
    }

    pub async fn reset_acp_session(&self, task_id: &str) -> Result<bool> {
        if self.cli_runtime.is_active(task_id) {
            return Err(Fault::conflict(
                "cannot reset an external CLI session while a turn is actively running",
            ));
        }
        let mut tx = self.write().await?;
        let deleted = sqlx::query("DELETE FROM acp_sessions WHERE task_id = ?")
            .bind(task_id)
            .execute(&mut *tx)
            .await?
            .rows_affected()
            > 0;
        if deleted {
            emit(&mut tx, "acp_workers.changed", json!({"reset_task_id": task_id})).await?;
        }
        self.commit(tx).await?;
        Ok(deleted)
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
