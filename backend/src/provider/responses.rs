use super::Reply;
use crate::error::{Fault, Result};
use crate::types::Call;
use serde_json::{Value, json};

pub enum StreamEvent {
    None,
    Text(String),
    Reasoning(String),
    Progress,
    TurnState(String),
}

#[derive(Default)]
pub struct ResponseEvents {
    text: String,
    items: Vec<Value>,
    completed: Option<Value>,
    response_id: Option<String>,
    interrupted_continue: bool,
    started_output: bool,
}

impl ResponseEvents {
    pub fn push_event(&mut self, value: Value) -> Result<StreamEvent> {
        if value["type"].as_str().is_some_and(|kind| {
            kind.starts_with("response.output_")
                || kind.starts_with("response.reasoning")
                || kind.starts_with("response.function_call")
                || kind.starts_with("response.custom_tool_call")
        }) {
            self.started_output = true;
        }
        match value["type"].as_str() {
            Some("response.created") => {
                if let Some(id) = value["response"]["id"].as_str().filter(|s| !s.is_empty()) {
                    self.response_id = Some(id.to_owned());
                }
            }
            Some("response.output_text.delta") => {
                let text = value["delta"].as_str().unwrap_or_default();
                self.text.push_str(text);
                return Ok(StreamEvent::Text(text.to_owned()));
            }
            Some("response.reasoning_summary_text.delta") => {
                let text = value["delta"].as_str().unwrap_or_default();
                if !text.is_empty() {
                    return Ok(StreamEvent::Reasoning(text.to_owned()));
                }
            }
            Some("response.reasoning_summary_part.done") => {
                return Ok(StreamEvent::Progress);
            }
            Some("response.function_call_arguments.delta" | "response.custom_tool_call_input.delta") => {
                if value["delta"].as_str().is_some_and(|delta| !delta.is_empty()) {
                    return Ok(StreamEvent::Progress);
                }
            }
            Some("codex.response.metadata" | "response.metadata") => {
                if let Some(token) = value["headers"]["x-codex-turn-state"]
                    .as_str()
                    .or_else(|| value["x_codex_turn_state"].as_str())
                    .or_else(|| value["turn_state"].as_str())
                    .filter(|s| !s.is_empty())
                {
                    return Ok(StreamEvent::TurnState(token.to_owned()));
                }
            }
            Some("response.output_item.done") => self.items.push(value["item"].clone()),
            Some("response.completed") => {
                if let Some(id) = value["response"]["id"].as_str().filter(|s| !s.is_empty()) {
                    self.response_id = Some(id.to_owned());
                }
                self.completed = Some(value["response"].clone());
            }
            Some("response.incomplete") => {
                let reason = value["response"]["incomplete_details"]["reason"]
                    .as_str()
                    .or_else(|| value["incomplete_details"]["reason"].as_str())
                    .unwrap_or_default();
                if reason.eq_ignore_ascii_case("interrupted") {
                    // Mirror `codex-rs/codex-api/src/sse/responses.rs:508-512`:
                    // an interrupted stream yields `Completed { end_turn: Some(false) }`
                    // so the turn loop resumes cleanly instead of failing the run.
                    if let Some(id) = value["response"]["id"].as_str().filter(|s| !s.is_empty()) {
                        self.response_id = Some(id.to_owned());
                    }
                    self.interrupted_continue = true;
                    self.completed = Some(value["response"].clone());
                } else {
                    let detail = value["error"]["message"]
                        .as_str()
                        .or_else(|| value["response"]["error"]["message"].as_str())
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| {
                            if reason.is_empty() {
                                "Responses request did not complete".to_owned()
                            } else {
                                format!("Responses request incomplete ({reason})")
                            }
                        });
                    return Err(Fault::upstream(detail));
                }
            }
            Some("error" | "response.failed") => {
                let err_obj = value
                    .get("error")
                    .filter(|v| !v.is_null())
                    .or_else(|| value.pointer("/response/error").filter(|v| !v.is_null()))
                    .or_else(|| value.get("message").map(|_| &value));
                let mut fault = classify_stream_error(
                    err_obj,
                    "Responses request did not complete",
                );
                if self.started_output {
                    fault.effort_fallback = None;
                    fault.effort_rejected = false;
                }
                return Err(fault);
            }
            _ => {}
        }
        Ok(StreamEvent::None)
    }

    pub fn done(&self) -> bool {
        self.completed.is_some()
    }

    pub fn result(self, model_id: &str) -> Result<Reply> {
        let complete = self.completed.ok_or_else(|| {
            Fault::upstream_transport("Responses stream ended before response.completed")
        })?;
        let items = complete["output"]
            .as_array()
            .filter(|items| !items.is_empty())
            .unwrap_or(&self.items);
        let mut reply = parse(&complete, items, model_id)?;
        if self.interrupted_continue {
            reply.end_turn = Some(false);
        }
        if reply.text.is_empty() {
            reply.text = self.text;
        }
        if reply.response_id.is_none() {
            reply.response_id = self.response_id;
        }
        Ok(reply)
    }
}

pub fn json_result(response: &Value, model: &str) -> Result<Reply> {
    if let Some(err_obj) = response.get("error").filter(|error| !error.is_null()) {
        return Err(classify_stream_error(
            Some(err_obj),
            "Responses request did not complete",
        ));
    }
    if matches!(
        response["status"].as_str(),
        Some("failed" | "incomplete" | "cancelled")
    ) {
        let reason = response["incomplete_details"]["reason"]
            .as_str()
            .unwrap_or_default();
        if reason.eq_ignore_ascii_case("interrupted") {
            let mut reply = parse(
                response,
                response["output"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or(&[]),
                model,
            )?;
            reply.end_turn = Some(false);
            return Ok(reply);
        }
        return Err(Fault::upstream("Responses request did not complete"));
    }
    parse(
        response,
        response["output"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(&[]),
        model,
    )
}

/// Classify an upstream in-band JSON error object (from Responses SSE/WS `response.failed` /
/// `error` or Chat Completions `error`) into terminal (`Fault::upstream`), rate-limited
/// (`Fault::rate_limited`), or transient retryable (`Fault::upstream_transport`), mirroring
/// `codex-rs/codex-api/src/sse/responses_error.rs`.
pub(super) fn classify_stream_error(err_obj: Option<&Value>, fallback_message: &str) -> Fault {
    let Some(err) = err_obj else {
        return Fault::upstream_transport(fallback_message);
    };
    let message = err
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| err.as_str().map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or(fallback_message)
        .to_owned();
    let code = err
        .get("code")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase());
    let kind = err
        .get("type")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase());
    let msg_lower = message.to_ascii_lowercase();

    // Terminal client / policy / quota / context errors must NOT be blindly retried.
    let is_terminal_code = matches!(
        code.as_deref(),
        Some(
            "context_length_exceeded"
                | "insufficient_quota"
                | "credit_balance_exhausted"
                | "organization_spend_limit_exceeded"
                | "project_spend_limit_exceeded"
                | "usage_not_included"
                | "usage_limit_reached"
                | "cyber_policy"
                | "bio_policy"
                | "misalignment_policy_violation"
                | "content_policy_violation"
                | "invalid_prompt"
                | "invalid_request_error"
                | "invalid_enum_value"
                | "invalid_value"
                | "invalid_api_key"
                | "authentication_error"
                | "permission_error"
                | "model_not_found"
                | "unsupported_country_region_territory"
                | "account_deactivated"
                | "billing_hard_limit_reached"
                | "invalid_image"
                | "invalid_image_format"
        )
    ) || matches!(
        kind.as_deref(),
        Some(
            "invalid_request_error"
                | "authentication_error"
                | "permission_error"
                | "not_found_error"
                | "insufficient_quota"
        )
    );
    let is_terminal_msg = msg_lower.contains("not supported when using codex with a chatgpt account")
        || msg_lower.contains("context_length_exceeded")
        || msg_lower.contains("context window")
        || msg_lower.contains("maximum context length")
        || msg_lower.contains("flagged for possible cybersecurity risk")
        || msg_lower.contains("flagged for possible biological risk")
        || msg_lower.contains("no tool call found for function call output")
        || msg_lower.contains("invalid 'input[");

    let fallback = super::effort_fallback(err, &message);
    let rejected = super::rejected_effort_parameter(err) || fallback.is_some();
    if is_terminal_code || is_terminal_msg || rejected {
        let mut fault = Fault::upstream(message);
        if rejected && parse_inband_retry_after_ms(err, &fault.message).is_none() {
            fault.effort_fallback = fallback;
            fault.effort_rejected = true;
        }
        return fault;
    }

    // Rate-limit errors carry optional server retry advice and can trigger ChatGPT failover.
    if matches!(
        code.as_deref(),
        Some("rate_limit_exceeded" | "slow_down" | "too_many_requests")
    ) || matches!(kind.as_deref(), Some("rate_limit_error" | "tokens"))
    {
        let retry_after_ms = parse_inband_retry_after_ms(err, &message);
        return Fault::rate_limited(message, retry_after_ms);
    }

    // Explicit transient server / capacity / websocket / previous_response errors, as well as
    // unclassified `response.failed` errors (matching `codex-rs` default `ApiError::Retryable`).
    let retry_after_ms = parse_inband_retry_after_ms(err, &message);
    if let Some(ms) = retry_after_ms {
        return Fault::upstream_transport_with_retry_after(message, Some(ms));
    }
    Fault::upstream_transport(message)
}

fn parse_inband_retry_after_ms(err: &Value, message: &str) -> Option<i64> {
    let now_secs = crate::types::now() / 1000;
    if let Some(ts) = err.get("resets_at").and_then(Value::as_i64)
        && ts > now_secs
    {
        return Some((ts - now_secs).min(86_400) * 1000);
    }
    for key in ["retry_after_seconds", "retry_after"] {
        if let Some(secs) = err.get(key).and_then(Value::as_i64)
            && secs > 0
        {
            return Some(secs.min(86_400) * 1000);
        }
    }
    if let Some(headers) = err.get("headers").and_then(Value::as_object) {
        for (k, v) in headers {
            if k.eq_ignore_ascii_case("retry-after")
                && let Some(raw) = v.as_str().map(str::trim)
                && let Ok(secs) = raw.parse::<i64>()
                && secs > 0
            {
                return Some(secs.min(86_400) * 1000);
            }
        }
    }
    parse_try_again_in_message_ms(message)
}

/// Extract `"try again in 1.5s"` / `"try again in 500ms"` / `"try again in 12 seconds"`
/// from upstream rate-limit messages (mirrors `codex-rs` `try_parse_retry_delay`).
fn parse_try_again_in_message_ms(message: &str) -> Option<i64> {
    let lower = message.to_ascii_lowercase();
    let idx = lower.find("try again in")?;
    let rest = lower[idx + "try again in".len()..].trim_start();
    let num_end = rest
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(rest.len());
    if num_end == 0 {
        return None;
    }
    let val: f64 = rest[..num_end].parse().ok()?;
    if !val.is_finite() || val <= 0.0 {
        return None;
    }
    let unit = rest[num_end..].trim_start();
    if unit.starts_with("ms") {
        Some((val.ceil() as i64).clamp(250, 86_400_000))
    } else if unit.starts_with("second") || unit.starts_with('s') {
        Some(((val * 1000.0).ceil() as i64).clamp(250, 86_400_000))
    } else if unit.starts_with("min") {
        Some(((val * 60_000.0).ceil() as i64).clamp(250, 86_400_000))
    } else {
        None
    }
}

fn parse(response: &Value, items: &[Value], binding: &str) -> Result<Reply> {
    let mut reply = Reply {
        usage: response["usage"].clone(),
        response_id: response["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        end_turn: response["end_turn"].as_bool(),
        ..Reply::default()
    };
    let mut provider_output = Vec::new();
    for item in items {
        match item["type"].as_str() {
            Some("function_call") => {
                let name = required(item, "name")?;
                let name = match item["namespace"].as_str() {
                    Some(namespace) if namespace.starts_with("mcp__") => format!("{namespace}.{name}"),
                    _ => name,
                };
                reply.calls.push(Call {
                    id: required(item, "call_id")?,
                    name,
                    arguments: required(item, "arguments")?,
                });
                provider_output.push(item.clone());
            }
            Some("custom_tool_call") => {
                // Freeform/grammar tool call (e.g. Codex freeform `apply_patch`).
                let name = required(item, "name")?;
                let raw_input = item["input"].as_str().unwrap_or_default();
                let args = if name == "apply_patch" {
                    json!({"patch": raw_input}).to_string()
                } else {
                    json!({"input": raw_input}).to_string()
                };
                reply.calls.push(Call {
                    id: required(item, "call_id")?,
                    name,
                    arguments: args,
                });
                provider_output.push(item.clone());
            }
            Some("tool_search_call") => {
                // Codex client-side deferred tool search call.
                let args = if let Some(s) = item["arguments"].as_str() {
                    s.to_owned()
                } else if item.get("arguments").is_some_and(|v| !v.is_null()) {
                    item["arguments"].to_string()
                } else {
                    json!({
                        "query": item["query"].as_str().unwrap_or_default(),
                        "limit": item["limit"],
                    })
                    .to_string()
                };
                reply.calls.push(Call {
                    id: required(item, "call_id")?,
                    name: "tool_search".into(),
                    arguments: args,
                });
                provider_output.push(item.clone());
            }
            Some("compaction") if item["encrypted_content"].is_string() => {
                // Remote Compaction V2 opaque encrypted state item.
                provider_output.push(item.clone());
            }
            Some("message") if item["role"] == "assistant" => {
                if let Some(phase) = item["phase"].as_str().filter(|s| !s.is_empty()) {
                    reply.last_phase = Some(phase.to_owned());
                }
                if let Some(content) = item["content"].as_array() {
                    for part in content {
                        if let Some(text) = part["text"].as_str().or(part["refusal"].as_str()) {
                            reply.text.push_str(text);
                        }
                    }
                }
                provider_output.push(item.clone());
            }
            Some("reasoning") if item["encrypted_content"].is_string() => {
                provider_output.push(item.clone());
            }
            Some("web_search_call") => {
                provider_output.push(item.clone());
            }
            _ => {}
        }
    }
    if !provider_output.is_empty() {
        reply
            .provider_items
            .push(json!({"wire":"responses","binding":binding,"items":provider_output}));
    }
    Ok(reply)
}

fn required(value: &Value, field: &str) -> Result<String> {
    value[field]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| Fault::upstream(format!("Responses tool call omitted {field}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_end_turn_phase_interrupted_and_codex_metadata() {
        let mut ev = ResponseEvents::default();
        let meta = ev
            .push_event(json!({
                "type": "codex.response.metadata",
                "headers": { "x-codex-turn-state": "ts_abc123" }
            }))
            .unwrap();
        assert!(matches!(meta, StreamEvent::TurnState(ref s) if s == "ts_abc123"));

        ev.push_event(json!({
            "type": "response.completed",
            "response": {
                "id": "resp_1",
                "end_turn": false,
                "output": [{
                    "type": "message",
                    "role": "assistant",
                    "phase": "commentary",
                    "content": [{ "type": "output_text", "text": "Checking files next." }]
                }],
                "usage": {}
            }
        }))
        .unwrap();
        let reply = ev.result("binding-1").unwrap();
        assert_eq!(reply.end_turn, Some(false));
        assert_eq!(reply.last_phase.as_deref(), Some("commentary"));
        assert!(reply.requests_continuation());

        // Interrupted incomplete stream maps to Completed { end_turn: Some(false) }
        let mut interrupted = ResponseEvents::default();
        interrupted
            .push_event(json!({
                "type": "response.incomplete",
                "response": {
                    "id": "resp_2",
                    "status": "incomplete",
                    "incomplete_details": { "reason": "interrupted" },
                    "output": [],
                    "usage": {}
                }
            }))
            .unwrap();
        assert!(interrupted.done());
        let rep2 = interrupted.result("binding-1").unwrap();
        assert_eq!(rep2.end_turn, Some(false));
        assert!(rep2.requests_continuation());
    }
}
