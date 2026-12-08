//! Unified real-time JSONL / stream-json / plain-text parser for external coding CLIs.
//!
//! Normalizes streaming output from Claude Code, Codex CLI, Gemini CLI, OpenCode, Kilo,
//! Qwen Code, Cline, Copilot, Amp, Auggie, Droid, Pi, Vibe, Kimi, Goose, Cursor, Aider,
//! Crush, iFlow, and custom CLIs into incremental text/reasoning deltas + external session IDs.

use super::adapters::CliOutputMode;
use serde_json::Value;

#[derive(Default, Debug)]
pub struct ParsedLine {
    pub session_id: Option<String>,
    pub text_delta: Option<String>,
    pub reasoning_delta: Option<String>,
    pub final_result: Option<String>,
    pub error_message: Option<String>,
}

pub struct StreamAccumulator {
    mode: CliOutputMode,
    pub session_id: Option<String>,
    pub streamed_text: String,
    pub final_result: Option<String>,
    pub error_message: Option<String>,
    plain_lines: Vec<String>,
}

impl StreamAccumulator {
    pub fn new(mode: CliOutputMode) -> Self {
        Self {
            mode,
            session_id: None,
            streamed_text: String::new(),
            final_result: None,
            error_message: None,
            plain_lines: Vec::new(),
        }
    }

    /// Feed a single stdout line and return incremental `(text_delta, reasoning_delta)` for live SSE.
    pub fn feed_line(&mut self, raw_line: &str) -> (Option<String>, Option<String>) {
        let cleaned = strip_ansi(raw_line);
        let trimmed = cleaned.trim();
        if trimmed.is_empty() {
            return (None, None);
        }

        if self.mode == CliOutputMode::StreamJson && trimmed.starts_with('{') {
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                let parsed = parse_json_event(&val);
                if let Some(sid) = parsed.session_id
                    && !sid.trim().is_empty()
                {
                    self.session_id = Some(sid);
                }
                if let Some(err) = parsed.error_message {
                    self.error_message = Some(err);
                }
                if let Some(res) = parsed.final_result
                    && !res.is_empty()
                {
                    self.final_result = Some(res);
                }
                let text_delta = parsed.text_delta.filter(|s| !s.is_empty());
                if let Some(ref delta) = text_delta {
                    self.streamed_text.push_str(delta);
                }
                let reasoning = parsed.reasoning_delta.filter(|s| !s.is_empty());
                return (text_delta, reasoning);
            }
        }

        // Plain-text line (or non-JSON preamble line in a JSON CLI)
        if !is_noise_line(trimmed) {
            if !self.plain_lines.is_empty() {
                self.plain_lines.push("\n".into());
            }
            self.plain_lines.push(trimmed.to_owned());
            if self.mode == CliOutputMode::PlainText {
                let chunk = if self.streamed_text.is_empty() {
                    trimmed.to_owned()
                } else {
                    format!("\n{trimmed}")
                };
                self.streamed_text.push_str(&chunk);
                return (Some(chunk), None);
            }
        }
        (None, None)
    }

    pub fn into_final_text(self) -> String {
        if let Some(res) = self.final_result
            && !res.trim().is_empty()
        {
            return res;
        }
        if !self.streamed_text.trim().is_empty() {
            return self.streamed_text;
        }
        self.plain_lines.concat()
    }
}

fn is_noise_line(line: &str) -> bool {
    line.contains("DeprecationWarning:")
        || line.starts_with("(Use `node --trace-deprecation")
        || line.starts_with("INFO  ")
}

/// Strip ANSI CSI / OSC escape sequences so plain-text CLIs render cleanly in Markdown.
pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    while let Some(ch) = chars.next() {
                        if ('@'..='~').contains(&ch) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(ch) = chars.next() {
                        if ch == '\x07' {
                            break;
                        }
                        if ch == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else if c != '\r' {
            out.push(c);
        }
    }
    out
}

fn extract_session_id(v: &Value) -> Option<String> {
    for key in [
        "session_id",
        "sessionId",
        "sessionID",
        "thread_id",
        "threadId",
        "conversation_id",
        "conversationId",
    ] {
        if let Some(s) = v.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            return Some(s.to_owned());
        }
    }
    for nested in ["session", "thread", "data", "part", "metadata"] {
        if let Some(obj) = v.get(nested)
            && obj.is_object()
            && let Some(sid) = extract_session_id(obj)
        {
            return Some(sid);
        }
    }
    None
}

fn extract_content_blocks(blocks: &[Value]) -> (String, String) {
    let mut text = String::new();
    let mut reasoning = String::new();
    for b in blocks {
        let btype = b["type"].as_str().unwrap_or("");
        match btype {
            "text" | "output_text" => {
                if let Some(t) = b["text"].as_str() {
                    text.push_str(t);
                }
            }
            "thinking" | "reasoning" => {
                if let Some(t) = b["thinking"].as_str().or_else(|| b["text"].as_str()) {
                    reasoning.push_str(t);
                }
            }
            _ => {}
        }
    }
    (text, reasoning)
}

fn parse_json_event(v: &Value) -> ParsedLine {
    let mut out = ParsedLine {
        session_id: extract_session_id(v),
        ..Default::default()
    };

    let ev_type = v["type"].as_str().unwrap_or("");

    // 1. Error events across CLIs
    if ev_type == "error" || v["is_error"].as_bool() == Some(true) {
        if let Some(msg) = v["error"]
            .as_str()
            .or_else(|| v["error"]["message"].as_str())
            .or_else(|| v["message"].as_str())
            .or_else(|| v["result"].as_str())
        {
            out.error_message = Some(msg.to_owned());
        }
    }

    match ev_type {
        // Claude Code / Anthropic stream_event
        "stream_event" => {
            let ev = &v["event"];
            if ev["type"] == "content_block_delta" {
                let delta = &ev["delta"];
                if delta["type"] == "text_delta" {
                    out.text_delta = delta["text"].as_str().map(str::to_owned);
                } else if delta["type"] == "thinking_delta" {
                    out.reasoning_delta = delta["thinking"].as_str().map(str::to_owned);
                }
            }
        }
        // Claude Code / Droid / Vibe / Cursor assistant turn message
        "assistant" => {
            if let Some(blocks) = v["message"]["content"].as_array() {
                let (t, r) = extract_content_blocks(blocks);
                if !t.is_empty() {
                    out.text_delta = Some(t);
                }
                if !r.is_empty() {
                    out.reasoning_delta = Some(r);
                }
            } else if let Some(s) = v["message"]["content"]
                .as_str()
                .or_else(|| v["text"].as_str())
                .or_else(|| v["content"].as_str())
            {
                out.text_delta = Some(s.to_owned());
            }
        }
        // Claude Code / Gemini / Qwen / Cursor final result event
        "result" | "completion" | "done" => {
            if let Some(res) = v["result"]
                .as_str()
                .or_else(|| v["response"].as_str())
                .or_else(|| v["text"].as_str())
                .or_else(|| v["output"].as_str())
            {
                out.final_result = Some(res.to_owned());
            }
        }
        // Codex CLI (`codex exec --json`): item.completed / item.updated / item.delta
        "item.completed" | "item.updated" => {
            let item = &v["item"];
            let itype = item["type"].as_str().unwrap_or("");
            if matches!(itype, "agent_message" | "assistant_message" | "message") {
                if let Some(t) = item["text"].as_str() {
                    out.final_result = Some(t.to_owned());
                    out.text_delta = Some(t.to_owned());
                } else if let Some(blocks) = item["content"].as_array() {
                    let (t, r) = extract_content_blocks(blocks);
                    if !t.is_empty() {
                        out.final_result = Some(t.clone());
                        out.text_delta = Some(t);
                    }
                    if !r.is_empty() {
                        out.reasoning_delta = Some(r);
                    }
                }
            } else if itype == "reasoning" {
                if let Some(t) = item["text"].as_str() {
                    out.reasoning_delta = Some(t.to_owned());
                }
            }
        }
        // Gemini / Qwen / Goose / Vibe / Pi message & text events
        "message" | "message_update" | "text" | "content_delta" | "agent_message" => {
            let role = v["role"]
                .as_str()
                .or_else(|| v["message"]["role"].as_str())
                .unwrap_or("assistant");
            if role != "user" && role != "system" {
                if let Some(t) = v["delta"]
                    .as_str()
                    .or_else(|| v["part"]["text"].as_str())
                    .or_else(|| v["content"].as_str())
                    .or_else(|| v["text"].as_str())
                    .or_else(|| v["message"]["content"].as_str())
                {
                    out.text_delta = Some(t.to_owned());
                } else if let Some(blocks) = v["content"]
                    .as_array()
                    .or_else(|| v["message"]["content"].as_array())
                {
                    let (t, r) = extract_content_blocks(blocks);
                    if !t.is_empty() {
                        out.text_delta = Some(t);
                    }
                    if !r.is_empty() {
                        out.reasoning_delta = Some(r);
                    }
                }
            }
        }
        "reasoning" | "thought" | "thinking" => {
            if let Some(t) = v["part"]["text"]
                .as_str()
                .or_else(|| v["delta"].as_str())
                .or_else(|| v["text"].as_str())
                .or_else(|| v["thinking"].as_str())
            {
                out.reasoning_delta = Some(t.to_owned());
            }
        }
        _ => {
            // OpenCode / Kilo / Cline / Copilot / Amp / Auggie generic JSON envelopes
            if let Some(part) = v.get("part") {
                match part["type"].as_str() {
                    Some("text") => {
                        out.text_delta = part["text"].as_str().map(str::to_owned);
                    }
                    Some("reasoning") => {
                        out.reasoning_delta = part["text"].as_str().map(str::to_owned);
                    }
                    _ => {}
                }
            } else if ev_type.is_empty() {
                if let Some(res) = v["result"]
                    .as_str()
                    .or_else(|| v["response"].as_str())
                    .or_else(|| v["output"].as_str())
                    .or_else(|| v["text"].as_str())
                {
                    out.final_result = Some(res.to_owned());
                }
            }
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_claude_stream_json_and_extracts_session() {
        let mut acc = StreamAccumulator::new(CliOutputMode::StreamJson);
        acc.feed_line(r#"{"type":"system","subtype":"init","session_id":"cl-123"}"#);
        let (d1, _) = acc.feed_line(
            r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"checking"},{"type":"text","text":"Hello world"}]}}"#,
        );
        assert_eq!(d1.as_deref(), Some("Hello world"));
        acc.feed_line(r#"{"type":"result","subtype":"success","session_id":"cl-123","result":"Hello world!"}"#);
        assert_eq!(acc.session_id.as_deref(), Some("cl-123"));
        assert_eq!(acc.into_final_text(), "Hello world!");
    }

    #[test]
    fn parses_codex_exec_jsonl_stream() {
        let mut acc = StreamAccumulator::new(CliOutputMode::StreamJson);
        acc.feed_line(r#"{"type":"thread.started","thread_id":"thr-88"}"#);
        let (_, r) = acc.feed_line(
            r#"{"type":"item.completed","item":{"id":"i1","type":"reasoning","text":"inspecting files"}}"#,
        );
        assert_eq!(r.as_deref(), Some("inspecting files"));
        let (d, _) = acc.feed_line(
            r#"{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"Done fixing bug."}}"#,
        );
        assert_eq!(d.as_deref(), Some("Done fixing bug."));
        assert_eq!(acc.session_id.as_deref(), Some("thr-88"));
        assert_eq!(acc.into_final_text(), "Done fixing bug.");
    }

    #[test]
    fn parses_opencode_and_gemini_streams_and_strips_ansi() {
        let mut opencode = StreamAccumulator::new(CliOutputMode::StreamJson);
        let (d, _) = opencode.feed_line(
            r#"{"type":"text","sessionID":"ses_abc","part":{"type":"text","text":"Patch applied."}}"#,
        );
        assert_eq!(d.as_deref(), Some("Patch applied."));
        assert_eq!(opencode.session_id.as_deref(), Some("ses_abc"));
        assert_eq!(opencode.into_final_text(), "Patch applied.");

        let mut plain = StreamAccumulator::new(CliOutputMode::PlainText);
        let (p1, _) = plain.feed_line("\x1b[32mAll tests passed\x1b[0m");
        assert_eq!(p1.as_deref(), Some("All tests passed"));
        assert_eq!(plain.into_final_text(), "All tests passed");
    }
}
