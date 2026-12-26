//! 100% Codex-compatible MCP management:
//! - Sanitized stdio transport (`env_clear` + platform core vars + `env_vars` +
//!   literal `env` overlay - `NON_INHERITABLE_ENV_VARS` + 16 KiB stderr ring)
//! - Streamable HTTP transport (`bearer_token_env_var`, `http_headers`,
//!   `env_http_headers`, `mcp-session-id`, JSON & SSE replies)
//! - Parallel startup (`startup_timeout_sec` default 30s, `mcp_optional_startup_grace_ms`
//!   default 1000ms, `required` enforcement) & cross-turn connection reuse
//! - Exact Codex tool filtering (`enabled_tools`, `disabled_tools`, `_meta.ui.visibility`)
//! - Exact Codex namespaced naming (`mcp__<sanitized_server>` + `<sanitized_tool>`,
//!   128-byte cap + 12-hex collision suffixes, flat `mcp__<server>__<tool>`)
//! - Exact JSON Schema sanitization + BFS `$defs` pruning + 4-pass 5,000-byte compaction
//! - Exact MCP Resource tools (`list_mcp_resources`, `list_mcp_resource_templates`,
//!   `read_mcp_resource`) with pagination limits
//! - Exact BM25 deferred `tool_search` returning `tool_search_output`
//! - Exact MCP result mapping (`structuredContent` precedence, modality stripping,
//!   `Wall time: {:.4} seconds\nOutput:` header, Codex truncation)

mod tasks;

use super::config::{CodexConfig, CodexMcpServerConfig, CodexMcpTransport};
use super::truncate::{TruncationPolicy, truncate_text};
use crate::error::{Fault, Result};
use crate::process::{self, ProcessTree};
use crate::provider::stream;
use futures::StreamExt;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue, USER_AGENT};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::Mutex as AsyncMutex;

pub const MAX_TOOL_NAME_LENGTH: usize = 128;
pub const TOOL_SEARCH_DEFAULT_LIMIT: usize = 8;
const STDERR_RING_CAP: usize = 16 * 1024;
const MAX_RESOURCE_PAGES: usize = 100;
const MAX_RESOURCES_PER_SERVER: usize = 2_048;

const NON_INHERITABLE_ENV_VARS: &[&str] = &[
    "CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN",
    "NODE_REPL_AUTH_TOKEN",
    "CODEX_GUARDIAN_DECISIONS_API_KEY",
    "OPENAI_FEDERATION_RULE_ID",
    "OPENAI_IDENTITY_TOKEN_FILE",
    "OPENAI_WORKLOAD_IDENTITY_CONTEXT",
];

#[cfg(windows)]
const DEFAULT_ENV_VARS: &[&str] = &[
    "PATH",
    "PATHEXT",
    "SHELL",
    "COMSPEC",
    "SYSTEMROOT",
    "WINDIR",
    "SYSTEMDRIVE",
    "USERNAME",
    "USERDOMAIN",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "PROGRAMDATA",
    "LOCALAPPDATA",
    "APPDATA",
    "TEMP",
    "TMP",
    "TMPDIR",
    "POWERSHELL",
    "PWSH",
];

#[cfg(not(windows))]
const DEFAULT_ENV_VARS: &[&str] = &[
    "HOME",
    "LOGNAME",
    "PATH",
    "SHELL",
    "USER",
    "__CF_USER_TEXT_ENCODING",
    "LANG",
    "LC_ALL",
    "TERM",
    "TMPDIR",
    "TZ",
];

#[derive(Clone, Debug)]
pub struct CodexMcpTool {
    pub server_name: String,
    pub raw_tool_name: String,
    /// Wire namespace: `mcp__<sanitized_server>`
    pub callable_namespace: String,
    /// Wire function name inside namespace: `<sanitized_tool>`
    pub callable_name: String,
    /// Flattened/hook lookup name: `mcp__<sanitized_server>__<sanitized_tool>`
    pub flat_name: String,
    pub description: String,
    pub title: String,
    pub namespace_description: Arc<str>,
    pub parameters: Value,
    pub supports_parallel: bool,
    pub tool_timeout_sec: f64,
}

enum TransportPeer {
    Stdio(Box<CodexStdioPeer>),
    Http(Box<CodexHttpPeer>),
}

struct CodexStdioPeer {
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    stderr_tail: Arc<Mutex<VecDeque<u8>>>,
    _tree: ProcessTree,
    _child: Child,
}

impl CodexStdioPeer {
    fn start(
        command: &str,
        args: &[String],
        env: &BTreeMap<String, String>,
        env_vars: &[String],
        cwd: Option<&Path>,
    ) -> Result<Self> {
        let mut cmd = process::command(command);
        cmd.args(args)
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }

        // Exact Codex child environment assembly
        let mut final_env: BTreeMap<String, (String, String)> = BTreeMap::new();
        let insert_env = |map: &mut BTreeMap<String, (String, String)>, k: String, v: String| {
            #[cfg(windows)]
            let norm = k.to_ascii_uppercase();
            #[cfg(not(windows))]
            let norm = k.clone();
            map.insert(norm, (k, v));
        };

        for &var in DEFAULT_ENV_VARS {
            if let Ok(val) = std::env::var(var) {
                insert_env(&mut final_env, var.to_owned(), val);
            }
        }
        for var in env_vars {
            if let Ok(val) = std::env::var(var) {
                insert_env(&mut final_env, var.clone(), val);
            }
        }
        for (k, v) in env {
            insert_env(&mut final_env, k.clone(), v.clone());
        }
        for &banned in NON_INHERITABLE_ENV_VARS {
            #[cfg(windows)]
            final_env.remove(&banned.to_ascii_uppercase());
            #[cfg(not(windows))]
            final_env.remove(banned);
        }
        for (_, (k, v)) in final_env {
            cmd.env(k, v);
        }

        let (mut child, tree) = process::spawn(&mut cmd)?;
        let input = child
            .stdin
            .take()
            .ok_or_else(|| Fault::upstream("MCP stdin unavailable"))?;
        let output = child
            .stdout
            .take()
            .ok_or_else(|| Fault::upstream("MCP stdout unavailable"))?;
        let stderr_tail = Arc::new(Mutex::new(VecDeque::new()));
        if let Some(mut stderr) = child.stderr.take() {
            let ring = stderr_tail.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                loop {
                    match stderr.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if let Ok(mut g) = ring.lock() {
                                let overflow = (g.len() + n).saturating_sub(STDERR_RING_CAP);
                                let drop_n = overflow.min(g.len());
                                if drop_n > 0 {
                                    g.drain(..drop_n);
                                }
                                g.extend(&buf[..n]);
                            }
                        }
                    }
                }
            });
        }
        Ok(Self {
            input,
            output: BufReader::new(output),
            stderr_tail,
            _tree: tree,
            _child: child,
        })
    }

    fn recent_stderr(&self) -> String {
        let Ok(g) = self.stderr_tail.lock() else {
            return String::new();
        };
        let bytes: Vec<u8> = g.iter().copied().collect();
        String::from_utf8_lossy(&bytes).trim().chars().take(600).collect()
    }

    async fn send(&mut self, msg: &Value) -> Result<()> {
        let mut raw = serde_json::to_vec(msg)?;
        raw.push(b'\n');
        self.input
            .write_all(&raw)
            .await
            .map_err(|_| Fault::upstream("failed writing to MCP stdio process"))?;
        self.input
            .flush()
            .await
            .map_err(|_| Fault::upstream("failed flushing MCP stdio process"))
    }

    async fn receive(&mut self) -> Result<Value> {
        let mut line = Vec::new();
        loop {
            let buf = self
                .output
                .fill_buf()
                .await
                .map_err(|_| Fault::upstream("failed reading MCP stdio process"))?;
            if buf.is_empty() {
                let diag = self.recent_stderr();
                let msg = if diag.is_empty() {
                    "MCP stdio process closed unexpectedly".to_owned()
                } else {
                    format!("MCP stdio process closed unexpectedly (stderr: {diag})")
                };
                return Err(Fault::upstream(msg));
            }
            let nl = buf.iter().position(|&b| b == b'\n');
            let take = nl.map_or(buf.len(), |i| i + 1);
            if line.len() + take > 8 * 1024 * 1024 {
                return Err(Fault::upstream("MCP stdio message exceeded 8 MiB limit"));
            }
            line.extend_from_slice(&buf[..take]);
            self.output.consume(take);
            if nl.is_some() {
                break;
            }
        }
        serde_json::from_slice(&line)
            .map_err(|_| Fault::upstream("MCP stdio process returned invalid JSON-RPC"))
    }
}

struct CodexHttpPeer {
    client: reqwest::Client,
    url: String,
    headers: HeaderMap,
    session_id: Option<String>,
    protocol_version: String,
}

impl CodexHttpPeer {
    fn new(
        client: reqwest::Client,
        url: &str,
        bearer_token_env_var: Option<&str>,
        http_headers: &BTreeMap<String, String>,
        env_http_headers: &BTreeMap<String, String>,
    ) -> Result<Self> {
        let address = reqwest::Url::parse(url).map_err(|_| Fault::invalid("invalid MCP URL"))?;
        if !matches!(address.scheme(), "http" | "https") || !address.username().is_empty()
            || address.password().is_some() || address.host().is_none()
            || address.query().is_some() || address.fragment().is_some()
        {
            return Err(Fault::invalid("invalid MCP HTTP endpoint"));
        }
        if (bearer_token_env_var.is_some() || !http_headers.is_empty() || !env_http_headers.is_empty())
            && !crate::extensions::http_endpoint::permits_credentials(&address)
        {
            return Err(Fault::invalid("MCP credentials require HTTPS or loopback HTTP"));
        }
        let client = crate::extensions::http_endpoint::client(&client, &address)?.clone();
        let mut headers = HeaderMap::new();
        headers.insert(
            USER_AGENT,
            HeaderValue::from_static(concat!("subwake-mcp-client/", env!("CARGO_PKG_VERSION"))),
        );
        if let Some(env_var) = bearer_token_env_var {
            let token = std::env::var(env_var).map_err(|_| {
                Fault::invalid(format!(
                    "MCP server bearer_token_env_var `{env_var}` is unset"
                ))
            })?;
            let trimmed = token.trim();
            if trimmed.is_empty() {
                return Err(Fault::invalid(format!(
                    "MCP server bearer_token_env_var `{env_var}` is empty"
                )));
            }
            let hv = HeaderValue::from_str(&format!("Bearer {trimmed}"))
                .map_err(|_| Fault::invalid("invalid bearer token header"))?;
            headers.insert(AUTHORIZATION, hv);
        }
        for (k, v) in http_headers {
            if let (Ok(name), Ok(val)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v))
            {
                headers.insert(name, val);
            }
        }
        for (k, env_var) in env_http_headers {
            if let Ok(val) = std::env::var(env_var) {
                let trimmed = val.trim();
                if !trimmed.is_empty()
                    && let (Ok(name), Ok(hv)) = (
                        HeaderName::from_bytes(k.as_bytes()),
                        HeaderValue::from_str(trimmed),
                    )
                {
                    headers.insert(name, hv);
                }
            }
        }
        Ok(Self {
            client,
            url: url.to_owned(),
            headers,
            session_id: None,
            protocol_version: "2025-11-25".into(),
        })
    }

    async fn post(&mut self, msg: &Value) -> Result<reqwest::Response> {
        let mut req = self
            .client
            .post(&self.url)
            .headers(self.headers.clone())
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "application/json, text/event-stream")
            .header("mcp-protocol-version", &self.protocol_version);
        if let Some(sid) = &self.session_id {
            req = req.header("mcp-session-id", sid);
        }
        let resp = req
            .json(msg)
            .send()
            .await
            .map_err(|e| Fault::upstream(format!("MCP HTTP request failed: {e}")))?;
        if let Some(sid) = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            self.session_id = Some(sid.to_owned());
        }
        if !resp.status().is_success() {
            return Err(Fault::upstream(format!(
                "MCP HTTP endpoint returned status {}",
                resp.status()
            )));
        }
        Ok(resp)
    }
}

struct LiveMcpServer {
    peer: TransportPeer,
    next_id: u64,
    server_instructions: Option<Arc<str>>,
    config_fingerprint: String,
    tool_timeout_sec: f64,
    tools_list_changed: bool,
    tasks_supported: bool,
    task_cancellation: bool,
    task_modes: HashMap<String, tasks::Mode>,
}

impl LiveMcpServer {
    async fn connect(
        cfg: &CodexMcpServerConfig,
        client: &reqwest::Client,
        default_cwd: Option<&Path>,
    ) -> Result<Self> {
        let peer = match &cfg.transport {
            CodexMcpTransport::Stdio {
                command,
                args,
                env,
                env_vars,
                cwd,
            } => TransportPeer::Stdio(Box::new(CodexStdioPeer::start(
                command,
                args,
                env,
                env_vars,
                cwd.as_deref().or(default_cwd),
            )?)),
            CodexMcpTransport::StreamableHttp {
                url,
                bearer_token_env_var,
                http_headers,
                env_http_headers,
            } => TransportPeer::Http(Box::new(CodexHttpPeer::new(
                client.clone(),
                url,
                bearer_token_env_var.as_deref(),
                http_headers,
                env_http_headers,
            )?)),
        };

        let fingerprint = connection_fingerprint(cfg, default_cwd);
        let mut server = Self {
            peer,
            next_id: 1,
            server_instructions: None,
            config_fingerprint: fingerprint,
            tool_timeout_sec: cfg.tool_timeout_sec,
            tools_list_changed: false,
            tasks_supported: false,
            task_cancellation: false,
            task_modes: HashMap::new(),
        };
        server.initialize().await?;
        Ok(server)
    }

    async fn initialize(&mut self) -> Result<()> {
        let init = self
            .request(
                "initialize",
                json!({
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": {
                        "name": "subwake-mcp-client",
                        "version": env!("CARGO_PKG_VERSION"),
                    }
                }),
                30.0,
            )
            .await?;
        let caps = &init["capabilities"]["tasks"];
        self.tasks_supported = caps["requests"]["tools"]["call"].is_object();
        self.task_cancellation = caps["cancel"].is_object();
        if let Some(proto) = init["protocolVersion"].as_str()
            && let TransportPeer::Http(http) = &mut self.peer
        {
            http.protocol_version = proto.to_owned();
        }
        if let Some(instr) = init["instructions"].as_str() {
            let trimmed = instr.trim();
            if !trimmed.is_empty() {
                self.server_instructions =
                    Some(Arc::from(&trimmed[..trimmed.floor_char_boundary(8192)]));
            }
        }
        let _ = self.notify("notifications/initialized", json!({})).await;
        Ok(())
    }

    async fn notify(&mut self, method: &str, params: Value) -> Result<()> {
        let msg = json!({"jsonrpc": "2.0", "method": method, "params": params});
        match &mut self.peer {
            TransportPeer::Stdio(p) => p.send(&msg).await,
            TransportPeer::Http(p) => {
                let _ = p.post(&msg).await?;
                Ok(())
            }
        }
    }

    async fn request(&mut self, method: &str, params: Value, timeout_sec: f64) -> Result<Value> {
        self.tracked_request(method, params, timeout_sec, None).await
    }

    async fn tracked_request(
        &mut self, method: &str, params: Value, timeout_sec: f64,
        progress: Option<&mut tasks::Progress<'_>>,
    ) -> Result<Value> {
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        let dur = Duration::from_secs_f64(timeout_sec.clamp(1.0, 3600.0));
        tokio::time::timeout(dur, self.exchange(id, &msg, progress))
            .await
            .map_err(|_| Fault::upstream(format!("MCP `{method}` timed out after {timeout_sec}s")))?
    }

    async fn exchange(&mut self, id: u64, msg: &Value, mut progress: Option<&mut tasks::Progress<'_>>) -> Result<Value> {
        match &mut self.peer {
            TransportPeer::Stdio(p) => {
                p.send(msg).await?;
                loop {
                    let reply = p.receive().await?;
                    if let Some(p) = progress.as_deref_mut() { p.observe(&reply); }
                    if reply["id"] == id && reply["method"].is_null() {
                        return extract_rpc_result(reply);
                    }
                    if reply["method"].as_str() == Some("notifications/tools/list_changed") {
                        self.tools_list_changed = true;
                        continue;
                    }
                    if let (Some(req_id), Some(method)) = (reply.get("id"), reply["method"].as_str()) {
                        let resp = if method == "ping" {
                            json!({"jsonrpc": "2.0", "id": req_id, "result": {}})
                        } else {
                            json!({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": "unsupported"}})
                        };
                        let _ = p.send(&resp).await;
                    }
                }
            }
            TransportPeer::Http(p) => {
                let resp = p.post(msg).await?;
                let is_sse = resp
                    .headers()
                    .get(CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|s| s.starts_with("text/event-stream"));
                if !is_sse {
                    let reply = stream::json_response(resp).await?;
                    if reply["id"] != id || !reply["method"].is_null() {
                        return Err(Fault::upstream("Unexpected MCP response id"));
                    }
                    return extract_rpc_result(reply);
                }
                let mut frames = Box::pin(stream::frames(resp));
                while let Some(frame) = frames.next().await {
                    if let stream::Frame::Data(item) = frame? {
                        if let Some(p) = progress.as_deref_mut() { p.observe(&item); }
                        if item["method"].as_str() == Some("notifications/tools/list_changed") {
                            self.tools_list_changed = true;
                            continue;
                        }
                        if item["id"] == id && item["method"].is_null() {
                            return extract_rpc_result(item);
                        }
                    }
                }
                Err(Fault::upstream("MCP SSE stream ended before reply"))
            }
        }
    }
}

fn extract_rpc_result(msg: Value) -> Result<Value> {
    if let Some(err) = msg.get("error").filter(|v| !v.is_null()) {
        let code = err["code"].as_i64().unwrap_or(-32000);
        let text = err["message"].as_str().unwrap_or("MCP JSON-RPC error");
        return Err(Fault::upstream(format!("MCP error ({code}): {text}")));
    }
    Ok(msg["result"].clone())
}

struct StartingMcpServer {
    config: CodexMcpServerConfig,
    fingerprint: String,
    handle: tokio::task::JoinHandle<Result<LiveMcpServer>>,
}

struct CachedServerTools {
    fingerprint: String,
    raw_tools: Vec<RawDiscoveredTool>,
}

/// Prepared handle for running an MCP tool call without holding the session lock.
#[derive(Clone)]
pub struct PreparedMcpCall {
    pub tool: CodexMcpTool,
    handle: Arc<AsyncMutex<LiveMcpServer>>,
}

impl PreparedMcpCall {
    pub async fn execute(
        self,
        store: &crate::store::Store,
        run: &crate::types::Run,
        call_id: &str,
        arguments: Value,
        supports_images: bool,
        truncation: TruncationPolicy,
    ) -> Result<(Value, bool, bool)> {
        let progress = tasks::Progress::new(store, run, call_id, &self.tool.raw_tool_name);
        execute_mcp_tool_call(&self.handle, &self.tool, arguments, supports_images, truncation, progress).await
    }
}

/// Persistent per-chat Codex MCP manager holding live server connections,
/// background startup handles, failed-config cache, and normalized tool catalog.
#[derive(Default)]
pub struct CodexMcpManager {
    servers: BTreeMap<String, Arc<AsyncMutex<LiveMcpServer>>>,
    /// Slow optional servers still completing startup in the background (not killed on grace timeout).
    starting: BTreeMap<String, StartingMcpServer>,
    /// Failed optional server configs (`server_name -> (fingerprint, error)`), preventing
    /// repeated respawn loops on broken configs until the config changes.
    failed: BTreeMap<String, (String, String)>,
    /// Cached sanitized/compacted tools per connected server (`server_name -> CachedServerTools`),
    /// avoiding redundant `tools/list` RPCs on every turn step.
    cached_raw_tools: BTreeMap<String, CachedServerTools>,
    /// Last active server configs for targeted refresh (`refresh_server_tools`).
    active_configs: BTreeMap<String, CodexMcpServerConfig>,
    /// Servers that newly failed during the latest `sync()` call (emitted once).
    pub newly_unavailable: Vec<String>,
    pub tools: Vec<CodexMcpTool>,
    pub unavailable: Vec<String>,
    pub deferred_servers: Vec<String>,
    /// Lookup by flattened `mcp__<server>__<tool>` OR bare `<callable_name>`
    flat_index: HashMap<String, usize>,
    /// Namespace -> description (for `tool_search` & wire `type: "namespace"`)
    pub namespaces: BTreeMap<String, String>,
}

impl Drop for CodexMcpManager {
    fn drop(&mut self) {
        for (_, pending) in std::mem::take(&mut self.starting) {
            pending.handle.abort();
        }
    }
}

impl CodexMcpManager {
    pub fn has_servers(&self) -> bool {
        !self.servers.is_empty() || !self.deferred_servers.is_empty()
    }

    pub fn has_tools(&self) -> bool {
        !self.tools.is_empty()
    }

    pub fn prepare_call(&self, name: &str) -> Option<PreparedMcpCall> {
        let tool = self.lookup(name)?.clone();
        let handle = self.servers.get(&tool.server_name)?.clone();
        Some(PreparedMcpCall { tool, handle })
    }

    pub fn lookup(&self, name: &str) -> Option<&CodexMcpTool> {
        self.flat_index
            .get(name)
            .and_then(|&idx| self.tools.get(idx))
            .or_else(|| {
                // Match namespace-qualified `mcp__server.tool` or bare callable_name if unique
                if let Some((ns, fn_name)) = name.split_once('.') {
                    return self
                        .tools
                        .iter()
                        .find(|t| t.callable_namespace == ns && t.callable_name == fn_name);
                }
                let mut matches = self.tools.iter().filter(|t| t.callable_name == name);
                let first = matches.next()?;
                if matches.next().is_none() {
                    Some(first)
                } else {
                    None
                }
            })
    }

    /// Reconcile live connections against `cfg.mcp_servers`:
    /// - Reuses unchanged live connections and their cached `tools/list` catalog
    /// - Keeps slow optional servers finishing in the background across turns instead of killing them
    /// - Caches failed optional servers per config fingerprint so broken configs are never respawned in a loop
    /// - Enforces `required` server startup and only emits `newly_unavailable` once per newly failed server
    pub async fn sync(
        &mut self,
        cfg: &CodexConfig,
        client: &reqwest::Client,
        cwd: Option<&Path>,
        scopes: &crate::extensions::roles::RoleScope,
    ) -> Result<()> {
        if cfg.mcp_servers.values().filter(|c| c.enabled).count() > MAX_CATALOG_SERVERS {
            return Err(Fault::invalid("too many enabled MCP servers for a single catalog"));
        }
        let enabled_configs: BTreeMap<String, CodexMcpServerConfig> = cfg
            .mcp_servers
            .iter()
            .filter(|(_, c)| c.enabled)
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let fingerprints: BTreeMap<String, String> = enabled_configs
            .iter()
            .map(|(k, c)| (k.clone(), connection_fingerprint(c, cwd)))
            .collect();

        // 1. Drop removed or config-changed live servers
        let mut keep_live = HashSet::new();
        for (name, fp) in &fingerprints {
            if let Some(existing) = self.servers.get(name)
                && existing.lock().await.config_fingerprint == *fp
            {
                keep_live.insert(name.clone());
            }
        }
        self.servers.retain(|k, _| keep_live.contains(k));

        // 2. Abort removed or config-changed background startups
        let stale_starting: Vec<String> = self
            .starting
            .iter()
            .filter(|(k, entry)| fingerprints.get(*k).map(String::as_str) != Some(entry.fingerprint.as_str()))
            .map(|(k, _)| k.clone())
            .collect();
        for k in stale_starting {
            if let Some(old) = self.starting.remove(&k) {
                old.handle.abort();
            }
        }

        // 3. Evict removed or config-changed failed caches & tool caches
        self.failed.retain(|k, (fp, _)| {
            fingerprints.get(k).map(String::as_str) == Some(fp.as_str())
                && !enabled_configs.get(k).is_some_and(|c| c.required)
        });
        self.cached_raw_tools.retain(|k, cached| {
            self.servers.contains_key(k)
                && fingerprints.get(k).map(String::as_str) == Some(cached.fingerprint.as_str())
        });

        let mut failed_required: Vec<String> = Vec::new();
        self.newly_unavailable.clear();

        // 4. Harvest any already-finished background startups without waiting
        let finished_names: Vec<String> = self
            .starting
            .iter()
            .filter(|(_, entry)| entry.handle.is_finished())
            .map(|(k, _)| k.clone())
            .collect();
        for name in finished_names {
            if let Some(entry) = self.starting.remove(&name) {
                let outcome = entry.handle.await;
                self.record_startup_outcome(
                    entry.config,
                    entry.fingerprint,
                    outcome,
                    &mut failed_required,
                );
            }
        }

        // 5. Spawn missing servers in background tasks (skipping already-live, still-starting, or cached-failed optional servers)
        let mut spawned_any = false;
        for (name, server_cfg) in &enabled_configs {
            if self.servers.contains_key(name) || self.starting.contains_key(name) {
                continue;
            }
            if !server_cfg.required && self.failed.contains_key(name) {
                continue;
            }
            let fp = fingerprints.get(name).cloned().unwrap_or_default();
            let c = client.clone();
            let dir = cwd.map(Path::to_path_buf);
            let scfg_bg = server_cfg.clone();
            let handle = tokio::spawn(async move {
                let timeout = Duration::from_secs_f64(scfg_bg.startup_timeout_sec);
                match tokio::time::timeout(
                    timeout,
                    LiveMcpServer::connect(&scfg_bg, &c, dir.as_deref()),
                )
                .await
                {
                    Ok(res) => res,
                    Err(_) => Err(Fault::upstream("startup timed out")),
                }
            });
            self.starting.insert(
                name.clone(),
                StartingMcpServer {
                    config: server_cfg.clone(),
                    fingerprint: fp,
                    handle,
                },
            );
            spawned_any = true;
        }

        // 6. Wait for required startups (always) and newly spawned optional startups (up to grace).
        // Never abort still-starting optional servers when the grace period expires!
        if !self.starting.is_empty() {
            let grace = Duration::from_millis(cfg.mcp_optional_startup_grace_ms);
            let deadline = if spawned_any && !grace.is_zero() {
                Some(Instant::now() + grace)
            } else {
                None
            };

            while !self.starting.is_empty() {
                let has_required = self.starting.values().any(|s| s.config.required);
                let rem = if has_required {
                    None
                } else if let Some(dl) = deadline {
                    let left = dl.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        break;
                    }
                    Some(left)
                } else {
                    break;
                };

                let names: Vec<String> = self.starting.keys().cloned().collect();
                let wait_outcome = {
                    let futs: Vec<_> = self.starting.values_mut().map(|s| &mut s.handle).collect();
                    let select = futures::future::select_all(futs);
                    match rem {
                        Some(dur) => match tokio::time::timeout(dur, select).await {
                            Ok((res, idx, _)) => Some((idx, res)),
                            Err(_) => None,
                        },
                        None => {
                            let (res, idx, _) = select.await;
                            Some((idx, res))
                        }
                    }
                };
                let Some((idx, outcome)) = wait_outcome else {
                    break;
                };
                if let Some(entry) = self.starting.remove(&names[idx]) {
                    self.record_startup_outcome(
                        entry.config,
                        entry.fingerprint,
                        outcome,
                        &mut failed_required,
                    );
                }
            }
        }

        self.unavailable = self.failed.keys().cloned().collect();
        self.deferred_servers = self.starting.keys().cloned().collect();
        self.active_configs = enabled_configs.clone();

        if !failed_required.is_empty() {
            return Err(Fault::upstream(format!(
                "required MCP servers failed to initialize: {}",
                failed_required.join("; ")
            )));
        }

        // 7. Discover & cache tools ONLY for newly connected servers (or servers whose tool list changed)
        let to_discover: Vec<(String, String, CodexMcpServerConfig, Arc<AsyncMutex<LiveMcpServer>>)> =
            self.servers
                .iter()
                .filter(|(name, _)| !self.cached_raw_tools.contains_key(*name))
                .filter_map(|(name, handle)| {
                    let scfg = enabled_configs.get(name)?.clone();
                    let fp = fingerprints.get(name)?.clone();
                    Some((name.clone(), fp, scfg, handle.clone()))
                })
                .collect();

        for (name, fp, scfg, handle) in to_discover {
            let raw_tools = discover_server_tools(&name, &scfg, &handle).await;
            self.cached_raw_tools.insert(
                name,
                CachedServerTools {
                    fingerprint: fp,
                    raw_tools,
                },
            );
        }

        self.rebuild_catalog(scopes);
        Ok(())
    }

    fn record_startup_outcome(
        &mut self,
        scfg: CodexMcpServerConfig,
        fingerprint: String,
        outcome: std::result::Result<Result<LiveMcpServer>, tokio::task::JoinError>,
        failed_required: &mut Vec<String>,
    ) {
        match outcome {
            Ok(Ok(live)) => {
                self.failed.remove(&scfg.name);
                self.servers
                    .insert(scfg.name, Arc::new(AsyncMutex::new(live)));
            }
            Ok(Err(err)) => {
                if scfg.required {
                    failed_required.push(format!("{}: {}", scfg.name, err.message));
                } else {
                    self.failed
                        .insert(scfg.name.clone(), (fingerprint, err.message));
                    self.newly_unavailable.push(scfg.name);
                }
            }
            Err(_) => {
                if scfg.required {
                    failed_required.push(format!("{}: startup task panicked", scfg.name));
                } else {
                    self.failed.insert(
                        scfg.name.clone(),
                        (fingerprint, "startup task aborted".to_owned()),
                    );
                    self.newly_unavailable.push(scfg.name);
                }
            }
        }
    }

    /// Re-query `tools/list` for a single connected server (e.g. after `enable_toolset`
    /// or `notifications/tools/list_changed`) and rebuild the normalized catalog.
    pub async fn refresh_server_tools(
        &mut self,
        server_name: &str,
        scopes: &crate::extensions::roles::RoleScope,
    ) -> Result<bool> {
        let (Some(handle), Some(scfg)) = (
            self.servers.get(server_name).cloned(),
            self.active_configs.get(server_name).cloned(),
        ) else {
            return Ok(false);
        };
        let fp = handle.lock().await.config_fingerprint.clone();
        let raw_tools = discover_server_tools(server_name, &scfg, &handle).await;
        self.cached_raw_tools.insert(
            server_name.to_owned(),
            CachedServerTools {
                fingerprint: fp,
                raw_tools,
            },
        );
        self.rebuild_catalog(scopes);
        Ok(true)
    }

    fn rebuild_catalog(&mut self, scopes: &crate::extensions::roles::RoleScope) {
        let mut raw_entries: Vec<RawDiscoveredTool> = Vec::new();
        for cached in self.cached_raw_tools.values() {
            raw_entries.extend(cached.raw_tools.iter().cloned());
        }

        let mut normalized = normalize_mcp_tools(raw_entries);
        self.namespaces.clear();
        normalized.retain(|tool| {
            let id = self
                .active_configs
                .get(&tool.server_name)
                .and_then(|cfg| cfg.subwake_server_id.as_deref())
                .unwrap_or(&tool.server_name);
            let alias = format!("mcp__{}__{}", tool.server_name, tool.raw_tool_name);
            scopes.allows(&tool.flat_name, Some(&alias), Some(id))
        });
        self.flat_index.clear();
        for (idx, tool) in normalized.iter().enumerate() {
            self.namespaces
                .entry(tool.callable_namespace.clone())
                .or_insert_with(|| tool.namespace_description.to_string());
            self.flat_index.insert(tool.flat_name.clone(), idx);
        }
        self.tools = normalized;
    }

    /// Execute `list_mcp_resources`.
    pub async fn list_resources(
        &self,
        server: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Value> {
        self.list_resource_pages("resources/list", "resources", server, cursor).await
    }

    /// Execute `list_mcp_resource_templates`.
    pub async fn list_resource_templates(
        &self,
        server: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Value> {
        self.list_resource_pages("resources/templates/list", "resourceTemplates", server, cursor).await
    }

    async fn list_resource_pages(
        &self,
        method: &str,
        field: &str,
        server: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Value> {
        if cursor.is_some() && server.is_none() {
            return Err(Fault::invalid(
                "cursor can only be used when a server is specified",
            ));
        }
        // A named server always returns exactly one page and its original cursor.
        if let Some(name) = server {
            let handle = self.servers.get(name).ok_or_else(|| Fault::missing("MCP server"))?;
            let params = cursor.map_or_else(|| json!({}), |c| json!({"cursor": c}));
            let mut res = handle.lock().await.request(method, params, 30.0).await?;
            let mut out = json!({"server": name});
            out[field] = Value::Array(resource_items(&mut res, field, name).collect());
            if let Some(next) = res["nextCursor"].as_str().filter(|s| !s.is_empty()) {
                out["nextCursor"] = json!(next);
            }
            return Ok(out);
        }

        let mut all = Vec::new();
        let mut pagination = Vec::new();
        for (name, handle) in &self.servers {
            let hint = collect_resource_pages(name, field, &mut all, |params| async move {
                handle.lock().await.request(method, params, 30.0).await
            }).await;
            if let Some(hint) = hint {
                pagination.push(hint);
            }
        }
        let mut out = json!({});
        out[field] = Value::Array(all);
        if !pagination.is_empty() {
            out["pagination"] = Value::Array(pagination);
        }
        if !self.deferred_servers.is_empty() {
            out["deferredServers"] = json!(self.deferred_servers);
        }
        Ok(out)
    }

    /// Execute `read_mcp_resource`.
    pub async fn read_resource(&self, server: &str, uri: &str) -> Result<Value> {
        let server = server.trim();
        let uri = uri.trim();
        if server.is_empty() || uri.is_empty() {
            return Err(Fault::invalid("server and uri must be non-empty"));
        }
        let handle = self
            .servers
            .get(server)
            .ok_or_else(|| Fault::missing("MCP server"))?
            .clone();
        let res = handle
            .lock()
            .await
            .request("resources/read", json!({"uri": uri}), 30.0)
            .await?;
        let mut out = match res {
            Value::Object(map) => map,
            other => {
                let mut m = Map::new();
                m.insert("contents".into(), other);
                m
            }
        };
        out.insert("server".into(), json!(server));
        out.insert("uri".into(), json!(uri));
        Ok(Value::Object(out))
    }

    /// Build Responses API `type: "namespace"` tool specs for all MCP tools
    /// (sorted alphabetically inside each namespace, matching Codex `merge_into_namespaces`).
    pub fn build_wire_namespace_specs(&self, deferred: bool) -> Vec<Value> {
        let mut grouped: BTreeMap<&str, Vec<&CodexMcpTool>> = BTreeMap::new();
        for tool in &self.tools {
            grouped
                .entry(tool.callable_namespace.as_str())
                .or_default()
                .push(tool);
        }
        let mut specs = Vec::new();
        for (ns, mut list) in grouped {
            list.sort_by(|a, b| a.callable_name.cmp(&b.callable_name));
            let desc = self
                .namespaces
                .get(ns)
                .cloned()
                .unwrap_or_else(|| format!("Tools in the {ns} namespace."));
            let tools_json: Vec<Value> = list
                .into_iter()
                .map(|t| {
                    let mut entry = json!({
                        "type": "function",
                        "name": t.callable_name,
                        "description": t.description,
                        "strict": false,
                        "parameters": t.parameters,
                    });
                    if deferred {
                        entry["defer_loading"] = json!(true);
                    }
                    entry
                })
                .collect();
            specs.push(json!({
                "type": "namespace",
                "name": ns,
                "description": desc,
                "tools": tools_json,
            }));
        }
        specs
    }

    /// Build flat `type: "function"` specs for Chat Completions fallback providers.
    pub fn build_flat_function_specs(&self) -> Vec<Value> {
        self.tools
            .iter()
            .map(|t| {
                json!({
                    "type": "function",
                    "name": t.flat_name,
                    "description": t.description,
                    "strict": false,
                    "parameters": t.parameters,
                })
            })
            .collect()
    }

    /// Render a compact `<tools>` developer WorldState fragment listing deferred MCP
    /// namespaces (mirroring `codex-rs/core/src/context/world_state/tools.rs`, capped
    /// at 4 KiB) so models immediately see connected MCP sources like `mcp__REA` in
    /// their developer context alongside `tool_search`.
    pub fn render_tools_world_state_fragment(&self) -> Option<String> {
        if self.namespaces.is_empty() || self.tools.is_empty() {
            return None;
        }
        const MAX_FRAGMENT_BYTES: usize = 4 * 1024;
        let mut lines = Vec::new();
        let mut used = 0usize;
        for (ns, desc) in &self.namespaces {
            let ns_tools: Vec<&str> = self
                .tools
                .iter()
                .filter(|t| t.callable_namespace == *ns)
                .map(|t| t.callable_name.as_str())
                .collect();
            if ns_tools.is_empty() {
                continue;
            }
            let preview: Vec<&str> = ns_tools.iter().copied().take(8).collect();
            let suffix = if ns_tools.len() > 8 { ", ..." } else { "" };
            let trimmed = desc.trim();
            let summary = if trimmed.is_empty() {
                format!("- {ns} ({} tools, e.g. {}{})", ns_tools.len(), preview.join(", "), suffix)
            } else {
                let short_desc = if trimmed.len() > 220 {
                    let end = trimmed.floor_char_boundary(220);
                    format!("{}...", trimmed[..end].trim_end())
                } else {
                    trimmed.to_owned()
                };
                format!(
                    "- {ns}: {short_desc} ({} tools, e.g. {}{})",
                    ns_tools.len(),
                    preview.join(", "),
                    suffix
                )
            };
            if used + summary.len() + 1 > MAX_FRAGMENT_BYTES {
                break;
            }
            used += summary.len() + 1;
            lines.push(summary);
        }
        if lines.is_empty() {
            return None;
        }
        Some(format!(
            "<tools>\nDeferred MCP tool namespaces available via `tool_search`:\n{}\n</tools>",
            lines.join("\n")
        ))
    }

    /// Build the exact Codex `tool_search` wire spec (`type: "tool_search"`, `execution: "client"`).
    pub fn build_tool_search_spec(&self) -> Value {
        let sources_block = if self.namespaces.is_empty() {
            "None currently enabled.".to_owned()
        } else {
            self.namespaces
                .iter()
                .map(|(ns, desc)| {
                    let ns_tools: Vec<&str> = self
                        .tools
                        .iter()
                        .filter(|t| t.callable_namespace == *ns)
                        .map(|t| t.callable_name.as_str())
                        .collect();
                    let sample = if ns_tools.is_empty() {
                        String::new()
                    } else {
                        let preview: Vec<&str> = ns_tools.iter().copied().take(8).collect();
                        let suffix = if ns_tools.len() > 8 { ", ..." } else { "" };
                        format!(" ({} tools, e.g. {}{})", ns_tools.len(), preview.join(", "), suffix)
                    };
                    let trimmed = desc.trim();
                    if trimmed.is_empty() {
                        format!("- {ns}{sample}")
                    } else {
                        format!("- {ns}: {trimmed}{sample}")
                    }
                })
                .collect::<Vec<_>>()
                .join("\n")
        };
        let description = format!(
            "# Tool discovery\n\n\
             Searches over deferred tool metadata with BM25 and exposes matching tools for the next model call.\n\n\
             You have access to tools from the following sources:\n\
             {sources_block}\n\
             Some of the tools may not have been provided to you upfront, and you should use this tool (`tool_search`) to search for the required tools. For MCP tool discovery, always use `tool_search` instead of `list_mcp_resources` or `list_mcp_resource_templates`."
        );
        json!({
            "type": "tool_search",
            "execution": "client",
            "description": description,
            "parameters": {
                "type": "object",
                "properties": {
                    "limit": {
                        "type": "number",
                        "description": "Maximum number of tools to return. Defaults to 8."
                    },
                    "query": {
                        "type": "string",
                        "description": "Search query for deferred tools."
                    }
                },
                "required": ["query"],
                "additionalProperties": false
            }
        })
    }

    /// Pure-Rust BM25 search over deferred MCP tools with `+namespace` / `+term` filtering
    /// and exact/prefix identifier boosts, returning coalesced `LoadableToolSpec::Namespace`
    /// entries for `tool_search_output`.
    pub fn search_tools_bm25(&self, query: &str, limit: Option<usize>) -> Vec<Value> {
        let limit = limit.unwrap_or(TOOL_SEARCH_DEFAULT_LIMIT).clamp(1, 32);
        if self.tools.is_empty() {
            return Vec::new();
        }

        // Parse `+namespace` / `+required` directives and preserve compound identifiers
        let mut required_namespaces: HashSet<String> = HashSet::new();
        let mut required_terms: Vec<String> = Vec::new();
        let mut raw_idents: Vec<String> = Vec::new();
        let mut bm25_query_terms: Vec<String> = Vec::new();

        for raw_piece in query.split_whitespace() {
            let (is_required, rest) = match raw_piece.strip_prefix('+') {
                Some(r) => (true, r),
                None => (false, raw_piece),
            };
            let cleaned = rest
                .trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ';'))
                .trim();
            if cleaned.is_empty() {
                continue;
            }
            let cleaned = cleaned.strip_prefix("select:").unwrap_or(cleaned);
            let lc = cleaned.to_ascii_lowercase();

            if is_required {
                let matched_ns = self.tools.iter().find_map(|t| {
                    let ns_lc = t.callable_namespace.to_ascii_lowercase();
                    let srv_lc = t.server_name.to_ascii_lowercase();
                    let san_srv = format!("mcp__{}", sanitize_tool_ident(&t.server_name)).to_ascii_lowercase();
                    if lc == ns_lc || lc == srv_lc || lc == san_srv {
                        Some(t.callable_namespace.clone())
                    } else {
                        None
                    }
                });
                if let Some(ns) = matched_ns {
                    required_namespaces.insert(ns);
                    continue;
                }
                required_terms.push(lc.clone());
            }

            raw_idents.push(lc);
            bm25_query_terms.extend(tokenize_bm25(cleaned));
        }

        let candidates: Vec<usize> = self
            .tools
            .iter()
            .enumerate()
            .filter(|(_, t)| {
                required_namespaces.is_empty()
                    || required_namespaces.contains(&t.callable_namespace)
            })
            .map(|(idx, _)| idx)
            .collect();
        if candidates.is_empty() {
            return Vec::new();
        }

        let docs: Vec<(usize, Vec<String>, HashSet<String>)> = candidates
            .iter()
            .map(|&idx| {
                let t = &self.tools[idx];
                let prop_keys: Vec<String> = t
                    .parameters
                    .get("properties")
                    .and_then(Value::as_object)
                    .map(|m| m.keys().cloned().collect())
                    .unwrap_or_default();
                let name_tokens: HashSet<String> = tokenize_bm25(&format!(
                    "{} {}",
                    t.callable_name, t.raw_tool_name
                ))
                .into_iter()
                .collect();
                let corpus = format!(
                    "{} {} {} {} {} {} {}",
                    t.flat_name,
                    t.callable_name,
                    t.raw_tool_name,
                    t.server_name,
                    t.title,
                    t.description,
                    prop_keys.join(" ")
                );
                (idx, tokenize_bm25(&corpus), name_tokens)
            })
            .collect();

        let n = docs.len() as f64;
        let avg_dl = (docs.iter().map(|(_, d, _)| d.len()).sum::<usize>() as f64 / n).max(1.0);
        let mut df: HashMap<&str, usize> = HashMap::new();
        for (_, doc, _) in &docs {
            let unique: HashSet<&str> = doc.iter().map(String::as_str).collect();
            for term in unique {
                *df.entry(term).or_insert(0) += 1;
            }
        }

        let namespace_terms: HashMap<_,_> = self.namespaces.iter().map(|(ns, desc)|
            (ns.as_str(), tokenize_bm25(desc))).collect();
        let k1 = 1.5;
        let b = 0.75;
        let mut scored: Vec<(f64, usize)> = docs
            .iter()
            .filter_map(|(idx, doc, name_tokens)| {
                let t = &self.tools[*idx];
                let callable_lc = t.callable_name.to_ascii_lowercase();
                let raw_lc = t.raw_tool_name.to_ascii_lowercase();
                let flat_lc = t.flat_name.to_ascii_lowercase();
                let dotted_lc = format!("{}.{}", t.callable_namespace, t.callable_name).to_ascii_lowercase();

                let namespace = namespace_terms.get(t.callable_namespace.as_str()).map(Vec::as_slice).unwrap_or_default();
                // Enforce non-namespace `+required` terms
                for req in &required_terms {
                    let req_san = sanitize_tool_ident(req).to_ascii_lowercase();
                    let sub_tokens = tokenize_bm25(req);
                    let direct_hit = callable_lc.contains(&req_san)
                        || raw_lc.contains(req.as_str())
                        || flat_lc.contains(&req_san)
                        || doc.iter().chain(namespace).any(|tok| tok.contains(req.as_str()));
                    let all_sub = !sub_tokens.is_empty()
                        && sub_tokens
                            .iter()
                            .all(|st| doc.iter().chain(namespace).any(|tok| tok == st || tok.contains(st.as_str())));
                    if !direct_hit && !all_sub {
                        return None;
                    }
                }

                if bm25_query_terms.is_empty() && raw_idents.is_empty() {
                    return Some((1.0, *idx));
                }

                let dl = doc.len() as f64;
                let mut tf: HashMap<&str, usize> = HashMap::new();
                for token in doc {
                    *tf.entry(token.as_str()).or_insert(0) += 1;
                }
                let mut score = 0.0;
                for q in &bm25_query_terms {
                    if name_tokens.contains(q.as_str()) {
                        score += 2.0;
                    }
                    let freq = tf.get(q.as_str()).copied().unwrap_or(0) as f64;
                    if freq == 0.0 {
                        if doc.iter().chain(namespace).any(|tok| tok.contains(q.as_str())) {
                            score += 0.25;
                        }
                        continue;
                    }
                    let doc_freq = df.get(q.as_str()).copied().unwrap_or(0) as f64;
                    let idf = ((n - doc_freq + 0.5) / (doc_freq + 0.5) + 1.0).ln();
                    score += idf * (freq * (k1 + 1.0)) / (freq + k1 * (1.0 - b + b * dl / avg_dl));
                }

                // Exact / prefix / substring boosts on tool identifiers
                for ident in &raw_idents {
                    let ident_san = sanitize_tool_ident(ident).to_ascii_lowercase();
                    if callable_lc == *ident
                        || callable_lc == ident_san
                        || raw_lc == *ident
                        || flat_lc == *ident
                        || flat_lc == ident_san
                        || dotted_lc == *ident
                    {
                        score += 30.0;
                    } else if callable_lc.starts_with(&ident_san) || raw_lc.starts_with(ident.as_str()) {
                        score += 12.0;
                    } else if ident.len() >= 3
                        && (callable_lc.contains(&ident_san) || raw_lc.contains(ident.as_str()))
                    {
                        score += 6.0;
                    }
                }

                (score > 0.0).then_some((score, *idx))
            })
            .collect();

        scored.sort_by(|a, b| {
            b.0.partial_cmp(&a.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| self.tools[a.1].flat_name.cmp(&self.tools[b.1].flat_name))
        });

        // Coalesce matching tools into `LoadableToolSpec::Namespace` entries
        let mut by_ns: BTreeMap<&str, Vec<&CodexMcpTool>> = BTreeMap::new();
        for (_, idx) in scored.into_iter().take(limit) {
            let t = &self.tools[idx];
            by_ns.entry(t.callable_namespace.as_str()).or_default().push(t);
        }

        by_ns
            .into_iter()
            .map(|(ns, mut list)| {
                list.sort_by(|a, b| a.callable_name.cmp(&b.callable_name));
                let desc = self
                    .namespaces
                    .get(ns)
                    .cloned()
                    .unwrap_or_else(|| format!("Tools in the {ns} namespace."));
                let tools: Vec<Value> = list
                    .into_iter()
                    .map(|t| {
                        json!({
                            "type": "function",
                            "name": t.callable_name,
                            "description": t.description,
                            "strict": false,
                            "defer_loading": true,
                            "parameters": t.parameters,
                        })
                    })
                    .collect();
                json!({
                    "type": "namespace",
                    "name": ns,
                    "description": desc,
                    "tools": tools,
                })
            })
            .collect()
    }
}

const MAX_CATALOG_SERVERS: usize = 32;
const MAX_SERVER_TOOLS: usize = 512;
const MAX_SERVER_CATALOG_BYTES: usize = 1024 * 1024;

fn resource_items<'a>(
    response: &mut Value,
    field: &str,
    server: &'a str,
) -> impl Iterator<Item = Value> + use<'a> {
    let items = response
        .get_mut(field)
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .unwrap_or_default();
    items.into_iter().map(move |mut item| {
        if let Some(obj) = item.as_object_mut() {
            obj.insert("server".into(), json!(server));
        }
        item
    })
}

/// Each server has its own cursor chain and budget. A partial result includes
/// enough information to continue via a named-server request.
async fn collect_resource_pages<F>(
    server: &str,
    field: &str,
    all: &mut Vec<Value>,
    mut request: impl FnMut(Value) -> F,
) -> Option<Value>
where
    F: std::future::Future<Output = Result<Value>>,
{
    let mut seen = HashSet::new();
    let mut remaining = MAX_RESOURCES_PER_SERVER;
    let mut cursor: Option<String> = None;
    for page in 1..=MAX_RESOURCE_PAGES {
        let params = cursor.as_ref().map_or_else(|| json!({}), |c| json!({"cursor": c}));
        let Ok(mut res) = request(params).await else {
            return Some(json!({"server":server, "reason":"request_failed", "nextCursor":cursor}));
        };
        let count = res[field].as_array().map_or(0, Vec::len);
        all.extend(resource_items(&mut res, field, server).take(remaining));
        if count > remaining {
            // Resume on this page, not the next, or its uncollected tail would be lost.
            return Some(json!({"server":server, "reason":"item_limit", "nextCursor":cursor, "skip":remaining}));
        }
        remaining -= count;
        let next = res["nextCursor"].as_str().filter(|s| !s.is_empty())?;
        if next.len() > 64 * 1024 {
            return Some(json!({"server":server, "reason":"cursor_too_long"}));
        }
        if !seen.insert(next.to_owned()) {
            return Some(json!({"server":server, "reason":"repeated_cursor"}));
        }
        if remaining == 0 || page == MAX_RESOURCE_PAGES {
            let reason = if remaining == 0 { "item_limit" } else { "page_limit" };
            return Some(json!({"server":server, "reason":reason, "nextCursor":next}));
        }
        cursor = Some(next.to_owned());
    }
    None
}

fn connection_fingerprint(cfg: &CodexMcpServerConfig, cwd: Option<&Path>) -> String {
    crate::types::digest(&serde_json::to_vec(&(cfg, cwd)).expect("serializable MCP configuration"))
}

// Count serialized bytes without allocating a second copy of an untrusted schema.
struct CatalogBudget(usize);
impl std::io::Write for CatalogBudget {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.checked_sub(data.len()).ok_or(std::io::ErrorKind::FileTooLarge)?;
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
}

async fn discover_server_tools(
    name: &str,
    scfg: &CodexMcpServerConfig,
    handle: &Arc<AsyncMutex<LiveMcpServer>>,
) -> Vec<RawDiscoveredTool> {
    let mut raw_entries = Vec::new();
    let mut srv = handle.lock().await;
    let instr = srv.server_instructions.clone();
    srv.task_modes.clear();
    let mut budget = CatalogBudget(MAX_SERVER_CATALOG_BYTES - instr.as_ref().map_or(0, |v| v.len()));
    let mut cursor: Option<String> = None;
    let mut pages = 0usize;
    while pages < 20 {
        pages += 1;
        let params = match &cursor {
            Some(c) => json!({"cursor": c}),
            None => json!({}),
        };
        let Ok(res) = srv.request("tools/list", params, 30.0).await else {
            break;
        };
        if let Some(arr) = res["tools"].as_array() {
            for tool in arr {
                let Some(tname) = tool["name"].as_str() else {
                    continue;
                };
                if !tool_allowed(scfg, tname) || !tool_visible_to_model(tool) {
                    continue;
                }
                if raw_entries.len() >= MAX_SERVER_TOOLS || serde_json::to_writer(&mut budget, tool).is_err() {
                    return raw_entries;
                }
                let mut schema = tool["inputSchema"].clone();
                if !schema.is_object() {
                    schema = json!({"type": "object", "properties": {}});
                }
                if schema.get("properties").is_none() || schema["properties"].is_null() {
                    schema["properties"] = json!({});
                }
                sanitize_json_schema(&mut schema);
                prune_unreachable_definitions(&mut schema);
                compact_large_tool_schema(&mut schema, scfg.tool_input_schema_max_bytes);

                let read_only = tool["annotations"]["readOnlyHint"].as_bool() == Some(true);
                if let Some(mode) = tasks::Mode::parse(&tool["execution"]["taskSupport"]) {
                    srv.task_modes.insert(tname.to_owned(), mode);
                }
                raw_entries.push(RawDiscoveredTool {
                    server_name: name.to_owned(),
                    raw_tool_name: tname.to_owned(),
                    description: tool["description"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned(),
                    title: tool["title"]
                        .as_str()
                        .or_else(|| tool["annotations"]["title"].as_str())
                        .unwrap_or_default()
                        .to_owned(),
                    server_instructions: instr.clone(),
                    parameters: schema,
                    supports_parallel: scfg.supports_parallel_tool_calls || read_only,
                    tool_timeout_sec: scfg.tool_timeout_sec,
                });
            }
        }
        cursor = res["nextCursor"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    raw_entries
}

async fn execute_mcp_tool_call(
    handle: &Arc<AsyncMutex<LiveMcpServer>>,
    tool: &CodexMcpTool,
    arguments: Value,
    supports_images: bool,
    truncation: TruncationPolicy,
    mut progress: tasks::Progress<'_>,
) -> Result<(Value, bool, bool)> {
    let started = Instant::now();
    let raw = tasks::invoke(handle, tool, arguments, &mut progress).await?;
    let tools_changed = std::mem::take(&mut handle.lock().await.tools_list_changed);
    let elapsed = started.elapsed().as_secs_f64();
    let is_error = raw["isError"].as_bool() == Some(true);
    let header = format!("Wall time: {elapsed:.4} seconds\nOutput:");
    let policy = truncation.with_serialization_allowance();

    // Exact Codex `structuredContent` vs `content` precedence:
    if let Some(structured) = raw.get("structuredContent").filter(|v| !v.is_null()) {
        let body = serde_json::to_string(structured).unwrap_or_default();
        let text = truncate_text(&format!("{header}\n{body}"), policy);
        return Ok((Value::String(text), !is_error, tools_changed));
    }

    let mut parts: Vec<Value> = vec![json!({"type": "input_text", "text": header})];
    let mut has_media = false;
    if let Some(arr) = raw["content"].as_array() {
        for block in arr {
            match block["type"].as_str() {
                Some("text") => {
                    let t = block["text"].as_str().unwrap_or_default();
                    parts.push(json!({"type": "input_text", "text": t}));
                }
                Some("image") => {
                    if supports_images
                        && let Some(data) = block["data"].as_str()
                    {
                        let url = if data.trim_start().to_ascii_lowercase().starts_with("data:") {
                            data.trim().to_owned()
                        } else {
                            let clean_b64: String = data
                                .chars()
                                .filter(|c| !c.is_ascii_whitespace())
                                .collect();
                            let mime = block["mimeType"]
                                .as_str()
                                .filter(|m| m.to_ascii_lowercase().starts_with("image/"))
                                .unwrap_or("image/png");
                            format!("data:{mime};base64,{clean_b64}")
                        };
                        has_media = true;
                        parts.push(json!({"type": "input_image", "image_url": url}));
                    } else {
                        parts.push(json!({
                            "type": "input_text",
                            "text": "<image content omitted because you do not support image input>",
                        }));
                    }
                }
                Some("audio") => {
                    parts.push(json!({
                        "type": "input_text",
                        "text": "<audio content omitted because you do not support audio input>",
                    }));
                }
                _ => {
                    parts.push(json!({
                        "type": "input_text",
                        "text": serde_json::to_string(block).unwrap_or_else(|_| "<content>".into()),
                    }));
                }
            }
        }
    }
    if !has_media {
        let joined = parts
            .into_iter()
            .filter_map(|p| p["text"].as_str().map(str::to_owned))
            .collect::<Vec<_>>()
            .join("\n");
        let text = truncate_text(&joined, policy);
        Ok((Value::String(text), !is_error, tools_changed))
    } else {
        Ok((Value::Array(parts), !is_error, tools_changed))
    }
}

fn tokenize_bm25(s: &str) -> Vec<String> {
    s.split(|c: char| !c.is_alphanumeric())
        .map(str::to_ascii_lowercase)
        .filter(|t| !t.is_empty())
        .collect()
}

fn tool_allowed(cfg: &CodexMcpServerConfig, tool_name: &str) -> bool {
    let allow_ok = cfg
        .enabled_tools
        .as_ref()
        .is_none_or(|list| list.iter().any(|n| n == tool_name));
    let deny_ok = cfg
        .disabled_tools
        .as_ref()
        .is_none_or(|list| !list.iter().any(|n| n == tool_name));
    allow_ok && deny_ok
}

fn tool_visible_to_model(tool: &Value) -> bool {
    if let Some(vis) = tool["_meta"]["ui"]["visibility"].as_array() {
        return vis.iter().any(|v| v.as_str() == Some("model"));
    }
    true
}

#[derive(Clone)]
struct RawDiscoveredTool {
    server_name: String,
    raw_tool_name: String,
    description: String,
    title: String,
    server_instructions: Option<Arc<str>>,
    parameters: Value,
    supports_parallel: bool,
    tool_timeout_sec: f64,
}

pub fn sanitize_tool_ident(raw: &str) -> String {
    let out: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if out.is_empty() { "_".into() } else { out }
}

fn short_hash12(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    let hex: String = digest.iter().take(6).map(|b| format!("{b:02x}")).collect();
    hex
}

fn normalize_mcp_tools(mut raw: Vec<RawDiscoveredTool>) -> Vec<CodexMcpTool> {
    raw.sort_by(|a, b| {
        a.server_name
            .cmp(&b.server_name)
            .then_with(|| a.raw_tool_name.cmp(&b.raw_tool_name))
    });

    // Detect namespace collisions across distinct server names
    let mut ns_sources: HashMap<String, HashSet<String>> = HashMap::new();
    for entry in &raw {
        let mut ns = sanitize_tool_ident(&entry.server_name);
        if !ns.starts_with("mcp__") {
            ns = format!("mcp__{ns}");
        }
        ns_sources
            .entry(ns)
            .or_default()
            .insert(entry.server_name.clone());
    }

    let mut used_combined: HashSet<String> = HashSet::new();
    let mut out = Vec::with_capacity(raw.len());
    for entry in raw {
        let raw_ns_id = format!("{}\0{}", entry.server_name, entry.server_name);
        let raw_tool_id = format!("{raw_ns_id}\0{}", entry.raw_tool_name);

        let mut ns = sanitize_tool_ident(&entry.server_name);
        if !ns.starts_with("mcp__") {
            ns = format!("mcp__{ns}");
        }
        if ns_sources.get(&ns).is_some_and(|s| s.len() > 1) {
            ns = format!("{ns}_{}", short_hash12(&raw_ns_id));
        }

        let mut tool_name = sanitize_tool_ident(&entry.raw_tool_name);
        let mut attempt = 0usize;
        loop {
            let combined = format!("{ns}{tool_name}");
            if combined.len() + 2 <= MAX_TOOL_NAME_LENGTH && used_combined.insert(combined) {
                break;
            }
            let hash_in = if attempt == 0 {
                raw_tool_id.clone()
            } else {
                format!("{raw_tool_id}\0{attempt}")
            };
            let suffix = format!("_{}", short_hash12(&hash_in));
            let max_tool_len = MAX_TOOL_NAME_LENGTH.saturating_sub(ns.len() + 2);
            if max_tool_len >= 13 {
                let keep = max_tool_len - 13;
                let prefix: String = tool_name.chars().take(keep).collect();
                tool_name = format!("{prefix}{suffix}");
            } else {
                ns = ns.chars().take(MAX_TOOL_NAME_LENGTH - 15).collect();
                tool_name = suffix;
            }
            attempt += 1;
        }

        let flat_name = format!(
            "{}__{}",
            ns.trim_end_matches('_'),
            tool_name.trim_start_matches('_')
        );
        let ns_desc = entry
            .server_instructions
            .unwrap_or_else(|| Arc::from(format!("Tools in the {ns} namespace.")));
        out.push(CodexMcpTool {
            server_name: entry.server_name,
            raw_tool_name: entry.raw_tool_name,
            callable_namespace: ns,
            callable_name: tool_name,
            flat_name,
            description: entry.description,
            title: entry.title,
            namespace_description: ns_desc,
            parameters: entry.parameters,
            supports_parallel: entry.supports_parallel,
            tool_timeout_sec: entry.tool_timeout_sec,
        });
    }
    out
}

/// Exact Codex `sanitize_json_schema` (`codex-rs/tools/src/json_schema.rs`).
pub fn sanitize_json_schema(value: &mut Value) {
    match value {
        Value::Bool(_) => {
            *value = json!({"type": "string"});
        }
        Value::Array(arr) => {
            for item in arr.iter_mut() {
                sanitize_json_schema(item);
            }
        }
        Value::Object(map) => {
            if let Some(Value::Object(props)) = map.get_mut("properties") {
                for v in props.values_mut() {
                    sanitize_json_schema(v);
                }
            }
            if let Some(items) = map.get_mut("items") {
                sanitize_json_schema(items);
            }
            if let Some(ap) = map.get_mut("additionalProperties")
                && !ap.is_boolean()
            {
                sanitize_json_schema(ap);
            }
            for key in ["prefixItems", "anyOf", "oneOf", "allOf"] {
                if let Some(v) = map.get_mut(key) {
                    sanitize_json_schema(v);
                }
            }
            for defs_key in ["$defs", "definitions"] {
                if let Some(defs) = map.get_mut(defs_key) {
                    if let Some(obj) = defs.as_object_mut() {
                        for v in obj.values_mut() {
                            sanitize_json_schema(v);
                        }
                    } else {
                        map.remove(defs_key);
                    }
                }
            }
            if let Some(c) = map.remove("const") {
                map.insert("enum".into(), Value::Array(vec![c]));
            }

            let valid_types = extract_valid_schema_types(map.get("type"));
            if valid_types.is_empty() {
                if map.contains_key("$ref")
                    || map.contains_key("anyOf")
                    || map.contains_key("oneOf")
                    || map.contains_key("allOf")
                {
                    map.remove("type");
                    return;
                }
                let inferred = if map.contains_key("properties")
                    || map.contains_key("required")
                    || map.contains_key("additionalProperties")
                {
                    Some("object")
                } else if map.contains_key("items") || map.contains_key("prefixItems") {
                    Some("array")
                } else if map.contains_key("enum") || map.contains_key("format") {
                    Some("string")
                } else if map.contains_key("minimum")
                    || map.contains_key("maximum")
                    || map.contains_key("exclusiveMinimum")
                    || map.contains_key("exclusiveMaximum")
                    || map.contains_key("multipleOf")
                {
                    Some("number")
                } else {
                    None
                };
                if let Some(t) = inferred {
                    map.insert("type".into(), json!(t));
                } else {
                    map.clear();
                    return;
                }
            } else if valid_types.len() == 1 {
                map.insert("type".into(), json!(valid_types[0]));
            } else {
                map.insert("type".into(), json!(valid_types));
            }

            let types_after = extract_valid_schema_types(map.get("type"));
            if types_after.iter().any(|t| t == "object") && !map.contains_key("properties") {
                map.insert("properties".into(), json!({}));
            }
            if types_after.iter().any(|t| t == "array") && !map.contains_key("items") {
                map.insert("items".into(), json!({"type": "string"}));
            }
        }
        _ => {}
    }
}

fn extract_valid_schema_types(val: Option<&Value>) -> Vec<String> {
    const ALLOWED: &[&str] = &[
        "string", "number", "boolean", "integer", "object", "array", "null",
    ];
    match val {
        Some(Value::String(s)) if ALLOWED.contains(&s.as_str()) => vec![s.clone()],
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .filter(|s| ALLOWED.contains(s))
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    }
}

/// BFS from `$ref` strings outside `$defs`/`definitions` to drop unreachable defs.
pub fn prune_unreachable_definitions(root: &mut Value) {
    let Some(obj) = root.as_object() else { return };
    if !obj.contains_key("$defs") && !obj.contains_key("definitions") {
        return;
    }
    let mut queue: VecDeque<(String, String)> = VecDeque::new();
    let mut visited: HashSet<(String, String)> = HashSet::new();

    for (k, v) in obj {
        if k != "$defs" && k != "definitions" {
            collect_local_refs(v, &mut queue);
        }
    }
    while let Some((section, name)) = queue.pop_front() {
        if !visited.insert((section.clone(), name.clone())) {
            continue;
        }
        if let Some(def_val) = obj
            .get(&section)
            .and_then(Value::as_object)
            .and_then(|m| m.get(&name))
        {
            collect_local_refs(def_val, &mut queue);
        }
    }

    if let Some(map) = root.as_object_mut() {
        for section in ["$defs", "definitions"] {
            if let Some(Value::Object(defs)) = map.get_mut(section) {
                defs.retain(|k, _| visited.contains(&(section.to_owned(), k.clone())));
                if defs.is_empty() {
                    map.remove(section);
                }
            }
        }
    }
}

fn collect_local_refs(val: &Value, queue: &mut VecDeque<(String, String)>) {
    match val {
        Value::Object(map) => {
            if let Some(r) = map.get("$ref").and_then(Value::as_str) {
                for (prefix, section) in [("#/$defs/", "$defs"), ("#/definitions/", "definitions")] {
                    if let Some(rest) = r.strip_prefix(prefix) {
                        let name = rest.split('/').next().unwrap_or(rest);
                        if !name.is_empty() {
                            queue.push_back((section.to_owned(), name.to_owned()));
                        }
                    }
                }
            }
            for v in map.values() {
                collect_local_refs(v, queue);
            }
        }
        Value::Array(arr) => {
            for v in arr {
                collect_local_refs(v, queue);
            }
        }
        _ => {}
    }
}

/// 4-pass Codex schema compaction (`codex-rs/tools/src/json_schema/compaction.rs`).
pub fn compact_large_tool_schema(value: &mut Value, max_bytes: usize) {
    let fits = |v: &Value| serde_json::to_string(v).map_or(0, |s| s.len()) <= max_bytes;
    if fits(value) {
        return;
    }
    // Pass 1: strip descriptions
    strip_schema_descriptions(value);
    if fits(value) {
        return;
    }
    // Pass 2: drop $defs / definitions & replace $ref objects with {}
    drop_schema_definitions(value);
    if fits(value) {
        return;
    }
    // Pass 3: collapse complex schema objects at depth >= 3
    collapse_deep_schema_objects(value, 0);
    if fits(value) {
        return;
    }
    // Pass 4: prune compositions (anyOf / oneOf / allOf)
    prune_schema_compositions(value);
}

fn strip_schema_descriptions(val: &mut Value) {
    match val {
        Value::Object(map) => {
            map.remove("description");
            for v in map.values_mut() {
                strip_schema_descriptions(v);
            }
        }
        Value::Array(arr) => {
            for v in arr.iter_mut() {
                strip_schema_descriptions(v);
            }
        }
        _ => {}
    }
}

fn drop_schema_definitions(val: &mut Value) {
    match val {
        Value::Object(map) => {
            if map.contains_key("$ref") {
                map.clear();
                return;
            }
            map.remove("$defs");
            map.remove("definitions");
            for v in map.values_mut() {
                drop_schema_definitions(v);
            }
        }
        Value::Array(arr) => {
            for v in arr.iter_mut() {
                drop_schema_definitions(v);
            }
        }
        _ => {}
    }
}

fn collapse_deep_schema_objects(val: &mut Value, depth: usize) {
    match val {
        Value::Object(map) => {
            if depth >= 3
                && (map.contains_key("items")
                    || map.contains_key("anyOf")
                    || map.contains_key("oneOf")
                    || map.contains_key("allOf")
                    || map.contains_key("properties")
                    || map.contains_key("additionalProperties")
                    || map.contains_key("$ref"))
            {
                map.clear();
                return;
            }
            for v in map.values_mut() {
                collapse_deep_schema_objects(v, depth + 1);
            }
        }
        Value::Array(arr) => {
            for v in arr.iter_mut() {
                collapse_deep_schema_objects(v, depth + 1);
            }
        }
        _ => {}
    }
}

fn prune_schema_compositions(val: &mut Value) {
    match val {
        Value::Object(map) => {
            if map.contains_key("anyOf") || map.contains_key("oneOf") || map.contains_key("allOf") {
                map.clear();
                return;
            }
            for v in map.values_mut() {
                prune_schema_compositions(v);
            }
        }
        Value::Array(arr) => {
            for v in arr.iter_mut() {
                prune_schema_compositions(v);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn template_aggregation_follows_each_servers_cursor_independently() {
        let mut all = Vec::new();
        for server in ["a", "b"] {
            let mut calls = Vec::new();
            let hint = collect_resource_pages(server, "resourceTemplates", &mut all, |params| {
                let response = match params["cursor"].as_str() {
                    None => json!({"resourceTemplates":[{"name":"first"}], "nextCursor":"two"}),
                    Some("two") => json!({"resourceTemplates":[], "nextCursor":"three"}),
                    Some("three") => json!({"resourceTemplates":[{"server":"wrong","name":"last"}]}),
                    _ => panic!("unexpected cursor"),
                };
                calls.push(params);
                std::future::ready(Ok(response))
            }).await;
            assert!(hint.is_none());
            assert_eq!(calls, [json!({}), json!({"cursor":"two"}), json!({"cursor":"three"})]);
        }
        assert_eq!(all, [
            json!({"server":"a","name":"first"}), json!({"server":"a","name":"last"}),
            json!({"server":"b","name":"first"}), json!({"server":"b","name":"last"}),
        ]);
        let mgr = CodexMcpManager::default();
        assert!(mgr.list_resource_templates(None, Some("two")).await.is_err());
    }

    #[tokio::test]
    async fn template_aggregation_reports_limits_and_stalled_pagination() {
        let mut all = Vec::new();
        let hint = collect_resource_pages("a", "resourceTemplates", &mut all, |params| {
            let page = if params["cursor"] == "two" {
                json!({"resourceTemplates":[{},{}], "nextCursor":"three"})
            } else {
                json!({"resourceTemplates":vec![json!({}); MAX_RESOURCES_PER_SERVER - 1], "nextCursor":"two"})
            };
            std::future::ready(Ok(page))
        }).await.unwrap();
        assert_eq!(all.len(), MAX_RESOURCES_PER_SERVER);
        assert_eq!(hint, json!({"server":"a","reason":"item_limit","nextCursor":"two","skip":1}));

        let mut pages = 0;
        let hint = collect_resource_pages("b", "resourceTemplates", &mut all, |_| {
            pages += 1;
            std::future::ready(Ok(json!({"resourceTemplates":[{}], "nextCursor":pages.to_string()})))
        }).await.unwrap();
        assert_eq!(pages, MAX_RESOURCE_PAGES);
        assert_eq!(all.len(), MAX_RESOURCES_PER_SERVER + MAX_RESOURCE_PAGES);
        assert_eq!(hint["reason"], "page_limit");
        assert_eq!(hint["nextCursor"], MAX_RESOURCE_PAGES.to_string());

        let hint = collect_resource_pages("c", "resourceTemplates", &mut all, |_| {
            std::future::ready(Ok(json!({"resourceTemplates":[], "nextCursor":"same"})))
        }).await.unwrap();
        assert_eq!(hint["reason"], "repeated_cursor");
        let hint = collect_resource_pages("d", "resourceTemplates", &mut all, |params| {
            std::future::ready(if params["cursor"] == "retry" {
                Err(Fault::invalid("fixture"))
            } else {
                Ok(json!({"resourceTemplates":[{"name":"kept"}], "nextCursor":"retry"}))
            })
        }).await.unwrap();
        assert_eq!(hint, json!({"server":"d","reason":"request_failed","nextCursor":"retry"}));
        assert_eq!(all.last().unwrap()["name"], "kept");
    }

    #[test]
    fn tool_catalog_serialization_stops_at_the_remaining_budget() {
        let tool = json!({"name":"test","inputSchema":{"type":"object"}});
        let size = tool.to_string().len();
        let mut budget = CatalogBudget(size);
        serde_json::to_writer(&mut budget, &tool).unwrap();
        assert_eq!(budget.0, 0);
        assert!(serde_json::to_writer(&mut budget, &tool).is_err());
    }

    #[test]
    fn credentials_are_rejected_before_contacting_remote_http() {
        let client = reqwest::Client::new();
        let static_headers = BTreeMap::from([("X-Example".into(), "fixture".into())]);
        let env_headers = BTreeMap::from([("X-Example".into(), "SUBWAKE_UNUSED".into())]);
        for (bearer, headers, env) in [
            (None, static_headers, BTreeMap::new()),
            (None, BTreeMap::new(), env_headers),
            (Some("SUBWAKE_UNUSED"), BTreeMap::new(), BTreeMap::new()),
        ] {
            let err = CodexHttpPeer::new(client.clone(), "http://example.invalid", bearer, &headers, &env)
                .err().expect("plaintext credentials must fail locally");
            assert!(err.message.contains("require HTTPS"));
        }
        let empty = BTreeMap::new();
        assert!(CodexHttpPeer::new(client, "http://127.0.0.1:8080", None, &empty, &empty).is_ok());
    }

    #[test]
    fn sanitizes_prunes_and_compacts_schemas() {
        let mut schema = json!({
            "type": "object",
            "properties": {
                "flag": true,
                "mode": {"const": "fast"},
                "used": {"$ref": "#/$defs/Used"},
                "arr": {"type": "array"}
            },
            "$defs": {
                "Used": {"type": "string", "description": "kept"},
                "Unused": {"type": "number", "description": "dropped"}
            }
        });
        sanitize_json_schema(&mut schema);
        prune_unreachable_definitions(&mut schema);
        assert_eq!(schema["properties"]["flag"]["type"], "string");
        assert_eq!(schema["properties"]["mode"]["enum"], json!(["fast"]));
        assert_eq!(schema["properties"]["arr"]["items"]["type"], "string");
        assert!(schema["$defs"]["Used"].is_object());
        assert!(schema["$defs"].get("Unused").is_none());

        // Compaction shrinks oversized schemas cleanly
        compact_large_tool_schema(&mut schema, 120);
        assert!(serde_json::to_string(&schema).unwrap().len() <= 200);
    }

    #[test]
    fn normalizes_namespaced_tools_and_runs_bm25_search() {
        let tools = normalize_mcp_tools(vec![
            RawDiscoveredTool {
                server_name: "github-mcp".into(),
                raw_tool_name: "create-issue".into(),
                description: "Create a GitHub issue in a repository".into(),
                title: "Create Issue".into(),
                server_instructions: Some("GitHub API tools".into()),
                parameters: json!({"type": "object", "properties": {"repo": {"type": "string"}}}),
                supports_parallel: false,
                tool_timeout_sec: 60.0,
            },
            RawDiscoveredTool {
                server_name: "github-mcp".into(),
                raw_tool_name: "list-pulls".into(),
                description: "List pull requests".into(),
                title: "List PRs".into(),
                server_instructions: Some("GitHub API tools".into()),
                parameters: json!({"type": "object", "properties": {}}),
                supports_parallel: true,
                tool_timeout_sec: 60.0,
            },
        ]);
        assert_eq!(tools[0].callable_namespace, "mcp__github_mcp");
        assert_eq!(tools[0].callable_name, "create_issue");
        assert_eq!(tools[0].flat_name, "mcp__github_mcp__create_issue");

        let mut mgr = CodexMcpManager::default();
        for (i, t) in tools.iter().enumerate() {
            mgr.namespaces
                .entry(t.callable_namespace.clone())
                .or_insert_with(|| t.namespace_description.to_string());
            mgr.flat_index.insert(t.flat_name.clone(), i);
        }
        mgr.tools = tools;

        let found = mgr.search_tools_bm25("create github issue", Some(4));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0]["type"], "namespace");
        assert_eq!(found[0]["name"], "mcp__github_mcp");
        assert_eq!(found[0]["tools"][0]["name"], "create_issue");
        assert_eq!(found[0]["tools"][0]["defer_loading"], true);
    }

    #[test]
    fn bm25_supports_plus_namespace_filter_and_exact_name_boost() {
        let tools = normalize_mcp_tools(vec![
            RawDiscoveredTool {
                server_name: "craft_anything".into(),
                raw_tool_name: "core_target_close".into(),
                description: "Close target".into(),
                title: "Close".into(),
                server_instructions: None,
                parameters: json!({"type": "object", "properties": {}}),
                supports_parallel: true,
                tool_timeout_sec: 60.0,
            },
            RawDiscoveredTool {
                server_name: "craft_anything".into(),
                raw_tool_name: "core_target_select".into(),
                description: "Select target".into(),
                title: "Select".into(),
                server_instructions: None,
                parameters: json!({"type": "object", "properties": {}}),
                supports_parallel: true,
                tool_timeout_sec: 60.0,
            },
            RawDiscoveredTool {
                server_name: "craft_anything".into(),
                raw_tool_name: "core_target_open".into(),
                description: "Open a target application window or workspace with many optional configuration parameters and detailed lifecycle behavior.".into(),
                title: "Open Target".into(),
                server_instructions: None,
                parameters: json!({"type": "object", "properties": {"path": {"type": "string"}, "mode": {"type": "string"}}}),
                supports_parallel: true,
                tool_timeout_sec: 60.0,
            },
            RawDiscoveredTool {
                server_name: "other_server".into(),
                raw_tool_name: "core_target_open".into(),
                description: "Open in another namespace".into(),
                title: "Open Other".into(),
                server_instructions: None,
                parameters: json!({"type": "object", "properties": {}}),
                supports_parallel: true,
                tool_timeout_sec: 60.0,
            },
        ]);

        let mut mgr = CodexMcpManager::default();
        for (i, t) in tools.iter().enumerate() {
            mgr.namespaces
                .entry(t.callable_namespace.clone())
                .or_insert_with(|| t.namespace_description.to_string());
            mgr.flat_index.insert(t.flat_name.clone(), i);
        }
        mgr.tools = tools;

        // Exact scenario from live run #128: `+mcp__craft_anything core_target_open` with limit=2
        let found = mgr.search_tools_bm25("+mcp__craft_anything core_target_open", Some(2));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0]["name"], "mcp__craft_anything");
        let names: Vec<&str> = found[0]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(
            names.contains(&"core_target_open"),
            "expected core_target_open in top 2, got {names:?}"
        );
    }

    #[tokio::test]
    async fn failed_optional_mcp_server_is_cached_and_not_respawned_on_next_sync() {
        let mut cfg = CodexConfig::default();
        cfg.mcp_optional_startup_grace_ms = 500;
        cfg.mcp_servers.insert(
            "broken".into(),
            CodexMcpServerConfig {
                name: "broken".into(),
                subwake_server_id: None,
                transport: CodexMcpTransport::Stdio {
                    command: "definitely-nonexistent-subwake-mcp-binary-12345".into(),
                    args: vec![],
                    env: BTreeMap::new(),
                    env_vars: vec![],
                    cwd: None,
                },
                enabled: true,
                required: false,
                startup_timeout_sec: 2.0,
                tool_timeout_sec: 10.0,
                enabled_tools: None,
                disabled_tools: None,
                supports_parallel_tool_calls: false,
                tool_input_schema_max_bytes: 5000,
            },
        );
        let client = reqwest::Client::new();
        let scopes = crate::extensions::roles::RoleScope::full_access();
        let mut mgr = CodexMcpManager::default();

        // First sync: attempts startup, fails, records in `unavailable` AND `newly_unavailable`
        mgr.sync(&cfg, &client, None, &scopes).await.unwrap();
        assert_eq!(mgr.unavailable, vec!["broken"]);
        assert_eq!(mgr.newly_unavailable, vec!["broken"]);

        // Second sync with unchanged config: cached failure, zero respawn, `newly_unavailable` empty!
        mgr.sync(&cfg, &client, None, &scopes).await.unwrap();
        assert_eq!(mgr.unavailable, vec!["broken"]);
        assert!(mgr.newly_unavailable.is_empty());
    }

    #[test]
    fn tool_search_spec_includes_deferred_namespace_tool_counts_and_samples() {
        let tools = normalize_mcp_tools(vec![
            RawDiscoveredTool {
                server_name: "REA".into(),
                raw_tool_name: "binary_overview".into(),
                description: "Summarize binary sections and entrypoints".into(),
                title: "Binary Overview".into(),
                server_instructions: None,
                parameters: json!({"type": "object", "properties": {}}),
                supports_parallel: true,
                tool_timeout_sec: 60.0,
            },
            RawDiscoveredTool {
                server_name: "REA".into(),
                raw_tool_name: "analyze_function".into(),
                description: "Decompile and inspect a native function".into(),
                title: "Analyze Function".into(),
                server_instructions: None,
                parameters: json!({"type": "object", "properties": {}}),
                supports_parallel: true,
                tool_timeout_sec: 60.0,
            },
        ]);

        let mut mgr = CodexMcpManager::default();
        for (i, t) in tools.iter().enumerate() {
            mgr.namespaces
                .entry(t.callable_namespace.clone())
                .or_insert_with(|| t.namespace_description.to_string());
            mgr.flat_index.insert(t.flat_name.clone(), i);
        }
        mgr.tools = tools;

        let spec = mgr.build_tool_search_spec();
        let desc = spec["description"].as_str().unwrap_or("");
        assert!(desc.contains("mcp__REA"), "desc missing namespace: {desc}");
        assert!(desc.contains("2 tools"), "desc missing tool count: {desc}");
        assert!(
            desc.contains("binary_overview") && desc.contains("analyze_function"),
            "desc missing sample tool names: {desc}"
        );
    }
}
