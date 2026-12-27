//! Decode Anthropic Messages. A complete, closed tool block and a final
//! tool_use stop reason are both required before returning calls to the engine.
use super::{Reply, responses::StreamEvent};
use crate::error::{Fault, Result};
use crate::types::Call;
use serde_json::{Value, json};

enum Block {
    Text,
    Tool { call: Call, fragments: String },
    Thinking,
}

#[derive(Default)]
pub(super) struct Events {
    started: bool,
    index: u64,
    block: Option<Block>,
    stop: Option<String>,
    done: bool,
    reply: Reply,
    usage: Usage,
}

fn malformed() -> Fault {
    Fault::upstream("Anthropic Messages returned an invalid content block or event sequence")
}

fn provider_error(value: &Value) -> Fault {
    // Provider errors can echo request bodies and credentials.
    match value["error"]["type"].as_str() {
        Some("rate_limit_error") => Fault::rate_limited("Anthropic Messages rate limited", None),
        Some("authentication_error") => Fault::upstream("Anthropic Messages authentication failed"),
        Some("overloaded_error") => Fault::upstream("Anthropic Messages is overloaded"),
        _ => Fault::upstream("Anthropic Messages returned an error"),
    }
}

impl Events {
    pub(super) fn push(&mut self, value: Value) -> Result<StreamEvent> {
        if self.done {
            return Err(malformed());
        }
        if !value["error"].is_null() {
            return Err(provider_error(&value));
        }
        let kind = value["type"].as_str().ok_or_else(malformed)?;
        match kind {
            "error" => return Err(provider_error(&value)),
            "message_start" => {
                let start = &value["message"];
                if self.started
                    || !start.is_object()
                    || start["content"].as_array().is_some_and(|a| !a.is_empty())
                {
                    return Err(malformed());
                }
                self.started = true;
                self.usage.update(&start["usage"]);
            }
            "content_block_start" | "content_block_delta" | "content_block_stop" => {
                if !self.started
                    || self.stop.is_some()
                    || value["index"].as_u64() != Some(self.index)
                {
                    return Err(malformed());
                }
                match kind {
                    "content_block_start" => return self.begin(&value["content_block"]),
                    "content_block_delta" => return self.delta(&value["delta"]),
                    _ => self.close()?,
                }
            }
            "message_delta" => {
                if !self.started || self.block.is_some() {
                    return Err(malformed());
                }
                self.usage.update(&value["usage"]);
                if let Some(reason) = value["delta"]["stop_reason"].as_str() {
                    if self.stop.is_some() {
                        return Err(malformed());
                    }
                    self.stop = Some(reason.to_owned());
                }
            }
            "message_stop" => {
                if !self.started || self.block.is_some() || self.stop.is_none() {
                    return Err(malformed());
                }
                self.done = true;
            }
            // Pings and future informational events are not semantic output.
            _ => return Ok(StreamEvent::None),
        }
        Ok(StreamEvent::Progress)
    }

    fn begin(&mut self, block: &Value) -> Result<StreamEvent> {
        if self.block.is_some() {
            return Err(malformed());
        }
        self.block = Some(match block["type"].as_str() {
            Some("text") => Block::Text,
            Some("thinking" | "redacted_thinking") => Block::Thinking,
            Some("tool_use") => {
                let input = &block["input"];
                if !input.is_object() {
                    return Err(malformed());
                }
                Block::Tool {
                    call: Call {
                        id: block["id"].as_str().ok_or_else(malformed)?.to_owned(),
                        name: block["name"].as_str().ok_or_else(malformed)?.to_owned(),
                        arguments: input.to_string(),
                    },
                    fragments: String::new(),
                }
            }
            _ => return Err(malformed()),
        });
        if matches!(self.block, Some(Block::Text)) {
            return self.text(block["text"].as_str().ok_or_else(malformed)?);
        }
        Ok(StreamEvent::Progress)
    }

    fn text(&mut self, value: &str) -> Result<StreamEvent> {
        if self.reply.text.len() + value.len() > 1024 * 1024 {
            return Err(Fault::upstream("model output is too large"));
        }
        self.reply.text.push_str(value);
        Ok(StreamEvent::Text(value.to_owned()))
    }

    fn delta(&mut self, delta: &Value) -> Result<StreamEvent> {
        match (&mut self.block, delta["type"].as_str()) {
            (Some(Block::Text), Some("text_delta")) => {
                return self.text(delta["text"].as_str().ok_or_else(malformed)?);
            }
            (Some(Block::Tool { fragments, .. }), Some("input_json_delta")) => {
                let part = delta["partial_json"].as_str().ok_or_else(malformed)?;
                if fragments.len() + part.len() > 256 * 1024 {
                    return Err(Fault::upstream("model tool input exceeds the size limit"));
                }
                fragments.push_str(part);
            }
            (Some(Block::Thinking), Some("thinking_delta" | "signature_delta"))
            | (Some(Block::Text), Some("citations_delta")) => {}
            _ => return Err(malformed()),
        }
        Ok(StreamEvent::Progress)
    }

    fn close(&mut self) -> Result<()> {
        if let Block::Tool {
            mut call,
            fragments,
        } = self.block.take().ok_or_else(malformed)?
        {
            if !fragments.is_empty() {
                // Anthropic starts partial JSON with an empty object. Never
                // silently overwrite a fully populated input with a delta.
                if call.arguments != "{}"
                    || !serde_json::from_str::<Value>(&fragments).is_ok_and(|v| v.is_object())
                {
                    return Err(malformed());
                }
                call.arguments = fragments;
            }
            self.reply.calls.push(call);
        }
        self.index += 1;
        Ok(())
    }

    pub(super) fn done(&self) -> bool {
        self.done
    }

    pub(super) fn result(mut self, _binding: &str) -> Result<Reply> {
        if !self.done {
            return Err(super::uncertain_response(
                "Anthropic stream ended before message_stop",
            ));
        }
        match self.stop.as_deref() {
            Some("end_turn" | "stop_sequence") if self.reply.calls.is_empty() => {}
            Some("tool_use") if !self.reply.calls.is_empty() => {}
            Some("max_tokens" | "model_context_window_exceeded") => {
                return Err(Fault::upstream(
                    "Anthropic Messages reached its token limit",
                ));
            }
            Some("refusal") => {
                return Err(Fault::upstream("Anthropic Messages declined this request"));
            }
            _ => {
                return Err(Fault::upstream(
                    "Anthropic Messages stopped without a usable result",
                ));
            }
        }
        self.reply.usage = self.usage.normalized();
        Ok(self.reply)
    }
}

pub(super) fn json_result(body: &Value, binding: &str) -> Result<Reply> {
    if body["type"] == "error" || !body["error"].is_null() {
        return Err(provider_error(body));
    }
    let mut events = Events::default();
    for block in body["content"].as_array().ok_or_else(malformed)? {
        events.begin(block)?;
        events.close()?;
    }
    events.usage.update(&body["usage"]);
    events.stop = body["stop_reason"].as_str().map(str::to_owned);
    events.done = true;
    events.result(binding)
}

#[derive(Default)]
struct Usage {
    input: Option<u64>,
    output: Option<u64>,
    read: Option<u64>,
    write: Option<u64>,
}

impl Usage {
    fn update(&mut self, usage: &Value) {
        // Counts in message_delta are cumulative. Missing fields retain the
        // values from message_start, including explicit zero cache hits.
        self.input = usage["input_tokens"].as_u64().or(self.input);
        self.output = usage["output_tokens"].as_u64().or(self.output);
        self.read = usage["cache_read_input_tokens"].as_u64().or(self.read);
        self.write = usage["cache_creation_input_tokens"].as_u64().or(self.write);
    }

    fn normalized(self) -> Value {
        let mut usage = json!({});
        if let Some(input) = self.input {
            // Anthropic reports input_tokens excluding both read and write.
            usage["input_tokens"] = json!(
                input
                    .saturating_add(self.read.unwrap_or(0))
                    .saturating_add(self.write.unwrap_or(0))
            );
        }
        if let Some(output) = self.output {
            usage["output_tokens"] = json!(output);
        }
        if let Some(read) = self.read {
            usage["input_tokens_details"]["cached_tokens"] = json!(read);
        }
        if let Some(write) = self.write {
            usage["input_tokens_details"]["cache_write_tokens"] = json!(write);
        }
        usage
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn started() -> Result<Events> {
        let mut events = Events::default();
        events.push(json!({"type":"message_start","message":{"content":[],"usage":{
            "input_tokens":12,"output_tokens":1,"cache_read_input_tokens":80,"cache_creation_input_tokens":8
        }}}))?;
        Ok(events)
    }

    #[test]
    fn messages_and_fragments_produce_the_same_tool_call_and_usage() -> Result<()> {
        let mut events = started()?;
        events.push(json!({"type":"ping"}))?;
        events.push(json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}))?;
        let text = events.push(json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"检查"}}))?;
        assert!(matches!(text, StreamEvent::Text(s) if s == "检查"));
        events.push(json!({"type":"content_block_stop","index":0}))?;
        events.push(
            json!({"type":"content_block_start","index":1,"content_block":{
                "type":"tool_use","id":"tool_1","name":"list","input":{}
            }}),
        )?;
        for part in ["", "{\"path\":", "\"/tmp\"}"] {
            events.push(json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":part}}))?;
        }
        events.push(json!({"type":"content_block_stop","index":1}))?;
        events.push(json!({"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}))?;
        assert!(!events.done());
        events.push(json!({"type":"message_stop"}))?;
        assert!(events.done());
        let streamed = events.result("model")?;
        let direct = json_result(
            &json!({"content":[{"type":"text","text":"检查"},
                {"type":"tool_use","id":"tool_1","name":"list","input":{"path":"/tmp"}}],
                "stop_reason":"tool_use","usage":{"input_tokens":12,"output_tokens":9,
                    "cache_read_input_tokens":80,"cache_creation_input_tokens":8}
            }),
            "model",
        )?;
        assert_eq!(streamed.text, direct.text);
        assert_eq!(streamed.text, "检查");
        assert_eq!(streamed.usage, direct.usage);
        assert_eq!(
            streamed.usage,
            json!({"input_tokens":100,"output_tokens":9,
            "input_tokens_details":{"cached_tokens":80,"cache_write_tokens":8}})
        );
        assert_eq!(json!(streamed.calls), json!(direct.calls));
        assert_eq!(streamed.calls[0].arguments, r#"{"path":"/tmp"}"#);
        Ok(())
    }

    #[test]
    fn invalid_or_unfinished_tools_never_reach_the_engine() -> Result<()> {
        let block = json!({"type":"tool_use","id":"tool_1","name":"list","input":{}});
        let mut events = started()?;
        events.push(json!({"type":"content_block_start","index":0,"content_block":block}))?;
        events.push(json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{"}}))?;
        assert!(
            events
                .push(json!({"type":"content_block_stop","index":0}))
                .is_err()
        );
        let mut partial = started()?;
        partial.push(json!({"type":"content_block_start","index":0,"content_block":block}))?;
        partial.push(json!({"type":"content_block_stop","index":0}))?;
        partial.push(json!({"type":"message_delta","delta":{"stop_reason":"tool_use"}}))?;
        assert!(partial.result("model").is_err());
        for reason in ["end_turn", "max_tokens", "refusal"] {
            assert!(
                json_result(&json!({"content":[block],"stop_reason":reason}), "model").is_err()
            );
        }
        Ok(())
    }

    #[test]
    fn cache_unknown_remains_unknown_and_errors_are_redacted() -> Result<()> {
        let result = json_result(
            &json!({"content":[{"type":"text","text":"ok"}],
            "stop_reason":"end_turn","usage":{"input_tokens":9}}),
            "model",
        )?;
        assert_eq!(result.usage, json!({"input_tokens":9}));
        let error = json!({"type":"error","error":{"type":"authentication_error","message":"private detail"}});
        let direct = json_result(&error, "model").err().unwrap();
        let streamed = started()?.push(error).err().unwrap();
        assert_eq!(direct.message, streamed.message);
        assert!(!direct.message.contains("private detail"));
        Ok(())
    }
}
