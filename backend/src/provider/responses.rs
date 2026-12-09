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
}

impl ResponseEvents {
    pub fn push_event(&mut self, value: Value) -> Result<StreamEvent> {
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
            Some("response.metadata") => {
                if let Some(token) = value["x_codex_turn_state"]
                    .as_str()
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
            Some("error" | "response.failed" | "response.incomplete") => {
                let detail = value["error"]["message"]
                    .as_str()
                    .or_else(|| value["response"]["error"]["message"].as_str())
                    .unwrap_or("Responses request did not complete");
                let code = value["error"]["code"].as_str()
                    .or_else(|| value["response"]["error"]["code"].as_str())
                    .or_else(|| value["error"]["type"].as_str());
                if matches!(code, Some("usage_limit_reached" | "rate_limit_exceeded")) {
                    return Err(Fault::rate_limited(detail, None)
                        .with_provider_response(reqwest::StatusCode::TOO_MANY_REQUESTS, None));
                }
                return Err(Fault::upstream(detail));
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
    if response.get("error").is_some_and(|error| !error.is_null())
        || matches!(
            response["status"].as_str(),
            Some("failed" | "incomplete" | "cancelled")
        )
    {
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

fn parse(response: &Value, items: &[Value], binding: &str) -> Result<Reply> {
    let mut reply = Reply {
        usage: response["usage"].clone(),
        response_id: response["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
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
