//! History adapters shared by cold replay, compaction and normal requests.
use super::truncate::{TruncationPolicy, truncate_text};
use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::Item;
use serde_json::{Value, json};
use std::collections::HashMap;

/// Use the same visibility and redaction rules as normal history replay.
/// Never use the caller's chat ID, or expose provider replay data.
pub(super) async fn read_tool(store: &Store, chat: &str, args: &Value) -> Result<Value> {
    let seq = args["message_seq"]
        .as_i64()
        .filter(|n| *n > 0 && *n < i64::MAX)
        .ok_or_else(|| Fault::invalid("expected a positive message_seq"))?;
    let offset = args
        .get("offset")
        .map_or(Some(0), Value::as_u64)
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| Fault::invalid("invalid offset"))?;
    let missing = || Fault::invalid("tool result unavailable in this chat");
    let row = store
        .message_range_asc(chat, seq - 1, seq + 1, 1)
        .await?
        .pop()
        .ok_or_else(missing)?;
    let Item::Tool { name, output, .. } = row.item else {
        return Err(missing());
    };
    let value = output
        .pointer("/__codex_wire_item/output")
        .or_else(|| output.get("output"))
        .or_else(|| output.get("__codex_text"))
        .unwrap_or(&output);
    let text = output_text(value);
    let text = crate::store::secret_history::scrub_inline_secrets(&text).unwrap_or(text);
    const PAGE: usize = 6000;
    let mut chars = text.chars().skip(offset);
    let excerpt: String = chars.by_ref().take(PAGE).collect();
    let next = chars.next().map(|_| offset + PAGE);
    Ok(
        json!({"message_seq":seq, "tool":name, "ok":output["ok"], "text":excerpt, "next_offset":next}),
    )
}

fn output_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(parts)
            if parts.iter().any(|part| {
                matches!(part["type"].as_str(), Some("input_text" | "input_image"))
            }) =>
        {
            parts
                .iter()
                .filter_map(|part| part["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        }
        _ => value.to_string(),
    }
}

/// Shorten only the replay copy. Keep both ends (including errors and exit
/// status) and a stable reference back to the full persisted result.
pub(super) fn shorten_output(item: &mut Value, tokens: usize, source: Option<(i64, Option<bool>)>) {
    if !matches!(
        item["type"].as_str(),
        Some("function_call_output" | "custom_tool_call_output")
    ) {
        return;
    }
    let raw = &item["output"];
    if raw.as_str().is_some_and(|s| s.len() <= tokens * 4) {
        return;
    }
    // Keep the small attachment handle through cold-start paging. Dropping
    // a few old handles at the 48-row archive edge shifts every later batch.
    // Summary requests still receive text only.
    let capture = source.and_then(|_| {
        raw.as_array()?.iter().find(|p| super::media::is_reference(p)).cloned()
    });
    if capture.is_some() && output_text(raw).len() <= tokens * 4 {
        return;
    }
    let text = truncate_text(&output_text(raw), TruncationPolicy::Tokens(tokens));
    let label = if let Some((seq, ok)) = source {
        let status = match ok {
            Some(true) => "ok",
            Some(false) => "failed",
            None => "unknown",
        };
        format!(
            "[Historical excerpt, {status}. Use read_history with message_seq={seq} for details.]"
        )
    } else {
        "[Excerpt for summarization]".to_owned()
    };
    let excerpt = format!("{label}\n{text}");
    item["output"] = match capture {
        Some(image) => json!([{"type":"input_text","text":excerpt}, image]),
        None => Value::String(excerpt),
    };
}

/// Stored tool outputs can keep their original wire type even if the
/// corresponding assistant was rebuilt from a provider-neutral call.
pub(super) fn align_tools(items: &mut [Value], search: bool) {
    let mut calls = HashMap::new();
    for index in 0..items.len() {
        let item = &items[index];
        let Some(id) = item["call_id"].as_str() else {
            continue;
        };
        match item["type"].as_str() {
            Some(
                "function_call" | "custom_tool_call" | "tool_search_call" | "local_shell_call",
            ) => {
                calls.insert(id.to_owned(), index);
            }
            Some("function_call_output" | "custom_tool_call_output" | "tool_search_output") => {
                let Some(i) = calls.remove(id) else { continue };
                let (prior, tail) = items.split_at_mut(index);
                let call = &mut prior[i];
                let result = &mut tail[0];
                let discovery = call["type"] == "tool_search_call"
                    || (call["name"] == "tool_search" && result["type"] == "tool_search_output");
                if search && discovery && result["type"] == "tool_search_output" {
                    if call["type"] != "tool_search_call" {
                        let args = call["arguments"]
                            .as_str()
                            .and_then(|s| serde_json::from_str::<Value>(s).ok())
                            .unwrap_or_else(|| json!({}));
                        *call = json!({"type":"tool_search_call","call_id":call["call_id"],
                            "execution":"client","status":"completed","arguments":args});
                    }
                    continue;
                }
                if call["type"] == "tool_search_call" {
                    let args = call["arguments"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| call["arguments"].to_string());
                    *call = json!({"type":"function_call","name":"tool_search",
                        "call_id":call["call_id"],"arguments":args});
                }
                if result["type"] == "tool_search_output" {
                    *result = json!({"type":"function_call_output","call_id":result["call_id"],
                        "output":result["tools"].to_string()});
                }
                let expected = if call["type"] == "custom_tool_call" {
                    "custom_tool_call_output"
                } else {
                    "function_call_output"
                };
                if result["type"] != expected {
                    result["type"] = json!(expected);
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repairs_parallel_discovery_and_patch_pairs_on_both_wires() {
        let mut items = vec![
            json!({"type":"function_call","name":"tool_search","call_id":"s","arguments":"{\"query\":\"find\"}"}),
            json!({"type":"custom_tool_call","name":"apply_patch","call_id":"p","input":"patch"}),
            json!({"type":"function_call_output","call_id":"p","output":"ok"}),
            json!({"type":"tool_search_output","call_id":"s","tools":[{"name":"found"}]}),
        ];
        align_tools(&mut items, true);
        assert_eq!(items[0]["type"], "tool_search_call");
        assert_eq!(items[0]["arguments"]["query"], "find");
        assert_eq!(items[2]["type"], "custom_tool_call_output");
        assert_eq!(items[3]["type"], "tool_search_output");
        align_tools(&mut items, false);
        assert_eq!(items[0]["type"], "function_call");
        assert_eq!(items[0]["arguments"], "{\"query\":\"find\"}");
        assert_eq!(items[3]["type"], "function_call_output");
        assert!(items[3]["output"].as_str().unwrap().contains("found"));
    }

    #[tokio::test]
    async fn excerpts_are_addressable_only_in_the_current_chat() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::open(root.path().to_path_buf()).await?;
        let chat = store
            .create_chat(crate::store::NewChat {
                mode: crate::store::ChatMode::Quick,
                ..Default::default()
            })
            .await?;
        let text = format!("head{}tail", "雪".repeat(6000));
        let mut wire = json!({"type":"function_call_output","output":text});
        let seq: i64 = sqlx::query_scalar(
            "INSERT INTO messages(chat_id,item,created_at) VALUES (?,?,1) RETURNING seq",
        )
        .bind(&chat.id)
        .bind(
            json!({"type":"tool","name":"exec_command","call_id":"c",
                "output":{"ok":false,"__codex_wire_item":wire}})
            .to_string(),
        )
        .fetch_one(&store.pool)
        .await?;
        shorten_output(&mut wire, 128, Some((seq, Some(false))));
        let short = wire["output"].as_str().unwrap();
        assert!(short.contains(&format!("message_seq={seq}")) && short.contains("failed"));
        assert!(short.contains("head") && short.ends_with("tail") && short.len() < 1024);
        let mut args = json!({"chat_id":chat.id,"message_seq":seq});
        assert!(read_tool(&store, "other", &args).await.is_err());
        let first = read_tool(&store, &chat.id, &args).await?;
        args["offset"] = first["next_offset"].clone();
        let last = read_tool(&store, &chat.id, &args).await?;
        assert!(last["next_offset"].is_null());
        assert_eq!(
            first["text"].as_str().unwrap().to_owned() + last["text"].as_str().unwrap(),
            text
        );
        Ok(())
    }
}
