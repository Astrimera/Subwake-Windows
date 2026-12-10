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
                let detail = value["error"]["message"]
                    .as_str()
                    .or_else(|| value["response"]["error"]["message"].as_str())
                    .unwrap_or("Responses request did not complete");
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
