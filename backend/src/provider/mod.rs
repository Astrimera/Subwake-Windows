pub mod capabilities;
mod chat;
pub(crate) mod connection_probe;
pub mod chatgpt;
pub(crate) mod chatgpt_affinity;
mod model_config;
pub mod preferences;
pub mod registry;
mod requests;
mod responses;
mod responses_ws;
pub mod secret;
pub mod services;
pub mod stream;
pub(crate) mod system_proxy;
#[cfg(test)]
mod transport_tests;

use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::{Call, Item, digest};
use futures::StreamExt;
use registry::{Model, ModelAuth, Wire};
use reqwest::StatusCode;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

#[cfg(test)]
pub(super) const MODEL_FIRST_RESPONSE_TIMEOUT: Duration = Duration::from_millis(300);
#[cfg(not(test))]
pub(super) const MODEL_FIRST_RESPONSE_TIMEOUT: Duration = Duration::from_secs(60);
#[cfg(test)]
pub(super) const MODEL_IDLE_TIMEOUT: Duration = Duration::from_millis(300);
#[cfg(not(test))]
pub(super) const MODEL_IDLE_TIMEOUT: Duration = Duration::from_secs(180);
#[cfg(test)]
pub(super) const MODEL_MAX_ATTEMPTS: u32 = 5;
#[cfg(not(test))]
pub(super) const MODEL_MAX_ATTEMPTS: u32 = 8;
const EMPTY_REPLY_MESSAGE: &str = "model returned no text or tool calls";
const EMPTY_REPLY_MAX_RETRIES: u32 = 3;
const TRANSIENT_403_MAX_RETRIES: u32 = 2;
const BACKOFF_CAP_MS: u64 = 15_000;
const MAX_INLINE_RETRY_AFTER_MS: i64 = 45_000;
const PROD_BACKOFF_BASE_MS: u64 = 750;
#[cfg(test)]
const ACTIVE_BACKOFF_BASE_MS: u64 = 40;
#[cfg(not(test))]
const ACTIVE_BACKOFF_BASE_MS: u64 = PROD_BACKOFF_BASE_MS;

pub(super) fn is_empty_reply_error(error: &Fault) -> bool {
    error.code == "provider_error" && error.message == EMPTY_REPLY_MESSAGE
}

pub(super) fn retry_backoff_base_ms(
    attempt: u32,
    retry_after_ms: Option<i64>,
    base_step_ms: u64,
) -> u64 {
    if let Some(ms) = retry_after_ms.filter(|&m| m > 0) {
        (ms as u64).min(MAX_INLINE_RETRY_AFTER_MS as u64)
    } else {
        (base_step_ms.saturating_mul(1u64 << attempt.saturating_sub(1).min(5))).min(BACKOFF_CAP_MS)
    }
}

fn retry_backoff(attempt: u32, retry_after_ms: Option<i64>) -> Duration {
    let base_ms = retry_backoff_base_ms(attempt, retry_after_ms, ACTIVE_BACKOFF_BASE_MS);
    // Deterministic-free ±10% jitter using nanosecond clock entropy to prevent thundering herds.
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .subsec_nanos() as u64;
    let jitter_pct = 90 + (nanos % 21); // [90..110]%
    Duration::from_millis((base_ms * jitter_pct) / 100)
}

#[derive(Clone, Debug, Serialize)]
pub struct Definition {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

pub struct ContextFile {
    pub name: String,
    pub media_type: String,
    pub image: Option<String>,
}

#[derive(Clone)]
pub struct RegistryReply {
    pub model: Model,
    pub secret: Option<String>,
    pub chatgpt: Option<chatgpt::ChatgptAccess>,
}

impl RegistryReply {
    pub fn is_chatgpt(&self) -> bool {
        self.model.spec.auth == ModelAuth::Chatgpt
    }
}

#[derive(Default)]
pub struct Reply {
    pub text: String,
    pub calls: Vec<Call>,
    pub provider_items: Vec<Value>,
    pub usage: Value,
    pub streamed: bool,
    pub response_id: Option<String>,
    /// Upstream Responses API `response.completed.response.end_turn` (or `Some(false)` on
    /// `response.incomplete` with `reason == "interrupted"`), matching `codex-rs`.
    pub end_turn: Option<bool>,
    /// Last assistant message `phase` (`commentary` | `partial_answer` | `final_answer`).
    pub last_phase: Option<String>,
}

impl Reply {
    /// A provider-side action such as a search may complete without producing
    /// any answer. It is progress, just like commentary or an interrupted turn.
    pub fn requests_continuation(&self) -> bool {
        self.calls.is_empty()
            && (self.text.trim().is_empty()
                || self.end_turn == Some(false)
                || matches!(
                    self.last_phase.as_deref(),
                    Some("commentary" | "partial_answer")
                ))
    }

    pub(crate) fn count_continuation(&self, count: &mut usize) -> bool {
        if self.requests_continuation() {
            *count += 1;
            true
        } else {
            *count = 0;
            false
        }
    }
}

/// Check after committing the partial response with answer_ready=false, so
/// neither the scheduler nor the parent can report an unfinished turn as done.
pub(crate) fn check_continuation_limit(count: usize) -> Result<()> {
    if count > 6 {
        return Err(Fault::upstream(
            "Model did not produce a final answer after 6 continuations. Partial progress was saved. Retry to continue.",
        ));
    }
    Ok(())
}

pub struct Prompt<'a> {
    pub effort: Option<&'a str>,
    pub service_tier: Option<&'a str>,
    /// Stable routing key for provider prompt caches, such as the chat ID.
    pub cache_key: Option<&'a str>,
    /// Turn-scoped identifier (run ID) for ChatGPT sticky-routing state
    /// (`x-codex-turn-state`). Never reuse across distinct turns.
    pub turn_id: Option<&'a str>,
    pub instructions: &'a str,
    pub history: &'a [Item],
    pub files: &'a HashMap<String, ContextFile>,
    pub tools: &'a [Definition],
}

fn is_chatgpt_model_unsupported_error(error: &Fault) -> bool {
    error
        .message
        .to_ascii_lowercase()
        .contains("not supported when using codex with a chatgpt account")
}

fn emit_stream_retry_reset(store: Option<&Store>, prompt: &Prompt<'_>) {
    if let Some(store) = store
        && (prompt.cache_key.is_some() || prompt.turn_id.is_some())
    {
        store.emit_ephemeral_ids(
            prompt.cache_key,
            prompt.turn_id,
            "model.delta",
            json!({"reset": true}),
        );
    }
}

fn emit_stream_retrying(
    store: Option<&Store>,
    prompt: &Prompt<'_>,
    attempt: u32,
    max_attempts: u32,
    wait: Duration,
    reason: &str,
    transport: &str,
) {
    if let Some(store) = store
        && (prompt.cache_key.is_some() || prompt.turn_id.is_some())
    {
        store.emit_ephemeral_ids(
            prompt.cache_key,
            prompt.turn_id,
            "model.retrying",
            json!({
                "attempt": attempt,
                "max_attempts": max_attempts,
                "wait_ms": wait.as_millis() as u64,
                "reason": reason,
                "transport": transport,
            }),
        );
    }
}

/// Extract a concise, scrubbed transport cause string from a `reqwest::Error`
/// so logs and error messages identify DNS/TLS/proxy/TCP-reset root causes instead
/// of swallowing them behind a generic message.
pub(super) fn describe_transport_cause(error: &reqwest::Error) -> String {
    use std::error::Error as StdError;
    let mut parts: Vec<String> = Vec::new();
    let mut current: Option<&(dyn StdError + 'static)> = error.source();
    while let Some(src) = current {
        let raw = src.to_string();
        let trimmed = raw.trim();
        if !trimmed.is_empty() && !parts.iter().any(|p| p == trimmed) {
            parts.push(trimmed.to_owned());
        }
        if parts.len() >= 3 {
            break;
        }
        current = src.source();
    }
    let summary = if let Some(deepest) = parts.last() {
        deepest.clone()
    } else if error.is_connect() {
        "connection error".to_owned()
    } else if error.is_timeout() {
        "timed out".to_owned()
    } else if error.is_body() {
        "body stream interrupted".to_owned()
    } else if error.is_request() {
        "request send error".to_owned()
    } else {
        String::new()
    };
    let clean = crate::store::secret_history::scrub_inline_secrets(&summary).unwrap_or(summary);
    clean
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .chars()
        .take(160)
        .collect()
}

fn describe_reqwest_send_error(error: &reqwest::Error) -> Fault {
    let cause = describe_transport_cause(error);
    if error.is_timeout() {
        let msg = if cause.is_empty() {
            "model request timed out waiting for HTTP response headers".to_owned()
        } else {
            format!("model request timed out waiting for HTTP response headers ({cause})")
        };
        return Fault::upstream_transport(msg);
    }
    let kind = if error.is_connect() {
        "connect"
    } else if error.is_request() {
        "request"
    } else if error.is_body() {
        "body"
    } else {
        "transport"
    };
    let msg = if cause.is_empty() {
        format!("model request failed before receiving HTTP response headers ({kind} error)")
    } else {
        format!("model request failed before receiving HTTP response headers ({kind}: {cause})")
    };
    Fault::upstream_transport(msg)
}

static STARTUP_PROXY_FP: std::sync::OnceLock<String> = std::sync::OnceLock::new();
static LIVE_MODEL_CLIENT: std::sync::OnceLock<std::sync::Mutex<Option<(String, reqwest::Client)>>> =
    std::sync::OnceLock::new();

pub fn client() -> anyhow::Result<reqwest::Client> {
    let fp = system_proxy::current_fingerprint();
    let _ = STARTUP_PROXY_FP.set(fp);
    Ok(build_model_client(system_proxy::apply_dynamic_proxy(
        reqwest::Client::builder(),
    ))?)
}

fn build_model_client(builder: reqwest::ClientBuilder) -> reqwest::Result<reqwest::Client> {
    builder
        .connect_timeout(Duration::from_secs(15))
        .tcp_keepalive(Duration::from_secs(20))
        .pool_idle_timeout(Duration::from_secs(45))
        .http2_keep_alive_interval(Duration::from_secs(20))
        .http2_keep_alive_timeout(Duration::from_secs(10))
        .http2_keep_alive_while_idle(true)
        .redirect(reqwest::redirect::Policy::none())
        .build()
}

/// Build a fresh unpooled HTTP client on retry so poisoned HTTP/2 streams, half-closed
/// proxy sockets, or changed Windows system proxy settings never strand subsequent attempts.
pub(super) fn build_fresh_retry_client(
    endpoint: &reqwest::Url,
    force_http1: bool,
) -> Option<reqwest::Client> {
    use crate::extensions::http_endpoint;
    let mut builder = if http_endpoint::loopback_http(endpoint) {
        http_endpoint::direct_builder()
    } else {
        system_proxy::invalidate_cache();
        system_proxy::apply_dynamic_proxy(reqwest::Client::builder())
    };
    builder = builder
        .connect_timeout(Duration::from_secs(15))
        .tcp_keepalive(Duration::from_secs(20))
        .pool_max_idle_per_host(0)
        .redirect(reqwest::redirect::Policy::none());
    if force_http1 {
        builder = builder.http1_only();
    }
    builder.build().ok()
}

/// Return a pooled client appropriate for `endpoint`, automatically swapping in a fresh
/// pooled client (and clearing stale WebSocket pools) whenever the live OS/env proxy
/// fingerprint changes after startup.
pub(crate) fn effective_client(
    default: &reqwest::Client,
    endpoint: &reqwest::Url,
) -> Result<reqwest::Client> {
    use crate::extensions::http_endpoint;
    if http_endpoint::loopback_http(endpoint) {
        static DIRECT: std::sync::OnceLock<reqwest::Result<reqwest::Client>> =
            std::sync::OnceLock::new();
        return DIRECT
            .get_or_init(|| build_model_client(http_endpoint::direct_builder()))
            .as_ref()
            .cloned()
            .map_err(Fault::internal);
    }
    let live_fp = system_proxy::current_fingerprint();
    let startup_fp = STARTUP_PROXY_FP.get_or_init(|| live_fp.clone());
    let slot = LIVE_MODEL_CLIENT.get_or_init(|| std::sync::Mutex::new(None));
    let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((cached_fp, cached_client)) = guard.as_ref() {
        if *cached_fp == live_fp {
            return Ok(cached_client.clone());
        }
    } else if *startup_fp == live_fp {
        return Ok(default.clone());
    }
    // Proxy state changed (e.g. proxy toggled ON/OFF or port switched after launch):
    // drop stale WS pools/cooldowns and replace the pooled HTTP client cleanly.
    responses_ws::reset_all_for_proxy_change();
    tracing::info!(
        proxy_fingerprint = %live_fp,
        "Detected live system proxy change; refreshing pooled HTTP/WS clients"
    );
    let fresh = build_model_client(system_proxy::apply_dynamic_proxy(
        reqwest::Client::builder(),
    ))
    .map_err(Fault::internal)?;
    *guard = Some((live_fp, fresh.clone()));
    Ok(fresh)
}

pub async fn generate<F, Fut>(
    client: &reqwest::Client,
    selected: &RegistryReply,
    prompt: Prompt<'_>,
    text: F,
) -> Result<Reply>
where
    F: FnMut(String) -> Fut + Send,
    Fut: Future<Output = Result<()>> + Send,
{
    generate_with_store(client, None, selected, prompt, text).await
}

pub async fn generate_with_store<F, Fut>(
    client: &reqwest::Client,
    store: Option<&Store>,
    selected: &RegistryReply,
    prompt: Prompt<'_>,
    text: F,
) -> Result<Reply>
where
    F: FnMut(String) -> Fut + Send,
    Fut: Future<Output = Result<()>> + Send,
{
    generate_stream(client, store, selected, prompt, text, |_| {
        std::future::ready(Ok(()))
    })
    .await
}

pub fn model_binding(selected: &RegistryReply) -> Result<String> {
    let endpoint = selected.model.spec.endpoint()?;
    let wire = selected.model.spec.wire;
    Ok(digest(
        format!(
            "{}\0{}\0{}\0{}\0{}",
            selected.model.id,
            selected.model.key_epoch,
            endpoint,
            wire.path(),
            selected.model.spec.model
        )
        .as_bytes(),
    ))
}

/// Provider sidecars are only valid for the connection that produced them.
/// Never replay another provider's private fields when the model changes.
pub(crate) fn chat_reasoning<'a>(items: &'a [Value], binding: &str) -> Option<&'a str> {
    items.iter()
        .filter(|item| item["wire"] == "chat_completions" && item["binding"] == binding)
        .find_map(|item| item["reasoning_content"].as_str())
}

/// Stream a pre-assembled wire JSON request (used by Codex native mode so its
/// exact `ResponsesApiRequest` payload reuses Subwake's WebSocket, HTTP SSE,
/// ChatGPT sticky routing, quota tracking, 401 refresh, 429 failover, and retries).
#[allow(clippy::too_many_arguments)]
pub async fn generate_raw_stream<F, Fut, R, RFut>(
    client: &reqwest::Client,
    store: Option<&Store>,
    selected: &RegistryReply,
    cache_key: Option<&str>,
    turn_id: Option<&str>,
    request: Value,
    text: F,
    reasoning: R,
) -> Result<Reply>
where
    F: FnMut(String) -> Fut + Send,
    Fut: Future<Output = Result<()>> + Send,
    R: FnMut(String) -> RFut + Send,
    RFut: Future<Output = Result<()>> + Send,
{
    let empty_files = HashMap::new();
    let prompt = Prompt {
        effort: None,
        service_tier: None,
        cache_key,
        turn_id,
        instructions: "",
        history: &[],
        files: &empty_files,
        tools: &[],
    };
    let client = effective_client(client, &selected.model.spec.endpoint()?)?;
    execute_stream_request(&client, store, selected, &prompt, request, text, reasoning, || {}).await
}

pub async fn generate_stream<F, Fut, R, RFut>(
    client: &reqwest::Client,
    store: Option<&Store>,
    selected: &RegistryReply,
    prompt: Prompt<'_>,
    text: F,
    reasoning: R,
) -> Result<Reply>
where
    F: FnMut(String) -> Fut + Send,
    Fut: Future<Output = Result<()>> + Send,
    R: FnMut(String) -> RFut + Send,
    RFut: Future<Output = Result<()>> + Send,
{
    generate_stream_with_reset(client, store, selected, prompt, text, reasoning, || {}).await
}

#[allow(clippy::too_many_arguments)]
pub async fn generate_stream_with_reset<F, Fut, R, RFut, OnReset>(
    client: &reqwest::Client,
    store: Option<&Store>,
    selected: &RegistryReply,
    prompt: Prompt<'_>,
    text: F,
    reasoning: R,
    on_reset: OnReset,
) -> Result<Reply>
where
    F: FnMut(String) -> Fut + Send,
    Fut: Future<Output = Result<()>> + Send,
    R: FnMut(String) -> RFut + Send,
    RFut: Future<Output = Result<()>> + Send,
    OnReset: FnMut() + Send,
{
    let binding = model_binding(selected)?;
    let request = requests::request(
        selected,
        &binding,
        prompt.effort,
        prompt.service_tier,
        prompt.cache_key,
        prompt.instructions,
        prompt.history,
        prompt.files,
        prompt.tools,
    );
    let client = effective_client(client, &selected.model.spec.endpoint()?)?;
    execute_stream_request(
        &client,
        store,
        selected,
        &prompt,
        request,
        text,
        reasoning,
        on_reset,
    )
    .await
}

async fn read_error_body_snippet(response: reqwest::Response) -> Option<String> {
    let mut stream = response.bytes_stream();
    let mut buf = Vec::new();
    const CAP: usize = 8 * 1024;
    while let Some(Ok(chunk)) = stream.next().await {
        let take = (CAP.saturating_sub(buf.len())).min(chunk.len());
        if take > 0 {
            buf.extend_from_slice(&chunk[..take]);
        }
        if buf.len() >= CAP {
            break;
        }
    }
    if buf.is_empty() {
        return None;
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

// Some catalogs advertise "ultra" to clients before it is accepted by the
// actual endpoint. Require both the rejected value and an explicit alternative.
// Neither an arbitrary 400 nor text merely mentioning a level is sufficient.
fn effort_fallback(err: &Value, message: &str) -> Option<(&'static str, &'static str)> {
    let prefix = "[ReasoningEffortParam] [reasoning.effort] [invalid_enum_value]";
    let code = err.get("code").and_then(Value::as_str);
    let param = err.get("param").and_then(Value::as_str);
    if code.is_some_and(|c| !matches!(c, "invalid_enum_value" | "invalid_request_error"))
        || param.is_some_and(|p| p != "reasoning.effort")
        || err
            .get("type")
            .and_then(Value::as_str)
            .is_some_and(|t| !matches!(t, "invalid_request_error" | "invalid_enum_value" | "error"))
    {
        return None;
    }
    let detail = match message.trim().strip_prefix(prefix) {
        Some(rest) => rest.trim_start(),
        None if code == Some("invalid_enum_value") && param == Some("reasoning.effort") => {
            message.trim()
        }
        _ => return None,
    };
    let values = detail.strip_prefix("Invalid value: 'ultra'. Supported values are:")?;
    let mut supports_max = false;
    for level in values.trim().trim_end_matches('.').split(',') {
        let level = level.trim().trim_start_matches("and ");
        let level = level.strip_prefix('\'')?.strip_suffix('\'')?;
        if level == "ultra" || !level.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return None;
        }
        supports_max |= level == "max";
    }
    supports_max.then_some(("ultra", "max"))
}

#[derive(Default)]
struct ProviderErrorDetail {
    message: Option<String>,
    code: Option<String>,
    effort_fallback: Option<(&'static str, &'static str)>,
}

fn extract_error_detail_and_code(body: &str) -> ProviderErrorDetail {
    if let Ok(v) = serde_json::from_str::<Value>(body) {
        let msg = v
            .pointer("/error/message")
            .and_then(Value::as_str)
            .or_else(|| v.get("detail").and_then(Value::as_str))
            .or_else(|| v.pointer("/detail/message").and_then(Value::as_str))
            .or_else(|| v.get("message").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let code = v
            .pointer("/error/code")
            .and_then(Value::as_str)
            .or_else(|| v.pointer("/error/type").and_then(Value::as_str))
            .or_else(|| v.get("code").and_then(Value::as_str))
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        let err = v.get("error").or_else(|| v.get("detail")).unwrap_or(&v);
        let effort_fallback = msg.as_deref().and_then(|m| effort_fallback(err, m));
        return ProviderErrorDetail {
            message: msg,
            code,
            effort_fallback,
        };
    }
    ProviderErrorDetail {
        effort_fallback: effort_fallback(&Value::Null, body),
        ..Default::default()
    }
}

fn is_transient_403(
    is_chatgpt: bool,
    headers: &reqwest::header::HeaderMap,
    body_text: Option<&str>,
    parsed_code: Option<&str>,
) -> bool {
    if let Some(code) = parsed_code
        && matches!(
            code,
            "account_deactivated"
                | "unsupported_country_region_territory"
                | "insufficient_permissions"
                | "permission_denied"
                | "permission_error"
                | "invalid_api_key"
                | "authentication_error"
                | "organization_suspended"
                | "cyber_policy"
                | "bio_policy"
                | "billing_hard_limit_reached"
                | "insufficient_quota"
        )
    {
        return false;
    }
    let body_lower = body_text.unwrap_or("").to_ascii_lowercase();
    if [
        "account_deactivated",
        "unsupported_country",
        "insufficient_permissions",
        "not supported when using codex",
        "cybersecurity risk",
        "biological risk",
        "invalid_api_key",
        "organization_suspended",
    ]
    .iter()
    .any(|needle| body_lower.contains(needle))
    {
        return false;
    }
    if headers.contains_key("cf-mitigated") {
        return true;
    }
    let is_cloudflare = headers
        .get(reqwest::header::SERVER)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.to_ascii_lowercase().contains("cloudflare"));
    let looks_html_or_empty = body_lower.trim().is_empty()
        || body_lower.contains("<html")
        || body_lower.contains("<!doctype html")
        || body_lower.contains("just a moment")
        || body_lower.contains("attention required")
        || body_lower.contains("cloudflare");
    if is_cloudflare && looks_html_or_empty {
        return true;
    }
    // ChatGPT/Codex edge occasionally returns bare 403 with stale __cflb/__oailb cookies or
    // mid-rotation edge state right after a stream disconnect; allow bounded fresh retry.
    is_chatgpt && looks_html_or_empty
}

#[allow(clippy::too_many_arguments)]
async fn execute_stream_request<F, Fut, R, RFut, OnReset>(
    client: &reqwest::Client,
    store: Option<&Store>,
    selected: &RegistryReply,
    prompt: &Prompt<'_>,
    request: Value,
    text: F,
    reasoning: R,
    on_reset: OnReset,
) -> Result<Reply>
where
    F: FnMut(String) -> Fut + Send,
    Fut: Future<Output = Result<()>> + Send,
    R: FnMut(String) -> RFut + Send,
    RFut: Future<Output = Result<()>> + Send,
    OnReset: FnMut() + Send,
{
    execute_stream_with_policy(client, store, selected, prompt, request, text, reasoning, on_reset, false).await
}

/// Compaction owns its own shrinking retry budget. Do not retry the same
/// oversized prompt in the transport or start a second WebSocket retry loop.
pub(crate) async fn generate_compaction(
    client: &reqwest::Client,
    store: &Store,
    selected: &RegistryReply,
    cache_key: &str,
    turn_id: &str,
    request: Value,
) -> Result<Reply> {
    let client = effective_client(client, &selected.model.spec.endpoint()?)?;
    let prompt = Prompt {
        effort: None, service_tier: None, cache_key: Some(cache_key), turn_id: Some(turn_id),
        instructions: "", history: &[], files: &HashMap::new(), tools: &[],
    };
    execute_stream_with_policy(
        &client, Some(store), selected, &prompt, request,
        |_| std::future::ready(Ok(())), |_| std::future::ready(Ok(())), || {}, true,
    ).await
}

#[allow(clippy::too_many_arguments)]
async fn execute_stream_with_policy<F, Fut, R, RFut, OnReset>(
    client: &reqwest::Client,
    store: Option<&Store>,
    selected: &RegistryReply,
    prompt: &Prompt<'_>,
    request: Value,
    text: F,
    reasoning: R,
    mut on_reset: OnReset,
    compact: bool,
) -> Result<Reply>
where
    F: FnMut(String) -> Fut + Send,
    Fut: Future<Output = Result<()>> + Send,
    R: FnMut(String) -> RFut + Send,
    RFut: Future<Output = Result<()>> + Send,
    OnReset: FnMut() + Send,
{
    let text_callback = Arc::new(tokio::sync::Mutex::new(text));
    let reasoning_callback = Arc::new(tokio::sync::Mutex::new(reasoning));
    let endpoint = selected.model.spec.endpoint()?;
    let wire = selected.model.spec.wire;
    let is_chatgpt = selected.is_chatgpt();
    let binding = model_binding(selected)?;
    if let Some(key) = prompt.cache_key.filter(|k| !k.is_empty()) {
        observe_request_prefix(&format!("{binding}:{key}"), key, &request);
    }
    if serde_json::to_vec(&request)?.len() > 28 * 1024 * 1024 {
        return Err(Fault::invalid("model input exceeds Subwake transport limit"));
    }
    {
        let mut active_chatgpt = selected.chatgpt.clone();
        let mut tried_chatgpt_accounts: HashSet<String> = HashSet::new();
        let mut need_ui_reset = false;
        let mut upgraded_from_free = false;
        let mut empty_reply_retries: u32 = 0;
        let mut transient_403_retries: u32 = 0;
        let mut use_fresh_client = false;
        let mut pre_header_failures: u32 = 0;
        let mut retry_num: u32 = 0;
        let mut max_retries = MODEL_MAX_ATTEMPTS.saturating_sub(1);
        let clear_affinity = |access: Option<&chatgpt::ChatgptAccess>| {
            if is_chatgpt
                && let Some(acc) = access
            {
                chatgpt_affinity::clear_turn_affinity(
                    &endpoint,
                    acc,
                    prompt.cache_key,
                    prompt.turn_id,
                );
            }
        };
        if !compact && responses_ws::should_use(selected, &endpoint) {
            let ws_access = if is_chatgpt {
                active_chatgpt.as_ref()
            } else {
                None
            };
            if !is_chatgpt || ws_access.is_some() {
                let emitted_any = Arc::new(AtomicBool::new(false));
                let emitted_text = Arc::clone(&emitted_any);
                let emitted_reasoning = Arc::clone(&emitted_any);
                let text_callback = Arc::clone(&text_callback);
                let reasoning_callback = Arc::clone(&reasoning_callback);
                let ws_result = responses_ws::execute(
                    &endpoint,
                    selected,
                    ws_access,
                    &binding,
                    prompt,
                    &request,
                    &mut |delta| {
                        let emitted_flag = Arc::clone(&emitted_text);
                        let callback = Arc::clone(&text_callback);
                        async move {
                            if delta.is_empty() {
                                return Ok(());
                            }
                            emitted_flag.store(true, Ordering::Relaxed);
                            let mut callback = callback.lock().await;
                            callback(delta).await
                        }
                    },
                    &mut |delta| {
                        let emitted_flag = Arc::clone(&emitted_reasoning);
                        let callback = Arc::clone(&reasoning_callback);
                        async move {
                            if delta.is_empty() {
                                return Ok(());
                            }
                            emitted_flag.store(true, Ordering::Relaxed);
                            let mut callback = callback.lock().await;
                            callback(delta).await
                        }
                    },
                )
                .await;
                if emitted_any.load(Ordering::Relaxed) {
                    need_ui_reset = true;
                }
                match ws_result {
                    Ok(responses_ws::WsAttempt::Completed(reply)) => {
                        return Ok(reply);
                    }
                    Ok(responses_ws::WsAttempt::FallbackToHttp {
                        reason,
                        transient_failure,
                    }) => {
                        if reason == EMPTY_REPLY_MESSAGE {
                            empty_reply_retries += 1;
                            clear_affinity(active_chatgpt.as_ref());
                            retry_num += 1;
                            max_retries = MODEL_MAX_ATTEMPTS;
                            let wait = retry_backoff(1, None);
                            emit_stream_retrying(
                                store,
                                prompt,
                                retry_num,
                                max_retries,
                                wait,
                                &reason,
                                "http_sse",
                            );
                            tracing::warn!(
                                endpoint = %endpoint,
                                empty_reply_retries,
                                wait_ms = wait.as_millis() as u64,
                                "Responses WebSocket returned empty reply; retrying over HTTP SSE"
                            );
                            tokio::time::sleep(wait).await;
                        } else if transient_failure
                            && !reason.starts_with("WebSocket upgrade rejected")
                        {
                            clear_affinity(active_chatgpt.as_ref());
                            use_fresh_client = true;
                            retry_num += 1;
                            max_retries = MODEL_MAX_ATTEMPTS;
                            let wait = retry_backoff(1, None);
                            emit_stream_retrying(
                                store,
                                prompt,
                                retry_num,
                                max_retries,
                                wait,
                                &reason,
                                "http_sse",
                            );
                            tracing::warn!(
                                endpoint = %endpoint,
                                reason = %reason,
                                wait_ms = wait.as_millis() as u64,
                                "Responses WebSocket dropped; retrying over HTTP SSE"
                            );
                            tokio::time::sleep(wait).await;
                        } else {
                            tracing::debug!(
                                endpoint = %endpoint,
                                reason = %reason,
                                "Falling back from Responses WebSocket to HTTP SSE"
                            );
                        }
                    }
                    Err(error) if error.is_transient_transport() => {
                        clear_affinity(active_chatgpt.as_ref());
                        use_fresh_client = true;
                        retry_num += 1;
                        max_retries = MODEL_MAX_ATTEMPTS;
                        let wait = retry_backoff(1, error.retry_after_ms());
                        emit_stream_retrying(
                            store,
                            prompt,
                            retry_num,
                            max_retries,
                            wait,
                            &error.message,
                            "http_sse",
                        );
                        tracing::warn!(
                            reason = %error,
                            wait_ms = wait.as_millis() as u64,
                            "Responses WebSocket interrupted; retrying over HTTP SSE"
                        );
                        tokio::time::sleep(wait).await;
                    }
                    Err(error) if error.is_rate_limited() => {
                        let mut switched_account = false;
                        if is_chatgpt
                            && let (Some(store), Some(access)) = (store, active_chatgpt.as_ref())
                        {
                            tried_chatgpt_accounts.insert(access.row_id.clone());
                            if let Ok(Some(switched)) = store
                                .try_failover_chatgpt_account_excluding(
                                    &access.row_id,
                                    &tried_chatgpt_accounts,
                                )
                                .await
                                && let Ok(next_access) =
                                    store.chatgpt_access_token(client, None).await
                            {
                                tracing::warn!(
                                    from = %access.row_id,
                                    to = %switched.id,
                                    "ChatGPT account rate-limited over WebSocket; switched to backup account"
                                );
                                active_chatgpt = Some(next_access);
                                switched_account = true;
                            }
                        }
                        if !switched_account {
                            if error
                                .retry_after_ms()
                                .is_some_and(|ms| ms > MAX_INLINE_RETRY_AFTER_MS)
                            {
                                return Err(error);
                            }
                            retry_num += 1;
                            max_retries = MODEL_MAX_ATTEMPTS;
                            let wait = retry_backoff(1, error.retry_after_ms());
                            emit_stream_retrying(
                                store,
                                prompt,
                                retry_num,
                                max_retries,
                                wait,
                                &error.message,
                                "http_sse",
                            );
                            tracing::warn!(
                                reason = %error,
                                wait_ms = wait.as_millis() as u64,
                                "Responses WebSocket rate-limited; backing off and retrying over HTTP SSE"
                            );
                            tokio::time::sleep(wait).await;
                        }
                    }
                    Err(error)
                        if is_chatgpt
                            && !upgraded_from_free
                            && is_chatgpt_model_unsupported_error(&error) =>
                    {
                        if let (Some(store), Some(access)) = (store, active_chatgpt.as_ref())
                            && let Ok(Some(switched)) =
                                store.try_failover_to_paid_chatgpt_account(&access.row_id).await
                            && let Ok(next_access) =
                                store.chatgpt_access_token(client, None).await
                        {
                            upgraded_from_free = true;
                            tracing::warn!(
                                from = %access.row_id,
                                to = %switched.id,
                                "ChatGPT account rejected Codex model; switched to paid account and retrying"
                            );
                            active_chatgpt = Some(next_access);
                        } else {
                            return Err(error);
                        }
                    }
                    Err(error) => return Err(error),
                }
            }
        }
        let mut refreshed_on_401 = false;
        let mut attempt: u32 = 0;
        loop {
            attempt += 1;
            if need_ui_reset {
                on_reset();
                emit_stream_retry_reset(store, prompt);
                need_ui_reset = false;
            }
            let force_http1 = pre_header_failures >= 2;
            let fresh_client = if use_fresh_client || attempt >= 2 {
                build_fresh_retry_client(&endpoint, force_http1)
            } else {
                None
            };
            let active_client = fresh_client.as_ref().unwrap_or(client);
            let mut call = active_client.post(endpoint.clone()).json(&request);
            if is_chatgpt {
                let access = active_chatgpt.as_ref().ok_or_else(|| {
                    Fault::invalid(
                        "ChatGPT subscription is not connected; sign in or import from Codex",
                    )
                })?;
                call = chatgpt::apply_chatgpt_headers(call, access, true);
                call = chatgpt_affinity::apply_headers(
                    call,
                    &endpoint,
                    access,
                    prompt.cache_key,
                    prompt.turn_id,
                );
            } else if let Some(key) = &selected.secret {
                call = call.bearer_auth(key);
            }

            let started = std::time::Instant::now();
            let response = tokio::time::timeout(MODEL_FIRST_RESPONSE_TIMEOUT, call.send()).await;
            if compact {
                tracing::info!(
                    elapsed_ms = started.elapsed().as_millis() as u64,
                    status = response.as_ref().ok().and_then(|r| r.as_ref().ok()).map(|r| r.status().as_u16()),
                    "Compaction HTTP response headers"
                );
            }
            let failure = match response {
                Err(_) => {
                    use_fresh_client = true;
                    pre_header_failures += 1;
                    clear_affinity(active_chatgpt.as_ref());
                    Fault::upstream_transport(
                        "model request timed out waiting for the first response",
                    )
                }
                Ok(Ok(response)) if response.status().is_success() => {
                    if is_chatgpt
                        && let Some(access) = active_chatgpt.as_ref()
                    {
                        chatgpt_affinity::observe_response(
                            &endpoint,
                            access,
                            prompt.cache_key,
                            prompt.turn_id,
                            response.headers(),
                        );
                        if let Some(store) = store {
                            store
                                .record_chatgpt_header_quota(&access.row_id, response.headers())
                                .await;
                        }
                    }
                    let turn_access = if is_chatgpt {
                        active_chatgpt.as_ref()
                    } else {
                        None
                    };
                    let emitted_any = Arc::new(AtomicBool::new(false));
                    let emitted_text = Arc::clone(&emitted_any);
                    let emitted_reasoning = Arc::clone(&emitted_any);
                    let text_callback = Arc::clone(&text_callback);
                    let reasoning_callback = Arc::clone(&reasoning_callback);
                    let result = read_reply(
                        response,
                        wire,
                        is_chatgpt,
                        &binding,
                        &endpoint,
                        turn_access,
                        prompt.turn_id,
                        &mut |delta| {
                            let emitted_flag = Arc::clone(&emitted_text);
                            let callback = Arc::clone(&text_callback);
                            async move {
                                if delta.is_empty() {
                                    return Ok(());
                                }
                                emitted_flag.store(true, Ordering::Relaxed);
                                let mut callback = callback.lock().await;
                                callback(delta).await
                            }
                        },
                        &mut |delta| {
                            let emitted_flag = Arc::clone(&emitted_reasoning);
                            let callback = Arc::clone(&reasoning_callback);
                            async move {
                                if delta.is_empty() {
                                    return Ok(());
                                }
                                emitted_flag.store(true, Ordering::Relaxed);
                                let mut callback = callback.lock().await;
                                callback(delta).await
                            }
                        },
                    )
                    .await;
                    if emitted_any.load(Ordering::Relaxed) {
                        need_ui_reset = true;
                    }
                    match result {
                        Ok(reply) => {
                            return Ok(reply);
                        }
                        Err(error) if error.is_transient_transport() => {
                            use_fresh_client = true;
                            clear_affinity(active_chatgpt.as_ref());
                            error
                        }
                        Err(error) if error.is_rate_limited() => {
                            if is_chatgpt
                                && let (Some(store), Some(access)) =
                                    (store, active_chatgpt.as_ref())
                            {
                                tried_chatgpt_accounts.insert(access.row_id.clone());
                                if let Ok(Some(switched)) = store
                                    .try_failover_chatgpt_account_excluding(
                                        &access.row_id,
                                        &tried_chatgpt_accounts,
                                    )
                                    .await
                                    && let Ok(next_access) =
                                        store.chatgpt_access_token(active_client, None).await
                                {
                                    tracing::warn!(
                                        from = %access.row_id,
                                        to = %switched.id,
                                        "ChatGPT account rate-limited in stream; switched to backup account"
                                    );
                                    active_chatgpt = Some(next_access);
                                    attempt = attempt.saturating_sub(1);
                                    continue;
                                }
                            }
                            if error
                                .retry_after_ms()
                                .is_some_and(|ms| ms > MAX_INLINE_RETRY_AFTER_MS)
                            {
                                return Err(error);
                            }
                            error
                        }
                        Err(error) if is_empty_reply_error(&error) => {
                            clear_affinity(active_chatgpt.as_ref());
                            if empty_reply_retries >= EMPTY_REPLY_MAX_RETRIES {
                                return Err(error);
                            }
                            empty_reply_retries += 1;
                            error
                        }
                        Err(error)
                            if is_chatgpt
                                && !upgraded_from_free
                                && is_chatgpt_model_unsupported_error(&error) =>
                        {
                            if let (Some(store), Some(access)) = (store, active_chatgpt.as_ref())
                                && let Ok(Some(switched)) = store
                                    .try_failover_to_paid_chatgpt_account(&access.row_id)
                                    .await
                                && let Ok(next_access) =
                                    store.chatgpt_access_token(active_client, None).await
                            {
                                upgraded_from_free = true;
                                tracing::warn!(
                                    from = %access.row_id,
                                    to = %switched.id,
                                    "ChatGPT account rejected Codex model over SSE; switched to paid account and retrying"
                                );
                                active_chatgpt = Some(next_access);
                                attempt = attempt.saturating_sub(1);
                                continue;
                            }
                            return Err(error);
                        }
                        Err(error) => return Err(error),
                    }
                }
                Ok(Ok(response)) => {
                    let status = response.status();
                    let headers = response.headers().clone();
                    if is_chatgpt
                        && status == StatusCode::UNAUTHORIZED
                        && !refreshed_on_401
                        && attempt < MODEL_MAX_ATTEMPTS
                        && let Some(store) = store
                    {
                        refreshed_on_401 = true;
                        clear_affinity(active_chatgpt.as_ref());
                        match store
                            .chatgpt_access_token(active_client, active_chatgpt.as_ref())
                            .await
                        {
                            Ok(next) => {
                                active_chatgpt = Some(next);
                                attempt = attempt.saturating_sub(1);
                                continue;
                            }
                            Err(err) if err.is_transient_transport() => {
                                refreshed_on_401 = false;
                                use_fresh_client = true;
                                err
                            }
                            Err(err) => return Err(err),
                        }
                    } else if status == StatusCode::TOO_MANY_REQUESTS {
                        let retry_after_ms = parse_retry_after_ms(&headers);
                        if is_chatgpt
                            && let (Some(store), Some(access)) = (store, active_chatgpt.as_ref())
                        {
                            store
                                .record_chatgpt_header_quota(&access.row_id, &headers)
                                .await;
                            tried_chatgpt_accounts.insert(access.row_id.clone());
                            if let Ok(Some(switched)) = store
                                .try_failover_chatgpt_account_excluding(
                                    &access.row_id,
                                    &tried_chatgpt_accounts,
                                )
                                .await
                            {
                                tracing::warn!(
                                    from = %access.row_id,
                                    to = %switched.id,
                                    "ChatGPT account hit HTTP 429; automatically switched to backup account"
                                );
                                if let Ok(next_access) =
                                    store.chatgpt_access_token(active_client, None).await
                                {
                                    active_chatgpt = Some(next_access);
                                    attempt = attempt.saturating_sub(1);
                                    continue;
                                }
                            }
                        }
                        let body_retry = read_error_body_snippet(response)
                            .await
                            .and_then(|body| parse_retry_after_from_body(&body));
                        let effective_retry = retry_after_ms.or(body_retry);
                        let error = Fault::rate_limited(
                            "model service returned HTTP 429 (rate limited)",
                            effective_retry,
                        );
                        // If upstream asked for a long cooldown (> 45s), surface rate limit immediately
                        // so scheduled responsibilities can suspend cleanly until limitedUntil.
                        if effective_retry.is_some_and(|ms| ms > MAX_INLINE_RETRY_AFTER_MS) {
                            return Err(error);
                        }
                        error
                    } else {
                        let body_text = read_error_body_snippet(response).await;
                        let detail = body_text
                            .as_deref()
                            .map(extract_error_detail_and_code)
                            .unwrap_or_default();
                        let fallback_detail = if is_chatgpt && status == StatusCode::BAD_REQUEST {
                            body_text
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned)
                        } else {
                            None
                        };
                        let error_msg = detail.message
                            .or(fallback_detail)
                            .unwrap_or_else(|| {
                                format!("model service returned HTTP {}", status.as_u16())
                            });
                        let mut error = Fault::upstream(error_msg);
                        if matches!(status, StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY)
                            && parse_retry_after_ms(&headers).is_none()
                        {
                            error.effort_fallback = detail.effort_fallback;
                        }
                        if is_chatgpt
                            && !upgraded_from_free
                            && is_chatgpt_model_unsupported_error(&error)
                            && let (Some(store), Some(access)) = (store, active_chatgpt.as_ref())
                            && let Ok(Some(switched)) = store
                                .try_failover_to_paid_chatgpt_account(&access.row_id)
                                .await
                            && let Ok(next_access) =
                                store.chatgpt_access_token(active_client, None).await
                        {
                            upgraded_from_free = true;
                            tracing::warn!(
                                from = %access.row_id,
                                to = %switched.id,
                                "ChatGPT account rejected Codex model (HTTP 400); switched to paid account and retrying"
                            );
                            active_chatgpt = Some(next_access);
                            attempt = attempt.saturating_sub(1);
                            continue;
                        }
                        let retryable_status = status.is_server_error()
                            || status == StatusCode::REQUEST_TIMEOUT
                            || status == StatusCode::TOO_EARLY;
                        if retryable_status {
                            clear_affinity(active_chatgpt.as_ref());
                            use_fresh_client = true;
                            let retry_after_ms = parse_retry_after_ms(&headers);
                            Fault::upstream_transport_with_retry_after(
                                error.message,
                                retry_after_ms,
                            )
                        } else if status == StatusCode::FORBIDDEN
                            && transient_403_retries < TRANSIENT_403_MAX_RETRIES
                            && is_transient_403(
                                is_chatgpt,
                                &headers,
                                body_text.as_deref(),
                                detail.code.as_deref(),
                            )
                        {
                            transient_403_retries += 1;
                            clear_affinity(active_chatgpt.as_ref());
                            use_fresh_client = true;
                            if is_chatgpt && let Some(store) = store {
                                // First transient 403 picks up any concurrently refreshed token from DB;
                                // second transient 403 forces a fresh token refresh once if not yet tried.
                                let rejected = if transient_403_retries >= 2 && !refreshed_on_401 {
                                    refreshed_on_401 = true;
                                    active_chatgpt.as_ref()
                                } else {
                                    None
                                };
                                if let Ok(next) = store.chatgpt_access_token(active_client, rejected).await {
                                    active_chatgpt = Some(next);
                                }
                            }
                            Fault::upstream_transport(error.message)
                        } else {
                            return Err(error);
                        }
                    }
                }
                Ok(Err(error)) => {
                    use_fresh_client = true;
                    pre_header_failures += 1;
                    clear_affinity(active_chatgpt.as_ref());
                    describe_reqwest_send_error(&error)
                }
            };
            if compact || attempt >= MODEL_MAX_ATTEMPTS {
                return Err(failure);
            }
            retry_num += 1;
            let wait = retry_backoff(attempt, failure.retry_after_ms());
            let transport_label = if pre_header_failures >= 2 {
                "http1_fresh"
            } else if use_fresh_client || attempt >= 1 {
                "http_fresh"
            } else {
                "http"
            };
            emit_stream_retrying(
                store,
                prompt,
                retry_num,
                max_retries.max(retry_num),
                wait,
                &failure.message,
                transport_label,
            );
            tracing::warn!(
                attempt,
                retry_num,
                max_attempts = MODEL_MAX_ATTEMPTS,
                wait_ms = wait.as_millis() as u64,
                transport = transport_label,
                reason = %failure,
                "retrying model request"
            );
            tokio::time::sleep(wait).await;
        }
    }
}

pub(super) const DELTA_FLUSH_BYTES: usize = 64;
pub(super) const DELTA_FLUSH_INTERVAL: Duration = Duration::from_millis(75);

#[allow(clippy::too_many_arguments)]
async fn read_reply<F, Fut, R, RFut>(
    response: reqwest::Response,
    wire: Wire,
    is_chatgpt: bool,
    binding: &str,
    endpoint: &reqwest::Url,
    access: Option<&chatgpt::ChatgptAccess>,
    turn_id: Option<&str>,
    text: &mut F,
    reasoning: &mut R,
) -> Result<Reply>
where
    F: FnMut(String) -> Fut + Send,
    Fut: Future<Output = Result<()>> + Send,
    R: FnMut(String) -> RFut + Send,
    RFut: Future<Output = Result<()>> + Send,
{
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .unwrap_or("");
    let streamed =
        content_type.starts_with("text/event-stream") || (is_chatgpt && content_type.is_empty());
    let mut reply = if streamed {
        let mut frames = Box::pin(stream::frames(response));
        let mut responses = responses::ResponseEvents::default();
        let mut chat = chat::ChatEvents::default();
        let mut done = false;
        let mut pending = String::new();
        let mut pending_reasoning = String::new();
        let mut received = 0usize;
        let mut last_flush = tokio::time::Instant::now();
        let mut last_reasoning_flush = tokio::time::Instant::now();
        let mut last_progress = tokio::time::Instant::now();
        loop {
            let progress_deadline = last_progress + MODEL_IDLE_TIMEOUT;
            let frame = if pending.is_empty() && pending_reasoning.is_empty() {
                tokio::select! {
                    biased;
                    frame = frames.next() => frame,
                    _ = tokio::time::sleep_until(progress_deadline) => {
                        return Err(Fault::upstream_transport(
                            "model stream made no semantic progress before its idle deadline",
                        ));
                    }
                }
            } else {
                let deadline = match (!pending.is_empty(), !pending_reasoning.is_empty()) {
                    (true, true) => (last_flush + DELTA_FLUSH_INTERVAL)
                        .min(last_reasoning_flush + DELTA_FLUSH_INTERVAL),
                    (true, false) => last_flush + DELTA_FLUSH_INTERVAL,
                    (false, true) => last_reasoning_flush + DELTA_FLUSH_INTERVAL,
                    (false, false) => unreachable!(),
                };
                tokio::select! {
                    biased;
                    frame = frames.next() => frame,
                    _ = tokio::time::sleep_until(progress_deadline) => {
                        return Err(Fault::upstream_transport(
                            "model stream made no semantic progress before its idle deadline",
                        ));
                    }
                    _ = tokio::time::sleep_until(deadline) => {
                        if !pending.is_empty() && last_flush.elapsed() >= DELTA_FLUSH_INTERVAL {
                            text(std::mem::take(&mut pending)).await?;
                            last_flush = tokio::time::Instant::now();
                        }
                        if !pending_reasoning.is_empty()
                            && last_reasoning_flush.elapsed() >= DELTA_FLUSH_INTERVAL
                        {
                            reasoning(std::mem::take(&mut pending_reasoning)).await?;
                            last_reasoning_flush = tokio::time::Instant::now();
                        }
                        continue;
                    }
                }
            };
            let Some(frame) = frame else {
                break;
            };
            let event = match frame? {
                stream::Frame::Done => {
                    done = true;
                    break;
                }
                stream::Frame::Data(value) => match wire {
                    Wire::Responses => responses.push_event(value)?,
                    Wire::ChatCompletions => chat.push(value)?,
                },
            };
            match event {
                responses::StreamEvent::Text(delta) if !delta.is_empty() => {
                    last_progress = tokio::time::Instant::now();
                    if !pending_reasoning.is_empty() {
                        reasoning(std::mem::take(&mut pending_reasoning)).await?;
                        last_reasoning_flush = tokio::time::Instant::now();
                    }
                    received += delta.len();
                    if received > 1024 * 1024 {
                        return Err(Fault::upstream("model output is too large"));
                    }
                    pending.push_str(&delta);
                    if received == delta.len()
                        || pending.len() >= DELTA_FLUSH_BYTES
                        || last_flush.elapsed() >= DELTA_FLUSH_INTERVAL
                    {
                        text(std::mem::take(&mut pending)).await?;
                        last_flush = tokio::time::Instant::now();
                    }
                }
                responses::StreamEvent::Reasoning(delta) if !delta.is_empty() => {
                    last_progress = tokio::time::Instant::now();
                    pending_reasoning.push_str(&delta);
                    if pending_reasoning.len() >= DELTA_FLUSH_BYTES
                        || last_reasoning_flush.elapsed() >= DELTA_FLUSH_INTERVAL
                    {
                        reasoning(std::mem::take(&mut pending_reasoning)).await?;
                        last_reasoning_flush = tokio::time::Instant::now();
                    }
                }
                responses::StreamEvent::Progress => {
                    last_progress = tokio::time::Instant::now();
                }
                responses::StreamEvent::TurnState(token) => {
                    if let Some(access) = access {
                        chatgpt_affinity::observe_turn_state(endpoint, access, turn_id, &token);
                    }
                }
                _ => {
                    if !pending.is_empty() {
                        text(std::mem::take(&mut pending)).await?;
                        last_flush = tokio::time::Instant::now();
                    }
                    if !pending_reasoning.is_empty() {
                        reasoning(std::mem::take(&mut pending_reasoning)).await?;
                        last_reasoning_flush = tokio::time::Instant::now();
                    }
                }
            }
            if wire == Wire::Responses && responses.done() {
                break;
            }
        }
        if !pending_reasoning.is_empty() {
            reasoning(pending_reasoning).await?;
        }
        if !pending.is_empty() {
            text(pending).await?;
        }
        match wire {
            Wire::Responses => responses.result(binding)?,
            Wire::ChatCompletions => chat.result(done, binding)?,
        }
    } else {
        let body = tokio::time::timeout(MODEL_IDLE_TIMEOUT, stream::json_response(response))
            .await
            .map_err(|_| {
                Fault::upstream_transport(
                    "model response made no semantic progress before its idle deadline",
                )
            })??;
        match wire {
            Wire::Responses => responses::json_result(&body, binding)?,
            Wire::ChatCompletions => chat::json_result(&body, binding)?,
        }
    };
    reply.streamed = streamed;
    validate_reply(&reply)?;
    Ok(reply)
}

fn validate_reply(reply: &Reply) -> Result<()> {
    let has_non_text_progress = reply.end_turn == Some(false)
        || reply.provider_items.iter().any(|p| {
            p["items"].as_array().is_some_and(|arr| {
                arr.iter().any(|it| {
                    matches!(
                        it["type"].as_str(),
                        Some("compaction" | "context_compaction" | "web_search_call")
                    )
                })
            })
        });
    if reply.text.is_empty() && reply.calls.is_empty() && !has_non_text_progress {
        let item_types: Vec<&str> = reply
            .provider_items
            .iter()
            .filter_map(|p| p["items"].as_array())
            .flatten()
            .filter_map(|it| it["type"].as_str())
            .collect();
        tracing::warn!(
            streamed = reply.streamed,
            response_id = ?reply.response_id,
            item_types = ?item_types,
            usage = %reply.usage,
            "model returned no text or tool calls"
        );
        return Err(Fault::upstream(EMPTY_REPLY_MESSAGE));
    }
    if reply.text.len() > 1024 * 1024
        || reply.calls.len() > 24
        || json!(reply.provider_items).to_string().len() > 2 * 1024 * 1024
    {
        return Err(Fault::upstream("model reply exceeds the size limit"));
    }
    let mut keys = HashSet::new();
    for call in &reply.calls {
        if call.id.is_empty()
            || call.id.len() > 256
            || !keys.insert(&call.id)
            || call.name.is_empty()
            || call.name.len() > 128
            || call.arguments.len() > 256 * 1024
        {
            return Err(Fault::upstream(
                "model returned malformed or duplicate tool calls",
            ));
        }
    }
    Ok(())
}

fn parse_retry_after_ms(headers: &reqwest::header::HeaderMap) -> Option<i64> {
    if let Some(raw) = headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
    {
        let trimmed = raw.trim();
        if let Ok(secs) = trimmed.parse::<i64>()
            && secs > 0
        {
            return Some((secs.min(86_400)) * 1000);
        }
    }
    if let Some(raw) = headers
        .get("x-ratelimit-reset-requests")
        .or_else(|| headers.get("x-ratelimit-reset-tokens"))
        .and_then(|v| v.to_str().ok())
    {
        if let Some(ms) = parse_duration_hint_ms(raw.trim()) {
            return Some(ms);
        }
    }
    if let Some(raw) = headers
        .get("x-codex-primary-reset-after-seconds")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<i64>().ok())
        && raw > 0
    {
        return Some((raw.min(86_400)) * 1000);
    }
    None
}

fn parse_duration_hint_ms(raw: &str) -> Option<i64> {
    let lower = raw.to_ascii_lowercase();
    if let Some(ms) = lower.strip_suffix("ms").and_then(|s| s.parse::<f64>().ok())
        && ms > 0.0
    {
        return Some((ms as i64).clamp(1_000, 86_400_000));
    }
    if let Some(secs) = lower.strip_suffix('s').and_then(|s| s.parse::<f64>().ok())
        && secs > 0.0
    {
        return Some(((secs * 1000.0) as i64).clamp(1_000, 86_400_000));
    }
    if let Some(mins) = lower.strip_suffix('m').and_then(|s| s.parse::<f64>().ok())
        && mins > 0.0
    {
        return Some(((mins * 60_000.0) as i64).clamp(1_000, 86_400_000));
    }
    None
}

fn parse_retry_after_from_body(body: &str) -> Option<i64> {
    let parsed: Value = serde_json::from_str(body).ok()?;
    let now_secs = crate::types::now() / 1000;
    for ptr in [
        "/error/resets_at",
        "/resets_at",
        "/rate_limit/resets_at",
    ] {
        if let Some(ts) = parsed.pointer(ptr).and_then(Value::as_i64)
            && ts > now_secs
        {
            let delta = (ts - now_secs).min(86_400);
            return Some(delta * 1000);
        }
    }
    for ptr in [
        "/error/retry_after_seconds",
        "/error/retry_after",
        "/retry_after",
    ] {
        if let Some(secs) = parsed.pointer(ptr).and_then(Value::as_i64)
            && secs > 0
        {
            return Some((secs.min(86_400)) * 1000);
        }
    }
    None
}

struct PrefixFingerprint {
    instructions: String,
    tools: String,
    items: Vec<String>,
}

fn observe_request_prefix(scope_key: &str, cache_key: &str, request: &Value) {
    use std::sync::{Mutex, OnceLock};
    static PREV: OnceLock<Mutex<HashMap<String, PrefixFingerprint>>> = OnceLock::new();

    let instructions = digest(
        request
            .get("instructions")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .as_bytes(),
    );
    let tools = digest(
        request
            .get("tools")
            .map(Value::to_string)
            .unwrap_or_default()
            .as_bytes(),
    );
    let items: Vec<String> = request
        .get("input")
        .or_else(|| request.get("messages"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|entry| digest(entry.to_string().as_bytes()))
                .collect()
        })
        .unwrap_or_default();

    let map = PREV.get_or_init(Default::default);
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(prev) = guard.get(scope_key) {
        if prev.instructions != instructions {
            tracing::info!(chat = %cache_key, "Subwake prompt prefix diverged at instructions");
        } else if prev.tools != tools {
            tracing::info!(chat = %cache_key, "Subwake prompt prefix diverged at tools");
        } else {
            let shared = prev.items.len().min(items.len());
            if let Some(idx) = (0..shared).find(|&i| prev.items[i] != items[i]) {
                tracing::info!(
                    chat = %cache_key,
                    diverged_index = idx,
                    prev_items = prev.items.len(),
                    curr_items = items.len(),
                    "Subwake prompt prefix diverged at history item"
                );
            } else if items.len() < prev.items.len() {
                tracing::info!(
                    chat = %cache_key,
                    prev_items = prev.items.len(),
                    curr_items = items.len(),
                    "Subwake prompt prefix shrank (compaction/reset)"
                );
            }
        }
    }
    if guard.len() >= 256 && !guard.contains_key(scope_key) {
        guard.clear();
    }
    guard.insert(
        scope_key.to_owned(),
        PrefixFingerprint {
            instructions,
            tools,
            items,
        },
    );
}
