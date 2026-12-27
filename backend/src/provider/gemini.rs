//! generateContent and streamGenerateContent share one response shape. The
//! stream yields incremental parts, but usage counters are cumulative.
use super::{Reply, responses::StreamEvent};
use crate::error::{Fault, Result};
use crate::types::Call;
use serde_json::{Value, json};

#[derive(Default)]
pub(super) struct Events {
    text: String,
    calls: Vec<Call>,
    parts: Vec<Value>,
    usage: Value,
    finished: bool,
}

impl Events {
    pub(super) fn push(&mut self, value: Value) -> Result<StreamEvent> {
        if !value["error"].is_null() {
            // Gateway errors can contain the original URL, API key or payload.
            return Err(Fault::upstream("Gemini returned an error"));
        }
        if let Some(reason) = value["promptFeedback"]["blockReason"].as_str()
            && !matches!(reason, "" | "BLOCK_REASON_UNSPECIFIED")
        {
            return Err(Fault::upstream("Gemini blocked the prompt"));
        }
        if let Some(metadata) = value["usageMetadata"].as_object() {
            for key in [
                "promptTokenCount",
                "cachedContentTokenCount",
                "candidatesTokenCount",
                "thoughtsTokenCount",
                "toolUsePromptTokenCount",
                "totalTokenCount",
            ] {
                if let Some(n) = metadata.get(key).and_then(Value::as_u64) {
                    self.usage[key] = json!(n);
                }
            }
        }

        let Some(candidate) = value["candidates"].as_array().and_then(|candidates| {
            candidates
                .iter()
                .find(|c| c["index"].is_null() || c["index"] == 0)
        }) else {
            // A safety or usage-only frame carries no text.
            return Ok(StreamEvent::None);
        };
        match candidate["finishReason"].as_str() {
            Some("STOP") => self.finished = true,
            Some("MAX_TOKENS") => return Err(Fault::upstream("Gemini reached its output limit")),
            Some("MALFORMED_FUNCTION_CALL" | "UNEXPECTED_TOOL_CALL") => {
                return Err(malformed_call());
            }
            Some("MISSING_THOUGHT_SIGNATURE") => {
                return Err(Fault::upstream(
                    "Gemini rejected a missing thought signature",
                ));
            }
            None | Some("" | "FINISH_REASON_UNSPECIFIED") => {}
            _ => return Err(Fault::upstream("Gemini stopped without a usable result")),
        }
        let content = &candidate["content"];
        if !content["role"].is_null() && content["role"] != "model" {
            return Err(Fault::upstream("Gemini returned an invalid role"));
        }
        let start = self.text.len();
        let mut progress = false;
        for part in content["parts"].as_array().into_iter().flatten() {
            let signed = part["thoughtSignature"].is_string();
            // Never preserve unrelated fields from a relay (including file
            // references or credentials) in a replayable model turn.
            let mut replay = json!({});
            if let Some(call) = part.get("functionCall") {
                if part.get("text").is_some() || part["thought"] == true {
                    return Err(malformed_call());
                }
                let parsed = parse_call(call)?;
                for field in ["id", "name", "args"] {
                    if let Some(value) = call.get(field) {
                        replay["functionCall"][field] = value.clone();
                    }
                }
                if self.calls.len() >= 24 || self.calls.iter().any(|prev| prev.id == parsed.id) {
                    return Err(malformed_call());
                }
                self.calls.push(parsed);
                progress = true;
            } else if let Some(text) = part["text"].as_str() {
                if part["thought"] != true {
                    self.text.push_str(text);
                }
                progress |= !text.is_empty();
                if !signed && (part["thought"] == true || text.is_empty()) {
                    continue;
                }
                replay["text"] = json!(text);
                if let Some(thought) = part["thought"].as_bool() {
                    replay["thought"] = json!(thought);
                }
            } else if !signed {
                continue;
            }
            if signed {
                replay["thoughtSignature"] = part["thoughtSignature"].clone();
            }
            // Keep the exact part boundaries. In particular, a stream may put
            // a signature on an empty text part at the end of the response.
            self.parts.push(replay);
        }
        Ok(if self.text.len() > start {
            StreamEvent::Text(self.text[start..].to_owned())
        } else if progress {
            StreamEvent::Progress
        } else {
            StreamEvent::None
        })
    }

    pub(super) fn done(&self) -> bool {
        self.finished
    }

    pub(super) fn result(self, binding: &str) -> Result<Reply> {
        if !self.finished {
            return Err(super::uncertain_response(
                "Gemini response ended before STOP",
            ));
        }
        let mut provider_items = Vec::new();
        if !self.calls.is_empty() || self.parts.iter().any(|p| p["thoughtSignature"].is_string()) {
            let ids: Vec<_> = self.calls.iter().map(|c| c.id.as_str()).collect();
            let mut replay = json!({"wire":"gemini","binding":binding,"call_ids":ids});
            replay["parts"] = Value::Array(self.parts);
            provider_items.push(replay);
        }
        Ok(Reply {
            text: self.text,
            calls: self.calls,
            provider_items,
            usage: usage(&self.usage),
            ..Reply::default()
        })
    }
}

fn malformed_call() -> Fault {
    Fault::upstream("Gemini returned an invalid function call")
}

fn parse_call(call: &Value) -> Result<Call> {
    let name = call["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 128)
        .ok_or_else(malformed_call)?;
    let id = match call.get("id") {
        Some(Value::String(id)) if !id.trim().is_empty() && id.len() <= 256 => id.clone(),
        None => crate::types::id(),
        _ => return Err(malformed_call()),
    };
    if call.get("partialArgs").is_some() || call["willContinue"] == true {
        return Err(malformed_call());
    }
    let arguments = match call.get("args") {
        Some(args) if args.is_object() => args.to_string(),
        None => "{}".to_owned(),
        _ => return Err(malformed_call()),
    };
    Ok(Call {
        id,
        name: name.to_owned(),
        arguments,
    })
}

fn usage(metadata: &Value) -> Value {
    let mut out = Value::Null;
    if let Some(n) = metadata["promptTokenCount"].as_u64() {
        let tools = metadata["toolUsePromptTokenCount"].as_u64().unwrap_or(0);
        out["input_tokens"] = json!(n.saturating_add(tools));
    }
    if let Some(n) = metadata["cachedContentTokenCount"].as_u64() {
        out["input_tokens_details"] = json!({"cached_tokens":n});
    }
    let thoughts = metadata["thoughtsTokenCount"].as_u64();
    if let Some(n) = thoughts {
        out["output_tokens_details"] = json!({"reasoning_tokens":n});
    }
    if let Some(n) = metadata["candidatesTokenCount"].as_u64() {
        out["output_tokens"] = json!(n.saturating_add(thoughts.unwrap_or(0)));
    } else if let (Some(total), Some(input)) = (
        metadata["totalTokenCount"].as_u64(),
        out["input_tokens"].as_u64(),
    ) {
        out["output_tokens"] = json!(total.saturating_sub(input));
    }
    if let Some(n) = metadata["totalTokenCount"].as_u64() {
        out["total_tokens"] = json!(n);
    }
    out
}

pub(super) fn json_result(body: &Value, binding: &str) -> Result<Reply> {
    let mut events = Events::default();
    events.push(body.clone())?;
    events.result(binding)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_tools_keep_native_ids_and_signed_parts() -> Result<()> {
        let parts = json!([
            {"text":"hidden summary","thought":true},
            {"text":"Looking up","internal":"private-secret"},
            {"functionCall":{"name":"weather","args":{"city":"A"},"id":"first"},"thoughtSignature":"opaque"},
            {"functionCall":{"name":"clock"}}
        ]);
        let reply = json_result(
            &json!({"candidates":[{"content":{"role":"model","parts":parts},"finishReason":"STOP"}]}),
            "provider",
        )?;
        assert_eq!(reply.text, "Looking up");
        assert_eq!(reply.calls.len(), 2);
        assert_eq!(reply.calls[0].id, "first");
        assert_eq!(reply.calls[0].arguments, r#"{"city":"A"}"#);
        assert_eq!(reply.calls[1].arguments, "{}");
        let replay = &reply.provider_items[0];
        assert_eq!(replay["wire"], "gemini");
        assert!(!replay.to_string().contains("private-secret"));
        assert_eq!(replay["binding"], "provider");
        assert_eq!(replay["parts"][1], parts[2]);
        assert_eq!(replay["parts"][2], parts[3]);
        assert_eq!(replay["call_ids"][1], reply.calls[1].id);
        assert!(!reply.calls[1].id.is_empty());
        Ok(())
    }

    #[test]
    fn stream_preserves_empty_signed_part_and_final_usage_without_double_counting() -> Result<()> {
        let mut events = Events::default();
        let first = events.push(json!({
            "candidates":[{"index":0,"content":{"parts":[{"text":"A"}]}}],
            "usageMetadata":{"promptTokenCount":12,"cachedContentTokenCount":10,"candidatesTokenCount":1}
        }))?;
        assert!(matches!(first, StreamEvent::Text(s) if s == "A"));
        assert!(!events.done());
        events.push(json!({
            "candidates":[{"content":{"parts":[{"text":"B"},{"text":"","thoughtSignature":"signed"}]},"finishReason":"STOP"}],
            "usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":2,"toolUsePromptTokenCount":3,"thoughtsTokenCount":4,"totalTokenCount":21}
        }))?;
        assert!(events.done());
        let reply = events.result("test")?;
        assert_eq!(reply.text, "AB");
        assert_eq!(
            reply.provider_items[0]["parts"][2]["thoughtSignature"],
            "signed"
        );
        assert_eq!(reply.usage["input_tokens"], 15);
        assert_eq!(reply.usage["input_tokens_details"]["cached_tokens"], 10);
        assert_eq!(reply.usage["output_tokens"], 6);
        assert_eq!(reply.usage["output_tokens_details"]["reasoning_tokens"], 4);
        assert_eq!(reply.usage["total_tokens"], 21);
        Ok(())
    }

    #[test]
    fn incomplete_or_malformed_calls_never_run() {
        let call = json!({"functionCall":{"name":"demo","id":"uid","args":{}}});
        for body in [
            json!({"candidates":[{"content":{"parts":[call]}}]}),
            json!({"candidates":[{"content":{"parts":[call]},"finishReason":"MAX_TOKENS"}]}),
            json!({"candidates":[{"content":{"parts":[call,call]},"finishReason":"STOP"}]}),
            json!({"candidates":[{"content":{"parts":[{"functionCall":{"name":"demo","args":"{}"}}]},"finishReason":"STOP"}]}),
            json!({"candidates":[{"content":{"parts":[{"functionCall":{"name":"demo","willContinue":true}}]},"finishReason":"STOP"}]}),
            json!({"promptFeedback":{"blockReason":"SAFETY"}}),
            json!({"error":{"message":"private-secret"}}),
        ] {
            let error = json_result(&body, "test").err().expect("should fail");
            assert!(!error.message.contains("private-secret"));
        }
    }
}
