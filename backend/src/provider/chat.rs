use super::Reply;
use crate::error::{Fault, Result};
use crate::types::Call;
use super::responses::StreamEvent;
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// DeepSeek requires the field even when a historical assistant reply had no reasoning.
pub(super) fn prepare_deepseek_reasoning(request: &mut Value) {
    if let Some(messages) = request.get_mut("messages").and_then(Value::as_array_mut) {
        for message in messages {
            if message["role"] == "assistant" && !message["reasoning_content"].is_string() {
                message["reasoning_content"] = json!("");
            }
        }
    }
}

pub(super) fn disable_deepseek_thinking(request: &mut Value) {
    request["reasoning_effort"] = json!("none");
    request["thinking"] = json!({"type":"disabled"});
    if let Some(messages) = request.get_mut("messages").and_then(Value::as_array_mut) {
        for message in messages {
            if message["role"] == "assistant"
                && let Some(fields) = message.as_object_mut()
            {
                fields.remove("reasoning_content");
            }
        }
    }
}

#[derive(PartialEq, Eq)]
pub(super) enum DeepSeekBadRequest {
    Reasoning,
    Context,
    Image,
    Unknown,
}

impl DeepSeekBadRequest {
    pub(super) fn message(&self) -> &'static str {
        match self {
            Self::Reasoning => "DeepSeek rejected the assistant reasoning history (HTTP 400).",
            Self::Context => "DeepSeek rejected the request because it exceeds the context limit (HTTP 400).",
            Self::Image => "DeepSeek rejected an image in the request (HTTP 400).",
            Self::Unknown => "DeepSeek rejected the Chat Completions request (HTTP 400).",
        }
    }
}

/// Inspect only a bounded error envelope. Provider error text may echo user data.
pub(super) async fn deepseek_bad_request(mut response: reqwest::Response) -> DeepSeekBadRequest {
    const MAX_ERROR_BYTES: usize = 8192;
    let read = async {
        let mut bytes = Vec::new();
        while bytes.len() < MAX_ERROR_BYTES {
            let Some(chunk) = response.chunk().await.ok().flatten() else {
                break;
            };
            let count = chunk.len().min(MAX_ERROR_BYTES - bytes.len());
            bytes.extend_from_slice(&chunk[..count]);
        }
        bytes
    };
    let Ok(bytes) = tokio::time::timeout(std::time::Duration::from_secs(2), read).await else {
        return DeepSeekBadRequest::Unknown;
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return DeepSeekBadRequest::Unknown;
    };
    let detail = body["error"]["message"].as_str()
        .or_else(|| body["detail"].as_str()).unwrap_or_default().to_ascii_lowercase();
    let code = body["error"]["code"].as_str().unwrap_or_default();
    if detail.contains("reasoning_content")
        && (detail.contains("missing") || detail.contains("pass") || detail.contains("required")
            || detail.contains("empty"))
    {
        DeepSeekBadRequest::Reasoning
    } else if code == "context_length_exceeded"
        || (detail.contains("context") && (detail.contains("exceed") || detail.contains("too long")))
    {
        DeepSeekBadRequest::Context
    } else if detail.contains("image")
        && (detail.contains("invalid") || detail.contains("decode") || detail.contains("too large"))
    {
        DeepSeekBadRequest::Image
    } else {
        DeepSeekBadRequest::Unknown
    }
}

#[derive(Default)]
struct Parts {
    id: String,
    name: String,
    arguments: String,
}

#[derive(Default)]
pub struct ChatEvents {
    text: String,
    reason: String,
    tools: BTreeMap<u64, Parts>,
    usage: Value,
    finished: bool,
}

impl ChatEvents {
    pub fn push(&mut self, value: Value) -> Result<StreamEvent> {
        if !value["error"].is_null() {
            return Err(Fault::upstream("Chat Completions returned an error"));
        }
        if !value["usage"].is_null() {
            self.usage = value["usage"].clone();
        }
        let Some(choice) = value["choices"]
            .as_array()
            .and_then(|choices| choices.first())
        else {
            return Ok(StreamEvent::None);
        };
        self.finished |= finish(choice)?;
        let delta = &choice["delta"];
        let text = delta["content"]
            .as_str()
            .or(delta["refusal"].as_str())
            .unwrap_or_default();
        self.text.push_str(text);
        self.reason
            .push_str(delta["reasoning_content"].as_str().unwrap_or_default());
        if let Some(calls) = delta["tool_calls"].as_array() {
            for (index, call) in calls.iter().enumerate() {
                let slot = self
                    .tools
                    .entry(call["index"].as_u64().unwrap_or(index as u64))
                    .or_default();
                slot.id.push_str(call["id"].as_str().unwrap_or_default());
                slot.name
                    .push_str(call["function"]["name"].as_str().unwrap_or_default());
                slot.arguments
                    .push_str(call["function"]["arguments"].as_str().unwrap_or_default());
            }
        }
        if !text.is_empty() {
            Ok(StreamEvent::Text(text.to_owned()))
        } else if !delta["reasoning_content"].as_str().unwrap_or_default().is_empty()
            || delta["tool_calls"]
                .as_array()
                .is_some_and(|calls| calls.iter().any(|call| {
                    !call["function"]["arguments"]
                        .as_str()
                        .unwrap_or_default()
                        .is_empty()
                }))
        {
            Ok(StreamEvent::Progress)
        } else {
            Ok(StreamEvent::None)
        }
    }

    pub fn result(self, done: bool, model: &str) -> Result<Reply> {
        if !done && !self.finished {
            return Err(Fault::upstream_transport(
                "Chat Completions stream ended before its final event",
            ));
        }
        Ok(Reply {
            text: self.text,
            calls: self
                .tools
                .into_values()
                .map(|tool| Call {
                    id: tool.id,
                    name: tool.name,
                    arguments: tool.arguments,
                })
                .collect(),
            provider_items: reasoning(&self.reason, model),
            usage: self.usage,
            streamed: false,
            response_id: None,
        })
    }
}

pub fn json_result(response: &Value, model: &str) -> Result<Reply> {
    if !response["error"].is_null() {
        return Err(Fault::upstream("Chat Completions returned an error"));
    }
    let choice = &response["choices"][0];
    finish(choice)?;
    let message = choice
        .get("message")
        .ok_or_else(|| Fault::upstream("Chat Completions omitted the message"))?;
    let calls = message["tool_calls"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|call| Call {
            id: call["id"].as_str().unwrap_or_default().to_owned(),
            name: call["function"]["name"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            arguments: call["function"]["arguments"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        })
        .collect();
    Ok(Reply {
        text: message["content"]
            .as_str()
            .or(message["refusal"].as_str())
            .unwrap_or_default()
            .to_owned(),
        calls,
        provider_items: reasoning(
            message["reasoning_content"].as_str().unwrap_or_default(),
            model,
        ),
        usage: response["usage"].clone(),
        streamed: false,
        response_id: None,
    })
}

fn finish(choice: &Value) -> Result<bool> {
    match choice["finish_reason"].as_str() {
        Some("stop" | "tool_calls") => Ok(true),
        Some("length") => Err(Fault::upstream("Chat Completions reached its output limit")),
        Some(_) => Err(Fault::upstream(
            "Chat Completions stopped without a usable result",
        )),
        None => Ok(false),
    }
}

fn reasoning(value: &str, binding: &str) -> Vec<Value> {
    if value.is_empty() {
        vec![]
    } else {
        vec![json!({"wire":"chat_completions","binding":binding,"reasoning_content":value})]
    }
}
