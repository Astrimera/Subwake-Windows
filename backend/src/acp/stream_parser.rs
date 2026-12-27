//! Unified real-time JSONL / stream-json / plain-text parser for external coding CLIs.
//!
//! Normalizes streaming output from Claude Code, Codex CLI, Gemini CLI, OpenCode, Kilo,
//! Qwen Code, Cline, Copilot, Amp, Auggie, Droid, Pi, Vibe, Kimi, Goose, Cursor, Aider,
//! Crush, iFlow, and custom CLIs into incremental text/reasoning deltas + external session IDs.

use super::adapters::CliOutputMode;
use serde_json::Value;

#[derive(Default, Debug)]
pub struct ParsedLine {
    // Codex item updates carry the entire message, not a token delta.
    message_snapshot: Option<(String, bool)>,
    pub agent_active: bool,
    terminal_error: bool,
    pending_error: bool,
    turn_completed: bool,
    pub session_id: Option<String>,
    pub text_delta: Option<String>,
    pub reasoning_delta: Option<String>,
    pub activity: Option<String>,
    pub final_result: Option<String>,
    pub error_message: Option<String>,
}

#[derive(Default, Debug)]
pub struct StreamFeed {
    pub previous_message: Option<String>,
    pub replace_text: bool,
    /// Antigravity's root agent has resumed or returned a terminal event.
    pub agent_active: bool,
    pub text_delta: Option<String>,
    pub reasoning_delta: Option<String>,
    pub activity: Option<String>,
    pub session_id_discovered: Option<String>,
}

pub struct StreamAccumulator {
    mode: CliOutputMode,
    terminal_error: bool,
    pending_error: bool,
    pub session_id: Option<String>,
    pub streamed_text: String,
    pub final_result: Option<String>,
    pub error_message: Option<String>,
    pub last_activity: Option<String>,
    pub step_count: u64,
    plain_lines: Vec<String>,
    last_snapshot: Option<(String, bool)>,
}

impl StreamAccumulator {
    pub fn new(mode: CliOutputMode) -> Self {
        Self {
            mode,
            terminal_error: false,
            pending_error: false,
            session_id: None,
            streamed_text: String::new(),
            final_result: None,
            error_message: None,
            last_activity: None,
            step_count: 0,
            plain_lines: Vec::new(),
            last_snapshot: None,
        }
    }

    /// Feed a single stdout line and return incremental `(text_delta, reasoning_delta)` for live SSE.
    #[allow(dead_code)]
    pub fn feed_line(&mut self, raw_line: &str) -> (Option<String>, Option<String>) {
        let f = self.feed_line_rich(raw_line);
        (f.text_delta, f.reasoning_delta)
    }

    /// Feed a single stdout line and return rich streaming deltas, live tool/step activity,
    /// and any newly discovered external session ID.
    pub fn feed_line_rich(&mut self, raw_line: &str) -> StreamFeed {
        let cleaned = strip_ansi(raw_line);
        let trimmed = cleaned.trim();
        if trimmed.is_empty() {
            return StreamFeed::default();
        }

        if self.mode == CliOutputMode::StreamJson && trimmed.starts_with('{') {
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                let parsed = parse_json_event(&val);
                let mut session_id_discovered = None;
                if let Some(sid) = parsed.session_id
                    && !sid.trim().is_empty()
                {
                    if self.session_id.as_deref() != Some(sid.as_str()) {
                        session_id_discovered = Some(sid.clone());
                    }
                    self.session_id = Some(sid);
                }
                if parsed.pending_error {
                    self.pending_error = true;
                } else if parsed.turn_completed || parsed.final_result.is_some()
                    || parsed.text_delta.as_deref().is_some_and(|s| !s.is_empty())
                {
                    self.pending_error = false;
                }
                if !self.terminal_error && let Some(err) = parsed.error_message {
                    self.error_message = Some(err);
                }
                self.terminal_error |= parsed.terminal_error;
                let mut previous_message = None;
                let mut replace_text = false;
                let mut text_delta = parsed.text_delta.filter(|s| !s.is_empty());
                if let Some(snapshot) = parsed.message_snapshot
                    && let Some(delta) = text_delta.as_deref()
                    && let Some((id, completed)) = self.last_snapshot.replace(snapshot.clone())
                    && let Some(prev) = self.final_result.as_deref()
                {
                    // Without IDs an update belongs to the open item. A completed
                    // item followed by another completion is a new message.
                    if id == snapshot.0 && (!id.is_empty() || !completed) {
                        if delta == prev {
                            text_delta = None;
                        } else {
                            replace_text = true;
                            if self.streamed_text.ends_with(prev) {
                                self.streamed_text.truncate(self.streamed_text.len() - prev.len());
                            }
                        }
                    } else {
                        previous_message = self.final_result.take();
                        replace_text = true;
                        self.streamed_text.push_str("\n\n");
                    }
                }
                if let Some(res) = parsed.final_result
                    && !res.is_empty()
                {
                    self.final_result = Some(res);
                }
                if let Some(ref delta) = text_delta {
                    self.streamed_text.push_str(delta);
                }
                let reasoning_delta = parsed.reasoning_delta.filter(|s| !s.is_empty());
                let activity = parsed.activity.filter(|s| !s.trim().is_empty());
                if let Some(ref act) = activity {
                    if self.last_activity.as_deref() != Some(act.as_str()) {
                        self.step_count += 1;
                        self.last_activity = Some(act.clone());
                    }
                }
                return StreamFeed {
                    previous_message,
                    replace_text,
                    agent_active: parsed.agent_active,
                    text_delta,
                    reasoning_delta,
                    activity,
                    session_id_discovered,
                };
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
                let preview = clip_status(trimmed, 96);
                self.last_activity = Some(preview.clone());
                self.step_count += 1;
                return StreamFeed {
                    previous_message: None,
                    replace_text: false,
                    agent_active: false,
                    text_delta: Some(chunk),
                    reasoning_delta: None,
                    activity: Some(preview),
                    session_id_discovered: None,
                };
            }
        }
        StreamFeed::default()
    }

    pub(super) fn failed(&self, exit_success: bool) -> bool {
        !exit_success || self.terminal_error || self.pending_error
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
    for nested in [
        "session",
        "thread",
        "data",
        "part",
        "metadata",
        "init",
        "result",
        "step_update",
    ] {
        if let Some(obj) = v.get(nested)
            && obj.is_object()
            && let Some(sid) = extract_session_id(obj)
        {
            return Some(sid);
        }
    }
    None
}

fn clip_status(raw: &str, max_chars: usize) -> String {
    let single: String = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if single.chars().count() <= max_chars {
        single
    } else {
        let prefix: String = single.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{prefix}…")
    }
}

fn summarize_tool_params(params: &Value) -> Option<String> {
    let obj = params.as_object()?;
    for key in [
        "CommandLine",
        "command",
        "cmd",
        "Path",
        "path",
        "file_path",
        "TargetFile",
        "AbsolutePath",
        "DirectoryPath",
        "Query",
        "query",
        "pattern",
        "Url",
        "url",
        "SearchPath",
    ] {
        if let Some(val) = obj.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            return Some(clip_status(val, 72));
        }
    }
    None
}

fn format_tool_activity(verb: &str, name: &str, params: &Value) -> String {
    let clean_name = name.trim();
    if let Some(summary) = summarize_tool_params(params) {
        format!("{verb}: {clean_name} ({summary})")
    } else {
        format!("{verb}: {clean_name}")
    }
}

fn extract_content_blocks(blocks: &[Value]) -> (String, String, Option<String>) {
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut tool_activity = None;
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
            "tool_use" | "tool_call" => {
                if let Some(name) = b["name"].as_str().filter(|s| !s.trim().is_empty()) {
                    let params = b.get("input").or_else(|| b.get("arguments")).unwrap_or(&Value::Null);
                    tool_activity = Some(format_tool_activity("调用工具", name, params));
                }
            }
            _ => {}
        }
    }
    (text, reasoning, tool_activity)
}

fn parse_json_event(v: &Value) -> ParsedLine {
    let mut out = ParsedLine {
        session_id: extract_session_id(v),
        ..Default::default()
    };

    let ev_type = v["type"]
        .as_str()
        .or_else(|| v["event"].as_str())
        .unwrap_or("");

    // A failed step or a reconnect warning can be followed by a successful
    // result. Only a failed turn/result (or explicit fatal event) settles it.
    let error_status = [&v["status"], &v["result"]["status"]].iter().any(|status| {
        status.as_str().is_some_and(|s| {
            s.eq_ignore_ascii_case("error") || s.eq_ignore_ascii_case("failed")
        })
    });
    let error_flag = v["is_error"] == true || v["result"]["is_error"] == true;
    out.turn_completed = matches!(ev_type, "result" | "completion" | "done" | "turn.completed");
    let failed_result = (ev_type.is_empty() || out.turn_completed)
        && (error_status || error_flag
            || v["subtype"].as_str().is_some_and(|s| s.starts_with("error")));
    out.terminal_error = failed_result || matches!(ev_type, "turn.failed" | "response.failed")
        || (ev_type == "error" && (v["fatal"] == true || v["severity"] == "fatal"));
    // Codex may report a transient error while reconnecting. Only treat it as
    // a failure at EOF if the agent never resumed or acknowledged completion.
    out.pending_error = ev_type == "error" && v["recoverable"] != true
        && !matches!(v["severity"].as_str(), Some("warning" | "warn" | "info"));
    if ev_type == "error" || error_flag || error_status || out.terminal_error {
        out.agent_active = true;
        if let Some(msg) = v["error"]
            .as_str()
            .or_else(|| v["error"]["message"].as_str())
            .or_else(|| v["result"]["error"].as_str())
            .or_else(|| v["result"]["error"]["message"].as_str())
            .or_else(|| v["message"].as_str())
            .or_else(|| v["result"]["response"].as_str())
            .or_else(|| v["result"].as_str())
            .filter(|s| !s.trim().is_empty())
        {
            out.error_message = Some(msg.to_owned());
        } else if out.terminal_error || out.pending_error {
            out.error_message = Some("CLI 返回失败状态，未提供错误详情。".into());
        }
        if out.terminal_error {
            out.activity = Some("CLI 执行失败".into());
            return out;
        }
    }

    match ev_type {
        "init" | "system" | "thread.started" => {
            if ev_type == "init"
                || ev_type == "thread.started"
                || v["subtype"].as_str() == Some("init")
            {
                out.activity = Some("已连接 CLI 会话，正在分析请求…".into());
            }
        }
        // Google Antigravity CLI (`agy --output-format stream-json`) incremental step_update event
        "step_update" => {
            let su = v.get("step_update").filter(|x| x.is_object()).unwrap_or(v);
            let step_type = su["step_type"].as_str().unwrap_or("");
            out.agent_active |= matches!(step_type, "thinking" | "agent_response");
            let state = su["state"].as_str().unwrap_or("");
            if step_type == "tool" {
                let tool_name = su["tool_name"]
                    .as_str()
                    .or_else(|| su["tool_info"]["name"].as_str())
                    .unwrap_or("tool");
                let params = su
                    .get("tool_info")
                    .and_then(|info| info.get("parameters"))
                    .unwrap_or(&Value::Null);
                let act = match state {
                    "ERROR" | "FAILED" => {
                        let err_msg = su["tool_info"]["error"]["message"]
                            .as_str()
                            .map(|m| clip_status(m, 80))
                            .unwrap_or_else(|| "执行失败".into());
                        format!("工具失败: {tool_name} ({err_msg})")
                    }
                    "DONE" | "COMPLETED" => {
                        if let Some(dur) = su["duration_seconds"].as_f64() {
                            format!("完成工具: {tool_name} ({dur:.1}s)")
                        } else {
                            format!("完成工具: {tool_name}")
                        }
                    }
                    _ => format_tool_activity("调用工具", tool_name, params),
                };
                out.activity = Some(act);
            } else if matches!(step_type, "thinking" | "reasoning" | "thought") {
                out.activity = Some("正在深度思考…".into());
            }
            if let Some(delta) = su["text_delta"]
                .as_str()
                .or_else(|| su["delta"].as_str())
                .or_else(|| {
                    (step_type == "agent_response")
                        .then(|| su["text"].as_str())
                        .flatten()
                })
            {
                if matches!(step_type, "thinking" | "reasoning" | "thought") {
                    out.reasoning_delta = Some(delta.to_owned());
                } else {
                    out.text_delta = Some(delta.to_owned());
                }
                if out.activity.is_none() && !delta.trim().is_empty() {
                    out.activity = Some("正在生成回复…".into());
                }
            }
            if let Some(thinking) = su["thinking_delta"]
                .as_str()
                .or_else(|| su["thought_delta"].as_str())
                .or_else(|| su["reasoning_delta"].as_str())
            {
                out.reasoning_delta = Some(thinking.to_owned());
                if out.activity.is_none() {
                    out.activity = Some("正在思考…".into());
                }
            }
        }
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
            } else if ev["type"] == "content_block_start" {
                let block = &ev["content_block"];
                if block["type"] == "tool_use"
                    && let Some(name) = block["name"].as_str()
                {
                    out.activity = Some(format!("调用工具: {name}"));
                }
            }
        }
        // Claude Code / Droid / Vibe / Cursor assistant turn message
        "assistant" => {
            if let Some(blocks) = v["message"]["content"].as_array() {
                let (t, r, tool_act) = extract_content_blocks(blocks);
                if !t.is_empty() {
                    out.text_delta = Some(t);
                }
                if !r.is_empty() {
                    out.reasoning_delta = Some(r);
                }
                if tool_act.is_some() {
                    out.activity = tool_act;
                }
            } else if let Some(s) = v["message"]["content"]
                .as_str()
                .or_else(|| v["text"].as_str())
                .or_else(|| v["content"].as_str())
            {
                out.text_delta = Some(s.to_owned());
            }
        }
        // Claude Code / Gemini / Antigravity / Qwen / Cursor final result event
        "result" | "completion" | "done" => {
            out.agent_active = true;
            out.activity = Some("已完成执行".into());
            if let Some(res) = v["result"]
                .as_str()
                .or_else(|| v["result"]["response"].as_str())
                .or_else(|| v["result"]["text"].as_str())
                .or_else(|| v["result"]["output"].as_str())
                .or_else(|| v["response"].as_str())
                .or_else(|| v["text"].as_str())
                .or_else(|| v["output"].as_str())
            {
                out.final_result = Some(res.to_owned());
            }
        }
        // Codex CLI (`codex exec --json`): item.started / item.completed / item.updated
        "item.started" | "item.completed" | "item.updated" => {
            let item = &v["item"];
            let itype = item["type"].as_str().unwrap_or("");
            let started = ev_type == "item.started";
            if matches!(itype, "agent_message" | "assistant_message" | "message") {
                if !started {
                    out.message_snapshot = Some((
                        item["id"].as_str().unwrap_or_default().to_owned(),
                        ev_type == "item.completed",
                    ));
                    if let Some(t) = item["text"].as_str() {
                        out.final_result = Some(t.to_owned());
                        out.text_delta = Some(t.to_owned());
                    } else if let Some(blocks) = item["content"].as_array() {
                        let (t, r, tool_act) = extract_content_blocks(blocks);
                        if !t.is_empty() {
                            out.final_result = Some(t.clone());
                            out.text_delta = Some(t);
                        }
                        if !r.is_empty() {
                            out.reasoning_delta = Some(r);
                        }
                        if tool_act.is_some() {
                            out.activity = tool_act;
                        }
                    }
                }
            } else if itype == "reasoning" {
                if let Some(t) = item["text"].as_str() {
                    out.reasoning_delta = Some(t.to_owned());
                }
                out.activity = Some("正在推理…".into());
            } else if itype == "command_execution" {
                let cmd = item["command"].as_str().map(|c| clip_status(c, 72));
                out.activity = Some(match (started, cmd) {
                    (true, Some(c)) => format!("执行命令: {c}"),
                    (false, Some(c)) => format!("命令完成: {c}"),
                    (true, None) => "正在执行命令…".into(),
                    (false, None) => "命令执行完成".into(),
                });
            } else if itype == "file_change" {
                out.activity = Some(if started {
                    "正在修改文件…".into()
                } else {
                    "已完成文件修改".into()
                });
            } else if itype == "mcp_tool_call" {
                let name = item["tool"].as_str().or_else(|| item["name"].as_str()).unwrap_or("mcp");
                out.activity = Some(if started {
                    format!("调用 MCP: {name}")
                } else {
                    format!("完成 MCP: {name}")
                });
            } else if itype == "web_search" {
                out.activity = Some("正在联网检索…".into());
            }
        }
        "tool_use" | "tool_call" => {
            let name = v["tool_name"]
                .as_str()
                .or_else(|| v["name"].as_str())
                .or_else(|| v["tool"]["name"].as_str())
                .unwrap_or("tool");
            let params = v
                .get("parameters")
                .or_else(|| v.get("input"))
                .or_else(|| v.get("arguments"))
                .unwrap_or(&Value::Null);
            out.activity = Some(format_tool_activity("调用工具", name, params));
        }
        "tool_result" => {
            let name = v["tool_name"]
                .as_str()
                .or_else(|| v["name"].as_str())
                .unwrap_or("tool");
            let status = v["status"].as_str().unwrap_or("ok");
            out.activity = Some(if status.eq_ignore_ascii_case("error") {
                format!("工具报错: {name}")
            } else {
                format!("完成工具: {name}")
            });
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
                    let (t, r, tool_act) = extract_content_blocks(blocks);
                    if !t.is_empty() {
                        out.text_delta = Some(t);
                    }
                    if !r.is_empty() {
                        out.reasoning_delta = Some(r);
                    }
                    if tool_act.is_some() {
                        out.activity = tool_act;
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
            out.activity = Some("正在思考…".into());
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
                        out.activity = Some("正在思考…".into());
                    }
                    Some("tool" | "tool-invocation" | "tool_use") => {
                        let name = part["tool"]
                            .as_str()
                            .or_else(|| part["name"].as_str())
                            .unwrap_or("tool");
                        let params = part
                            .get("state")
                            .and_then(|s| s.get("input"))
                            .or_else(|| part.get("input"))
                            .unwrap_or(&Value::Null);
                        out.activity = Some(format_tool_activity("调用工具", name, params));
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
    fn codex_progress_is_distinct_from_snapshots_and_the_final_reply() {
        let mut acc = StreamAccumulator::new(CliOutputMode::StreamJson);
        let mut send = |event: &str, id: &str, text: &str| {
            acc.feed_line_rich(&serde_json::json!({
                "type":event,"item":{"type":"agent_message","id":id,"text":text}
            }).to_string())
        };
        assert!(!send("item.updated", "a", "初").replace_text);
        let updated = send("item.updated", "a", "初步检查");
        assert!(updated.replace_text && updated.previous_message.is_none());
        assert!(send("item.completed", "a", "初步检查").text_delta.is_none());
        let next = send("item.completed", "b", "继续\n\n第二段");
        assert_eq!(next.previous_message.as_deref(), Some("初步检查"));
        assert!(next.replace_text);
        let last = send("item.completed", "c", "完成");
        assert_eq!(last.previous_message.as_deref(), Some("继续\n\n第二段"));
        assert_eq!(acc.streamed_text, "初步检查\n\n继续\n\n第二段\n\n完成");
        assert_eq!(acc.into_final_text(), "完成");
    }

    #[test]
    fn codex_without_ids_preserves_completed_messages_but_tokens_still_stream() {
        let mut acc = StreamAccumulator::new(CliOutputMode::StreamJson);
        let msg = r#"{"type":"item.completed","item":{"type":"agent_message","text":"same"}}"#;
        acc.feed_line_rich(msg);
        assert_eq!(acc.feed_line_rich(msg).previous_message.as_deref(), Some("same"));
        let mut tokens = StreamAccumulator::new(CliOutputMode::StreamJson);
        for t in ["a", "b"] {
            let f = tokens.feed_line_rich(&serde_json::json!({"type":"text","text":t}).to_string());
            assert!(!f.replace_text && f.previous_message.is_none());
        }
        assert_eq!(tokens.streamed_text, "ab");
    }

    #[test]
    fn terminal_error_overrides_zero_exit_but_recovered_steps_do_not() {
        for frame in [
            r#"{"event":"result","result":{"status":"ERROR","error":"auth expired"}}"#,
            r#"{"type":"result","is_error":true,"result":"request failed"}"#,
            r#"{"type":"turn.failed","error":{"message":"failed"}}"#,
            r#"{"status":"error"}"#,
        ] {
            let mut acc = StreamAccumulator::new(CliOutputMode::StreamJson);
            acc.feed_line(r#"{"type":"text","text":"partial"}"#);
            let result = acc.feed_line_rich(frame);
            assert!(acc.failed(true), "{frame}");
            assert!(acc.error_message.is_some());
            assert_eq!(result.activity.as_deref(), Some("CLI 执行失败"));
        }
        let mut acc = StreamAccumulator::new(CliOutputMode::StreamJson);
        acc.feed_line(r#"{"type":"error","message":"reconnecting"}"#);
        assert!(acc.failed(true));
        acc.feed_line(r#"{"type":"tool_result","is_error":true,"status":"ERROR"}"#);
        acc.feed_line(r#"{"type":"result","status":"SUCCESS","result":"done"}"#);
        assert!(!acc.failed(true));
        assert!(acc.failed(false));
        assert_eq!(acc.into_final_text(), "done");
    }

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

    #[test]
    fn parses_antigravity_cli_stream_json_events() {
        let mut acc = StreamAccumulator::new(CliOutputMode::StreamJson);
        acc.feed_line(r#"{"event":"init","init":{"conversation_id":"055a398f-db14-4c5f-abbb-1bf03f8120a7"}}"#);
        let (_, r1) = acc.feed_line(
            r#"{"event":"step_update","step_update":{"step_type":"thinking","thinking_delta":"planning refactor"}}"#,
        );
        assert_eq!(r1.as_deref(), Some("planning refactor"));
        let thought = acc.feed_line_rich(
            r#"{"event":"step_update","step_update":{"step_type":"thinking","delta":"internal"}}"#,
        );
        assert!(thought.text_delta.is_none());
        assert_eq!(thought.reasoning_delta.as_deref(), Some("internal"));
        let (d1, _) = acc.feed_line(
            r#"{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"Updated "}}"#,
        );
        let (d2, _) = acc.feed_line(
            r#"{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"adapters.rs"}}"#,
        );
        assert_eq!(d1.as_deref(), Some("Updated "));
        assert_eq!(d2.as_deref(), Some("adapters.rs"));
        acc.feed_line(
            r#"{"event":"result","result":{"conversation_id":"055a398f-db14-4c5f-abbb-1bf03f8120a7","status":"SUCCESS","response":"Updated adapters.rs cleanly."}}"#,
        );
        assert_eq!(
            acc.session_id.as_deref(),
            Some("055a398f-db14-4c5f-abbb-1bf03f8120a7")
        );
        assert!(acc.error_message.is_none());
        assert_eq!(acc.into_final_text(), "Updated adapters.rs cleanly.");

        let mut err_acc = StreamAccumulator::new(CliOutputMode::StreamJson);
        err_acc.feed_line(
            r#"{"event":"result","result":{"conversation_id":"c-err","status":"ERROR","error":"auth expired"}}"#,
        );
        assert_eq!(err_acc.error_message.as_deref(), Some("auth expired"));

        let mut tool_acc = StreamAccumulator::new(CliOutputMode::StreamJson);
        let f_init = tool_acc.feed_line_rich(
            r#"{"event":"init","conversation_id":"f2ab8a9c-2d17-4e42-a956-7e8df47f2279","init":{"cwd":"F:\\codey"}}"#,
        );
        assert_eq!(
            f_init.session_id_discovered.as_deref(),
            Some("f2ab8a9c-2d17-4e42-a956-7e8df47f2279")
        );
        assert!(f_init.activity.as_deref().unwrap_or("").contains("已连接"));

        let f_tool = tool_acc.feed_line_rich(
            r#"{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"F:\\codey\\README.md"}}}}"#,
        );
        assert_eq!(
            f_tool.activity.as_deref(),
            Some("调用工具: read_file (F:\\codey\\README.md)")
        );
        let f_done = tool_acc.feed_line_rich(
            r#"{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"tool","tool_name":"read_file","duration_seconds":0.26}}"#,
        );
        assert_eq!(f_done.activity.as_deref(), Some("完成工具: read_file (0.3s)"));
        assert!(tool_acc.step_count >= 3);
    }
}
