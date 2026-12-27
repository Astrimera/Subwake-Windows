//! External CLI / ACP (Agent Client Protocol) multi-agent worker integration.
//!
//! Supports:
//! - Native headless streaming CLI protocols (Claude Code, Codex CLI, Gemini CLI,
//!   Antigravity CLI, OpenCode, Kilo, Qwen Code, Cline, Copilot, Amp, Auggie, Droid,
//!   Pi, iFlow, Crush, Aider, Mistral Vibe, Kimi, Goose, Cursor, Kiro, Roo Code, OpenHands)
//! - Standard ACP JSON-RPC 2.0 stdio workers with crash-safe `session/load` resumption.
//! - Native desktop harness sessions and explicitly bound MCP Apps channels.

pub mod adapters;
pub(crate) mod desktop;
pub(crate) mod choices;
pub(crate) mod library;
mod installed;
mod lifecycle;
mod protocol;
pub(crate) mod profiles;
mod reconnect;
mod removal;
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

    async fn probe(&self) -> CliProbeResult {
        if adapters::effective_protocol(&self.kind, &self.protocol)
            == adapters::EffectiveProtocol::Desktop
        {
            return desktop::probe_bound(self).await;
        }
        adapters::probe_cli_worker(
            &self.kind,
            &self.command,
            &self.protocol,
            &self.parsed_env(),
        )
        .await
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
    pub expected_updated_at: Option<i64>,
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
    pub installed: bool,
    pub available: bool,
    pub default_protocol: String,
    pub supports_acp: bool,
    pub supports_stream_json: bool,
    pub supports_resume: bool,
    pub supports_read_only: bool,
    pub supports_model: bool,
    pub install_hint: String,
    pub desktop_channels: Vec<desktop::DesktopChannel>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub desktop_config: String,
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
                installed: available,
                available,
                default_protocol: entry.default_protocol.into(),
                supports_acp: entry.supports_acp,
                supports_stream_json: entry.supports_stream_json,
                supports_resume: entry.supports_resume,
                supports_read_only: entry.supports_read_only,
                supports_model: adapters::supports_cli_model(entry.kind),
                install_hint: entry.install_hint.into(),
                desktop_channels: Vec::new(),
                desktop_config: String::new(),
            }
        })
        .chain(detect_desktop_agents())
        .collect()
}

/// This path deliberately skips CLI binary discovery, version probes and chat inspection.
pub(crate) fn detect_desktop_agents() -> Vec<DetectedCliAgent> {
    desktop_catalog(
        desktop::online_channels(),
        &installed::app_kinds(),
        &installed::running(),
    )
}

fn desktop_catalog(
    mut channels: BTreeMap<String, Vec<desktop::DesktopChannel>>,
    installed: &std::collections::BTreeSet<&str>,
    running: &std::collections::BTreeSet<&str>,
) -> Vec<DetectedCliAgent> {
    adapters::DESKTOP_APPS
        .iter()
        .map(|&(kind, name, vendor)| {
            // This public list only contains live card handshakes. Native
            // session titles are requested separately in the session picker.
            let desktop_channels = channels.remove(kind).unwrap_or_default();
            let available = running.contains(kind) || !desktop_channels.is_empty();
            DetectedCliAgent {
                kind: kind.into(),
                name: name.into(),
                vendor: vendor.into(),
                description: format!("Connect to a local {name} session or an active MCP card."),
                command: String::new(),
                installed: available || installed.contains(kind),
                available,
                default_protocol: "desktop".into(),
                supports_acp: false,
                supports_stream_json: false,
                supports_resume: false,
                supports_read_only: false,
                supports_model: false,
                install_hint: format!(
                    "Open a local session in {name}, then choose Connect directly in Subwake."
                ),
                desktop_channels,
                desktop_config: desktop::config(kind),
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
    pub background_tasks: Option<u32>,
    // Only the scoped progress tool may read streamed public reply text.
    // Never include it in worker listings, heartbeats or diagnostic snapshots.
    #[serde(skip)]
    pub(crate) reply_tail: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct CachedCliProbe {
    #[serde(flatten)]
    pub probe: CliProbeResult,
    pub probed_at: i64,
    pub worker_updated_at: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct CliSessionOverview {
    pub task_id: String,
    pub worker_id: String,
    pub worker_name: String,
    pub worker_kind: String,
    pub external_session_id: String,
    pub session_verified: bool,
    pub reconnect_pending: bool,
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
    lifetimes: HashMap<String, std::sync::Weak<tokio::sync::RwLock<()>>>,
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
        reply_delta: &str,
    ) -> Option<CliActiveTurn> {
        let mut guard = self.state.lock().ok()?;
        let turn = guard.active_turns.get_mut(task_id)?;
        turn.last_activity_at = now();
        if !reply_delta.is_empty() {
            turn.output_chars = turn.output_chars.saturating_add(reply_delta.chars().count());
            const MAX_BYTES: usize = 2048;
            let start = reply_delta.ceil_char_boundary(reply_delta.len().saturating_sub(MAX_BYTES));
            let delta = &reply_delta[start..];
            let drop = turn.reply_tail.ceil_char_boundary(
                (turn.reply_tail.len() + delta.len()).saturating_sub(MAX_BYTES),
            );
            turn.reply_tail.drain(..drop);
            turn.reply_tail.push_str(delta);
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

    fn set_background_wait(&self, task_id: &str, pending: Option<u32>, idle_secs: u64) {
        if let Ok(mut state) = self.state.lock()
            && let Some(turn) = state.active_turns.get_mut(task_id)
        {
            turn.background_tasks = pending;
            turn.idle_timeout_secs = if pending.is_some() { 0 } else { idle_secs };
        }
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

    fn record_probe(&self, worker: &AcpWorker, probe: CliProbeResult) -> CachedCliProbe {
        let entry = CachedCliProbe {
            probe,
            probed_at: now(),
            worker_updated_at: worker.updated_at,
        };
        if let Ok(mut guard) = self.state.lock() {
            guard.cached_probes.insert(worker.id.clone(), entry.clone());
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

fn check_worker_protocol(
    kind: &str,
    protocol: &str,
    args: &[String],
    env: Option<&BTreeMap<String, String>>,
    model: Option<&str>,
) -> Result<()> {
    if desktop::is_kind(kind) != (protocol == "desktop") {
        return Err(Fault::invalid(
            "desktop workers require a matching desktop protocol and app",
        ));
    }
    if protocol == "desktop"
        && (!args.is_empty()
            || env.is_some_and(|e| !e.is_empty())
            || model.is_some_and(|m| !m.trim().is_empty()))
    {
        return Err(Fault::invalid(
            "desktop workers do not accept arguments, environment variables or a model override",
        ));
    }
    if protocol != "desktop" {
        adapters::check_cli_model(kind, model)?;
    }
    Ok(())
}

// For a desktop worker the reserved arguments field contains one server-issued
// binding. Never persist user-supplied data there or pass it to a process.
async fn desktop_binding(kind: &str, command: &str) -> Result<String> {
    let binding = desktop::bind(kind, command).await?;
    Ok(serde_json::to_string(&[binding])?)
}

// Called in the same IMMEDIATE transaction as the insert/update.
async fn ensure_channel_available(
    db: &mut sqlx::SqliteConnection,
    command: &str,
    current: Option<&str>,
) -> Result<()> {
    let channels: Vec<String> = sqlx::query_scalar(
        "SELECT command FROM acp_workers WHERE protocol='desktop' AND id IS NOT ?",
    )
    .bind(current)
    .fetch_all(db)
    .await?;
    let key = desktop::native::channel_identity(command);
    if channels.iter().any(|c| desktop::native::channel_identity(c) == key) {
        return Err(Fault::conflict("该会话已绑定，请选择另一条会话。"));
    }
    Ok(())
}

impl Store {
    pub(crate) async fn desktop_channel_lease(
        &self,
        command: &str,
    ) -> Result<tokio::sync::OwnedMutexGuard<()>> {
        let key = desktop::native::channel_identity(command);
        self.operation_lock(&format!("desktop-channel:{key}"))
            .await
            .try_lock_owned()
            .map_err(|_| Fault::conflict("该会话通道正在收发消息或绑定，请稍后重试。"))
    }

    async fn worker_for_change(
        &self,
        worker_id: &str,
    ) -> Result<(AcpWorker, Option<tokio::sync::OwnedMutexGuard<()>>)> {
        let worker = self.acp_worker(worker_id).await?;
        if !desktop::is_kind(&worker.kind) {
            return Ok((worker, None));
        }
        let guard = self
            .operation_lock(&format!("desktop-worker:{worker_id}"))
            .await
            .try_lock_owned()
            .map_err(|_| Fault::conflict("cannot edit an active desktop worker"))?;
        // A previous turn or rebind may have finished between the read and lock.
        Ok((self.acp_worker(worker_id).await?, Some(guard)))
    }

    pub async fn acp_workers(&self) -> Result<Vec<AcpWorker>> {
        let mut rows = sqlx::query_as::<_, AcpWorker>(
            "SELECT * FROM acp_workers ORDER BY updated_at DESC, id",
        )
        .fetch_all(&self.pool)
        .await?;
        // The original stored capability only considered the kind, not ACP.
        for worker in &mut rows {
            worker.read_only_supported = adapters::supports_read_only(&worker.kind, &worker.protocol);
        }
        Ok(rows)
    }

    pub(crate) async fn desktop_workers(&self) -> Result<Vec<AcpWorker>> {
        let mut rows = sqlx::query_as::<_, AcpWorker>(
            "SELECT * FROM acp_workers WHERE protocol='desktop' ORDER BY updated_at DESC, id",
        )
        .fetch_all(&self.pool)
        .await?;
        rows.retain(|w| desktop::is_kind(&w.kind));
        Ok(rows)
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

        // Desktop workers can bind different conversations in the same app.
        // Ordering by the most recently edited worker is not a routing decision.
        let ambiguous = || Fault::conflict("匹配到多个会话通道，请指定代理 ID。");
        // 2. Exact case-insensitive name match
        if let Some(found) = workers.iter().find(|w| w.name.eq_ignore_ascii_case(raw)) {
            if !found.enabled {
                return Err(Fault::missing("enabled ACP worker"));
            }
            if workers.iter().any(|w| {
                w.enabled
                    && w.id != found.id
                    && w.name.eq_ignore_ascii_case(raw)
                    && (desktop::is_kind(&w.kind) || desktop::is_kind(&found.kind))
            }) {
                return Err(ambiguous());
            }
            return Ok(found.clone());
        }

        // 3. Canonical CLI kind / alias match
        if let Some(kind) = normalize_kind(raw) {
            if let Some(app) = workers.iter().find(|w| w.enabled && w.kind == kind
                && desktop::native::is_app(kind, &w.command)) {
                return Ok(app.clone());
            }
            let mut matching = workers.iter().filter(|w| w.kind == kind && w.enabled);
            if let Some(found) = matching.next() {
                if desktop::is_kind(kind) && matching.next().is_some() {
                    return Err(ambiguous());
                }
                return Ok(found.clone());
            }
            if workers.iter().any(|w| w.kind == kind && !w.enabled) {
                return Err(Fault::missing(&format!(
                    "CLI worker '{kind}' is registered but currently disabled"
                )));
            }
            if desktop::is_kind(kind) {
                return Err(Fault::missing(
                    "desktop worker (connect this application in Subwake first)",
                ));
            }
            // Auto-register if installed locally on disk (e.g. in F:\ai-clis\bin or PATH)
            if let Some(entry) = adapters::catalog_entry(kind)
                && let Some(cmd_path) = detect_entry_command(entry)
            {
                let (worker, _) = self
                    .insert_acp_worker(AcpWorkerInput {
                        name: entry.name.into(),
                        kind: entry.kind.into(),
                        command: Some(cmd_path),
                        args: Vec::new(),
                        protocol: Some(entry.default_protocol.into()),
                        model: None,
                        env: BTreeMap::new(),
                        enabled: true,
                    }, true)
                    .await?;
                if !worker.enabled {
                    return Err(Fault::missing("enabled ACP worker"));
                }
                return Ok(worker);
            }
            return Err(Fault::missing(&format!(
                "CLI '{kind}' is not installed locally or registered as an enabled CLI worker"
            )));
        }

        Err(Fault::missing(&format!("enabled CLI/ACP worker '{raw}'")))
    }

    pub async fn save_acp_worker(&self, input: AcpWorkerInput) -> Result<AcpWorker> {
        self.insert_acp_worker(input, false)
            .await
            .map(|(worker, _)| worker)
    }

    async fn insert_acp_worker(
        &self,
        input: AcpWorkerInput,
        detected: bool,
    ) -> Result<(AcpWorker, bool)> {
        let kind = normalize_kind(&input.kind).ok_or_else(|| {
            Fault::invalid(
                "unsupported worker kind; choose a supported CLI, desktop app or custom worker",
            )
        })?;
        nonempty(&input.name, 120, "worker name")?;
        let protocol = normalize_protocol(input.protocol.as_deref())?;
        check_worker_protocol(
            kind,
            protocol,
            &input.args,
            Some(&input.env),
            input.model.as_deref(),
        )?;
        let command = match input
            .command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(c) => c.to_owned(),
            None if desktop::is_kind(kind) => {
                return Err(Fault::invalid("请选择一条在线会话通道。"));
            }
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
        let _channel = if desktop::is_kind(kind) {
            Some(self.desktop_channel_lease(&command).await?)
        } else {
            None
        };
        let args_json = if desktop::is_kind(kind) {
            desktop_binding(kind, &command).await?
        } else {
            serde_json::to_string(&input.args)?
        };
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
        let read_only_supported = adapters::supports_read_only(kind, protocol);
        let ts = now();
        let mut tx = self.write().await?;
        // Two windows may finish discovery at the same time. Only automatic
        // registration is unique by kind. Explicit user profiles may coexist.
        if detected && let Some(previous) = sqlx::query_as::<_, AcpWorker>(
            "SELECT * FROM acp_workers WHERE kind=? ORDER BY enabled DESC, updated_at DESC, id LIMIT 1"
        ).bind(kind).fetch_optional(&mut *tx).await? {
            return Ok((previous, false));
        }
        if desktop::is_kind(kind) {
            ensure_channel_available(&mut tx, &command, None).await?;
        }
        let row: AcpWorker = sqlx::query_as(
            "INSERT INTO acp_workers (id, name, kind, command, args_json, enabled, protocol, model, env_json, read_only_supported, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
        )
        .bind(id())
        .bind(input.name.trim())
        .bind(kind)
        .bind(command.trim())
        .bind(args_json)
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
        Ok((row, true))
    }

    pub async fn update_acp_worker(
        &self,
        worker_id: &str,
        patch: AcpWorkerUpdate,
    ) -> Result<AcpWorker> {
        let (existing, _guard) = self.worker_for_change(worker_id).await?;
        let _lifetime = if desktop::is_kind(&existing.kind) {
            Some(self.cli_runtime.worker_lifetime(worker_id)?
                .try_write_owned().map_err(|_| Fault::conflict("代理仍在执行任务，暂时无法修改。"))?)
        } else { None };
        if patch.expected_updated_at.is_some_and(|stamp| stamp != existing.updated_at) {
            return Err(Fault::conflict("worker configuration changed; reload before saving"));
        }
        let kind = match patch.kind.as_deref() {
            Some(k) => normalize_kind(k)
                .ok_or_else(|| Fault::invalid("unsupported CLI worker kind"))?
                .to_owned(),
            None => existing.kind.clone(),
        };
        let is_desktop = desktop::is_kind(&kind);
        if is_desktop != desktop::is_kind(&existing.kind) {
            return Err(Fault::invalid(
                "cannot convert between desktop and CLI workers",
            ));
        }
        let rebind = is_desktop && patch.command.is_some();
        if is_desktop && kind != existing.kind && !rebind {
            return Err(Fault::invalid("切换桌面应用时，请重新选择会话通道。"));
        }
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
        let protocol = match patch.protocol.as_deref() {
            Some(p) => normalize_protocol(Some(p))?.to_owned(),
            None => existing.protocol.clone(),
        };
        check_worker_protocol(
            &kind,
            &protocol,
            patch.args.as_deref().unwrap_or_default(),
            patch.env.as_ref(),
            patch.model.as_deref(),
        )?;
        let _channel = if rebind {
            Some(self.desktop_channel_lease(&command).await?)
        } else {
            None
        };
        let previous_args = existing.args_json.clone();
        let args_json = if rebind {
            desktop_binding(&kind, &command).await?
        } else if is_desktop {
            if patch.enabled == Some(true) {
                desktop::validate(&kind, &command).await?;
            }
            existing.args_json
        } else {
            match patch.args {
                Some(args) => serde_json::to_string(&args)?,
                None => existing.args_json,
            }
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
        let read_only_supported = adapters::supports_read_only(&kind, &protocol);
        let ts = now();
        let mut tx = self.write().await?;
        if !is_desktop {
            let changing_kind = kind != existing.kind || protocol != existing.protocol;
            let changing_launch = command != existing.command
                || args_json != previous_args || env_json != existing.env_json;
            if (changing_kind || changing_launch) && sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM cli_provider_profiles WHERE worker_id=? AND (active=1 OR ?))"
            ).bind(worker_id).bind(changing_kind).fetch_one(&mut *tx).await? {
                return Err(Fault::conflict("请先恢复 CLI 原配置。更改 CLI 类型前还需移除已保存的供应商配置。"));
            }
        }
        if rebind {
            ensure_channel_available(&mut tx, &command, Some(worker_id)).await?;
            // An explicit rebind starts a new conversation association.
            sqlx::query("DELETE FROM acp_sessions WHERE worker_id=?")
                .bind(worker_id)
                .execute(&mut *tx)
                .await?;
        }
        let row: AcpWorker = sqlx::query_as(
            "UPDATE acp_workers
             SET name=?, kind=?, command=?, args_json=?, enabled=?, protocol=?, model=?, env_json=?, read_only_supported=?, updated_at=MAX(updated_at+1, ?)
             WHERE id=? AND updated_at=? RETURNING *",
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
        .bind(existing.updated_at)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Fault::conflict("worker configuration changed; reload before saving"))?;
        emit(&mut tx, "acp_workers.changed", json!({"id": row.id})).await?;
        self.cli_runtime.remove_probe(worker_id);
        self.commit(tx).await?;
        Ok(row)
    }


    /// One-click register every locally installed coding CLI not yet present in `acp_workers`.
    pub async fn sync_detected_cli_workers(&self) -> Result<Vec<AcpWorker>> {
        let existing = self.acp_workers().await?;
        let detected = tokio::task::spawn_blocking(detect_local_cli_agents)
            .await
            .map_err(Fault::internal)?;
        let mut created = Vec::new();
        for item in detected {
            if !item.available || desktop::is_kind(&item.kind) {
                continue;
            }
            if existing.iter().any(|w| w.kind == item.kind) {
                continue;
            }
            let (row, added) = self
                .insert_acp_worker(
                    AcpWorkerInput {
                        name: item.name,
                        kind: item.kind,
                        command: Some(item.command),
                        args: Vec::new(),
                        protocol: Some(item.default_protocol),
                        model: None,
                        env: BTreeMap::new(),
                        enabled: true,
                    },
                    true,
                )
                .await?;
            if added {
                created.push(row);
            }
        }
        Ok(created)
    }

    pub(crate) async fn probe_acp_worker_version(&self, worker_id: &str) -> Result<CachedCliProbe> {
        let worker = self.acp_worker(worker_id).await?;
        let probe = worker.probe().await;
        self.publish_probe(&worker, probe).await
    }

    async fn publish_probe(
        &self,
        worker: &AcpWorker,
        probe: CliProbeResult,
    ) -> Result<CachedCliProbe> {
        // A probe may finish after a rebind or edit. Serialize only the short
        // publication step with changes. Never hold a transaction over I/O.
        let mut tx = self.write().await?;
        let stamp: Option<i64> =
            sqlx::query_scalar("SELECT updated_at FROM acp_workers WHERE id=?")
                .bind(&worker.id)
                .fetch_optional(&mut *tx)
                .await?;
        if stamp != Some(worker.updated_at) {
            return Err(Fault::conflict("worker configuration changed during probe"));
        }
        Ok(self.cli_runtime.record_probe(worker, probe))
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
                let res = w.probe().await;
                let cached = store.publish_probe(&w, res).await;
                (w.id, cached)
            });
        }
        let mut out = BTreeMap::new();
        while let Some(joined) = set.join_next().await {
            if let Ok((wid, Ok(cached))) = joined {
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
            reconnect_pending: bool,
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
                EXISTS(SELECT 1 FROM cli_reconnects k WHERE k.task_id=s.task_id) AS reconnect_pending,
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
                    reconnect_pending: r.reconnect_pending,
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
        let mut tx = self.write().await?;
        let _guard = self.lock_session_reset(&mut tx, task_id).await?;
        let deleted = sqlx::query("DELETE FROM acp_sessions WHERE task_id = ?")
            .bind(task_id)
            .execute(&mut *tx)
            .await?
            .rows_affected()
            > 0;
        if deleted {
            emit(
                &mut tx,
                "acp_workers.changed",
                json!({"reset_task_id": task_id}),
            )
            .await?;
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

#[cfg(test)]
mod desktop_worker_tests {
    use super::*;

    #[tokio::test]
    async fn detected_profiles_are_idempotent_and_late_probe_results_are_discarded()
    -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let store = Store::open(tmp.path().to_owned()).await?;
        let worker = || AcpWorkerInput {
            name: "Detected CLI".into(),
            kind: "codex".into(),
            command: Some(tmp.path().join("not-installed").display().to_string()),
            args: Vec::new(),
            protocol: Some("cli".into()),
            model: None,
            env: BTreeMap::new(),
            enabled: true,
        };
        let (first, second) = tokio::join!(
            store.insert_acp_worker(worker(), true),
            store.insert_acp_worker(worker(), true),
        );
        let (initial, created) = first?;
        let (duplicate, added) = second?;
        assert_ne!(created, added);
        assert_eq!(initial.id, duplicate.id);
        assert_ne!(store.save_acp_worker(worker()).await?.id, initial.id);
        let result = store.probe_acp_worker_version(&initial.id).await?.probe;
        assert!(store.cli_cached_probes().contains_key(&initial.id));
        let update = || {
            serde_json::from_value(json!({
                "name": "Edited CLI", "expected_updated_at":initial.updated_at,
            }))
        };
        let edited = store.update_acp_worker(&initial.id, update()?).await?;
        assert!(edited.updated_at > initial.updated_at);
        assert!(
            store
                .update_acp_worker(&initial.id, update()?)
                .await
                .is_err()
        );
        assert!(store.publish_probe(&initial, result).await.is_err());
        assert!(!store.cli_cached_probes().contains_key(&initial.id));
        Ok(())
    }

    #[test]
    fn desktop_status_separates_installs_running_apps_and_online_channels() {
        let channels = BTreeMap::from([(
            "chatgpt-desktop".into(),
            vec![desktop::DesktopChannel {
                title: "Test".into(),
                command: "peer:test".into(),
            }],
        )]);
        let installed = std::collections::BTreeSet::from(["claude-desktop"]);
        let running = std::collections::BTreeSet::from(["antigravity-desktop"]);
        let catalog = desktop_catalog(channels, &installed, &running);
        assert_eq!(catalog.len(), 3);
        let by_kind = |kind: &str| catalog.iter().find(|app| app.kind == kind).unwrap();
        let chat = by_kind("chatgpt-desktop");
        assert!(chat.installed && chat.available);
        assert_eq!(chat.desktop_channels.len(), 1);
        let claude = by_kind("claude-desktop");
        assert!(claude.installed && !claude.available);
        let gravity = by_kind("antigravity-desktop");
        assert!(gravity.installed && gravity.available);
        assert!(gravity.desktop_channels.is_empty());
        assert!(catalog.iter().all(|app| app.default_protocol == "desktop"));
        let missing = desktop_catalog(BTreeMap::new(), &Default::default(), &Default::default());
        assert!(missing.iter().all(|app| !app.installed && !app.available));
    }

    #[test]
    fn desktop_protocol_cannot_supply_process_arguments_or_model() {
        let env = BTreeMap::from([("MODE".to_owned(), "test".to_owned())]);
        for &(kind, _, _) in adapters::DESKTOP_APPS {
            assert!(check_worker_protocol(kind, "desktop", &[], None, None).is_ok());
            for protocol in ["auto", "cli", "acp"] {
                assert!(check_worker_protocol(kind, protocol, &[], None, None).is_err());
            }
            assert!(check_worker_protocol(kind, "desktop", &["x".into()], None, None).is_err());
            assert!(check_worker_protocol(kind, "desktop", &[], Some(&env), None).is_err());
            assert!(check_worker_protocol(kind, "desktop", &[], None, Some("x")).is_err());
        }
        assert!(check_worker_protocol("claude", "desktop", &[], None, None).is_err());
    }

    #[tokio::test]
    async fn desktop_kind_dispatch_prefers_app_and_preserves_legacy_worker_ids() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let store = Store::open(tmp.path().to_owned()).await?;
        sqlx::query(
            "INSERT INTO acp_workers (id, name, kind, command, protocol, updated_at) VALUES
             ('fixed', 'Old chat', 'claude-desktop', 'peer:first', 'desktop', 2),
             ('app', 'Application', 'claude-desktop', 'harness:claude-desktop:app', 'desktop', 1)"
        ).execute(&store.pool).await?;
        assert_eq!(store.resolve_cli_worker_ref("claude-desktop").await?.id, "app");
        assert_eq!(store.resolve_cli_worker_ref("fixed").await?.id, "fixed");
        assert!(store.desktop_history("fixed", "harness:claude-desktop:app", None).await.is_err());
        assert!(store.open_desktop_chat("app", "harness:claude-desktop:app", "test").await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn one_binding_per_channel_and_multiple_channels_per_app() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let store = Store::open(tmp.path().to_owned()).await?;
        let mut tx = store.write().await?;
        sqlx::query(
            "INSERT INTO acp_workers (id, name, kind, command, protocol, updated_at)
             VALUES ('first', 'Desktop', 'claude-desktop', 'peer:first', 'desktop', 1)",
        )
        .execute(&mut *tx)
        .await?;
        ensure_channel_available(&mut tx, "peer:second", None).await?;
        let err = ensure_channel_available(&mut tx, "peer:first", None)
            .await
            .unwrap_err();
        assert_eq!(err.code, "conflict");
        ensure_channel_available(&mut tx, "peer:first", Some("first")).await?;
        let transcript = uuid::Uuid::new_v4();
        let a = format!("harness:claude-desktop:{}:{transcript}", uuid::Uuid::new_v4());
        let b = format!("harness:claude-desktop:{}:{transcript}", uuid::Uuid::new_v4());
        let c = format!("harness:chatgpt-desktop:{transcript}");
        let _lease = store.desktop_channel_lease(&a).await?;
        assert!(store.desktop_channel_lease(&b).await.is_err());
        let _other = store.desktop_channel_lease(&c).await?;
        sqlx::query("UPDATE acp_workers SET command=? WHERE id='first'")
            .bind(&a)
            .execute(&mut *tx)
            .await?;
        assert!(ensure_channel_available(&mut tx, &b, None).await.is_err());
        ensure_channel_available(&mut tx, &b, Some("first")).await?;
        ensure_channel_available(&mut tx, &c, None).await?;
        tx.rollback().await?;
        Ok(())
    }

    #[tokio::test]
    async fn offline_channel_is_removable_but_never_auto_bound() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let store = Store::open(tmp.path().to_owned()).await?;
        let kind = "chatgpt-desktop";
        assert!(store.resolve_cli_worker_ref(kind).await.is_err());
        let no_channel = serde_json::from_value(json!({
            "kind":kind, "protocol":"desktop", "name":"Desktop"
        }))?;
        assert!(store.save_acp_worker(no_channel).await.is_err());
        assert!(store.acp_workers().await?.is_empty());

        // A persisted binding whose peer is no longer online.
        sqlx::query(
            "INSERT INTO acp_workers (id, name, kind, command, args_json, protocol, updated_at)
             VALUES ('desk', 'Desktop', ?, 'peer:closed', '[\"binding\"]', 'desktop', 1)",
        )
        .bind(kind)
        .execute(&store.pool)
        .await?;
        sqlx::query(
            "INSERT INTO acp_workers (id, name, kind, command, protocol, updated_at)
             VALUES ('second', 'Desktop', ?, 'peer:other', 'desktop', 2)",
        )
        .bind(kind)
        .execute(&store.pool)
        .await?;
        for ambiguous in ["Desktop", kind] {
            let err = store.resolve_cli_worker_ref(ambiguous).await.unwrap_err();
            assert_eq!(err.code, "conflict");
        }
        assert_eq!(
            store.resolve_cli_worker_ref("desk").await?.command,
            "peer:closed"
        );
        store.delete_acp_worker("second").await?;
        assert_eq!(store.resolve_cli_worker_ref(kind).await?.id, "desk");
        let probe = store.probe_acp_worker_version("desk").await?.probe;
        assert_eq!(probe.effective_protocol, "desktop");
        assert!(!probe.ok && probe.resolved_command.is_none());
        let batch = store.probe_all_acp_workers().await?;
        assert_eq!(batch["desk"].probe.effective_protocol, "desktop");
        assert!(!batch["desk"].probe.ok);
        sqlx::query(
            "INSERT INTO acp_sessions(task_id, worker_id, external_session_id, updated_at)
             VALUES ('chat:fixture', 'desk', 'session', 1)",
        )
        .execute(&store.pool)
        .await?;
        let patch = |body| serde_json::from_value::<AcpWorkerUpdate>(body).unwrap();
        let channel = store.desktop_channel_lease("peer:closed").await?;
        let create = serde_json::from_value(json!({
            "kind":kind, "protocol":"desktop", "name":"New", "command":"peer:closed"
        }))?;
        assert_eq!(
            store.save_acp_worker(create).await.unwrap_err().code,
            "conflict"
        );
        let rebind = patch(json!({"command":"peer:closed"}));
        let err = store.update_acp_worker("desk", rebind).await.unwrap_err();
        assert_eq!(err.code, "conflict");
        drop(channel);
        let lock = store
            .operation_lock("desktop-worker:desk")
            .await
            .lock_owned()
            .await;
        assert!(store.delete_acp_worker("desk").await.is_err());
        let rebind = patch(json!({"command":"peer:closed"}));
        let err = store.update_acp_worker("desk", rebind).await.unwrap_err();
        assert_eq!(err.code, "conflict");
        drop(lock);

        for invalid in [
            json!({"kind":"custom","protocol":"cli","command":"example"}),
            json!({"protocol":"cli"}),
            json!({"kind":"claude-desktop"}),
            json!({"args":["new-binding"]}),
        ] {
            assert!(
                store
                    .update_acp_worker("desk", patch(invalid))
                    .await
                    .is_err()
            );
        }
        let disable = patch(json!({"enabled":false, "args":[]}));
        let worker = store.update_acp_worker("desk", disable).await?;
        assert!(!worker.enabled);
        assert_eq!(worker.parsed_args(), vec!["binding"]);
        let cli = serde_json::from_value(json!({
            "name":"CLI", "kind":"claude", "protocol":"cli", "command":"test"
        }))?;
        store.save_acp_worker(cli).await?;
        let items = store.desktop_workers().await?;
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "desk");
        assert!(store.acp_session("chat:fixture").await?.is_some());
        store.delete_acp_worker("desk").await?;
        assert!(store.acp_session("chat:fixture").await?.is_none());
        Ok(())
    }
}
