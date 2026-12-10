pub mod capabilities;
mod chat;
pub(crate) mod connection_probe;
pub mod chatgpt;
pub(crate) mod chatgpt_affinity;
mod model_config;
pub mod preferences;
pub mod registry;
mod requests;
pub(crate) use requests::chat_image_content;
mod responses;
mod responses_ws;
pub mod secret;
pub mod services;
pub mod stream;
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
const MODEL_MAX_ATTEMPTS: u32 = 5;
const EMPTY_REPLY_MESSAGE: &str = "model returned no text or tool calls";
const EMPTY_REPLY_MAX_RETRIES: u32 = 2;

pub(super) fn is_empty_reply_error(error: &Fault) -> bool {
    error.code == "provider_error" && error.message == EMPTY_REPLY_MESSAGE
}

fn retry_backoff(attempt: u32, retry_after_ms: Option<i64>) -> Duration {
    let base_ms: u64 = if let Some(ms) = retry_after_ms.filter(|&m| m > 0) {
        (ms as u64).min(15_000)
    } else {
        (450u64.saturating_mul(1u64 << attempt.saturating_sub(1).min(5))).min(15_000)
    };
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

pub fn client() -> anyhow::Result<reqwest::Client> {
    Ok(build_model_client(reqwest::Client::builder())?)
}

fn build_model_client(builder: reqwest::ClientBuilder) -> reqwest::Result<reqwest::Client> {
    builder.connect_timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .build()
}

fn model_endpoint_client<'a>(default: &'a reqwest::Client, endpoint: &reqwest::Url) -> Result<&'a reqwest::Client> {
    use crate::extensions::http_endpoint;
    if !http_endpoint::loopback_http(endpoint) {
        return Ok(default);
    }
    static DIRECT: std::sync::OnceLock<reqwest::Result<reqwest::Client>> = std::sync::OnceLock::new();
    DIRECT.get_or_init(|| build_model_client(http_endpoint::direct_builder()))
        .as_ref()
        .map_err(Fault::internal)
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
    let client = model_endpoint_client(client, &selected.model.spec.endpoint()?)?;
    execute_stream_request(client, store, selected, &prompt, request, text, reasoning).await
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
    let client = model_endpoint_client(client, &selected.model.spec.endpoint()?)?;
    execute_stream_request(client, store, selected, &prompt, request, text, reasoning).await
}

async fn execute_stream_request<F, Fut, R, RFut>(
    client: &reqwest::Client,
    store: Option<&Store>,
    selected: &RegistryReply,
    prompt: &Prompt<'_>,
    mut request: Value,
    text: F,
    reasoning: R,
) -> Result<Reply>
where
    F: FnMut(String) -> Fut + Send,
    Fut: Future<Output = Result<()>> + Send,
    R: FnMut(String) -> RFut + Send,
    RFut: Future<Output = Result<()>> + Send,
{
    let text_callback = Arc::new(tokio::sync::Mutex::new(text));
    let reasoning_callback = Arc::new(tokio::sync::Mutex::new(reasoning));
    let endpoint = selected.model.spec.endpoint()?;
    let wire = selected.model.spec.wire;
    let is_chatgpt = selected.is_chatgpt();
    let binding = model_binding(selected)?;
    let is_deepseek_chat = wire == Wire::ChatCompletions
        && selected.model.spec.model.to_ascii_lowercase().starts_with("deepseek-");
    let mut deepseek_thinking_tools = is_deepseek_chat
        && request["reasoning_effort"] != "none"
        && request["thinking"]["type"] != "disabled"
        && request["tools"].as_array().is_some_and(|tools| !tools.is_empty());
    if deepseek_thinking_tools {
        chat::prepare_deepseek_reasoning(&mut request);
    }
    if let Some(key) = prompt.cache_key.filter(|k| !k.is_empty()) {
        observe_request_prefix(&format!("{binding}:{key}"), key, &request);
    }
    if serde_json::to_vec(&request)?.len() > 28 * 1024 * 1024 {
        return Err(Fault::invalid("model input exceeds Subwake transport limit"));
    }
    {
        let mut active_chatgpt = selected.chatgpt.clone();
        let mut need_ui_reset = false;
        let mut upgraded_from_free = false;
        let mut empty_reply_retries: u32 = 0;
        if responses_ws::should_use(selected, &endpoint) {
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
                    Ok(responses_ws::WsAttempt::FallbackToHttp(reason)) => {
                        if reason == EMPTY_REPLY_MESSAGE {
                            empty_reply_retries += 1;
                            tracing::warn!(
                                endpoint = %endpoint,
                                empty_reply_retries,
                                "Responses WebSocket returned empty reply; retrying over HTTP SSE"
                            );
                        } else {
                            tracing::debug!(endpoint = %endpoint, reason = %reason, "Falling back from Responses WebSocket to HTTP SSE");
                        }
                    }
                    Err(error) if error.is_transient_transport() => {
                        tracing::warn!(reason = %error, "Responses WebSocket interrupted; retrying over HTTP SSE");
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
                    Err(error) => {
                        let error = match error.provider_response() {
                            Some((status, _)) => error.with_provider_response(
                                status, ws_access.map(|access| access.row_id.as_str()),
                            ),
                            None => error,
                        };
                        return Err(error);
                    }
                }
            }
        }
        let mut refreshed_on_401 = false;
        let mut failed_over_on_429 = false;
        let mut attempt: u32 = 0;
        loop {
            attempt += 1;
            if need_ui_reset {
                emit_stream_retry_reset(store, prompt);
                need_ui_reset = false;
            }
            let mut call = client.post(endpoint.clone()).json(&request);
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

            let failure = match tokio::time::timeout(MODEL_FIRST_RESPONSE_TIMEOUT, call.send()).await {
                Err(_) => Fault::upstream_transport(
                    "model request timed out waiting for the first response",
                ),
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
                        Err(error) if error.is_transient_transport() => error,
                        Err(error) if is_empty_reply_error(&error) => {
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
                                    store.chatgpt_access_token(client, None).await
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
                        Err(error) => {
                            let error = match error.provider_response() {
                                Some((status, _)) => error.with_provider_response(
                                    status, turn_access.map(|access| access.row_id.as_str()),
                                ),
                                None => error,
                            };
                            return Err(error);
                        }
                    }
                }
                Ok(Ok(response)) => {
                    let status = response.status();
                    if is_chatgpt
                        && status == StatusCode::UNAUTHORIZED
                        && !refreshed_on_401
                        && attempt < MODEL_MAX_ATTEMPTS
                        && let Some(store) = store
                    {
                        refreshed_on_401 = true;
                        active_chatgpt = Some(
                            store
                                .chatgpt_access_token(client, active_chatgpt.as_ref())
                                .await?,
                        );
                        continue;
                    }
                    if status == StatusCode::TOO_MANY_REQUESTS {
                        let retry_after_ms = parse_retry_after_ms(response.headers());
                        if is_chatgpt
                            && let (Some(store), Some(access)) = (store, active_chatgpt.as_ref())
                        {
                            store
                                .record_chatgpt_header_quota(&access.row_id, response.headers())
                                .await;
                            if !failed_over_on_429
                                && let Ok(Some(switched)) =
                                    store.try_failover_chatgpt_account(&access.row_id).await
                            {
                                failed_over_on_429 = true;
                                tracing::warn!(
                                    from = %access.row_id,
                                    to = %switched.id,
                                    "ChatGPT account hit HTTP 429; automatically switched to backup account"
                                );
                                if let Ok(next_access) =
                                    store.chatgpt_access_token(client, None).await
                                {
                                    active_chatgpt = Some(next_access);
                                    attempt = attempt.saturating_sub(1);
                                    continue;
                                }
                            }
                        }
                        let body_retry = response
                            .text()
                            .await
                            .ok()
                            .and_then(|body| parse_retry_after_from_body(&body));
                        let effective_retry = retry_after_ms.or(body_retry);
                        let error = Fault::rate_limited(
                            "model service returned HTTP 429 (rate limited)",
                            effective_retry,
                        ).with_provider_response(status, active_chatgpt.as_ref().map(|access| access.row_id.as_str()));
                        // If upstream asked for a long cooldown (> 15s), surface rate limit immediately
                        // so scheduled responsibilities can suspend cleanly until limitedUntil.
                        if effective_retry.is_some_and(|ms| ms > 15_000) {
                            return Err(error);
                        }
                        error
                    } else {
                        if is_deepseek_chat && status == StatusCode::BAD_REQUEST {
                            let rejection = chat::deepseek_bad_request(response).await;
                            if deepseek_thinking_tools && rejection == chat::DeepSeekBadRequest::Reasoning {
                                deepseek_thinking_tools = false;
                                chat::disable_deepseek_thinking(&mut request);
                                tracing::warn!("DeepSeek rejected the reasoning history; retrying this request without thinking");
                                attempt = attempt.saturating_sub(1);
                                continue;
                            }
                            return Err(Fault::upstream(rejection.message())
                                .with_provider_response(status, None));
                        }
                        let body_detail = if is_chatgpt && status == StatusCode::BAD_REQUEST {
                            response.text().await.ok().and_then(|body| {
                                serde_json::from_str::<Value>(&body)
                                    .ok()
                                    .and_then(|v| {
                                        v["error"]["message"]
                                            .as_str()
                                            .or_else(|| v["detail"].as_str())
                                            .map(str::to_owned)
                                    })
                                    .or_else(|| (!body.trim().is_empty()).then_some(body))
                            })
                        } else {
                            None
                        };
                        let error = Fault::upstream(body_detail.unwrap_or_else(|| {
                            format!("model service returned HTTP {}", status.as_u16())
                        })).with_provider_response(status, active_chatgpt.as_ref().map(|access| access.row_id.as_str()));
                        if is_chatgpt
                            && !upgraded_from_free
                            && is_chatgpt_model_unsupported_error(&error)
                            && let (Some(store), Some(access)) = (store, active_chatgpt.as_ref())
                            && let Ok(Some(switched)) = store
                                .try_failover_to_paid_chatgpt_account(&access.row_id)
                                .await
                            && let Ok(next_access) =
                                store.chatgpt_access_token(client, None).await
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
                        if !status.is_server_error() {
                            return Err(error);
                        }
                        error
                    }
                }
                Ok(Err(error)) => Fault::upstream(if error.is_timeout() {
                    "model request timed out waiting for HTTP response headers"
                } else {
                    "model request failed before receiving HTTP response headers"
                }),
            };
            if attempt == MODEL_MAX_ATTEMPTS {
                return Err(failure);
            }
            let wait = retry_backoff(attempt, failure.retry_after_ms());
            tracing::warn!(attempt, wait_ms = wait.as_millis() as u64, reason = %failure, "retrying model request");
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
    let has_compaction = reply.provider_items.iter().any(|p| {
        p["items"].as_array().is_some_and(|arr| {
            arr.iter()
                .any(|it| matches!(it["type"].as_str(), Some("compaction" | "context_compaction")))
        })
    });
    if reply.text.is_empty() && reply.calls.is_empty() && !has_compaction {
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
