use super::Reply;
use crate::error::{Fault, Result};
use crate::types::Call;
use super::responses::StreamEvent;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Default)]
struct Parts {
    id: String,
    name: String,
    arguments: String,
}

#[derive(Default)]
pub struct ChatEvents {
    text: String,
    reason: Option<String>,
    tools: BTreeMap<u64, Parts>,
    usage: Value,
    finished: bool,
}

impl ChatEvents {
    pub fn push(&mut self, value: Value) -> Result<StreamEvent> {
        if !value["error"].is_null() {
            return Err(super::responses::classify_stream_error(
                Some(&value["error"]),
                "Chat Completions returned an error",
            ));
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
        if let Some(fragment) = delta["reasoning_content"].as_str() {
            self.reason.get_or_insert_with(String::new).push_str(fragment);
        }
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
            provider_items: reasoning(self.reason.as_deref(), model),
            usage: self.usage,
            streamed: false,
            response_id: None,
            end_turn: None,
            last_phase: None,
        })
    }
}

pub fn json_result(response: &Value, model: &str) -> Result<Reply> {
    if !response["error"].is_null() {
        return Err(super::responses::classify_stream_error(
            Some(&response["error"]),
            "Chat Completions returned an error",
        ));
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
        provider_items: reasoning(message["reasoning_content"].as_str(), model),
        usage: response["usage"].clone(),
        streamed: false,
        response_id: None,
        end_turn: None,
        last_phase: None,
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

fn reasoning(value: Option<&str>, binding: &str) -> Vec<Value> {
    // Preserve an explicitly returned empty string. Never invent one for an
    // omitted/null field or for history whose provider data was removed.
    match value {
        Some(s) => vec![json!({"wire":"chat_completions","binding":binding,"reasoning_content":s})],
        None => vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reasoning_preserves_explicit_strings_in_json_and_streams() -> Result<()> {
        for (message, expected) in [
            (json!({}), None),
            (json!({"reasoning_content":null}), None),
            (json!({"reasoning_content":""}), Some("")),
            (json!({"reasoning_content":" 中文\n "}), Some(" 中文\n ")),
        ] {
            let body = json!({"choices":[{"message":message,"finish_reason":"stop"}]});
            let direct = json_result(&body, "fixture")?;
            let mut events = ChatEvents::default();
            events.push(json!({"choices":[{"delta":message}]}))?;
            events.push(json!({"choices":[{"delta":{},"finish_reason":"stop"}]}))?;
            let streamed = events.result(true, "fixture")?;
            assert_eq!(streamed.provider_items, direct.provider_items);
            assert_eq!(super::super::chat_reasoning(&direct.provider_items, "fixture"), expected);
            assert_eq!(direct.provider_items.len(), usize::from(expected.is_some()));
        }
        Ok(())
    }
}
