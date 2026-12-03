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
use std::time::Duration;

const MODEL_TIME_LIMIT: Duration = Duration::from_secs(420);
const MODEL_MAX_ATTEMPTS: u32 = 3;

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

pub fn client() -> anyhow::Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(12))
        .read_timeout(Duration::from_secs(90))
        .timeout(MODEL_TIME_LIMIT)
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}

pub async fn generate<F, Fut>(
    client: &reqwest::Client,
    selected: &RegistryReply,
    prompt: Prompt<'_>,
    text: F,
) -> Result<Reply>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    generate_with_store(client, None, selected, prompt, text).await
}

pub async fn generate_with_store<F, Fut>(
    client: &reqwest::Client,
    store: Option<&Store>,
    selected: &RegistryReply,
    prompt: Prompt<'_>,
    mut text: F,
) -> Result<Reply>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    let endpoint = selected.model.spec.endpoint()?;
    let wire = selected.model.spec.wire;
    let is_chatgpt = selected.is_chatgpt();
    let binding = digest(
        format!(
            "{}\0{}\0{}\0{}\0{}",
            selected.model.id,
            selected.model.key_epoch,
            endpoint,
            wire.path(),
            selected.model.spec.model
        )
        .as_bytes(),
    );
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
    if serde_json::to_vec(&request)?.len() > 28 * 1024 * 1024 {
        return Err(Fault::invalid("model input exceeds Subwake transport limit"));
    }
    tokio::time::timeout(MODEL_TIME_LIMIT, async {
        let mut active_chatgpt = selected.chatgpt.clone();
        let mut refreshed_on_401 = false;
        let mut failed_over_on_429 = false;
        let mut attempt = 0;
        loop {
            attempt += 1;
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

            let failure = match call.send().await {
                Ok(response) if response.status().is_success() => {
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
                    let mut delivered_text = false;
                    let result = read_reply(response, wire, is_chatgpt, &binding, &mut |delta| {
                        delivered_text = true;
                        text(delta)
                    })
                    .await;
                    match result {
                        Err(error) if error.is_transient_transport() && !delivered_text => error,
                        result => return result,
                    }
                }
                Ok(response) => {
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
                        );
                        // If upstream asked for a long cooldown (> 15s), surface rate limit immediately
                        // so scheduled responsibilities can suspend cleanly until limitedUntil.
                        if effective_retry.is_some_and(|ms| ms > 15_000) {
                            return Err(error);
                        }
                        error
                    } else {
                        let error = Fault::upstream(format!(
                            "model service returned HTTP {}",
                            status.as_u16()
                        ));
                        if !status.is_server_error() {
                            return Err(error);
                        }
                        error
                    }
                }
                Err(error) => Fault::upstream(if error.is_timeout() {
                    "model request timed out waiting for HTTP response headers"
                } else {
                    "model request failed before receiving HTTP response headers"
                }),
            };
            if attempt == MODEL_MAX_ATTEMPTS {
                return Err(failure);
            }
            tracing::warn!(attempt, reason = %failure, "retrying model request");
            tokio::time::sleep(Duration::from_millis(450 * (1 << (attempt - 1)))).await;
        }
    })
    .await
    .map_err(|_| Fault::upstream("model request exceeded its total time limit"))?
}

const DELTA_FLUSH_BYTES: usize = 64;
const DELTA_FLUSH_INTERVAL: Duration = Duration::from_millis(75);

async fn read_reply<F, Fut>(
    response: reqwest::Response,
    wire: Wire,
    is_chatgpt: bool,
    binding: &str,
    text: &mut F,
) -> Result<Reply>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<()>>,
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
        let mut received = 0usize;
        let mut last_flush = tokio::time::Instant::now();
        loop {
            let frame = if pending.is_empty() {
                frames.next().await
            } else {
                let deadline = last_flush + DELTA_FLUSH_INTERVAL;
                tokio::select! {
                    biased;
                    frame = frames.next() => frame,
                    _ = tokio::time::sleep_until(deadline) => {
                        text(std::mem::take(&mut pending)).await?;
                        last_flush = tokio::time::Instant::now();
                        continue;
                    }
                }
            };
            let Some(frame) = frame else {
                break;
            };
            let next = match frame? {
                stream::Frame::Done => {
                    done = true;
                    break;
                }
                stream::Frame::Data(value) => match wire {
                    Wire::Responses => responses.push(value)?,
                    Wire::ChatCompletions => chat.push(value)?,
                },
            };
            if let Some(delta) = next.filter(|delta| !delta.is_empty()) {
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
            } else if !pending.is_empty() {
                // Flush trailing text immediately when transitioning to non-text SSE frames
                // (e.g., output_text.done or tool-call argument deltas).
                text(std::mem::take(&mut pending)).await?;
                last_flush = tokio::time::Instant::now();
            }
            if wire == Wire::Responses && responses.done() {
                break;
            }
        }
        if !pending.is_empty() {
            text(pending).await?;
        }
        match wire {
            Wire::Responses => responses.result(binding)?,
            Wire::ChatCompletions => chat.result(done, binding)?,
        }
    } else {
        let body = stream::json_response(response).await?;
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
    if reply.text.is_empty() && reply.calls.is_empty() {
        return Err(Fault::upstream("model returned no text or tool calls"));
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
            || call.name.len() > 64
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
