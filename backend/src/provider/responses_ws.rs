//! Persistent Responses API WebSocket transport with `previous_response_id`
//! incremental continuation and automatic HTTP SSE fallback.
//!
//! Uses `reqwest::Response::upgrade()` over an HTTP/1.1 client so TLS and
//! system/environment HTTP(S) proxies (`HTTP_PROXY`/`HTTPS_PROXY`) work out of
//! the box with zero additional crate dependencies.

use super::{
    DELTA_FLUSH_BYTES, DELTA_FLUSH_INTERVAL, MODEL_FIRST_RESPONSE_TIMEOUT, MODEL_IDLE_TIMEOUT,
    Prompt, RegistryReply, Reply, responses, uncertain_response, validate_reply,
};
use crate::error::{Fault, Result};
use super::encoded::{Encoded, Prefix};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{StatusCode, Url, Version, header};
use serde_json::Value;
#[cfg(test)]
use serde_json::json;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::oneshot;
use uuid::Uuid;

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OPENAI_BETA_WS: &str = "responses_websockets=2026-02-06";
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const POOL_IDLE_TTL: Duration = Duration::from_secs(90);
const PLAN_IDLE_TTL: Duration = Duration::from_secs(30 * 60);
const POOL_MAX_CONNS: usize = 16;
const WS_COOLDOWN_DURATION: Duration = Duration::from_secs(5 * 60);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct PoolKey {
    account_id: String,
    binding: String,
    session_id: String,
    turn_id: String,
    plan_generation: Option<String>,
}

// The plan keeps previous_response_id in memory on this exact connection.
// While the user thinks or a tool runs, service control frames only. Dropping
// the pool entry (sign-out, proxy change, eviction) also ends the idle task.
enum IdleSocket<S> {
    Direct(S),
    Plan(oneshot::Sender<oneshot::Sender<S>>),
}

const PLAN_PING_INTERVAL: Duration = Duration::from_secs(20);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(4);

impl<S: AsyncRead + AsyncWrite + Send + Unpin + 'static> IdleSocket<S> {
    fn park(stream: S, plan: bool) -> Self {
        if !plan {
            return Self::Direct(stream);
        }
        let (checkout, demand) = oneshot::channel();
        tokio::spawn(maintain_plan_socket(stream, demand, PLAN_PING_INTERVAL));
        Self::Plan(checkout)
    }

    async fn take(self) -> Option<S> {
        match self {
            Self::Direct(stream) => Some(stream),
            Self::Plan(checkout) => {
                let (tx, rx) = oneshot::channel();
                checkout.send(tx).ok()?;
                tokio::time::timeout(CONTROL_TIMEOUT, rx).await.ok()?.ok()
            }
        }
    }
}

async fn maintain_plan_socket<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
    mut demand: oneshot::Receiver<oneshot::Sender<S>>,
    interval: Duration,
) {
    use tokio::time::{Instant, sleep_until, timeout};
    let expiry = Instant::now() + PLAN_IDLE_TTL;
    let mut deadline = Instant::now() + interval;
    let mut awaiting_pong = false;
    loop {
        // Only the first byte is raced against checkout. Never surrender a
        // socket with a partially read control frame to the inference reader.
        tokio::select! {
            biased;
            _ = sleep_until(expiry) => return,
            _ = sleep_until(deadline) => {
                if awaiting_pong || write_control(&mut stream, 9, vec![]).await.is_err() {
                    return;
                }
                awaiting_pong = true;
                deadline = Instant::now() + CONTROL_TIMEOUT;
            }
            first = stream.read_u8() => {
                // Close, unsolicited data, invalid/fragmented control frame:
                // discard this connection before any more input is submitted.
                let Ok(op @ (0x89 | 0x8a)) = first else { return };
                let control = async {
                    let len = stream.read_u8().await?;
                    if len > 125 {
                        return Err(std::io::ErrorKind::InvalidData.into());
                    }
                    let mut body = vec![0; usize::from(len)];
                    stream.read_exact(&mut body).await?;
                    if op == 0x89 {
                        write_control(&mut stream, 10, body).await?;
                    } else if awaiting_pong && body.is_empty() {
                        awaiting_pong = false;
                        deadline = Instant::now() + interval;
                    }
                    Ok::<_, std::io::Error>(())
                };
                if !matches!(timeout(CONTROL_TIMEOUT, control).await, Ok(Ok(()))) {
                    return;
                }
            }
            tx = &mut demand, if !awaiting_pong => {
                if let Ok(tx) = tx {
                    let _ = tx.send(stream);
                }
                return;
            }
        }
    }
}

struct PooledWs {
    stream: IdleSocket<reqwest::Upgraded>,
    last_response_id: Option<String>,
    expected: Prefix,
    last_used: Instant,
}

static WS_CLIENT: OnceLock<Mutex<Option<(String, reqwest::Client)>>> = OnceLock::new();
static WS_POOL: OnceLock<Mutex<HashMap<PoolKey, PooledWs>>> = OnceLock::new();
static WS_COOLDOWN: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();

/// Outcome of attempting a Responses WebSocket turn.
pub(super) enum WsAttempt {
    Completed(Reply, &'static str, usize, Option<&'static str>),
    /// Handshake or pre-output transport failed cleanly; caller should fall back to HTTP SSE.
    FallbackToHttp {
        reason: String,
        /// True when fallback happened due to a live transport/network/empty failure rather than
        /// protocol-level WebSocket non-support (e.g. HTTP 404/405/426).
        transient_failure: bool,
    },
}

/// Whether WebSocket transport should be attempted for this endpoint.
pub(super) fn should_use(selected: &RegistryReply, endpoint: &Url) -> bool {
    if selected.is_chatgpt()
        && (selected.chatgpt.is_none() || endpoint.as_str() != format!("{}/responses", super::chatgpt::api_base()))
    {
        return false;
    }
    if selected.model.spec.wire != super::registry::Wire::Responses {
        return false;
    }
    if let Ok(flag) = std::env::var("SUBWAKE_RESPONSES_WS") {
        let norm = flag.trim().to_ascii_lowercase();
        if matches!(norm.as_str(), "0" | "false" | "off" | "no") {
            return false;
        }
        if matches!(norm.as_str(), "1" | "true" | "on" | "yes") {
            return !is_in_cooldown(&endpoint_key(endpoint));
        }
    }
    selected.is_chatgpt() && !is_in_cooldown(&endpoint_key(endpoint))
}

fn endpoint_key(endpoint: &Url) -> String {
    format!(
        "{}://{}{}",
        endpoint.scheme(),
        endpoint.authority(),
        endpoint.path()
    )
}

fn is_in_cooldown(key: &str) -> bool {
    let map = WS_COOLDOWN.get_or_init(Default::default);
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(until) = guard.get(key) {
        if *until > Instant::now() {
            return true;
        }
        guard.remove(key);
    }
    false
}

// The original failure may predate this process (including an app update).
// Scope an explicit retry to the run, even if its previous socket is gone.
pub(crate) fn prepare_plan_retry(run_id: &str, error: Option<&str>) {
    if error.is_some_and(|e| e.starts_with("ChatGPT WebSocket ")) {
        mark_cooldown(format!("retry:{run_id}"));
    }
}

fn mark_cooldown(key: String) {
    let map = WS_COOLDOWN.get_or_init(Default::default);
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    if guard.len() >= 128 {
        guard.clear();
    }
    guard.insert(key, Instant::now() + WS_COOLDOWN_DURATION);
}

pub(super) fn reset_all_for_proxy_change() {
    if let Some(slot) = WS_CLIENT.get() {
        *slot.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
    if let Some(pool) = WS_POOL.get() {
        pool.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
    if let Some(cooldown) = WS_COOLDOWN.get() {
        cooldown.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

fn build_ws_http1_client(local: bool) -> std::result::Result<reqwest::Client, String> {
    use crate::extensions::http_endpoint;
    let builder = if local {
        http_endpoint::direct_builder()
    } else {
        super::system_proxy::apply_dynamic_proxy(reqwest::Client::builder())
    };
    builder
        .http1_only()
        .connect_timeout(HANDSHAKE_TIMEOUT)
        .tcp_keepalive(Duration::from_secs(20))
        .pool_idle_timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())
}

fn ws_http1_client(endpoint: &Url) -> Result<reqwest::Client> {
    use crate::extensions::http_endpoint;
    static DIRECT: OnceLock<std::result::Result<reqwest::Client, String>> = OnceLock::new();
    let local = http_endpoint::loopback_http(endpoint);
    if local {
        return DIRECT
            .get_or_init(|| build_ws_http1_client(true))
            .as_ref()
            .cloned()
            .map_err(|err| {
                Fault::internal(format!("WebSocket HTTP/1.1 client unavailable: {err}"))
            });
    }
    let live_fp = super::system_proxy::current_fingerprint();
    let slot = WS_CLIENT.get_or_init(|| Mutex::new(None));
    let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((cached_fp, client)) = guard.as_ref()
        && *cached_fp == live_fp
    {
        return Ok(client.clone());
    }
    if guard.is_some() {
        if let Some(pool) = WS_POOL.get() {
            pool.lock().unwrap_or_else(|e| e.into_inner()).clear();
        }
        if let Some(cooldown) = WS_COOLDOWN.get() {
            cooldown.lock().unwrap_or_else(|e| e.into_inner()).clear();
        }
    }
    let fresh = build_ws_http1_client(false).map_err(|err| {
        Fault::internal(format!("WebSocket HTTP/1.1 client unavailable: {err}"))
    })?;
    *guard = Some((live_fp, fresh.clone()));
    Ok(fresh)
}

fn reset_ws_http1_client(endpoint: &Url) {
    if !crate::extensions::http_endpoint::loopback_http(endpoint) {
        super::system_proxy::invalidate_cache();
        if let Some(slot) = WS_CLIENT.get() {
            *slot.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
    }
}

pub(super) fn drop_plan_connections() {
    if let Some(pool) = WS_POOL.get() {
        pool.lock().unwrap_or_else(|e| e.into_inner())
            .retain(|key,_| key.plan_generation.is_none());
    }
}

fn keep_connection(key: &PoolKey, conn: &PooledWs) -> bool {
    let ttl = if key.plan_generation.is_some() { PLAN_IDLE_TTL } else { POOL_IDLE_TTL };
    conn.last_used.elapsed() < ttl
}

fn take_pooled(key: &PoolKey) -> Option<PooledWs> {
    let pool = WS_POOL.get_or_init(Default::default);
    let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|key, conn| keep_connection(key, conn));
    guard.remove(key)
}

fn put_pooled(key: PoolKey, conn: PooledWs) {
    let pool = WS_POOL.get_or_init(Default::default);
    let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|key, conn| keep_connection(key, conn));
    if guard.len() >= POOL_MAX_CONNS
        && let Some(oldest) = guard
            .iter()
            .min_by_key(|(_, entry)| entry.last_used)
            .map(|(k, _)| k.clone())
    {
        guard.remove(&oldest);
    }
    guard.insert(key, conn);
}

enum HandshakeError {
    Unavailable(String, bool),
    Rejected(Fault),
}

use HandshakeError::{Rejected, Unavailable};

async fn check_selection(selected: &RegistryReply) -> Result<()> {
    if selected.is_chatgpt() {
        let access = selected.chatgpt.as_ref().ok_or_else(|| Fault::invalid("Sign in with ChatGPT to continue"))?;
        access.session_store.check_plan_selection(access, &selected.model).await?;
    }
    Ok(())
}

async fn connect_ws(
    endpoint: &Url,
    selected: &RegistryReply,
    routing: Option<&super::codex_compat::Session>,
) -> std::result::Result<reqwest::Upgraded, HandshakeError> {
    let client = ws_http1_client(endpoint)
        .map_err(|e| Unavailable(e.message, false))?;
    let key_bytes = *Uuid::new_v4().as_bytes();
    let ws_key = STANDARD.encode(key_bytes);
    let expected_accept = websocket_accept(&ws_key);

    let mut req = client
        .get(endpoint.clone())
        .version(Version::HTTP_11)
        .header(header::UPGRADE, "websocket")
        .header(header::CONNECTION, "Upgrade")
        .header("Sec-WebSocket-Key", &ws_key)
        .header("Sec-WebSocket-Version", "13");

    if selected.is_chatgpt() {
        if endpoint.as_str() != format!("{}/responses", super::chatgpt::api_base()) {
            return Err(Rejected(Fault::invalid("Invalid ChatGPT WebSocket endpoint")));
        }
        check_selection(selected).await.map_err(Rejected)?;
        let access = selected.chatgpt.as_ref().ok_or_else(|| Rejected(Fault::invalid("Missing plan access")))?;
        req = req.bearer_auth(&access.access_token);
        if let Some(session) = routing {
            req = req.headers(session.headers());
        }
    } else {
        req = req.header("OpenAI-Beta", OPENAI_BETA_WS);
        if let Some(secret) = &selected.secret {
            req = req.bearer_auth(secret);
        }
    }

    let response = match tokio::time::timeout(HANDSHAKE_TIMEOUT, req.send()).await {
        Err(_) => {
            reset_ws_http1_client(endpoint);
            return Err(Unavailable("WebSocket handshake timed out".to_owned(), false));
        }
        Ok(Err(e)) => {
            reset_ws_http1_client(endpoint);
            return Err(Unavailable(format!("WebSocket handshake failed: {e}"), false));
        }
        Ok(Ok(resp)) => resp,
    };


    if response.status() != StatusCode::SWITCHING_PROTOCOLS {
        let code = response.status().as_u16();
        let permanent_unsupported = matches!(code, 400 | 404 | 405 | 415 | 426 | 501);
        if selected.is_chatgpt() && (400..500).contains(&code) {
            let status = response.status();
            let rid = super::chatgpt::plan::request_id(response.headers());
            let body = super::read_error_body_snippet(response).await
                .and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or(Value::Null);
            // A rejected upgrade sent no model input. The HTTP path can refresh
            // an expired token once; never retry quota, policy or revocation errors.
            let error = super::chatgpt::plan::error_code(&body);
            if (!permanent_unsupported || error.starts_with("subscription_sharing_"))
                && !super::chatgpt::plan::should_refresh(status, error)
            {
                return Err(Rejected(super::chatgpt::plan_error(status, &body, rid.as_deref())));
            }
        }
        return Err(Unavailable(
            format!("WebSocket upgrade rejected with HTTP {code}"),
            permanent_unsupported,
        ));
    }

    let accept = response
        .headers()
        .get("sec-websocket-accept")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");
    if accept != expected_accept {
        return Err(Unavailable(
            "WebSocket server returned invalid Sec-WebSocket-Accept".to_owned(),
            true,
        ));
    }

    if let Some(session) = routing {
        session.remember(response.headers());
    }
    response
        .upgrade()
        .await
        .map_err(|e| Unavailable(format!("WebSocket stream upgrade failed: {e}"), false))
}

fn pool_key_for(selected: &RegistryReply, binding: &str, sid: &str, turn: Option<&str>) -> PoolKey {
    // A new user message has a new run ID. A plan continuation belongs to the
    // same chat revision, model binding and active OAuth registration instead.
    let access = selected.chatgpt.as_ref();
    PoolKey {
        account_id: access.map_or_else(|| selected.model.id.clone(), |a| a.row_id.clone()),
        binding: binding.to_owned(),
        session_id: sid.to_owned(),
        turn_id: if access.is_some() { String::new() } else { turn.unwrap_or(sid).to_owned() },
        plan_generation: access.map(|a| a.generation.clone()),
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn execute<F, Fut, R, RFut>(
    endpoint: &Url,
    selected: &RegistryReply,
    binding: &str,
    prompt: &Prompt<'_>,
    routing: Option<&super::codex_compat::Session>,
    request: &Encoded,
    text: &mut F,
    reasoning: &mut R,
) -> Result<WsAttempt>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<()>>,
    R: FnMut(String) -> RFut,
    RFut: Future<Output = Result<()>>,
{
    let plan = selected.is_chatgpt();
    check_selection(selected).await?;
    // Never resubmit a possibly charged turn. Route only later calls (including
    // a user-approved retry) over SSE for this account, registration and model.
    let plan_key = selected.chatgpt.as_ref().filter(|_| plan).map(|access| {
        format!("plan:{}:{}:{binding}", access.row_id, access.generation)
    });
    if plan_key.as_deref().is_some_and(is_in_cooldown)
        || (plan && prompt.turn_id.is_some_and(|id| is_in_cooldown(&format!("retry:{id}"))))
    {
        return Ok(WsAttempt::FallbackToHttp {
            reason: "ChatGPT WebSocket temporarily unavailable".into(),
            transient_failure: false,
        });
    }
    let interrupted = |error: Fault| {
        if let Some(key) = &plan_key {
            mark_cooldown(key.clone());
        }
        error
    };
    let routed_id = routing.map(|session| session.id());
    let pool_key = routed_id.as_deref().or(prompt.cache_key).filter(|s| !s.is_empty()).map(|sid| {
        pool_key_for(selected, binding, sid, prompt.turn_id)
    });

    let pooled = match pool_key.as_ref().and_then(take_pooled) {
        Some(conn) => conn.stream.take().await.map(|stream| {
            (stream, conn.last_response_id, conn.expected)
        }),
        None => None,
    };
    let reused_connection = pooled.is_some();
    let (mut stream, payload, incremental) = match pooled {
        Some((stream, last_response_id, expected)) => {
            let previous = last_response_id.as_deref().map(|id| (id, &expected));
            let (payload, inc) = request.create(previous)?;
            (stream, payload, inc)
        }
        None => match connect_ws(endpoint, selected, routing).await {
            Ok(stream) => (stream, request.create(None)?.0, false),
            Err(Rejected(err)) => return Err(err),
            Err(Unavailable(reason, unsupported)) => {
                if unsupported {
                    mark_cooldown(endpoint_key(endpoint));
                }
                tracing::debug!(endpoint = %endpoint, reason = %reason, "Responses WebSocket unavailable; falling back to HTTP SSE");
                return Ok(WsAttempt::FallbackToHttp {
                    reason,
                    transient_failure: !unsupported,
                });
            }
        },
    };

    check_selection(selected).await?;
    let mut wire_bytes = payload.len();
    let mut retried_stale_socket = false;
    if let Err(err) = write_request(&mut stream, payload, plan).await {
        if !err.is_transient_transport() {
            return Err(interrupted(err));
        }
        if reused_connection {
            // Stale pooled socket: reconnect once cleanly before falling back to HTTP.
            match connect_ws(endpoint, selected, routing).await {
                Ok(mut fresh) => {
                    let (full_payload, _) = request.create(None)?;
                    wire_bytes = full_payload.len();
                    retried_stale_socket = true;
                    write_request(&mut fresh, full_payload, plan).await?;
                    stream = fresh;
                }
                Err(Rejected(err)) => return Err(err),
                Err(Unavailable(reason2, unsupported)) => {
                    if unsupported {
                        mark_cooldown(endpoint_key(endpoint));
                    }
                    return Ok(WsAttempt::FallbackToHttp {
                        reason: reason2,
                        transient_failure: !unsupported,
                    });
                }
            }
        } else {
            return Ok(WsAttempt::FallbackToHttp {
                reason: err.message,
                transient_failure: true,
            });
        }
    }

    let mut events = responses::ResponseEvents::default();
    let mut actual_tier = None;
    let mut plan_started = false;
    let mut plan_completed = false;
    let mut pending_text = String::new();
    let mut pending_reasoning = String::new();
    let mut received_text = 0usize;
    let mut emitted_any_text = false;
    let mut saw_any_frame = false;
    let mut last_flush = tokio::time::Instant::now();
    let mut last_reasoning_flush = tokio::time::Instant::now();
    let mut last_progress = tokio::time::Instant::now();

    loop {
        let progress_deadline = last_progress + MODEL_IDLE_TIMEOUT;
        let msg = {
            // read_exact is not cancellation-safe. Keep the same frame reader
            // alive while flushing UI deltas, including fragmented UTF-8 frames.
            let next = read_ws_message(&mut stream);
            tokio::pin!(next);
            loop {
                let flush = match (!pending_text.is_empty(), !pending_reasoning.is_empty()) {
                    (true, true) => last_flush.min(last_reasoning_flush),
                    (true, false) => last_flush,
                    (false, true) => last_reasoning_flush,
                    _ => progress_deadline,
                } + DELTA_FLUSH_INTERVAL;
                tokio::select! {
                    biased;
                    msg = &mut next => break msg,
                    _ = tokio::time::sleep_until(progress_deadline) => {
                        if !plan && !emitted_any_text {
                            return Ok(WsAttempt::FallbackToHttp {
                                reason: "WebSocket made no semantic progress before its idle deadline".into(),
                                transient_failure: true,
                            });
                        }
                        if plan {
                            return Err(interrupted(uncertain_response("ChatGPT WebSocket stopped responding")));
                        }
                        return Err(Fault::upstream_transport(
                            "upstream WebSocket made no semantic progress before its idle deadline",
                        ));
                    }
                    _ = tokio::time::sleep_until(flush) => {
                        if !pending_text.is_empty() && last_flush.elapsed() >= DELTA_FLUSH_INTERVAL {
                            emitted_any_text = true;
                            text(std::mem::take(&mut pending_text)).await?;
                            last_flush = tokio::time::Instant::now();
                        }
                        if !pending_reasoning.is_empty() && last_reasoning_flush.elapsed() >= DELTA_FLUSH_INTERVAL {
                            reasoning(std::mem::take(&mut pending_reasoning)).await?;
                            last_reasoning_flush = tokio::time::Instant::now();
                        }
                    }
                }
            }
        };

        let msg = match msg {
            Ok(Some(text_frame)) => {
                saw_any_frame = true;
                text_frame
            }
            // A lost acknowledgement cannot tell us whether the plan was
            // already charged. Only explicit reference rejections can replay.
            Ok(None) | Err(_) if plan => {
                // Keep diagnostics free of payloads, credentials and server close reasons.
                tracing::warn!(
                    failure = ?msg.as_ref().err().map(std::io::Error::kind),
                    reused_connection, saw_any_frame, plan_started, emitted_any_text,
                    "ChatGPT WebSocket interrupted; subsequent requests will use HTTP SSE"
                );
                return Err(interrupted(uncertain_response(
                    "ChatGPT WebSocket ended before response.completed",
                )));
            }
            Err(err) if err.kind() == std::io::ErrorKind::TimedOut => {
                return Err(uncertain_response("WebSocket timed out before response.completed"));
            }
            Ok(None) => {
                // If a reused pooled WS socket was half-closed by upstream/proxy before returning
                // even a single frame, reconnect once with the full payload before falling back.
                if reused_connection && !saw_any_frame && !retried_stale_socket && !emitted_any_text {
                    retried_stale_socket = true;
                    if let Some(mut fresh) = match connect_ws(endpoint, selected, routing).await {
                        Ok(fresh) => Some(fresh),
                        Err(Rejected(err)) => return Err(err),
                        Err(Unavailable(_, _)) => None,
                    } {
                        let (full_payload, _) = request.create(None)?;
                        wire_bytes = full_payload.len();
                        write_request(&mut fresh, full_payload, plan).await?;
                        stream = fresh;
                        last_progress = tokio::time::Instant::now();
                        continue;
                    }
                }
                if !emitted_any_text && !events.done() {
                    return Ok(WsAttempt::FallbackToHttp {
                        reason: "WebSocket closed before response completed".into(),
                        transient_failure: true,
                    });
                }
                break;
            }
            Err(err) if err.kind() != std::io::ErrorKind::Other => {
                if reused_connection && !saw_any_frame && !retried_stale_socket && !emitted_any_text {
                    retried_stale_socket = true;
                    if let Some(mut fresh) = match connect_ws(endpoint, selected, routing).await {
                        Ok(fresh) => Some(fresh),
                        Err(Rejected(err)) => return Err(err),
                        Err(Unavailable(_, _)) => None,
                    } {
                        let (full_payload, _) = request.create(None)?;
                        wire_bytes = full_payload.len();
                        write_request(&mut fresh, full_payload, plan).await?;
                        stream = fresh;
                        last_progress = tokio::time::Instant::now();
                        continue;
                    }
                }
                if !emitted_any_text {
                    return Ok(WsAttempt::FallbackToHttp {
                        reason: format!("WebSocket read error: {err}"),
                        transient_failure: true,
                    });
                }
                return Err(Fault::upstream_transport(format!(
                    "upstream WebSocket disconnected ({err})"
                )));
            }
            Err(_) => {
                if !emitted_any_text {
                    return Ok(WsAttempt::FallbackToHttp {
                        reason: "WebSocket read timed out before first token".into(),
                        transient_failure: true,
                    });
                }
                return Err(Fault::upstream_transport("upstream WebSocket timed out"));
            }
        };

        let value: Value = match serde_json::from_str(&msg) {
            Ok(v) => v,
            Err(_) => {
                if plan {
                    return Err(Fault::upstream("Invalid ChatGPT WebSocket event"));
                }
                if !emitted_any_text {
                    return Ok(WsAttempt::FallbackToHttp {
                        reason: "WebSocket returned non-JSON frame".into(),
                        transient_failure: true,
                    });
                }
                return Err(Fault::upstream("invalid JSON from upstream WebSocket"));
            }
        };

        if plan {
            let kind = value["type"].as_str().unwrap_or_default();
            if let Err(err) = super::chatgpt::plan::inspect_event(&value, None) {
                let code = super::chatgpt::plan::error_code(&value);
                if !emitted_any_text && !plan_started && !retried_stale_socket && incremental
                    && matches!(code, "previous_response_not_found" | "invalid_previous_response_id")
                {
                    // The server explicitly rejected the reference. Re-prime
                    // this same connection once from our full local history.
                    check_selection(selected).await?;
                    let (full, _) = request.create(None)?;
                    retried_stale_socket = true;
                    wire_bytes += full.len();
                    write_request(&mut stream, full, plan).await.map_err(interrupted)?;
                    events = responses::ResponseEvents::default();
                    last_progress = tokio::time::Instant::now();
                    continue;
                }
                if !emitted_any_text && !plan_started
                    && (code == "websocket_connection_limit_reached"
                        || (value["status"] == 401 && super::chatgpt::plan::should_refresh(StatusCode::UNAUTHORIZED, code)))
                {
                    return Ok(WsAttempt::FallbackToHttp {reason:"ChatGPT WebSocket session expired".into(),transient_failure:false});
                }
                return Err(err);
            }
            if kind == "response.completed" {
                plan_completed = true;
                actual_tier = super::chatgpt::plan::service_tier(&value["response"]);
            }
            plan_started |= kind.starts_with("response.");
        }

        let event = match events.push_event(value) {
            Ok(ev) => ev,
            Err(err) => {
                // If an incremental `previous_response_id` was rejected before output started,
                // seamlessly fall back to HTTP SSE with full history.
                if !plan && !emitted_any_text && (incremental || reused_connection) && !err.is_rate_limited() {
                    let transient_failure = err.is_transient_transport();
                    return Ok(WsAttempt::FallbackToHttp {
                        reason: err.message,
                        transient_failure,
                    });
                }
                return Err(err);
            }
        };

        match event {
            responses::StreamEvent::Text(delta) if !delta.is_empty() => {
                last_progress = tokio::time::Instant::now();
                if !pending_reasoning.is_empty() {
                    reasoning(std::mem::take(&mut pending_reasoning)).await?;
                    last_reasoning_flush = tokio::time::Instant::now();
                }
                received_text += delta.len();
                if received_text > 1024 * 1024 {
                    return Err(Fault::upstream("model output is too large"));
                }
                pending_text.push_str(&delta);
                if received_text == delta.len()
                    || pending_text.len() >= DELTA_FLUSH_BYTES
                    || last_flush.elapsed() >= DELTA_FLUSH_INTERVAL
                {
                    emitted_any_text = true;
                    text(std::mem::take(&mut pending_text)).await?;
                    last_flush = tokio::time::Instant::now();
                }
            }
            responses::StreamEvent::Reasoning(delta) if !delta.is_empty() => {
                emitted_any_text = true;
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
                emitted_any_text = true;
                last_progress = tokio::time::Instant::now();
            }
            _ => {
                if !pending_text.is_empty() {
                    emitted_any_text = true;
                    text(std::mem::take(&mut pending_text)).await?;
                    last_flush = tokio::time::Instant::now();
                }
                if !pending_reasoning.is_empty() {
                    reasoning(std::mem::take(&mut pending_reasoning)).await?;
                    last_reasoning_flush = tokio::time::Instant::now();
                }
            }
        }

        if events.done() {
            break;
        }
    }

    if !pending_reasoning.is_empty() {
        reasoning(pending_reasoning).await?;
    }
    if !pending_text.is_empty() {
        text(pending_text).await?;
    }

    if plan && !plan_completed {
        return Err(interrupted(uncertain_response("ChatGPT WebSocket did not complete")));
    }
    let mut reply = match events.result(binding) {
        Ok(reply) => reply,
        Err(err) if !plan && !emitted_any_text => {
            let transient_failure = err.is_transient_transport();
            return Ok(WsAttempt::FallbackToHttp {
                reason: err.message,
                transient_failure,
            });
        }
        Err(err) => return Err(err),
    };
    reply.streamed = true;
    if let Err(err) = validate_reply(&reply) {
        if !plan && super::is_empty_reply_error(&err) {
            return Ok(WsAttempt::FallbackToHttp {
                reason: err.message,
                transient_failure: true,
            });
        }
        return Err(err);
    }

    // Save the live connection & exact next-step prefix hashes for `previous_response_id` reuse.
    if let Some(key) = pool_key
        && (!plan || check_selection(selected).await.is_ok())
    {
        // A missing replay envelope gives us no way to prove that the next
        // locally reconstructed assistant turn matches the server's output.
        let replay = reply
            .provider_items
            .iter()
            .find(|entry| entry["wire"] == "responses" && entry["binding"] == binding)
            .and_then(|entry| entry["items"].as_array())
            .filter(|items| !items.is_empty());
        let expected = match replay {
            Some(items) => request.prefix.with_output(items)?,
            None => Prefix::default(),
        };
        put_pooled(
            key,
            PooledWs {
                stream: IdleSocket::park(stream, plan),
                last_response_id: reply.response_id.clone(),
                expected,
                last_used: Instant::now(),
            },
        );
    }

    tracing::debug!(
        incremental,
        response_id = ?reply.response_id,
        "Subwake completed Responses turn over WebSocket"
    );
    let transport = if retried_stale_socket { "ws_reconnect" }
        else if incremental { "ws_delta" } else { "ws_full" };
    Ok(WsAttempt::Completed(reply, transport, wire_bytes, actual_tier))
}

/* ============================================================================
 * Minimal RFC 6455 Client Framing + FIPS 180-4 SHA-1 (zero extra dependencies)
 * ========================================================================== */

// Bound each response.create (including a full-history replay) with one
// deadline covering the header, payload and flush. The reader's idle timer
// starts only after this returns. A failed send always retires this socket.
async fn write_request<W: AsyncWrite + Unpin>(
    writer: &mut W,
    payload: Vec<u8>,
    plan: bool,
) -> Result<()> {
    let transport = if plan { "ChatGPT WebSocket" } else { "WebSocket" };
    let send = async {
        write_masked_frame(writer, 1, payload).await.map_err(|err| {
            if err.kind() == std::io::ErrorKind::TimedOut {
                uncertain_response(format!("{transport} write timed out"))
            } else if plan {
                uncertain_response("ChatGPT WebSocket send interrupted")
            } else {
                // A compatible provider cannot parse an incomplete frame.
                Fault::upstream_transport(format!("WebSocket write failed: {err}"))
            }
        })?;
        // The complete frame may already be at the peer even if flush fails.
        writer.flush().await.map_err(|_| {
            uncertain_response(format!("{transport} flush failed"))
        })
    };
    tokio::time::timeout(MODEL_FIRST_RESPONSE_TIMEOUT, send)
        .await
        .map_err(|_| uncertain_response(format!("{transport} write timed out")))?
}

async fn write_control<W: AsyncWrite + Unpin>(
    writer: &mut W,
    opcode: u8,
    payload: Vec<u8>,
) -> std::io::Result<()> {
    tokio::time::timeout(CONTROL_TIMEOUT, async {
        write_masked_frame(writer, opcode, payload).await?;
        writer.flush().await
    }).await?
}

async fn write_masked_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    opcode: u8,
    mut payload: Vec<u8>,
) -> std::io::Result<()> {
    let mut header = Vec::with_capacity(14);
    header.push(0x80 | (opcode & 0x0F));
    let len = payload.len();
    if len < 126 {
        header.push(0x80 | (len as u8));
    } else if len <= u16::MAX as usize {
        header.push(0x80 | 126);
        header.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        header.push(0x80 | 127);
        header.extend_from_slice(&(len as u64).to_be_bytes());
    }
    let mask = Uuid::new_v4().as_bytes()[..4].to_vec();
    header.extend_from_slice(&mask);
    writer.write_all(&header).await?;
    for (idx, byte) in payload.iter_mut().enumerate() {
        *byte ^= mask[idx & 3];
    }
    writer.write_all(&payload).await
}

async fn read_ws_message<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
) -> std::io::Result<Option<String>> {
    let mut assembled = Vec::new();
    let mut in_text = false;
    loop {
        let mut hdr = [0u8; 2];
        match stream.read_exact(&mut hdr).await {
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
            Err(err) => return Err(err),
        }
        let fin = (hdr[0] & 0x80) != 0;
        let opcode = hdr[0] & 0x0F;
        let masked = (hdr[1] & 0x80) != 0;
        let mut len = (hdr[1] & 0x7F) as usize;
        if len == 126 {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext).await?;
            len = u16::from_be_bytes(ext) as usize;
        } else if len == 127 {
            let mut ext = [0u8; 8];
            stream.read_exact(&mut ext).await?;
            let wide = u64::from_be_bytes(ext);
            if wide > MAX_FRAME_BYTES as u64 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "WebSocket frame exceeds limit",
                ));
            }
            len = wide as usize;
        }
        if len > MAX_FRAME_BYTES || assembled.len().saturating_add(len) > MAX_FRAME_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "WebSocket message exceeds limit",
            ));
        }
        let mask = if masked {
            let mut key = [0u8; 4];
            stream.read_exact(&mut key).await?;
            Some(key)
        } else {
            None
        };
        let mut payload = vec![0u8; len];
        if len > 0 {
            stream.read_exact(&mut payload).await?;
            if let Some(key) = mask {
                for (idx, byte) in payload.iter_mut().enumerate() {
                    *byte ^= key[idx & 3];
                }
            }
        }
        match opcode {
            0x9 => {
                // Control frame: Ping -> reply Pong immediately.
                write_control(stream, 0xA, payload).await?;
            }
            0xA => {
                // Control frame: Pong -> ignore.
            }
            0x8 => {
                // Close frame -> acknowledge and terminate stream cleanly.
                write_control(stream, 0x8, Vec::new()).await?;
                return Ok(None);
            }
            0x1 => {
                in_text = true;
                assembled.clear();
                assembled.extend_from_slice(&payload);
                if fin {
                    return String::from_utf8(assembled)
                        .map(Some)
                        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e));
                }
            }
            0x0 if in_text => {
                assembled.extend_from_slice(&payload);
                if fin {
                    return String::from_utf8(assembled)
                        .map(Some)
                        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e));
                }
            }
            0x2 => {
                // Ignore binary frames if any.
                in_text = false;
                assembled.clear();
            }
            _ => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!("unexpected WebSocket opcode {opcode}"),
                ));
            }
        }
    }
}

pub(crate) fn websocket_accept(key: &str) -> String {
    let mut input = Vec::with_capacity(key.len() + WS_GUID.len());
    input.extend_from_slice(key.as_bytes());
    input.extend_from_slice(WS_GUID.as_bytes());
    STANDARD.encode(sha1(&input))
}

fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x67452301;
    let mut h1: u32 = 0xEFCDAB89;
    let mut h2: u32 = 0x98BADCFE;
    let mut h3: u32 = 0x10325476;
    let mut h4: u32 = 0xC3D2E1F0;

    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn blocked_request_write_or_flush_stops_without_replay() -> anyhow::Result<()> {
        // With a small buffer write_all stalls. With a large buffer the
        // complete request fits locally and only flush blocks on the peer.
        for (plan, capacity, replay) in [(true, 16, false), (true, 8192, true), (false, 16, true)] {
            let (client, mut peer) = tokio::io::duplex(64);
            let mut writer = tokio::io::BufWriter::with_capacity(capacity, client);
            if replay {
                write_request(&mut writer, b"first".to_vec(), plan).await?;
                assert_eq!(read_ws_message(&mut peer).await?.as_deref(), Some("first"));
            }
            let error = tokio::time::timeout(
                Duration::from_secs(2),
                write_request(&mut writer, vec![b'x'; 4096], plan),
            ).await?.unwrap_err();
            assert!(!error.is_transient_transport() && !error.is_rate_limited());
            assert!(error.message.contains("write timed out"), "{error}");
            assert!(error.message.contains("Check the reply before retrying"));
            drop(writer);
            let mut prefix = Vec::new();
            peer.read_to_end(&mut prefix).await?;
            assert_eq!(prefix.len(), 64);
            assert_eq!(prefix[0], 0x81);
        }
        Ok(())
    }

    #[tokio::test]
    async fn stale_compatible_socket_can_reconnect_only_before_a_complete_write() {
        for plan in [false, true] {
            let (mut client, peer) = tokio::io::duplex(64);
            drop(peer);
            let error = write_request(&mut client, b"request".to_vec(), plan).await.unwrap_err();
            assert_eq!(error.is_transient_transport(), !plan);
        }
    }

    #[tokio::test]
    async fn idle_plan_answers_ping_and_returns_socket_on_frame_boundary() -> std::io::Result<()> {
        let (client, mut server) = tokio::io::duplex(256);
        let idle = IdleSocket::park(client, true);
        server.write_all(&[0x89, 2, 42]).await?;
        let checkout = tokio::spawn(idle.take());
        server.write_u8(24).await?;
        let mut pong = [0u8; 8];
        tokio::time::timeout(Duration::from_secs(2), server.read_exact(&mut pong)).await??;
        assert_eq!(&pong[..2], &[0x8a, 0x82]);
        assert_eq!([pong[6] ^ pong[2], pong[7] ^ pong[3]], [42, 24]);
        let mut client = checkout.await.unwrap().unwrap();
        server.write_all(b"\x81\x02OK").await?;
        assert_eq!(read_ws_message(&mut client).await?.as_deref(), Some("OK"));
        Ok(())
    }

    #[tokio::test]
    async fn idle_plan_only_sends_control_frames_and_retires_closed_sockets() -> std::io::Result<()> {
        let (client, mut server) = tokio::io::duplex(256);
        let (request, demand) = oneshot::channel();
        let task = tokio::spawn(maintain_plan_socket(client, demand, Duration::from_millis(15)));
        let mut ping = [0u8; 6];
        tokio::time::timeout(Duration::from_secs(2), server.read_exact(&mut ping)).await??;
        assert_eq!(&ping[..2], &[0x89, 0x80]);
        server.write_all(b"\x8a\x00\x88\x00").await?;
        tokio::time::timeout(Duration::from_secs(2), task).await?.unwrap();
        assert!(IdleSocket::Plan(request).take().await.is_none());
        let (client, mut server) = tokio::io::duplex(256);
        drop(IdleSocket::park(client, true));
        assert_eq!(tokio::time::timeout(Duration::from_secs(2), server.read_u8()).await?.unwrap_err().kind(), std::io::ErrorKind::UnexpectedEof);
        Ok(())
    }

    #[test]
    fn rfc6455_websocket_accept_vector_matches() {
        assert_eq!(
            websocket_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[tokio::test]
    async fn ws_framing_roundtrips_fragmented_messages_and_handles_ping() -> anyhow::Result<()> {
        let (mut client, mut server) = tokio::io::duplex(64 * 1024);

        let srv = tokio::spawn(async move {
            // Read masked client frame
            let msg = read_ws_message(&mut server).await?.expect("client frame");
            assert_eq!(msg, "hello-codex-ws");
            // Send Ping frame (unmasked from server)
            server.write_all(&[0x89, 0x04, b'p', b'i', b'n', b'g']).await?;
            // Send fragmented text response: "part1-" + "part2"
            server.write_all(&[0x01, 0x06]).await?;
            server.write_all(b"part1-").await?;
            server.write_all(&[0x80, 0x05]).await?;
            server.write_all(b"part2").await?;
            server.flush().await?;
            // Read client Pong reply
            let mut hdr = [0u8; 2];
            server.read_exact(&mut hdr).await?;
            assert_eq!(hdr[0], 0x8A); // FIN + Pong
            Ok::<_, std::io::Error>(())
        });

        write_request(&mut client, b"hello-codex-ws".to_vec(), false).await?;
        let reply = read_ws_message(&mut client).await?.expect("server reply");
        assert_eq!(reply, "part1-part2");
        srv.await.unwrap()?;
        Ok(())
    }

    #[tokio::test]
    async fn websocket_reuses_connection_with_previous_response_id_and_reasoning() -> anyhow::Result<()> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let seen_payloads = std::sync::Arc::new(Mutex::new(Vec::<Value>::new()));
        let seen_clone = seen_payloads.clone();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await?;
            let mut req_buf = vec![0u8; 8192];
            let n = sock.read(&mut req_buf).await?;
            let req_text = String::from_utf8_lossy(&req_buf[..n]);
            let key = req_text
                .lines()
                .find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    k.eq_ignore_ascii_case("sec-websocket-key")
                        .then(|| v.trim().to_owned())
                })
                .expect("sec-websocket-key header");
            let accept = websocket_accept(&key);
            let resp = format!(
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
            );
            sock.write_all(resp.as_bytes()).await?;
            sock.flush().await?;

            // Turn 1: full response.create -> emit reasoning summary + tool call
            let frame1 = read_ws_message(&mut sock).await?.expect("turn 1 frame");
            let parsed1: Value = serde_json::from_str(&frame1)?;
            seen_clone.lock().unwrap().push(parsed1);

            for ev in [
                json!({"type":"response.created","response":{"id":"resp_step_1"}}),
                json!({"type":"response.reasoning_summary_text.delta","delta":"Checking file..."}),
                json!({"type":"response.output_text.delta","delta":"Step 1"}),
                json!({
                    "type":"response.completed",
                    "response":{
                        "id":"resp_step_1",
                        "output":[
                            {"type":"message","role":"assistant","content":[{"type":"output_text","text":"Step 1"}]},
                            {"type":"function_call","call_id":"c1","name":"read_file","arguments":"{\"path\":\"a.rs\"}"}
                        ],
                        "usage":{"input_tokens":100,"output_tokens":20}
                    }
                }),
            ] {
                let bytes = ev.to_string();
                send_server_text(&mut sock, bytes.as_bytes()).await?;
            }

            // Turn 2 over the SAME socket: incremental previous_response_id
            let frame2 = read_ws_message(&mut sock).await?.expect("turn 2 frame");
            let parsed2: Value = serde_json::from_str(&frame2)?;
            seen_clone.lock().unwrap().push(parsed2);

            for ev in [
                json!({"type":"response.created","response":{"id":"resp_step_2"}}),
                json!({"type":"response.output_text.delta","delta":"Done!"}),
                json!({
                    "type":"response.completed",
                    "response":{
                        "id":"resp_step_2",
                        "output":[
                            {"type":"message","role":"assistant","content":[{"type":"output_text","text":"Done!"}]}
                        ],
                        "usage":{"input_tokens":120,"output_tokens":5}
                    }
                }),
            ] {
                let bytes = ev.to_string();
                send_server_text(&mut sock, bytes.as_bytes()).await?;
            }
            Ok::<_, anyhow::Error>(())
        });

        let endpoint = Url::parse(&format!("http://{addr}/v1/responses"))?;
        let selected = RegistryReply {
            model: super::super::registry::Model {
                id: "ws-test".into(),
                key_epoch: "ws-test".into(),
                encrypted_key: false,
                service_id: None,
                spec: serde_json::from_value(json!({
                    "name":"WS Test",
                    "model":"gpt-5.4",
                    "url": format!("http://{addr}/v1"),
                    "wire":"responses",
                    "stream":true,
                }))?,
            },
            secret: Some("sk-test".into()),
            chatgpt: None,
        };
        let binding = "test-binding";
        let prompt = Prompt {
            effort: Some("high"),
            service_tier: None,
            cache_key: Some("chat-ws-1"),
            turn_id: Some("run-ws-1"),
            instructions: "You are helpful.",
            history: &[],
            files: &HashMap::new(),
            tools: &[],
        };

        let req1 = json!({
            "model": "gpt-5.4",
            "stream": true,
            "instructions": "You are helpful.",
            "tools": [],
            "input": [{"role":"user","content":"read a.rs"}]
        });
        let mut texts1 = Vec::new();
        let mut reasons1 = Vec::new();
        let res1 = execute(
            &endpoint,
            &selected,
            binding,
            &prompt,
            None,
            &Encoded::new(req1.clone(), true)?,
            &mut |d| {
                texts1.push(d);
                std::future::ready(Ok(()))
            },
            &mut |r| {
                reasons1.push(r);
                std::future::ready(Ok(()))
            },
        )
        .await?;
        let reply1 = match res1 {
            WsAttempt::Completed(r, ..) => r,
            WsAttempt::FallbackToHttp { reason: msg, .. } => {
                panic!("unexpected fallback on step 1: {msg}")
            }
        };
        assert_eq!(reply1.response_id.as_deref(), Some("resp_step_1"));
        assert_eq!(texts1.concat(), "Step 1");
        assert_eq!(reasons1.concat(), "Checking file...");

        // Step 2: full history contains req1.input + reply1.provider_items + tool output
        let mut input2 = vec![json!({"role":"user","content":"read a.rs"})];
        input2.extend(
            reply1.provider_items[0]["items"]
                .as_array()
                .unwrap()
                .iter()
                .cloned(),
        );
        input2.push(json!({"type":"function_call_output","call_id":"c1","output":"{\"ok\":true}"}));
        let req2 = json!({
            "model": "gpt-5.4",
            "stream": true,
            "instructions": "You are helpful.",
            "tools": [],
            "input": input2,
        });
        let mut texts2 = Vec::new();
        let res2 = execute(
            &endpoint,
            &selected,
            binding,
            &prompt,
            None,
            &Encoded::new(req2.clone(), true)?,
            &mut |d| {
                texts2.push(d);
                std::future::ready(Ok(()))
            },
            &mut |_| std::future::ready(Ok(())),
        )
        .await?;
        let reply2 = match res2 {
            WsAttempt::Completed(r, ..) => r,
            WsAttempt::FallbackToHttp { reason: msg, .. } => {
                panic!("unexpected fallback on step 2: {msg}")
            }
        };
        assert_eq!(reply2.text, "Done!");
        assert_eq!(texts2.concat(), "Done!");
        server.await??;

        let payloads = seen_payloads.lock().unwrap();
        assert_eq!(payloads.len(), 2);
        assert_eq!(payloads[0]["type"], "response.create");
        assert!(payloads[0].get("previous_response_id").is_none());
        assert_eq!(payloads[1]["type"], "response.create");
        assert_eq!(payloads[1]["previous_response_id"], "resp_step_1");
        // Crucial: step 2 sent ONLY the incremental tool output, not the full history!
        assert_eq!(payloads[1]["input"].as_array().unwrap().len(), 1);
        assert_eq!(payloads[1]["input"][0]["type"], "function_call_output");
        Ok(())
    }

    async fn send_server_text<W: AsyncWrite + Unpin>(w: &mut W, data: &[u8]) -> std::io::Result<()> {
        let mut hdr = Vec::with_capacity(10);
        hdr.push(0x81);
        if data.len() < 126 {
            hdr.push(data.len() as u8);
        } else if data.len() <= u16::MAX as usize {
            hdr.push(126);
            hdr.extend_from_slice(&(data.len() as u16).to_be_bytes());
        } else {
            hdr.push(127);
            hdr.extend_from_slice(&(data.len() as u64).to_be_bytes());
        }
        w.write_all(&hdr).await?;
        w.write_all(data).await?;
        w.flush().await
    }
}
