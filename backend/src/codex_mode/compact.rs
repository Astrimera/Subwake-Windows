//! 100% Codex-compatible auto-compaction engine (Remote Compaction V2 + Local Compaction).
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
//!   - Retries on context-window overflow by dropping oldest item + paired call/output
//!   - Retains newest real user messages up to `COMPACT_USER_MESSAGE_MAX_TOKENS` (20,000 tokens)
//!   - Appends `{LOCAL_COMPACT_SUMMARY_PREFIX}\n{summary}` and re-injects fresh initial context.

use super::context::{WorldStateSnapshot, is_real_user_message};
use super::prompts::{LOCAL_COMPACT_SUMMARIZATION_PROMPT, LOCAL_COMPACT_SUMMARY_PREFIX};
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
    let usable = window.saturating_mul(percent) / 100;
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

/// Build the replacement history for Remote Compaction V2 (`build_v2_compacted_history`).
pub fn build_v2_compacted_history(
    prior_items: &[Value],
    compaction_item: Value,
    fresh_world_state: &WorldStateSnapshot,
) -> Vec<Value> {
    let mut retained_rev: Vec<Value> = Vec::new();
    let mut budget_remaining = RETAINED_MESSAGE_TOKEN_BUDGET;

    for item in prior_items.iter().rev() {
        if budget_remaining == 0 {
            break;
        }
        let is_keep = if is_real_user_message(item) {
            true
        } else if item["role"].as_str() == Some("assistant") {
            let toks = estimate_wire_item_bytes(item).div_ceil(4);
            toks <= RETAINED_ASSISTANT_MAX_TOKENS
        } else {
            false
        };
        if !is_keep {
            continue;
        }
        let toks = estimate_wire_item_bytes(item).div_ceil(4);
        if toks <= budget_remaining {
            budget_remaining = budget_remaining.saturating_sub(toks);
            retained_rev.push(item.clone());
        } else if let Some(trimmed) = truncate_message_to_tokens(item, budget_remaining) {
            retained_rev.push(trimmed);
            break;
        } else {
            break;
        }
    }
    retained_rev.reverse();
    retained_rev.push(compaction_item);

    let initial_context = fresh_world_state.render_initial_context_items();
    insert_initial_context_before_last_real_user_or_summary(retained_rev, initial_context)
}

/// Build the replacement history for Local Compaction (`build_compacted_history_with_limit`).
pub fn build_local_compacted_history(
    prior_items: &[Value],
    summary_text: &str,
    fresh_world_state: &WorldStateSnapshot,
) -> Vec<Value> {
    let mut retained_users_rev: Vec<Value> = Vec::new();
    let mut budget_remaining = COMPACT_USER_MESSAGE_MAX_TOKENS;

    for item in prior_items.iter().rev() {
        if budget_remaining == 0 {
            break;
        }
        if !is_real_user_message(item) {
            continue;
        }
        let toks = estimate_wire_item_bytes(item).div_ceil(4);
        if toks <= budget_remaining {
            budget_remaining = budget_remaining.saturating_sub(toks);
            retained_users_rev.push(item.clone());
        } else if let Some(trimmed) = truncate_message_to_tokens(item, budget_remaining) {
            retained_users_rev.push(trimmed);
            break;
        } else {
            break;
        }
    }
    retained_users_rev.reverse();

    let suffix = if summary_text.trim().is_empty() {
        "(no summary available)"
    } else {
        summary_text.trim()
    };
    let summary_body = format!("{LOCAL_COMPACT_SUMMARY_PREFIX}\n{suffix}");
    retained_users_rev.push(json!({
        "type": "message",
        "role": "user",
        "content": [{
            "type": "input_text",
            "text": summary_body,
        }],
    }));

    let initial_context = fresh_world_state.render_initial_context_items();
    insert_initial_context_before_last_real_user_or_summary(retained_users_rev, initial_context)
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

fn is_summary_message(item: &Value) -> bool {
    if item["role"].as_str() != Some("user") {
        return false;
    }
    let first = item["content"]
        .as_str()
        .or_else(|| item["content"].as_array()?.iter().find_map(|p| p["text"].as_str()))
        .unwrap_or_default();
    first.trim_start().starts_with(LOCAL_COMPACT_SUMMARY_PREFIX)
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
    Some(json!({
        "type": "message",
        "role": role,
        "content": [{"type": part_type, "text": truncated}],
    }))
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
    fn local_compaction_retains_real_users_and_reinjects_initial_context() {
        let prior = vec![
            json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "<environment_context></environment_context>"}]}),
            json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Fix login bug"}]}),
            json!({"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Checking files"}]}),
            json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Also add unit tests"}]}),
        ];
        let world = sample_world();
        let compacted = build_local_compacted_history(&prior, "Progress: fixed auth.", &world);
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
    fn v2_compaction_preserves_opaque_compaction_item() {
        let prior = vec![
            json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Build feature X"}]}),
        ];
        let world = sample_world();
        let compacted = build_v2_compacted_history(
            &prior,
            json!({"type": "compaction", "encrypted_content": "opaque_blob"}),
            &world,
        );
        assert!(compacted.iter().any(|it| it["type"] == "compaction"));
        assert!(compacted.iter().any(|it| it["role"] == "developer"));
    }
}
