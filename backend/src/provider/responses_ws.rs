//! Persistent Responses API WebSocket transport with `previous_response_id`
//! incremental continuation and automatic HTTP SSE fallback.
//!
//! Uses `reqwest::Response::upgrade()` over an HTTP/1.1 client so TLS and
//! system/environment HTTP(S) proxies (`HTTP_PROXY`/`HTTPS_PROXY`) work out of
//! the box with zero additional crate dependencies.

use super::{
    DELTA_FLUSH_BYTES, DELTA_FLUSH_INTERVAL, MODEL_IDLE_TIMEOUT, Prompt, RegistryReply, Reply, chatgpt,
    chatgpt_affinity, responses, validate_reply,
};
use crate::error::{Fault, Result};
use crate::types::digest;
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{StatusCode, Url, Version, header};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use uuid::Uuid;

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OPENAI_BETA_WS: &str = "responses_websockets=2026-02-06";
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const POOL_IDLE_TTL: Duration = Duration::from_secs(90);
const POOL_MAX_CONNS: usize = 16;
const UNSUPPORTED_COOLDOWN: Duration = Duration::from_secs(5 * 60);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct PoolKey {
    account_id: String,
    binding: String,
    session_id: String,
    turn_id: String,
}

struct PooledWs {
    stream: reqwest::Upgraded,
    last_response_id: Option<String>,
    instructions_hash: String,
    tools_hash: String,
    expected_prefix_hashes: Vec<String>,
    last_used: Instant,
}

static WS_CLIENT: OnceLock<Mutex<Option<(String, reqwest::Client)>>> = OnceLock::new();
static WS_POOL: OnceLock<Mutex<HashMap<PoolKey, PooledWs>>> = OnceLock::new();
static WS_COOLDOWN: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();

/// Outcome of attempting a Responses WebSocket turn.
pub(super) enum WsAttempt {
    Completed(Reply),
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
    if selected.model.spec.wire != super::registry::Wire::Responses {
        return false;
    }
    if let Ok(flag) = std::env::var("SUBWAKE_RESPONSES_WS") {
        let norm = flag.trim().to_ascii_lowercase();
        if matches!(norm.as_str(), "0" | "false" | "off" | "no") {
            return false;
        }
        if matches!(norm.as_str(), "1" | "true" | "on" | "yes") {
            return !is_in_cooldown(endpoint);
        }
    }
    if !selected.is_chatgpt() {
        return false;
    }
    !is_in_cooldown(endpoint)
}

fn endpoint_key(endpoint: &Url) -> String {
    format!(
        "{}://{}{}",
        endpoint.scheme(),
        endpoint.authority(),
        endpoint.path()
    )
}

fn is_in_cooldown(endpoint: &Url) -> bool {
    let map = WS_COOLDOWN.get_or_init(Default::default);
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    let key = endpoint_key(endpoint);
    if let Some(until) = guard.get(&key) {
        if *until > Instant::now() {
            return true;
        }
        guard.remove(&key);
    }
    false
}

fn mark_cooldown(endpoint: &Url) {
    let map = WS_COOLDOWN.get_or_init(Default::default);
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    if guard.len() >= 128 {
        guard.clear();
    }
    guard.insert(endpoint_key(endpoint), Instant::now() + UNSUPPORTED_COOLDOWN);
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

fn take_pooled(key: &PoolKey) -> Option<PooledWs> {
    let pool = WS_POOL.get_or_init(Default::default);
    let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    guard.retain(|_, conn| now.saturating_duration_since(conn.last_used) < POOL_IDLE_TTL);
    guard.remove(key)
}

fn put_pooled(key: PoolKey, conn: PooledWs) {
    let pool = WS_POOL.get_or_init(Default::default);
    let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    guard.retain(|_, entry| now.saturating_duration_since(entry.last_used) < POOL_IDLE_TTL);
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

fn hash_str(value: &str) -> String {
    digest(value.as_bytes())
}

fn hash_items(items: &[Value]) -> Vec<String> {
    items
        .iter()
        .map(|entry| digest(entry.to_string().as_bytes()))
        .collect()
}

/// Build the `response.create` WebSocket frame, using `previous_response_id` +
/// incremental delta inputs when the pooled connection's prefix matches exactly.
fn build_create_payload(
    request: &Value,
    pooled: Option<&PooledWs>,
    instructions_hash: &str,
    tools_hash: &str,
    input_hashes: &[String],
) -> (Value, bool) {
    let mut payload = request.clone();
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("type".into(), json!("response.create"));
        obj.remove("stream");
    }

    if let Some(conn) = pooled
        && let Some(prev_id) = conn.last_response_id.as_deref()
        && conn.instructions_hash == instructions_hash
        && conn.tools_hash == tools_hash
        && !conn.expected_prefix_hashes.is_empty()
        && input_hashes.len() > conn.expected_prefix_hashes.len()
        && input_hashes[..conn.expected_prefix_hashes.len()] == conn.expected_prefix_hashes[..]
        && let Some(full_input) = request.get("input").and_then(Value::as_array)
    {
        let delta_input = full_input[conn.expected_prefix_hashes.len()..].to_vec();
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("previous_response_id".into(), json!(prev_id));
            obj.insert("input".into(), Value::Array(delta_input));
        }
        return (payload, true);
    }

    (payload, false)
}

async fn connect_ws(
    endpoint: &Url,
    selected: &RegistryReply,
    access: Option<&chatgpt::ChatgptAccess>,
    prompt: &Prompt<'_>,
) -> std::result::Result<reqwest::Upgraded, (String, bool)> {
    let client = ws_http1_client(endpoint)
        .map_err(|e| (e.message, false))?;
    let key_bytes = *Uuid::new_v4().as_bytes();
    let ws_key = STANDARD.encode(key_bytes);
    let expected_accept = websocket_accept(&ws_key);

    let mut req = client
        .get(endpoint.clone())
        .version(Version::HTTP_11)
        .header(header::UPGRADE, "websocket")
        .header(header::CONNECTION, "Upgrade")
        .header("Sec-WebSocket-Key", &ws_key)
        .header("Sec-WebSocket-Version", "13")
        .header("OpenAI-Beta", OPENAI_BETA_WS);

    if let Some(access) = access {
        req = chatgpt::apply_chatgpt_headers(req, access, false);
        req = chatgpt_affinity::apply_headers(
            req,
            endpoint,
            access,
            prompt.cache_key,
            prompt.turn_id,
        );
    } else if let Some(secret) = &selected.secret {
        req = req.bearer_auth(secret);
    }

    let response = match tokio::time::timeout(HANDSHAKE_TIMEOUT, req.send()).await {
        Err(_) => {
            reset_ws_http1_client(endpoint);
            return Err(("WebSocket handshake timed out".to_owned(), false));
        }
        Ok(Err(e)) => {
            reset_ws_http1_client(endpoint);
            return Err((format!("WebSocket handshake failed: {e}"), false));
        }
        Ok(Ok(resp)) => resp,
    };

    if let Some(access) = access {
        chatgpt_affinity::observe_response(
            endpoint,
            access,
            prompt.cache_key,
            prompt.turn_id,
            response.headers(),
        );
    }

    if response.status() != StatusCode::SWITCHING_PROTOCOLS {
        let code = response.status().as_u16();
        let permanent_unsupported = matches!(code, 400 | 404 | 405 | 415 | 426 | 501);
        return Err((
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
        return Err((
            "WebSocket server returned invalid Sec-WebSocket-Accept".to_owned(),
            true,
        ));
    }

    response
        .upgrade()
        .await
        .map_err(|e| (format!("WebSocket stream upgrade failed: {e}"), false))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn execute<F, Fut, R, RFut>(
    endpoint: &Url,
    selected: &RegistryReply,
    access: Option<&chatgpt::ChatgptAccess>,
    binding: &str,
    prompt: &Prompt<'_>,
    request: &Value,
    text: &mut F,
    reasoning: &mut R,
) -> Result<WsAttempt>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<()>>,
    R: FnMut(String) -> RFut,
    RFut: Future<Output = Result<()>>,
{
    let instructions_hash = hash_str(
        request
            .get("instructions")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    let tools_hash = hash_str(
        &request
            .get("tools")
            .map(Value::to_string)
            .unwrap_or_default(),
    );
    let full_input = request
        .get("input")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let input_hashes = hash_items(full_input);

    let pool_key = prompt
        .cache_key
        .filter(|s| !s.is_empty())
        .map(|sid| PoolKey {
            account_id: access
                .map(|a| a.account_id.clone())
                .unwrap_or_else(|| selected.model.id.clone()),
            binding: binding.to_owned(),
            session_id: sid.to_owned(),
            turn_id: prompt.turn_id.unwrap_or(sid).to_owned(),
        });

    let pooled = pool_key.as_ref().and_then(take_pooled);
    let reused_connection = pooled.is_some();
    let (mut stream, payload, incremental) = match pooled {
        Some(conn) => {
            let (payload, inc) = build_create_payload(
                request,
                Some(&conn),
                &instructions_hash,
                &tools_hash,
                &input_hashes,
            );
            (conn.stream, payload, inc)
        }
        None => match connect_ws(endpoint, selected, access, prompt).await {
            Ok(stream) => {
                let (payload, _) = build_create_payload(
                    request,
                    None,
                    &instructions_hash,
                    &tools_hash,
                    &input_hashes,
                );
                (stream, payload, false)
            }
            Err((reason, unsupported)) => {
                if unsupported {
                    mark_cooldown(endpoint);
                }
                tracing::debug!(endpoint = %endpoint, reason = %reason, "Responses WebSocket unavailable; falling back to HTTP SSE");
                return Ok(WsAttempt::FallbackToHttp {
                    reason,
                    transient_failure: !unsupported,
                });
            }
        },
    };

    let wire_text = payload.to_string();
    if let Err(err) = write_ws_frame(&mut stream, 0x1, wire_text.as_bytes()).await {
        let reason = format!("WebSocket write failed: {err}");
        if reused_connection {
            // Stale pooled socket: reconnect once cleanly before falling back to HTTP.
            match connect_ws(endpoint, selected, access, prompt).await {
                Ok(mut fresh) => {
                    let (full_payload, _) = build_create_payload(
                        request,
                        None,
                        &instructions_hash,
                        &tools_hash,
                        &input_hashes,
                    );
                    if let Err(err2) =
                        write_ws_frame(&mut fresh, 0x1, full_payload.to_string().as_bytes()).await
                    {
                        return Ok(WsAttempt::FallbackToHttp {
                            reason: format!("WebSocket fresh write failed: {err2}"),
                            transient_failure: true,
                        });
                    }
                    stream = fresh;
                }
                Err((reason2, unsupported)) => {
                    if unsupported {
                        mark_cooldown(endpoint);
                    }
                    return Ok(WsAttempt::FallbackToHttp {
                        reason: reason2,
                        transient_failure: !unsupported,
                    });
                }
            }
        } else {
            return Ok(WsAttempt::FallbackToHttp {
                reason,
                transient_failure: true,
            });
        }
    }

    let mut events = responses::ResponseEvents::default();
    let mut pending_text = String::new();
    let mut pending_reasoning = String::new();
    let mut received_text = 0usize;
    let mut emitted_any_text = false;
    let mut saw_any_frame = false;
    let mut retried_stale_socket = false;
    let mut last_flush = tokio::time::Instant::now();
    let mut last_reasoning_flush = tokio::time::Instant::now();
    let mut last_progress = tokio::time::Instant::now();

    loop {
        let progress_deadline = last_progress + MODEL_IDLE_TIMEOUT;
        let msg = if pending_text.is_empty() && pending_reasoning.is_empty() {
            tokio::select! {
                biased;
                msg = read_ws_message(&mut stream) => msg,
                _ = tokio::time::sleep_until(progress_deadline) => {
                    if !emitted_any_text {
                        return Ok(WsAttempt::FallbackToHttp {
                            reason: "WebSocket made no semantic progress before its idle deadline".into(),
                            transient_failure: true,
                        });
                    }
                    return Err(Fault::upstream_transport(
                        "upstream WebSocket made no semantic progress before its idle deadline",
                    ));
                }
            }
        } else {
            let next_deadline = match (!pending_text.is_empty(), !pending_reasoning.is_empty()) {
                (true, true) => {
                    (last_flush + DELTA_FLUSH_INTERVAL).min(last_reasoning_flush + DELTA_FLUSH_INTERVAL)
                }
                (true, false) => last_flush + DELTA_FLUSH_INTERVAL,
                (false, true) => last_reasoning_flush + DELTA_FLUSH_INTERVAL,
                (false, false) => unreachable!(),
            };
            tokio::select! {
                biased;
                msg = read_ws_message(&mut stream) => msg,
                _ = tokio::time::sleep_until(progress_deadline) => {
                    if !emitted_any_text {
                        return Ok(WsAttempt::FallbackToHttp {
                            reason: "WebSocket made no semantic progress before its idle deadline".into(),
                            transient_failure: true,
                        });
                    }
                    return Err(Fault::upstream_transport(
                        "upstream WebSocket made no semantic progress before its idle deadline",
                    ));
                }
                _ = tokio::time::sleep_until(next_deadline) => {
                    if !pending_text.is_empty() && last_flush.elapsed() >= DELTA_FLUSH_INTERVAL {
                        emitted_any_text = true;
                        text(std::mem::take(&mut pending_text)).await?;
                        last_flush = tokio::time::Instant::now();
                    }
                    if !pending_reasoning.is_empty() && last_reasoning_flush.elapsed() >= DELTA_FLUSH_INTERVAL {
                        reasoning(std::mem::take(&mut pending_reasoning)).await?;
                        last_reasoning_flush = tokio::time::Instant::now();
                    }
                    continue;
                }
            }
        };

        let msg = match msg {
            Ok(Some(text_frame)) => {
                saw_any_frame = true;
                text_frame
            }
            Ok(None) => {
                // If a reused pooled WS socket was half-closed by upstream/proxy before returning
                // even a single frame, reconnect once with the full payload before falling back.
                if reused_connection && !saw_any_frame && !retried_stale_socket && !emitted_any_text {
                    retried_stale_socket = true;
                    if let Ok(mut fresh) = connect_ws(endpoint, selected, access, prompt).await {
                        let (full_payload, _) = build_create_payload(
                            request,
                            None,
                            &instructions_hash,
                            &tools_hash,
                            &input_hashes,
                        );
                        if write_ws_frame(&mut fresh, 0x1, full_payload.to_string().as_bytes())
                            .await
                            .is_ok()
                        {
                            stream = fresh;
                            last_progress = tokio::time::Instant::now();
                            continue;
                        }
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
                    if let Ok(mut fresh) = connect_ws(endpoint, selected, access, prompt).await {
                        let (full_payload, _) = build_create_payload(
                            request,
                            None,
                            &instructions_hash,
                            &tools_hash,
                            &input_hashes,
                        );
                        if write_ws_frame(&mut fresh, 0x1, full_payload.to_string().as_bytes())
                            .await
                            .is_ok()
                        {
                            stream = fresh;
                            last_progress = tokio::time::Instant::now();
                            continue;
                        }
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
                if !emitted_any_text {
                    return Ok(WsAttempt::FallbackToHttp {
                        reason: "WebSocket returned non-JSON frame".into(),
                        transient_failure: true,
                    });
                }
                return Err(Fault::upstream("invalid JSON from upstream WebSocket"));
            }
        };

        let event = match events.push_event(value) {
            Ok(ev) => ev,
            Err(err) => {
                // If an incremental `previous_response_id` was rejected before output started,
                // seamlessly fall back to HTTP SSE with full history.
                if !emitted_any_text && (incremental || reused_connection) && !err.is_rate_limited() {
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
            responses::StreamEvent::TurnState(token) => {
                if let Some(access) = access {
                    chatgpt_affinity::observe_turn_state(endpoint, access, prompt.turn_id, &token);
                }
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

    let mut reply = match events.result(binding) {
        Ok(reply) => reply,
        Err(err) if !emitted_any_text => {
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
        if super::is_empty_reply_error(&err) {
            return Ok(WsAttempt::FallbackToHttp {
                reason: err.message,
                transient_failure: true,
            });
        }
        return Err(err);
    }

    // Save the live connection & exact next-step prefix hashes for `previous_response_id` reuse.
    if let Some(key) = pool_key {
        let mut next_prefix = input_hashes;
        if let Some(items) = reply
            .provider_items
            .iter()
            .find(|entry| entry["wire"] == "responses" && entry["binding"] == binding)
            .and_then(|entry| entry["items"].as_array())
        {
            next_prefix.extend(hash_items(items));
        }
        put_pooled(
            key,
            PooledWs {
                stream,
                last_response_id: reply.response_id.clone(),
                instructions_hash,
                tools_hash,
                expected_prefix_hashes: next_prefix,
                last_used: Instant::now(),
            },
        );
    }

    tracing::debug!(
        incremental,
        response_id = ?reply.response_id,
        "Subwake completed Responses turn over WebSocket"
    );
    Ok(WsAttempt::Completed(reply))
}

/* ============================================================================
 * Minimal RFC 6455 Client Framing + FIPS 180-4 SHA-1 (zero extra dependencies)
 * ========================================================================== */

async fn write_ws_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    opcode: u8,
    payload: &[u8],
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
    let mut masked = payload.to_vec();
    for (idx, byte) in masked.iter_mut().enumerate() {
        *byte ^= mask[idx & 3];
    }
    writer.write_all(&masked).await?;
    writer.flush().await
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
                let _ = write_ws_frame(stream, 0xA, &payload).await;
            }
            0xA => {
                // Control frame: Pong -> ignore.
            }
            0x8 => {
                // Close frame -> acknowledge and terminate stream cleanly.
                let _ = write_ws_frame(stream, 0x8, &[]).await;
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

    #[test]
    fn rfc6455_websocket_accept_vector_matches() {
        assert_eq!(
            websocket_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[tokio::test]
    async fn ws_framing_roundtrips_fragmented_messages_and_handles_ping() -> std::io::Result<()> {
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

        write_ws_frame(&mut client, 0x1, b"hello-codex-ws").await?;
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
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\nx-codex-turn-state: ts-ws-1\r\n\r\n"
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
            None,
            binding,
            &prompt,
            &req1,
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
            WsAttempt::Completed(r) => r,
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
            None,
            binding,
            &prompt,
            &req2,
            &mut |d| {
                texts2.push(d);
                std::future::ready(Ok(()))
            },
            &mut |_| std::future::ready(Ok(())),
        )
        .await?;
        let reply2 = match res2 {
            WsAttempt::Completed(r) => r,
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
