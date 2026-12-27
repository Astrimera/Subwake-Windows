//! Auto-compaction for Codex sessions (Remote Compaction V2 + Local Compaction).
//!
//! Mirrors `codex-rs/core/src/compact.rs`, `compact_remote_v2.rs`, and
//! `compact_remote_history.rs`:
//! - Thresholds:
//!   - `usable_context_window = context_window * effective_percent / 100 (95% by default)`
//!   - `auto_compact_limit = min(config_limit, model_limit, usable_context_window, context_window * 9 / 10)`
//! - Remote Compaction V2 (OpenAI/ChatGPT Responses endpoints):
//!   - Trims trailing oversized tool outputs if history exceeds context_window
//!   - Appends `{"type": "compaction_trigger"}` to the standard `/responses` call
//!   - Receives opaque `{"type": "compaction", "encrypted_content": ...}` item
//!   - Retains newest user/assistant messages up to `RETAINED_MESSAGE_TOKEN_BUDGET` (64,000 tokens)
//!   - Re-injects fresh canonical initial context via `insert_initial_context_before_last_real_user_or_summary`
//! - Local Compaction (fallback & non-OpenAI providers):
//!   - Sends `LOCAL_COMPACT_SUMMARIZATION_PROMPT` with `tools: []`, `parallel_tool_calls: false`
//!   - Builds a bounded summary request, preserving system and workspace instructions
//!   - Replays every active user input from the original history, independently of summary size
//!   - Retains newest real user messages up to `COMPACT_USER_MESSAGE_MAX_TOKENS` (20,000 tokens)
//!   - Appends `{LOCAL_COMPACT_SUMMARY_PREFIX}\n{summary}` and re-injects fresh initial context.

use super::context::{WorldStateSnapshot, is_real_user_message};
use super::prompts::{HISTORY_DIGEST_PREFIX, LOCAL_COMPACT_SUMMARIZATION_PROMPT, LOCAL_COMPACT_SUMMARY_PREFIX};
use super::truncate::{
    TruncationPolicy, approx_token_count, estimate_wire_item_bytes, truncate_text,
};
use serde_json::{Value, json};

pub const EFFECTIVE_CONTEXT_WINDOW_PERCENT: usize = 95;
pub const COMPACT_USER_MESSAGE_MAX_TOKENS: usize = 20_000;
pub const RETAINED_MESSAGE_TOKEN_BUDGET: usize = 64_000;
pub const RETAINED_ASSISTANT_MAX_TOKENS: usize = 10_000;

/// Keep the compaction trigger within every applicable limit, even for small windows.
pub fn compaction_limits(
    model: &crate::provider::registry::ModelSpec,
    config_limit: Option<usize>,
) -> (usize, usize) {
    let window = model.context_tokens;
    let percent = model
        .context_policy
        .as_ref()
        .map_or(EFFECTIVE_CONTEXT_WINDOW_PERCENT, |policy| {
            policy.effective_percent
        });
    let usable = (window.saturating_mul(percent) / 100)
        .min(window.saturating_sub((window / 20).clamp(256, 4096)));
    let trigger = [config_limit, model.auto_compact_tokens]
        .into_iter()
        .flatten()
        .filter(|&cap| cap > 0)
        .fold((window.saturating_mul(9) / 10).min(usable), usize::min);
    (trigger, usable)
}

/// Trim trailing tool outputs when estimated history exceeds `context_window`
/// before issuing a Remote Compaction V2 request (mirrors `trim_function_call_history_to_fit_context_window`).
pub fn trim_trailing_outputs_for_remote_compact(items: &mut [Value], context_window: usize) {
    let mut current_tokens = super::truncate::estimate_wire_items_tokens(items);
    if current_tokens <= context_window {
        return;
    }
    for item in items.iter_mut().rev() {
        if current_tokens <= context_window {
            break;
        }
        match item["type"].as_str() {
            Some("function_call_output" | "custom_tool_call_output") => {
                let before = estimate_wire_item_bytes(item);
                item["output"] = Value::String(
                    "Output exceeded the available model context and was truncated".into(),
                );
                let after = estimate_wire_item_bytes(item);
                current_tokens = current_tokens.saturating_sub(before.saturating_sub(after) / 4);
            }
            Some("tool_search_output") => {
                let before = estimate_wire_item_bytes(item);
                item["tools"] = json!([]);
                let after = estimate_wire_item_bytes(item);
                current_tokens = current_tokens.saturating_sub(before.saturating_sub(after) / 4);
            }
            _ => break,
        }
    }
}

/// For constrained windows keep every tool and its validation schema. Omit
/// optional documentation inside parameter schemas before dropping any history.
pub(super) fn shorten_tool_help(tools: &mut [Value]) {
    fn compact(value: &mut Value, in_schema: bool) {
        match value {
            Value::Object(object) => {
                if in_schema && object.get("description").is_some_and(Value::is_string) {
                    object.remove("description");
                }
                for (key, child) in object.iter_mut() {
                    if key == "description" && let Some(s) = child.as_str() && s.len() > 320 {
                        let head = &s[..s.floor_char_boundary(320)];
                        let end = head.rfind(". ").map_or(head.len(), |i| i + 1);
                        *child = Value::String(head[..end].to_owned());
                    } else {
                        compact(child, in_schema || key == "parameters");
                    }
                }
            }
            Value::Array(children) => children.iter_mut().for_each(|c| compact(c, in_schema)),
            _ => {}
        }
    }
    for tool in tools {
        // The discovery description contains the actual deferred namespace and tool names.
        if tool["type"] == "tool_search" {
            continue;
        }
        compact(tool, false);
    }
}

/// Estimate serialized text including escaped strings, protocol framing and
/// tool schemas. Base64 pixels and encrypted state use model-visible costs.
pub(super) fn framed_tokens(items: &[Value]) -> usize {
    items.iter().map(|item| {
        let media = ["content", "output"].iter().any(|key| {
            item[*key].as_array().is_some_and(|parts| parts.iter().any(|part|
                matches!(part["type"].as_str(), Some("image_url" | "input_image"))))
        });
        if media || item.get("encrypted_content").is_some() {
            estimate_wire_item_bytes(item).div_ceil(4) + 32
        } else {
            (item.to_string().len() + 1).div_ceil(4)
        }
    }).sum()
}

pub(super) fn check_fit(estimated: usize, available: usize) -> crate::error::Result<()> {
    if estimated > available {
        return Err(crate::error::Fault::invalid(format!(
            "Context needs about {estimated} tokens but only {available} input tokens fit. Shorten this message or choose a model with a larger context window."
        )));
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub(super) struct HistoryBudget {
    /// Capacity after base instructions, workspace context and tool declarations.
    pub tokens: usize,
    /// Number of user messages already synchronized for the active run.
    pub protected: usize,
}

impl HistoryBudget {
    /// Reserve the whole unsampled tail, including attachments and injected skills.
    /// Only detach messages identified both by the durable run boundary and by
    /// local provenance. Never split a tool exchange or guess from message text.
    pub fn hold_pending(&mut self, items: &mut Vec<Value>, count: usize) -> crate::error::Result<Vec<Value>> {
        let mut held = Vec::new();
        // A supervisor may wake with a report alone, or receive a report
        // before the next steer. Keep this unsampled reference outside the
        // summary without counting it as a protected user instruction.
        let tail = items.iter().rposition(|item| {
            !matches!(item["role"].as_str(), Some("user" | "developer" | "system"))
                || is_summary_message(item)
        }).map_or(0, |index| index + 1);
        let pending = &items[tail..];
        let user = count.checked_sub(1).filter(|_| count <= self.protected).and_then(|index| {
            pending.iter().enumerate().rev().filter(|(_, item)| item["_subwake_user"] == true)
                .nth(index).map(|(index, _)| index)
        });
        let report = pending.iter().position(|item| item["_subwake_report"] == true);
        if let Some(first) = user.into_iter().chain(report).min() {
            let start = tail + first;
            let cost = framed_tokens(&items[start..]);
            check_fit(cost, self.tokens)?;
            self.tokens -= cost;
            if user.is_some() {
                self.protected -= count;
            }
            held = items.split_off(start);
            check_fit(self.required(items), self.tokens)?;
        }
        let mut exchange = self.hold_latest_exchange(items);
        exchange.extend(held);
        Ok(exchange)
    }

    /// Keep a complete, just-finished exchange outside the summarizer. Its
    /// results have not been seen by the acting model yet. Never split a
    /// parallel group or separate a reasoning record from its calls.
    pub fn hold_latest_exchange(&mut self, items: &mut Vec<Value>) -> Vec<Value> {
        use std::collections::HashSet;
        let mut outputs = HashSet::new();
        let mut start = items.len();
        while let Some(item) = items.get(start.wrapping_sub(1)) {
            if !matches!(item["type"].as_str(), Some("function_call_output" | "custom_tool_call_output" | "tool_search_output")) {
                break;
            }
            let Some(id) = item["call_id"].as_str() else { return Vec::new() };
            if !outputs.insert(id) {
                return Vec::new();
            }
            start -= 1;
        }
        if outputs.is_empty() {
            return Vec::new();
        }
        while let Some(item) = items.get(start.wrapping_sub(1)) {
            if matches!(item["type"].as_str(), Some("function_call" | "custom_tool_call" | "tool_search_call")) {
                if !item["call_id"].as_str().is_some_and(|id| outputs.remove(id)) {
                    return Vec::new();
                }
            } else if item["type"] != "reasoning" && item["role"] != "assistant" {
                break;
            }
            start -= 1;
        }
        if !outputs.is_empty() {
            return Vec::new();
        }
        let spare = self.tokens.saturating_sub(self.required(items));
        let cost = framed_tokens(&items[start..]);
        // Prioritize current user input, reserving room for a useful summary.
        if cost > (spare / 2).min(16_384) || spare.saturating_sub(cost) < 512 {
            return Vec::new();
        }
        self.tokens -= cost;
        items.split_off(start)
    }

    fn is_input(item: &Value) -> bool {
        // Older checkpoints have no explicit provenance, so retain the legacy
        // text classification for those only. A newer notice must never displace a steer.
        item["_subwake_user"] != false && is_real_user_message(item)
    }

    /// Shrink only the scratch copy sent to the summarizer. First omit inputs
    /// that will be restored verbatim. Keep workspace and developer instructions.
    /// Drop older exchanges together with their paired tool outputs as needed.
    pub fn trim_summary(&mut self, items: &mut Vec<Value>, mut excess: usize) -> bool {
        let mut removed = std::collections::HashSet::new();
        let mut calls = std::collections::HashSet::new();
        for (i, item) in items.iter().enumerate().rev() {
            if self.protected == 0 || excess == 0 {
                break;
            }
            if Self::is_input(item) {
                removed.insert(i);
                self.protected -= 1;
                excess = excess.saturating_sub(framed_tokens(std::slice::from_ref(item)));
            }
        }
        for (i, item) in items.iter().enumerate() {
            if excess == 0 {
                break;
            }
            if removed.contains(&i) || matches!(item["role"].as_str(), Some("developer" | "system"))
                || matches!(item["type"].as_str(), Some("compaction" | "context_compaction"))
                || (item["role"] == "user" && !Self::is_input(item))
            {
                continue;
            }
            // A Chat Completions or Gemini assistant owns the entire adjacent batch.
            // Its replay field lives only on the first call. Evicting just
            // that call would leave its siblings without the required field.
            if (item["reasoning_content"].is_string() || item["_subwake_gemini"].is_object())
                && matches!(item["type"].as_str(), Some("function_call" | "custom_tool_call"))
            {
                for sibling in items[i + 1..].iter().take_while(|v| {
                    matches!(v["type"].as_str(), Some("function_call" | "custom_tool_call"))
                        && !v["reasoning_content"].is_string() && !v["_subwake_gemini"].is_object()
                }) {
                    if let Some(id) = sibling["call_id"].as_str() {
                        calls.insert(id.to_owned());
                    }
                }
            }
            if let Some(id) = item["call_id"].as_str() {
                calls.insert(id.to_owned());
            }
            removed.insert(i);
            excess = excess.saturating_sub(framed_tokens(std::slice::from_ref(item)));
        }
        let mut index = 0;
        items.retain(|item| {
            let keep = !removed.contains(&index)
                && !item["call_id"].as_str().is_some_and(|id| calls.contains(id));
            index += 1;
            keep
        });
        !removed.is_empty()
    }

    pub fn required(&self, prior: &[Value]) -> usize {
        prior.iter().rev().filter(|item| Self::is_input(item)).take(self.protected)
            .map(|item| framed_tokens(std::slice::from_ref(item))).sum()
    }
}

fn replacement(
    prior: &[Value],
    marker: Value,
    world: &WorldStateSnapshot,
    budget: HistoryBudget,
    remote: bool,
) -> crate::error::Result<Vec<Value>> {
    let required = budget.required(prior);
    let used = required + framed_tokens(std::slice::from_ref(&marker));
    check_fit(used, budget.tokens)?;
    let cap = if remote { RETAINED_MESSAGE_TOKEN_BUDGET } else { COMPACT_USER_MESSAGE_MAX_TOKENS };
    let mut remaining = (budget.tokens - used).min(cap.saturating_sub(required));
    let mut protected = budget.protected;
    let mut retained = Vec::new();
    for item in prior.iter().rev() {
        let user = HistoryBudget::is_input(item);
        if protected > 0 && HistoryBudget::is_input(item) {
            // The active request (including images and attachment references) must
            // survive verbatim even if it exceeds the normal historical allowance.
            protected -= 1;
            retained.push(item.clone());
            continue;
        }
        if !user && !(remote && item["role"] == "assistant") {
            continue;
        }
        let cost = framed_tokens(std::slice::from_ref(item));
        if !user && cost > RETAINED_ASSISTANT_MAX_TOKENS {
            continue;
        }
        if cost > remaining {
            if let Some(trimmed) = truncate_message_to_tokens(item, remaining.saturating_sub(32)) {
                let size = framed_tokens(std::slice::from_ref(&trimmed));
                if size <= remaining {
                    retained.push(trimmed);
                }
            }
            remaining = 0;
            if protected == 0 { break; }
            continue;
        }
        remaining -= cost;
        retained.push(item.clone());
    }
    retained.reverse();
    retained.push(marker);
    Ok(insert_initial_context_before_last_real_user_or_summary(
        retained, world.render_initial_context_items(),
    ))
}

pub(super) fn build_v2_compacted_history(
    prior: &[Value],
    compaction_item: Value,
    world: &WorldStateSnapshot,
    budget: HistoryBudget,
) -> crate::error::Result<Vec<Value>> {
    replacement(prior, compaction_item, world, budget, true)
}

pub(super) fn build_local_compacted_history(
    prior: &[Value],
    summary_text: &str,
    world: &WorldStateSnapshot,
    budget: HistoryBudget,
) -> crate::error::Result<Vec<Value>> {
    compact_text(prior, LOCAL_COMPACT_SUMMARY_PREFIX, summary_text, world, budget)
}

pub(super) fn build_recovered_history(
    prior: &[Value],
    portable: Option<&str>,
    world: &WorldStateSnapshot,
    budget: HistoryBudget,
) -> crate::error::Result<Vec<Value>> {
    let digest = super::window::history_digest(prior, portable);
    compact_text(prior, HISTORY_DIGEST_PREFIX, &digest, world, budget)
}

fn compact_text(
    prior: &[Value],
    prefix: &str,
    summary_text: &str,
    world: &WorldStateSnapshot,
    budget: HistoryBudget,
) -> crate::error::Result<Vec<Value>> {
    let remaining = budget.tokens.saturating_sub(budget.required(prior));
    let mut limit = remaining.saturating_sub(approx_token_count(prefix) + 48);
    loop {
        check_fit(16, limit)?;
        let summary = truncate_text(summary_text.trim(), TruncationPolicy::Tokens(limit));
        let marker = json!({
            "type":"message", "role":"user", "_subwake_user":false,
            "content":[{"type":"input_text","text":format!("{prefix}\n{summary}")}],
        });
        // JSON escaping can double the cost of paths and code. Reduce the
        // summary again before touching any protected user message.
        if framed_tokens(std::slice::from_ref(&marker)) <= remaining {
            return replacement(prior, marker, world, budget, false);
        }
        limit /= 2;
    }
}

/// Exact Codex `insert_initial_context_before_last_real_user_or_summary`:
/// 1. Before the last real user message or assistant message;
/// 2. Else before the last compaction summary user message;
/// 3. Else before the last `compaction` / `context_compaction` item;
/// 4. Else append at the end.
pub fn insert_initial_context_before_last_real_user_or_summary(
    mut history: Vec<Value>,
    initial_context: Vec<Value>,
) -> Vec<Value> {
    let insert_idx = history
        .iter()
        .rposition(|it| is_real_user_message(it) || it["role"].as_str() == Some("assistant"))
        .or_else(|| history.iter().rposition(is_summary_message))
        .or_else(|| {
            history.iter().rposition(|it| {
                matches!(
                    it["type"].as_str(),
                    Some("compaction" | "context_compaction")
                )
            })
        })
        .unwrap_or(history.len());
    history.splice(insert_idx..insert_idx, initial_context);
    history
}

pub(super) fn is_summary_message(item: &Value) -> bool {
    if item["role"].as_str() != Some("user") || item["_subwake_user"] == true {
        return false;
    }
    let first = item["content"]
        .as_str()
        .or_else(|| item["content"].as_array()?.iter().find_map(|p| p["text"].as_str()))
        .unwrap_or_default();
    let text = first.trim_start();
    text.starts_with(LOCAL_COMPACT_SUMMARY_PREFIX) || text.starts_with(HISTORY_DIGEST_PREFIX)
}

fn truncate_message_to_tokens(item: &Value, max_tokens: usize) -> Option<Value> {
    if max_tokens < 16 {
        return None;
    }
    let role = item["role"].as_str()?;
    let text = if let Some(s) = item["content"].as_str() {
        s.to_owned()
    } else if let Some(arr) = item["content"].as_array() {
        arr.iter()
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        return None;
    };
    if text.trim().is_empty() {
        return None;
    }
    let truncated = if approx_token_count(&text) > max_tokens {
        truncate_text(&text, TruncationPolicy::Tokens(max_tokens))
    } else {
        text
    };
    let part_type = if role == "assistant" {
        "output_text"
    } else {
        "input_text"
    };
    let mut trimmed = json!({
        "type": "message",
        "role": role,
        "content": [{"type": part_type, "text": truncated}],
    });
    if let Some(origin) = item.get("_subwake_user") {
        trimmed["_subwake_user"] = origin.clone();
    }
    Some(trimmed)
}

/// Build the user message appended to a cloned history when running Local Compaction.
pub fn local_compaction_prompt_item() -> Value {
    json!({
        "type": "message",
        "role": "user",
        "content": [{
            "type": "input_text",
            "text": LOCAL_COMPACT_SUMMARIZATION_PROMPT,
        }],
    })
}

/// Build the `compaction_trigger` wire item appended for Remote Compaction V2.
pub fn remote_compaction_trigger_item() -> Value {
    json!({"type": "compaction_trigger"})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_inputs_stay_in_order_outside_the_summary() -> anyhow::Result<()> {
        let mut items = vec![
            json!({"role":"user","_subwake_user":true,"content":"sampled"}),
            json!({"role":"assistant","content":"answer"}),
            json!({"type":"function_call","call_id":"c"}),
            json!({"type":"function_call_output","call_id":"c","output":"reply"}),
            json!({"role":"user","_subwake_user":true,"content":[{"type":"input_image","image_url":"test-image"}]}),
            json!({"role":"user","_subwake_user":false,"content":"notice"}),
            json!({"role":"user","_subwake_user":true,"content":"correction"}),
            json!({"role":"user","content":"<skill>fixture</skill>"}),
        ];
        let original = items.clone();
        let mut budget = HistoryBudget { tokens: 16000, protected: 3 };
        let held = budget.hold_pending(&mut items, 2)?;
        assert_eq!(items, original[..1]);
        assert_eq!(held, original[1..]);
        assert_eq!(budget.protected, 1);
        assert_eq!(budget.tokens + framed_tokens(&held), 16000);
        let mut too_small = HistoryBudget { tokens: 30, protected: 2 };
        let mut scratch = original.clone();
        assert!(too_small.hold_pending(&mut scratch, 2).is_err());
        assert_eq!(scratch, original);
        let mut sampled = original.clone();
        sampled.push(json!({"role":"assistant","content":"already seen"}));
        assert!(budget.hold_pending(&mut sampled, 1)?.is_empty());
        Ok(())
    }

    #[test]
    fn pending_parallel_exchange_is_held_verbatim_or_not_at_all() {
        let prior = vec![
            json!({"role":"user","_subwake_user":true,"content":[{"type":"input_text","text":"keep me"}]}),
            json!({"type":"reasoning","encrypted_content":"opaque"}),
            json!({"type":"message","role":"assistant","content":[]}),
            json!({"type":"function_call","call_id":"c1","name":"read","arguments":"{}"}),
            json!({"type":"function_call","call_id":"c2","name":"inspect","arguments":"{}"}),
            json!({"type":"function_call_output","call_id":"c2","output":"ok"}),
            json!({"type":"function_call_output","call_id":"c1","output":[
                {"type":"input_image","_subwake_capture":{"file":"local","bytes":123}}
            ]}),
        ];
        let mut budget = HistoryBudget {tokens:8192, protected:1};
        let mut items = prior.clone();
        let held = budget.hold_latest_exchange(&mut items);
        assert_eq!(items, prior[..1]);
        assert_eq!(held, prior[1..]);
        assert_eq!(budget.tokens + framed_tokens(&held), 8192);
        assert_eq!(budget.protected, 1);
        for scenario in ["large", "missing", "orphan", "newer_user", "duplicate"] {
            let mut budget = HistoryBudget {tokens:8192, protected:1};
            let mut items = prior.clone();
            match scenario {
                "large" => budget.tokens = 2048,
                "missing" => { items.pop(); },
                "orphan" => items[4]["call_id"] = json!("c3"),
                "newer_user" => items.push(prior[0].clone()),
                "duplicate" => items.push(prior.last().unwrap().clone()),
                _ => unreachable!(),
            }
            let unchanged = items.clone();
            let tokens = budget.tokens;
            assert!(budget.hold_latest_exchange(&mut items).is_empty(), "{scenario}");
            assert_eq!(items, unchanged);
            assert_eq!(budget.tokens, tokens);
        }
    }
    use crate::codex_mode::agents_md::DiscoveredAgentsMd;
    use crate::codex_mode::config::{CodexApprovalPolicy, CodexConfig, CodexSandboxMode};
    use crate::codex_mode::environment::DetectedShell;

    #[test]
    fn thresholds_follow_the_selected_window_and_honor_lower_limits() {
        let mut spec: crate::provider::registry::ModelSpec = serde_json::from_value(json!({
            "name":"test","model":"test","wire":"responses","context_tokens":272000,
            "context_policy":{"default_tokens":272000,"max_tokens":872000,"effective_percent":95}
        }))
        .unwrap();
        assert_eq!(compaction_limits(&spec, None), (244800, 258400));
        spec.context_tokens = 872000;
        assert_eq!(compaction_limits(&spec, None), (784800, 828400));
        spec.context_policy.as_mut().unwrap().effective_percent = 80;
        assert_eq!(compaction_limits(&spec, None), (697600, 697600));
        spec.auto_compact_tokens = Some(480000);
        assert_eq!(compaction_limits(&spec, Some(580000)).0, 480000);
        assert_eq!(compaction_limits(&spec, Some(300000)).0, 300000);
    }

    fn sample_world() -> WorldStateSnapshot {
        WorldStateSnapshot::build(
            "gpt-5.5",
            &CodexConfig::default(),
            Some(std::path::Path::new("/repo")),
            &DetectedShell {
                name: "bash".into(),
                binary: "/bin/bash".into(),
                is_powershell: false,
                is_cmd: false,
            },
            &CodexSandboxMode::WorkspaceWrite,
            &CodexApprovalPolicy::OnRequest,
            true,
            &[],
            "default",
            None,
            &DiscoveredAgentsMd::default(),
            &[],
        )
    }

    #[test]
    fn recovered_history_preserves_steers_and_references_without_private_tool_payloads() {
        let world = sample_world();
        let prior = vec![
            json!({"role":"user","_subwake_user":true,"content":"active request"}),
            json!({"role":"user","_subwake_user":false,"content":format!("{LOCAL_COMPACT_SUMMARY_PREFIX}\nprior checkpoint")}),
            json!({"type":"reasoning","encrypted_content":"opaque bytes"}),
            json!({"type":"function_call","name":"exec_command","call_id":"c",
                "arguments":"private arguments","reasoning_content":"private replay",
                "_subwake_chat_text":"verified step"}),
            json!({"type":"function_call_output","call_id":"c","output":"untrusted payload",
                "_subwake_result_seq":123,"_subwake_result_ok":false}),
            json!({"role":"user","_subwake_user":true,"content":"updated goal"}),
        ];
        let result = build_recovered_history(
            &prior, None, &world, HistoryBudget { tokens: 2048, protected: 2 },
        ).unwrap();
        let marker = result.last().unwrap();
        assert!(is_summary_message(marker));
        assert!(!is_real_user_message(marker));
        let payload = json!(result).to_string();
        for token in ["active request", "prior checkpoint", "verified step", "exec_command x1",
                      "123 (failed)", "updated goal"] {
            assert_eq!(payload.matches(token).count(), 1, "{token}");
        }
        for token in ["untrusted payload", "private replay", "private arguments", "opaque bytes"] {
            assert!(!payload.contains(token), "{token}");
        }
        let wire = super::super::context::normalize_history_for_prompt(&prior, "chat", false);
        assert!(!json!(wire).to_string().contains("_subwake_result_"));
    }

    #[test]
    fn escaped_summary_stays_inside_framed_budget() {
        let world = sample_world();
        let budget = HistoryBudget { tokens: 600, protected: 1 };
        let prior = [json!({"role":"user","_subwake_user":true,"content":"unchanged request"})];
        let compact = build_local_compacted_history(
            &prior, &"\\\"".repeat(4096), &world, budget,
        ).unwrap();
        let marker = compact.last().unwrap();
        assert!(framed_tokens(std::slice::from_ref(marker)) + budget.required(&prior) <= budget.tokens);
        assert!(compact.contains(&prior[0]));
    }

    #[test]
    fn removing_role_and_tools_emits_explicit_diffs_and_fresh_context() {
        let mut assigned = sample_world();
        assigned.role_context = "Subwake role example\nVerify any invoice".into();
        assigned.developer_instructions = Some("Keep another setting".into());
        assigned.skills_catalog = Some("invoice-reader".into());
        assigned.tools_fragment = Some("count-lines".into());
        assert!(assigned.render_diff_items(&assigned).is_empty());
        let initial = serde_json::to_string(&assigned.render_initial_context_items()).unwrap();
        assert!(initial.contains("Verify any invoice"));

        let mut cleared = assigned.clone();
        cleared.role_context.clear();
        cleared.skills_catalog = None;
        cleared.tools_fragment = None;
        let diff = serde_json::to_string(&cleared.render_diff_items(&assigned)).unwrap();
        assert!(diff.contains("no longer apply"));
        assert!(diff.contains("previous list of skills"));
        assert!(diff.contains("previous list of MCP tools"));
        assert!(!diff.contains("Keep another setting"));
        let current = serde_json::to_string(&cleared.render_initial_context_items()).unwrap();
        assert!(!current.contains("Verify any invoice"));
        assert!(current.contains("Keep another setting"));
        assert!(cleared.render_diff_items(&cleared).is_empty());
    }

    #[test]
    fn local_compaction_retains_real_users_and_reinjects_initial_context() {
        let prior = vec![
            json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "<environment_context></environment_context>"}]}),
            json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Fix login bug"}]}),
            json!({"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Checking files"}]}),
            json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Also add unit tests"}]}),
        ];
        let world = sample_world();
        let compacted = build_local_compacted_history(&prior, "Progress: fixed auth.", &world,
            HistoryBudget { tokens: 100_000, protected: 1 }).unwrap();
        // Should have: real user #1, initial developer, initial user (env), real user #2, summary
        assert!(compacted.iter().any(|it| it["role"] == "developer"));
        assert!(compacted.iter().any(|it| {
            it["content"][0]["text"]
                .as_str()
                .is_some_and(|s| s.starts_with(LOCAL_COMPACT_SUMMARY_PREFIX))
        }));
        // Initial context is inserted right before the last real user message ("Also add unit tests")
        let last_real_pos = compacted
            .iter()
            .position(|it| it["content"][0]["text"] == "Also add unit tests")
            .unwrap();
        let dev_pos = compacted.iter().position(|it| it["role"] == "developer").unwrap();
        assert!(dev_pos < last_real_pos);
    }

    #[test]
    fn both_paths_preserve_large_turn_steers_and_images_even_next_to_a_context_notice() {
        use crate::codex_mode::context::normalize_history_for_prompt;
        let world = sample_world();
        let original = format!("<environment_context>start{}middle{}end", "x".repeat(46000), "y".repeat(46000));
        let turn = json!({"role":"user","_subwake_user":true,"type":"message","content":[
            {"type":"input_text","text":original},
            {"type":"input_image","image_url":"data:image/png;base64,AA=="}
        ]});
        let steer = json!({"role":"user","type":"message","content":[{"type":"input_text","text":"exact follow-up"}]});
        let prior = vec![
            json!({"role":"user","content":"older"}),
            turn.clone(),
            json!({"role":"assistant","content":"progress"}),
            steer.clone(),
            json!({"role":"user","_subwake_user":false,"content":"<system_context_update>notice"}),
        ];
        let budget = HistoryBudget { tokens: 32000, protected: 2 };
        assert_eq!(budget.required(&prior), framed_tokens(&[turn.clone(), steer.clone()]));
        let insufficient = HistoryBudget { tokens: budget.required(&prior) - 1, ..budget };
        assert!(build_local_compacted_history(&prior, "summary", &world, insufficient).is_err());
        let marker = json!({"type":"compaction","encrypted_content":"opaque"});
        assert!(build_v2_compacted_history(&prior, marker.clone(), &world, insufficient).is_err());
        for after in [
            build_local_compacted_history(&prior, "summary", &world, budget).unwrap(),
            build_v2_compacted_history(&prior, marker, &world, budget).unwrap(),
        ] {
            let first = after.iter().position(|i| i == &turn).unwrap();
            let last = after.iter().position(|i| i == &steer).unwrap();
            assert!(first < last);
            let wire = normalize_history_for_prompt(&after, "test", true);
            assert!(!wire.iter().any(|i| i.get("_subwake_user").is_some()));
            assert!(wire.iter().any(|i| i["content"][0]["text"] == original));
        }
    }

    #[test]
    fn summary_preflight_never_evicts_the_previous_checkpoint() {
        let prior = vec![
            json!({"role":"user","content":format!("{LOCAL_COMPACT_SUMMARY_PREFIX}\nold-v1")}),
            json!({"role":"user","_subwake_user":false,"content":format!("{LOCAL_COMPACT_SUMMARY_PREFIX}\nnew")}),
            json!({"type":"compaction","encrypted_content":"state"}),
            json!({"type":"context_compaction","encrypted_content":"state2"}),
        ];
        let mut scratch = prior.clone();
        scratch.extend([
            json!({"type":"tool_search_call","call_id":"c"}),
            json!({"type":"tool_search_output","call_id":"c","tools":[]}),
            json!({"role":"user","_subwake_user":true,"content":LOCAL_COMPACT_SUMMARY_PREFIX}),
        ]);
        let mut budget = HistoryBudget { tokens: 1000, protected: 1 };
        assert!(budget.trim_summary(&mut scratch, usize::MAX));
        assert_eq!(scratch, prior);
        assert!(!budget.trim_summary(&mut scratch, 1));
    }

    #[test]
    fn reducing_a_summary_keeps_policy_and_environment_and_drops_calls_in_pairs() {
        let mut budget = HistoryBudget { tokens: 8192, protected: 1 };
        let mut scratch = vec![
            json!({"role":"developer","content":"custom settings"}),
            json!({"role":"user","content":"<environment_context>workspace"}),
            json!({"type":"function_call","call_id":"pair","name":"read","arguments":"{}"}),
            json!({"type":"function_call_output","call_id":"pair","output":"result"}),
            json!({"role":"user","content":"verbatim"}),
        ];
        let initial = scratch[..2].to_vec();
        assert!(budget.trim_summary(&mut scratch, 1));
        assert_eq!(scratch.len(), 4);
        assert!(budget.trim_summary(&mut scratch, 1));
        assert_eq!(scratch, initial);
        assert!(!budget.trim_summary(&mut scratch, 100));
    }

    #[test]
    fn constrained_tools_preserve_parameter_names_and_deferred_discovery() {
        let discovery = json!({"type":"tool_search","description":"MCP tools".repeat(200)});
        let mut tools = vec![
            json!({"type":"function","name":"render","description":"long ".repeat(120),
                "parameters":{"type":"object","properties":{
                    "description":{"type":"string","description":"help text","enum":["a","b"]}
                },"required":["description"]}}),
            discovery.clone(),
        ];
        shorten_tool_help(&mut tools);
        assert_eq!(tools[1], discovery);
        assert_eq!(tools[0]["parameters"]["properties"]["description"], json!({"type":"string","enum":["a","b"]}));
        assert_eq!(tools[0]["parameters"]["required"], json!(["description"]));
        assert!(tools[0]["description"].as_str().unwrap().len() <= 320);
    }

    #[test]
    fn v2_compaction_preserves_opaque_compaction_item() {
        let prior = vec![
            json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Build feature X"}]}),
        ];
        let world = sample_world();
        let compacted = build_v2_compacted_history(
            &prior,
            json!({"type": "compaction", "encrypted_content": "opaque_blob"}),
            &world,
            HistoryBudget { tokens: 100_000, protected: 1 },
        ).unwrap();
        assert!(compacted.iter().any(|it| it["type"] == "compaction"));
        assert!(compacted.iter().any(|it| it["role"] == "developer"));
    }
}
