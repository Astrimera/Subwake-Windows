//! 100% Codex-compatible output truncation & token estimation.
//!
//! Mirrors `codex-rs/utils/output-truncation/src/lib.rs`,
//! `codex-rs/utils/string/src/truncate.rs`, and
//! `codex-rs/core/src/context_manager/history.rs`.

use serde_json::Value;

pub const APPROX_BYTES_PER_TOKEN: usize = 4;
pub const DEFAULT_TOOL_OUTPUT_TOKENS: usize = 10_000;
pub const RESIZED_IMAGE_BYTES_ESTIMATE: usize = 7_373;
pub(super) const NO_IMAGE_TEXT: &str =
    "<image content omitted because this model does not support image input>";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TruncationPolicy {
    Tokens(usize),
    Bytes(usize),
}

impl Default for TruncationPolicy {
    fn default() -> Self {
        Self::Tokens(DEFAULT_TOOL_OUTPUT_TOKENS)
    }
}

impl TruncationPolicy {
    pub fn byte_budget(self) -> usize {
        match self {
            Self::Tokens(t) => t.saturating_mul(APPROX_BYTES_PER_TOKEN),
            Self::Bytes(b) => b,
        }
    }

    /// Codex `with_serialization_allowance`: 1.2x budget for history recording.
    pub fn with_serialization_allowance(self) -> Self {
        match self {
            Self::Tokens(t) => Self::Tokens(t.saturating_mul(6) / 5),
            Self::Bytes(b) => Self::Bytes(b.saturating_mul(6) / 5),
        }
    }

    pub fn min_by_bytes(self, other: Self) -> Self {
        if self.byte_budget() <= other.byte_budget() {
            self
        } else {
            other
        }
    }
}

/// Exact Codex `approx_token_count`: ceiling division by 4 bytes per token.
pub fn approx_token_count(text: &str) -> usize {
    text.len().div_ceil(APPROX_BYTES_PER_TOKEN)
}

pub fn approx_tokens_from_bytes(bytes: usize) -> usize {
    bytes.div_ceil(APPROX_BYTES_PER_TOKEN)
}

/// Exact Codex 50%/50% middle truncation with Unicode ellipsis (`…`, U+2026).
pub fn truncate_text(content: &str, policy: TruncationPolicy) -> String {
    match policy {
        TruncationPolicy::Tokens(max_tokens) => truncate_middle_tokens(content, max_tokens),
        TruncationPolicy::Bytes(max_bytes) => truncate_middle_bytes(content, max_bytes),
    }
}

/// Exact Codex `formatted_truncate_text`: prepends warning & total line count when truncated.
pub fn formatted_truncate_text(content: &str, policy: TruncationPolicy) -> (String, Option<usize>) {
    let budget = policy.byte_budget();
    if content.len() <= budget {
        return (content.to_owned(), None);
    }
    let original_tokens = approx_token_count(content);
    let total_lines = content.lines().count();
    let truncated = truncate_text(content, policy);
    let formatted = format!(
        "Warning: truncated output (original token count: {original_tokens})\nTotal output lines: {total_lines}\n\n{truncated}"
    );
    (formatted, Some(original_tokens))
}

fn truncate_middle_tokens(s: &str, max_tokens: usize) -> String {
    let max_bytes = max_tokens.saturating_mul(APPROX_BYTES_PER_TOKEN);
    if s.len() <= max_bytes {
        return s.to_owned();
    }
    if max_bytes == 0 {
        let removed = approx_token_count(s);
        return format!("…{removed} tokens truncated…");
    }
    let left_budget = max_bytes / 2;
    let right_budget = max_bytes - left_budget;
    let left_end = floor_char_boundary(s, left_budget);
    let right_start = ceil_char_boundary(s, s.len().saturating_sub(right_budget));
    if left_end >= right_start {
        return s.to_owned();
    }
    let removed_bytes = right_start.saturating_sub(left_end);
    let removed_tokens = approx_tokens_from_bytes(removed_bytes);
    format!(
        "{}…{removed_tokens} tokens truncated…{}",
        &s[..left_end],
        &s[right_start..]
    )
}

fn truncate_middle_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_owned();
    }
    if max_bytes == 0 {
        let removed_chars = s.chars().count();
        return format!("…{removed_chars} chars truncated…");
    }
    let left_budget = max_bytes / 2;
    let right_budget = max_bytes - left_budget;
    let left_end = floor_char_boundary(s, left_budget);
    let right_start = ceil_char_boundary(s, s.len().saturating_sub(right_budget));
    if left_end >= right_start {
        return s.to_owned();
    }
    let removed_chars = s[left_end..right_start].chars().count();
    format!(
        "{}…{removed_chars} chars truncated…{}",
        &s[..left_end],
        &s[right_start..]
    )
}

pub fn floor_char_boundary(s: &str, idx: usize) -> usize {
    let mut i = idx.min(s.len());
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

pub fn ceil_char_boundary(s: &str, idx: usize) -> usize {
    let mut i = idx.min(s.len());
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

/// Estimate model-visible byte count of a Responses API JSON item, matching
/// `codex-rs/core/src/context_manager/history.rs::estimate_response_item_model_visible_bytes`.
pub fn estimate_wire_item_bytes(item: &Value) -> usize {
    item_bytes(item, RESIZED_IMAGE_BYTES_ESTIMATE)
}

fn item_bytes(item: &Value, image_bytes: usize) -> usize {
    let replay = item["reasoning_content"].as_str().map_or(0, str::len)
        + item["_subwake_chat_text"].as_str().map_or(0, str::len)
        // Count only the opaque provider signatures; text and calls already
        // contribute through their normalized replay items.
        + item["_subwake_gemini"]["parts"].as_array().into_iter().flatten()
            .filter_map(|p| p["thoughtSignature"].as_str()).map(str::len).sum::<usize>();
    replay + estimate_item_body_bytes(item, image_bytes)
}

fn estimate_item_body_bytes(item: &Value, image_bytes: usize) -> usize {
    match item["type"].as_str() {
        Some("message") | None if item.get("role").is_some() => {
            if let Some(s) = item["content"].as_str() {
                return s.len();
            }
            item["content"]
                .as_array()
                .map(|parts| {
                    parts
                        .iter()
                        .map(|p| match p["type"].as_str() {
                            Some("input_text" | "output_text" | "text") => {
                                p["text"].as_str().map_or(0, str::len)
                            }
                            Some("input_image" | "image_url") => image_bytes,
                            _ => p.to_string().len(),
                        })
                        .sum()
                })
                .unwrap_or(0)
        }
        Some("reasoning") => item["encrypted_content"]
            .as_str()
            .map(|c| (c.len() * 3 / 4).saturating_sub(650))
            .unwrap_or(0),
        Some("compaction" | "context_compaction") => item["encrypted_content"]
            .as_str()
            .map(|c| c.len().div_ceil(3))
            .unwrap_or(0),
        Some("function_call") => {
            item["name"].as_str().map_or(0, str::len)
                + item["arguments"].as_str().map_or(0, str::len)
                + 9
        }
        Some("custom_tool_call") => {
            item["name"].as_str().map_or(0, str::len)
                + item["input"].as_str().map_or(0, str::len)
                + 9
        }
        Some("function_call_output" | "custom_tool_call_output") => {
            let out_bytes = if let Some(s) = item["output"].as_str() {
                s.len()
            } else if let Some(arr) = item["output"].as_array() {
                arr.iter()
                    .map(|p| match p["type"].as_str() {
                        Some("input_text" | "text") => p["text"].as_str().map_or(0, str::len),
                        Some("input_image" | "image_url") => image_bytes,
                        _ => p.to_string().len(),
                    })
                    .sum()
            } else {
                item["output"].to_string().len()
            };
            out_bytes + item["call_id"].as_str().map_or(0, str::len)
        }
        Some("tool_search_call" | "tool_search_output" | "local_shell_call" | "web_search_call") => {
            item.to_string().len()
        }
        _ => 0,
    }
}

pub fn estimate_wire_items_tokens(items: &[Value]) -> usize {
    estimate_model_tokens(items, true)
}

pub(super) fn estimate_model_tokens(items: &[Value], supports_images: bool) -> usize {
    let image_bytes = if supports_images { RESIZED_IMAGE_BYTES_ESTIMATE } else { NO_IMAGE_TEXT.len() };
    let bytes: usize = items.iter().map(|item| item_bytes(item, image_bytes)).sum();
    approx_tokens_from_bytes(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn middle_truncation_matches_codex_markers() {
        let big = "a".repeat(200) + &"b".repeat(200);
        let tok = truncate_text(&big, TruncationPolicy::Tokens(20));
        assert!(tok.starts_with("aaaaaaaaaa"));
        assert!(tok.contains("tokens truncated…"));
        assert!(tok.ends_with("bbbbbbbbbb"));

        let byt = truncate_text(&big, TruncationPolicy::Bytes(80));
        assert!(byt.contains("chars truncated…"));

        let (formatted, orig) = formatted_truncate_text(&big, TruncationPolicy::Tokens(20));
        assert_eq!(orig, Some(100));
        assert!(formatted.starts_with("Warning: truncated output (original token count: 100)"));
    }
}
