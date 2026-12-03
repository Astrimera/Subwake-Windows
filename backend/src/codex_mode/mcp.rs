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
    pub namespace_description: String,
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
            HeaderValue::from_static(concat!("codex-mcp-client/", env!("CARGO_PKG_VERSION"))),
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
    server_instructions: Option<String>,
    config_fingerprint: String,
    tool_timeout_sec: f64,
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

        let fingerprint = serde_json::to_string(cfg).unwrap_or_default();
        let mut server = Self {
            peer,
            next_id: 1,
            server_instructions: None,
            config_fingerprint: fingerprint,
            tool_timeout_sec: cfg.tool_timeout_sec,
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
                        "name": "codex-mcp-client",
                        "version": env!("CARGO_PKG_VERSION"),
                    }
                }),
                30.0,
            )
            .await?;
        if let Some(proto) = init["protocolVersion"].as_str()
            && let TransportPeer::Http(http) = &mut self.peer
        {
            http.protocol_version = proto.to_owned();
        }
        if let Some(instr) = init["instructions"].as_str() {
            let trimmed = instr.trim();
            if !trimmed.is_empty() {
                self.server_instructions =
                    Some(trimmed.chars().take(512 * 1024).collect());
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
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        let dur = Duration::from_secs_f64(timeout_sec.clamp(1.0, 3600.0));
        tokio::time::timeout(dur, self.exchange(id, &msg))
            .await
            .map_err(|_| Fault::upstream(format!("MCP `{method}` timed out after {timeout_sec}s")))?
    }

    async fn exchange(&mut self, id: u64, msg: &Value) -> Result<Value> {
        match &mut self.peer {
            TransportPeer::Stdio(p) => {
                p.send(msg).await?;
                loop {
                    let reply = p.receive().await?;
                    if reply["id"] == id && reply["method"].is_null() {
                        return extract_rpc_result(reply);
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
                    return extract_rpc_result(reply);
                }
                let mut frames = Box::pin(stream::frames(resp));
                while let Some(frame) = frames.next().await {
                    if let stream::Frame::Data(item) = frame?
                        && item["id"] == id
                        && item["method"].is_null()
                    {
                        return extract_rpc_result(item);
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

/// Persistent per-chat Codex MCP manager holding live server connections and
/// normalized tool catalog.
#[derive(Default)]
pub struct CodexMcpManager {
    servers: BTreeMap<String, Arc<AsyncMutex<LiveMcpServer>>>,
    pub tools: Vec<CodexMcpTool>,
    pub unavailable: Vec<String>,
    pub deferred_servers: Vec<String>,
    /// Lookup by flattened `mcp__<server>__<tool>` OR bare `<callable_name>`
    flat_index: HashMap<String, usize>,
    /// Namespace -> description (for `tool_search` & wire `type: "namespace"`)
    pub namespaces: BTreeMap<String, String>,
}

impl CodexMcpManager {
    pub fn has_servers(&self) -> bool {
        !self.servers.is_empty() || !self.deferred_servers.is_empty()
    }

    pub fn has_tools(&self) -> bool {
        !self.tools.is_empty()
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

    /// Reconcile live connections against `cfg.mcp_servers` (reusing unchanged connections,
    /// starting new/changed servers concurrently with `startup_timeout_sec` and
    /// `mcp_optional_startup_grace_ms`, and validating `required` servers).
    pub async fn sync(
        &mut self,
        cfg: &CodexConfig,
        client: &reqwest::Client,
        cwd: Option<&Path>,
        scopes: &crate::extensions::roles::RoleScope,
    ) -> Result<()> {
        let enabled_configs: BTreeMap<String, CodexMcpServerConfig> = cfg
            .mcp_servers
            .iter()
            .filter(|(_, c)| c.enabled)
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();

        // Drop removed or changed servers
        let mut keep_keys = HashSet::new();
        for (name, c) in &enabled_configs {
            let fp = serde_json::to_string(c).unwrap_or_default();
            if let Some(existing) = self.servers.get(name)
                && existing.lock().await.config_fingerprint == fp
            {
                keep_keys.insert(name.clone());
            }
        }
        self.servers.retain(|k, _| keep_keys.contains(k));

        // Start missing servers in parallel
        let to_start: Vec<CodexMcpServerConfig> = enabled_configs
            .iter()
            .filter(|(k, _)| !keep_keys.contains(*k))
            .map(|(_, v)| v.clone())
            .collect();

        let mut failed_required: Vec<String> = Vec::new();
        self.unavailable.clear();
        self.deferred_servers.clear();

        if !to_start.is_empty() {
            let grace = Duration::from_millis(cfg.mcp_optional_startup_grace_ms);
            let mut jobs = tokio::task::JoinSet::new();
            for server_cfg in to_start {
                let c = client.clone();
                let dir = cwd.map(Path::to_path_buf);
                jobs.spawn(async move {
                    let timeout = Duration::from_secs_f64(server_cfg.startup_timeout_sec);
                    let res = tokio::time::timeout(
                        timeout,
                        LiveMcpServer::connect(&server_cfg, &c, dir.as_deref()),
                    )
                    .await;
                    (server_cfg, res)
                });
            }

            let deadline = if grace.is_zero() {
                None
            } else {
                Some(Instant::now() + grace)
            };
            let mut required_pending: HashSet<String> = enabled_configs
                .values()
                .filter(|c| c.required && !keep_keys.contains(&c.name))
                .map(|c| c.name.clone())
                .collect();

            while !jobs.is_empty() {
                let wait_fut = jobs.join_next();
                let joined = if required_pending.is_empty()
                    && let Some(dl) = deadline
                {
                    let rem = dl.saturating_duration_since(Instant::now());
                    if rem.is_zero() {
                        break;
                    }
                    match tokio::time::timeout(rem, wait_fut).await {
                        Ok(j) => j,
                        Err(_) => break,
                    }
                } else {
                    wait_fut.await
                };
                let Some(Ok((scfg, outcome))) = joined else {
                    break;
                };
                required_pending.remove(&scfg.name);
                match outcome {
                    Ok(Ok(live)) => {
                        self.servers
                            .insert(scfg.name.clone(), Arc::new(AsyncMutex::new(live)));
                    }
                    Ok(Err(err)) => {
                        if scfg.required {
                            failed_required.push(format!("{}: {}", scfg.name, err.message));
                        } else {
                            self.unavailable.push(scfg.name);
                        }
                    }
                    Err(_) => {
                        if scfg.required {
                            failed_required.push(format!("{}: startup timed out", scfg.name));
                        } else {
                            self.unavailable.push(scfg.name);
                        }
                    }
                }
            }
            for name in enabled_configs.keys() {
                if !self.servers.contains_key(name) && !self.unavailable.contains(name) {
                    self.deferred_servers.push(name.clone());
                }
            }
        }

        if !failed_required.is_empty() {
            return Err(Fault::upstream(format!(
                "required MCP servers failed to initialize: {}",
                failed_required.join("; ")
            )));
        }

        // Discover & normalize tools across all ready servers
        let mut raw_entries: Vec<RawDiscoveredTool> = Vec::new();
        for (name, handle) in &self.servers {
            let Some(scfg) = enabled_configs.get(name) else {
                continue;
            };
            let mut srv = handle.lock().await;
            let instr = srv.server_instructions.clone();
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
                        raw_entries.push(RawDiscoveredTool {
                            server_name: name.clone(),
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
        }

        let mut normalized = normalize_mcp_tools(raw_entries);
        self.namespaces.clear();
        normalized.retain(|tool| {
            let id = cfg.mcp_servers.get(&tool.server_name).and_then(|cfg| cfg.subwake_server_id.as_deref())
                .unwrap_or(&tool.server_name);
            let alias = format!("mcp__{}__{}", tool.server_name, tool.raw_tool_name);
            scopes.allows(&tool.flat_name, Some(&alias), Some(id))
        });
        self.flat_index.clear();
        for (idx, tool) in normalized.iter().enumerate() {
            self.namespaces
                .entry(tool.callable_namespace.clone())
                .or_insert_with(|| tool.namespace_description.clone());
            self.flat_index.insert(tool.flat_name.clone(), idx);
        }
        self.tools = normalized;
        Ok(())
    }

    /// Execute an MCP tool call and format the response matching Codex
    /// (`Wall time: {:.4} seconds\nOutput:\n...` + `structuredContent` precedence + truncation).
    pub async fn call_tool(
        &self,
        tool: &CodexMcpTool,
        arguments: Value,
        supports_images: bool,
        truncation: TruncationPolicy,
    ) -> Result<(Value, bool)> {
        let handle = self
            .servers
            .get(&tool.server_name)
            .ok_or_else(|| Fault::missing("connected MCP server"))?
            .clone();
        let started = Instant::now();
        let raw = {
            let mut srv = handle.lock().await;
            let timeout = tool.tool_timeout_sec.max(srv.tool_timeout_sec);
            srv.request(
                "tools/call",
                json!({
                    "name": tool.raw_tool_name,
                    "arguments": arguments,
                }),
                timeout,
            )
            .await?
        };
        let elapsed = started.elapsed().as_secs_f64();
        let is_error = raw["isError"].as_bool() == Some(true);
        let header = format!("Wall time: {elapsed:.4} seconds\nOutput:");
        let policy = truncation.with_serialization_allowance();

        // Exact Codex `structuredContent` vs `content` precedence:
        if let Some(structured) = raw.get("structuredContent").filter(|v| !v.is_null()) {
            let body = serde_json::to_string(structured).unwrap_or_default();
            let text = truncate_text(&format!("{header}\n{body}"), policy);
            return Ok((Value::String(text), !is_error));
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
                            let url = if data.to_ascii_lowercase().starts_with("data:") {
                                data.to_owned()
                            } else {
                                let mime = block["mimeType"]
                                    .as_str()
                                    .unwrap_or("application/octet-stream");
                                format!("data:{mime};base64,{data}")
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
            Ok((Value::String(text), !is_error))
        } else {
            Ok((Value::Array(parts), !is_error))
        }
    }

    /// Execute `list_mcp_resources` matching `core/src/tools/handlers/mcp_resource/list_mcp_resources.rs`.
    pub async fn list_resources(
        &self,
        server: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Value> {
        if cursor.is_some() && server.is_none() {
            return Err(Fault::invalid(
                "cursor can only be used when a server is specified",
            ));
        }
        if let Some(name) = server {
            let handle = self
                .servers
                .get(name)
                .ok_or_else(|| Fault::missing("MCP server"))?
                .clone();
            let params = match cursor {
                Some(c) => json!({"cursor": c}),
                None => json!({}),
            };
            let res = handle
                .lock()
                .await
                .request("resources/list", params, 30.0)
                .await?;
            let resources: Vec<Value> = res["resources"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|mut item| {
                    if let Some(obj) = item.as_object_mut() {
                        obj.insert("server".into(), json!(name));
                    }
                    item
                })
                .collect();
            let mut out = json!({"server": name, "resources": resources});
            if let Some(next) = res["nextCursor"].as_str().filter(|s| !s.is_empty()) {
                out["nextCursor"] = json!(next);
            }
            return Ok(out);
        }

        let mut all = Vec::new();
        for (name, handle) in &self.servers {
            let mut next_cursor: Option<String> = None;
            let mut collected = 0usize;
            for _ in 0..MAX_RESOURCE_PAGES {
                let params = match &next_cursor {
                    Some(c) => json!({"cursor": c}),
                    None => json!({}),
                };
                let Ok(res) = handle
                    .lock()
                    .await
                    .request("resources/list", params, 30.0)
                    .await
                else {
                    break;
                };
                for mut item in res["resources"].as_array().cloned().unwrap_or_default() {
                    if collected >= MAX_RESOURCES_PER_SERVER {
                        break;
                    }
                    if let Some(obj) = item.as_object_mut() {
                        obj.insert("server".into(), json!(name));
                    }
                    all.push(item);
                    collected += 1;
                }
                next_cursor = res["nextCursor"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 64 * 1024)
                    .map(str::to_owned);
                if next_cursor.is_none() || collected >= MAX_RESOURCES_PER_SERVER {
                    break;
                }
            }
        }
        let mut out = json!({"resources": all});
        if !self.deferred_servers.is_empty() {
            out["deferredServers"] = json!(self.deferred_servers);
        }
        Ok(out)
    }

    /// Execute `list_mcp_resource_templates`.
    pub async fn list_resource_templates(
        &self,
        server: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Value> {
        if cursor.is_some() && server.is_none() {
            return Err(Fault::invalid(
                "cursor can only be used when a server is specified",
            ));
        }
        if let Some(name) = server {
            let handle = self
                .servers
                .get(name)
                .ok_or_else(|| Fault::missing("MCP server"))?
                .clone();
            let params = match cursor {
                Some(c) => json!({"cursor": c}),
                None => json!({}),
            };
            let res = handle
                .lock()
                .await
                .request("resources/templates/list", params, 30.0)
                .await?;
            let templates: Vec<Value> = res["resourceTemplates"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|mut item| {
                    if let Some(obj) = item.as_object_mut() {
                        obj.insert("server".into(), json!(name));
                    }
                    item
                })
                .collect();
            let mut out = json!({"server": name, "resourceTemplates": templates});
            if let Some(next) = res["nextCursor"].as_str().filter(|s| !s.is_empty()) {
                out["nextCursor"] = json!(next);
            }
            return Ok(out);
        }

        let mut all = Vec::new();
        for (name, handle) in &self.servers {
            let Ok(res) = handle
                .lock()
                .await
                .request("resources/templates/list", json!({}), 30.0)
                .await
            else {
                continue;
            };
            for mut item in res["resourceTemplates"]
                .as_array()
                .cloned()
                .unwrap_or_default()
            {
                if let Some(obj) = item.as_object_mut() {
                    obj.insert("server".into(), json!(name));
                }
                all.push(item);
            }
        }
        let mut out = json!({"resourceTemplates": all});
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

    /// Build the exact Codex `tool_search` wire spec (`type: "tool_search"`, `execution: "client"`).
    pub fn build_tool_search_spec(&self) -> Value {
        let sources_block = if self.namespaces.is_empty() {
            "None currently enabled.".to_owned()
        } else {
            self.namespaces
                .iter()
                .map(|(ns, desc)| {
                    if desc.trim().is_empty() {
                        format!("- {ns}")
                    } else {
                        format!("- {ns}: {}", desc.trim())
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

    /// Pure-Rust BM25 search over deferred MCP tools, returning coalesced
    /// `LoadableToolSpec::Namespace` entries for `tool_search_output`.
    pub fn search_tools_bm25(&self, query: &str, limit: Option<usize>) -> Vec<Value> {
        let limit = limit.unwrap_or(TOOL_SEARCH_DEFAULT_LIMIT).clamp(1, 32);
        if self.tools.is_empty() {
            return Vec::new();
        }
        let query_terms = tokenize_bm25(query);
        let docs: Vec<Vec<String>> = self
            .tools
            .iter()
            .map(|t| {
                let prop_keys: Vec<String> = t
                    .parameters
                    .get("properties")
                    .and_then(Value::as_object)
                    .map(|m| m.keys().cloned().collect())
                    .unwrap_or_default();
                let corpus = format!(
                    "{} {} {} {} {} {} {} {}",
                    t.flat_name,
                    t.callable_name,
                    t.raw_tool_name,
                    t.server_name,
                    t.title,
                    t.description,
                    t.namespace_description,
                    prop_keys.join(" ")
                );
                tokenize_bm25(&corpus)
            })
            .collect();

        let n = docs.len() as f64;
        let avg_dl = (docs.iter().map(Vec::len).sum::<usize>() as f64 / n).max(1.0);
        let mut df: HashMap<&str, usize> = HashMap::new();
        for doc in &docs {
            let unique: HashSet<&str> = doc.iter().map(String::as_str).collect();
            for term in unique {
                *df.entry(term).or_insert(0) += 1;
            }
        }

        let k1 = 1.5;
        let b = 0.75;
        let mut scored: Vec<(f64, usize)> = docs
            .iter()
            .enumerate()
            .map(|(idx, doc)| {
                if query_terms.is_empty() {
                    return (1.0, idx);
                }
                let dl = doc.len() as f64;
                let mut tf: HashMap<&str, usize> = HashMap::new();
                for token in doc {
                    *tf.entry(token.as_str()).or_insert(0) += 1;
                }
                let mut score = 0.0;
                for q in &query_terms {
                    let freq = tf.get(q.as_str()).copied().unwrap_or(0) as f64;
                    if freq == 0.0 {
                        // Partial substring fallback for compound identifiers
                        if doc.iter().any(|tok| tok.contains(q.as_str())) {
                            score += 0.25;
                        }
                        continue;
                    }
                    let doc_freq = df.get(q.as_str()).copied().unwrap_or(0) as f64;
                    let idf = ((n - doc_freq + 0.5) / (doc_freq + 0.5) + 1.0).ln();
                    score += idf * (freq * (k1 + 1.0)) / (freq + k1 * (1.0 - b + b * dl / avg_dl));
                }
                (score, idx)
            })
            .filter(|(s, _)| *s > 0.0)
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

struct RawDiscoveredTool {
    server_name: String,
    raw_tool_name: String,
    description: String,
    title: String,
    server_instructions: Option<String>,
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
            .unwrap_or_else(|| format!("Tools in the {ns} namespace."));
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
                .or_insert_with(|| t.namespace_description.clone());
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
}
