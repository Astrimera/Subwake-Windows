//! Deterministic, model-free reductions of tool observations.
//!
//! Reductions keep the beginning, the end, and failure lines of long outputs,
//! and always state how to recover the full record from the chat ledger.

use crate::types::Call;
use serde_json::{Map, Value, json};

const LINE_BYTES: usize = 400;
const LONG_FIELD: usize = 256;
const SMALL_FIELD: usize = 1024;
const ARGUMENT_FIELD: usize = 512;
const SIGNAL_LINES: usize = 8;
/// Fields consumers read from tool outputs, such as image artifacts.
const PRESERVED: &[&str] = &["artifact_files", "task_id"];
const SIGNALS: &[&str] = &[
    "error",
    "fail",
    "panic",
    "exception",
    "traceback",
    "fatal",
    "warning",
    "denied",
    "not found",
    "cannot",
    "unable",
    "错误",
    "失败",
    "异常",
];

pub(crate) fn is_signal(line: &str) -> bool {
    let lower = line.to_lowercase();
    SIGNALS.iter().any(|signal| lower.contains(signal))
}

fn clip(text: &str, limit: usize) -> &str {
    &text[..text.floor_char_boundary(limit.min(text.len()))]
}

fn recall_hint(seq: i64) -> String {
    format!("read_chat message_seq={seq} (supports offset, tail=true, pattern)")
}

/// Keep the head, the tail and failure lines of `text` within about `budget` bytes.
pub(crate) fn compress_text(text: &str, budget: usize) -> String {
    if text.len() <= budget {
        return text.to_owned();
    }
    let budget = budget.max(160);
    let lines: Vec<&str> = text.lines().collect();
    if lines.len() < 4 {
        let head = clip(text, budget / 3);
        let tail_start = text.ceil_char_boundary(text.len().saturating_sub(budget / 2));
        let omitted = tail_start.saturating_sub(head.len());
        return format!("{head}\n[… {omitted} bytes omitted …]\n{}", &text[tail_start..]);
    }
    let mut keep = vec![false; lines.len()];
    let cost = |line: &str| clip(line, LINE_BYTES).len() + 1;
    // The end of an output usually carries the outcome.
    let mut used = 0;
    let tail_budget = budget / 2;
    for index in (0..lines.len()).rev() {
        if used + cost(lines[index]) > tail_budget && used > 0 {
            break;
        }
        used += cost(lines[index]);
        keep[index] = true;
    }
    let head_budget = used + budget / 5;
    for (index, line) in lines.iter().enumerate() {
        if keep[index] || used + cost(line) > head_budget {
            break;
        }
        used += cost(line);
        keep[index] = true;
    }
    for (index, line) in lines.iter().enumerate() {
        if !keep[index] && is_signal(line) {
            if used + cost(line) > budget {
                break;
            }
            used += cost(line);
            keep[index] = true;
        }
    }
    let mut out = String::with_capacity(budget + 64);
    let mut skipped = 0;
    for (index, line) in lines.iter().enumerate() {
        if keep[index] {
            if skipped > 0 {
                out.push_str(&format!("[… {skipped} lines omitted …]\n"));
                skipped = 0;
            }
            out.push_str(clip(line, LINE_BYTES));
            out.push('\n');
        } else {
            skipped += 1;
        }
    }
    if skipped > 0 {
        out.push_str(&format!("[… {skipped} lines omitted …]\n"));
    }
    out
}

/// Turn a bulky string or array field into line-oriented text so `compress_text`
/// can keep its head, tail, and signal lines instead of slicing a single JSON line.
fn bulky_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) if text.len() > LONG_FIELD => Some(text.clone()),
        Value::Array(items) => {
            let size = value.to_string().len();
            if size <= LONG_FIELD {
                return None;
            }
            if items.iter().all(Value::is_string) {
                Some(
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join("\n"),
                )
            } else {
                Some(
                    items
                        .iter()
                        .map(Value::to_string)
                        .collect::<Vec<_>>()
                        .join("\n"),
                )
            }
        }
        _ => None,
    }
}

/// Reduce a tool output that exceeds `cap` bytes. Smaller outputs are unchanged.
pub(crate) fn digest_output(output: &Value, cap: usize, recall: Option<i64>) -> Value {
    let rendered = output.to_string();
    if rendered.len() <= cap {
        return output.clone();
    }
    let mut result = Map::new();
    match output {
        Value::Object(map) => {
            let mut bulky: Vec<(&String, String)> = Vec::new();
            let mut fixed = 0;
            for (key, value) in map {
                if PRESERVED.contains(&key.as_str()) {
                    result.insert(key.clone(), value.clone());
                    continue;
                }
                if let Some(text) = bulky_text(value) {
                    bulky.push((key, text));
                } else {
                    let size = value.to_string().len();
                    let kept = if size <= SMALL_FIELD {
                        value.clone()
                    } else {
                        json!(compress_text(&value.to_string(), SMALL_FIELD))
                    };
                    fixed += key.len() + kept.to_string().len() + 4;
                    result.insert(key.clone(), kept);
                }
            }
            let total_bulky: usize = bulky.iter().map(|(_, text)| text.len()).sum();
            let available = cap.saturating_sub(fixed + 256).max(LONG_FIELD * 2);
            for (key, text) in bulky {
                let share = (available as u128 * text.len() as u128 / total_bulky.max(1) as u128)
                    as usize;
                result.insert(key.clone(), json!(compress_text(&text, share.max(LONG_FIELD))));
            }
        }
        _ => {
            result.insert(
                "text".into(),
                json!(compress_text(&rendered, cap.saturating_sub(256).max(LONG_FIELD))),
            );
        }
    }
    let mut digest = json!({"original_bytes": rendered.len()});
    if let Some(seq) = recall {
        digest["recall"] = json!(recall_hint(seq));
    }
    result.insert("context_digest".into(), digest);
    Value::Object(result)
}

fn failed(output: &Value) -> bool {
    output["ok"] == json!(false)
        || output["exit_code"].as_i64().is_some_and(|code| code != 0)
        || output["timed_out"] == json!(true)
        || output.get("error").is_some_and(|error| !error.is_null())
}

/// Replace an older observation with a compact placeholder. Failure signals
/// survive masking, since summaries that smooth over errors lengthen trajectories.
pub(crate) fn mask_output(name: &str, output: &Value, seq: i64) -> Value {
    let mut result = Map::new();
    result.insert("context_masked".into(), json!(true));
    result.insert("tool".into(), json!(name));
    if let Value::Object(map) = output {
        for (key, value) in map {
            let keep = PRESERVED.contains(&key.as_str())
                || matches!(
                    key.as_str(),
                    "ok" | "exit_code" | "timed_out" | "check_id" | "path" | "sha256" | "state"
                );
            if keep && value.to_string().len() <= SMALL_FIELD {
                result.insert(key.clone(), value.clone());
            }
        }
        if let Some(error) = map.get("error").filter(|value| !value.is_null()) {
            let text = error
                .as_str()
                .map_or_else(|| error.to_string(), str::to_owned);
            result.insert("error".into(), json!(clip(&text, 300)));
        }
    }
    if failed(output) {
        let mut signals = Vec::new();
        let mut texts: Vec<&str> = Vec::new();
        match output {
            Value::Object(map) => texts.extend(map.values().filter_map(Value::as_str)),
            Value::String(text) => texts.push(text),
            _ => {}
        }
        'outer: for text in &texts {
            for line in text.lines().filter(|line| is_signal(line)) {
                signals.push(clip(line.trim(), LINE_BYTES).to_owned());
                if signals.len() >= SIGNAL_LINES {
                    break 'outer;
                }
            }
        }
        if let Some(stderr) = output["stderr"].as_str() {
            let tail: Vec<&str> = stderr.lines().rev().take(3).collect();
            for line in tail.into_iter().rev() {
                let line = clip(line.trim(), LINE_BYTES).to_owned();
                if !line.is_empty() && !signals.contains(&line) {
                    signals.push(line);
                }
            }
        }
        if !signals.is_empty() {
            result.insert("signal_lines".into(), json!(signals));
        }
    }
    result.insert("recall".into(), json!(recall_hint(seq)));
    Value::Object(result)
}

/// Drop bulky string arguments from an older tool call. Write contents are
/// already persisted in the workspace, so the path is the recovery handle.
pub(crate) fn omit_call_arguments(call: &mut Call) {
    if call.arguments.len() <= ARGUMENT_FIELD {
        return;
    }
    match serde_json::from_str::<Value>(&call.arguments) {
        Ok(Value::Object(mut map)) => {
            for value in map.values_mut() {
                if let Value::String(text) = value
                    && text.len() > ARGUMENT_FIELD
                {
                    *value = json!(format!(
                        "{}… [older argument: {} bytes omitted from context]",
                        clip(text, 160),
                        text.len()
                    ));
                }
            }
            call.arguments = Value::Object(map).to_string();
        }
        _ => {
            call.arguments = json!({
                "omitted_argument_bytes": call.arguments.len(),
                "excerpt": clip(&call.arguments, 160),
            })
            .to_string();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_log() -> String {
        let mut lines: Vec<String> = (0..400).map(|i| format!("compiling crate {i}")).collect();
        lines[200] = "error[E0308]: mismatched types --> src/a.rs:31:21".into();
        lines.push("error: could not compile `fixture`".into());
        lines.join("\n")
    }

    #[test]
    fn compression_keeps_head_tail_and_failures() {
        let text = compress_text(&build_log(), 2_000);
        assert!(text.len() < 2_600, "{}", text.len());
        assert!(text.starts_with("compiling crate 0\n"));
        assert!(text.contains("error[E0308]: mismatched types"));
        assert!(text.trim_end().ends_with("could not compile `fixture`"));
        assert!(text.contains("lines omitted"));
    }

    #[test]
    fn digest_preserves_small_fields_and_artifacts() {
        let output = json!({"ok":false,"exit_code":101,"stdout":build_log(),"stderr":"",
            "artifact_files":["file-1"],"task_id":"t1"});
        let digest = digest_output(&output, 4_096, Some(42));
        assert_eq!(digest["exit_code"], 101);
        assert_eq!(digest["artifact_files"], json!(["file-1"]));
        assert_eq!(digest["task_id"], "t1");
        assert!(digest["stdout"].as_str().unwrap().contains("E0308"));
        assert!(digest["context_digest"]["recall"].as_str().unwrap().contains("message_seq=42"));
        assert!(digest.to_string().len() < 5_000);
        let small = json!({"ok":true});
        assert_eq!(digest_output(&small, 4_096, Some(1)), small);
    }

    #[test]
    fn digest_compresses_read_file_lines_array_and_keeps_sha256() {
        let mut lines: Vec<String> = (1..=400).map(|i| format!("let line_{i} = {i};")).collect();
        lines[200] = "// TODO: error handling for token refresh".into();
        let sha = "a".repeat(64);
        let output = json!({
            "ok": true,
            "path": "src/auth.rs",
            "start_line": 1,
            "total_lines": 400,
            "sha256": sha,
            "lines": lines,
        });
        let digest = digest_output(&output, 3_000, Some(15));
        assert_eq!(digest["path"], "src/auth.rs");
        assert_eq!(digest["sha256"], sha);
        let text = digest["lines"].as_str().expect("compressed lines text");
        assert!(text.contains("let line_1 = 1;"));
        assert!(text.contains("error handling for token refresh"));
        assert!(text.contains("let line_400 = 400;"));
        assert!(digest.to_string().len() < 4_000);
    }

    #[test]
    fn masking_keeps_failure_signals() {
        let output = json!({"ok":false,"exit_code":101,"stdout":build_log(),"stderr":"warning: unused\nfinal line"});
        let masked = mask_output("run_command", &output, 7);
        assert_eq!(masked["context_masked"], true);
        assert_eq!(masked["exit_code"], 101);
        let signals = masked["signal_lines"].to_string();
        assert!(signals.contains("E0308"));
        assert!(signals.contains("final line"));
        assert!(masked.to_string().len() < 2_500);
        let passed = mask_output("read_file", &json!({"ok":true,"text":"x".repeat(9_000)}), 8);
        assert!(passed.get("signal_lines").is_none());
        assert!(passed.to_string().len() < 300);
    }

    #[test]
    fn omitted_arguments_stay_valid_json() {
        let mut call = Call {
            id: "c".into(),
            name: "write_file".into(),
            arguments: json!({"path":"src/a.rs","text":"x".repeat(5_000)}).to_string(),
        };
        omit_call_arguments(&mut call);
        let value: Value = serde_json::from_str(&call.arguments).unwrap();
        assert_eq!(value["path"], "src/a.rs");
        assert!(value["text"].as_str().unwrap().contains("5000 bytes omitted"));
    }
}
