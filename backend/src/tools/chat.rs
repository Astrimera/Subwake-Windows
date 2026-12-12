use crate::error::{Fault, Result};
use crate::store::{ChatFilter, Store};
use crate::types::{Chat, Run};
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum ChatAccess {
    Global,
    Family,
    ManagedProject,
}

impl ChatAccess {
    pub(crate) async fn search(self, store: &Store, chat: &Chat, args: &Value) -> Result<Value> {
        let project = match self {
            Self::Family => chat.project_id.as_deref(),
            _ => args["project"].as_str(),
        };
        let page = store
            .find_chats(ChatFilter {
                project,
                search: args["search"].as_str().unwrap_or_default(),
                archived: args["archived"].as_bool().unwrap_or(false),
                limit: Some(32),
                cursor: args["cursor"].as_str(),
                scope: (self == Self::Family).then_some(&chat.id),
                managed_by: (self == Self::ManagedProject).then_some(&chat.id),
                active_only: args["active_only"].as_bool().unwrap_or(false),
                ..Default::default()
            })
            .await?;
        if self == Self::ManagedProject {
            let chats: Vec<_> = page.rows.iter().map(|row| json!({
                "id":row.chat.id,"title":row.chat.title,"kind":row.chat.kind,"mode":row.chat.mode,
                "parent_id":row.chat.parent_id,"project_id":row.chat.project_id,"archived":row.chat.archived,
                "run_state":row.run_state,"updated_at":row.chat.updated_at,"is_self":row.chat.id == chat.id
            })).collect();
            return Ok(json!({"ok":true,"chats":chats,"next_cursor":page.next_cursor}));
        }
        Ok(json!({"ok":true,"chats":page.rows,"next_cursor":page.next_cursor}))
    }

    pub(crate) async fn read_chat(
        self,
        store: &Store,
        chat: &Chat,
        args: &Value,
    ) -> Result<Value> {
        let id = args["chat_id"].as_str().unwrap_or(&chat.id);
        let target = match self {
            Self::ManagedProject => store.managed_chat(&chat.id, id).await?,
            _ => store.chat(id).await?,
        };
        if self == Self::Family
            && target.id != chat.id
            && target.parent_id.as_deref() != Some(&chat.id)
        {
            return Err(Fault::missing("accessible chat"));
        }
        if let Some(seq) = args["message_seq"].as_i64() {
            let mut message = store.message(&target.id, seq).await?;
            crate::store::credentials::redact_item_secrets(&mut message.item);
            let (role, text, searchable) = match &message.item {
                crate::types::Item::User { text, .. } => ("user", text.clone(), text.clone()),
                crate::types::Item::Assistant { text, .. } => {
                    ("assistant", text.clone(), text.clone())
                }
                crate::types::Item::Notice { text } => ("notice", text.clone(), text.clone()),
                crate::types::Item::Tool { output, .. } => {
                    ("tool", output.to_string(), searchable_tool_output(output))
                }
            };
            let page = 12 * 1024;
            if let Some(pattern) = args["pattern"].as_str().filter(|value| !value.trim().is_empty()) {
                let (matches, excerpt) = matching_lines(&searchable, pattern, page);
                return Ok(json!({"ok":true,"chat_id":target.id,"seq":seq,"role":role,
                    "pattern":pattern,"matches":matches,"text":excerpt,"total_bytes":text.len()}));
            }
            let requested = if args["tail"].as_bool() == Some(true) && args["offset"].is_null() {
                text.len().saturating_sub(page)
            } else {
                args["offset"].as_u64().unwrap_or(0).min(text.len() as u64) as usize
            };
            let start = text.floor_char_boundary(requested);
            let end = text.floor_char_boundary((start + page).min(text.len()));
            return Ok(
                json!({"ok":true,"chat_id":target.id,"seq":seq,"role":role,"text":&text[start..end],
                "offset":start,"next_offset":(end<text.len()).then_some(end),"total_bytes":text.len()}),
            );
        }
        let limit = args["limit"].as_i64().unwrap_or(16).clamp(1, 30);
        let include_notices = args["include_notices"].as_bool().unwrap_or(false);
        let (messages, has_more) = store
            .visible_messages(&target.id, args["before_seq"].as_i64(), limit, include_notices)
            .await?;
        let run_state = store.chat_run_state(&target.id).await?;
        let oldest_seq = messages.first().map(|m| m.seq);
        let mut result = Vec::new();
        for message in messages {
            let item = match message.item {
                crate::types::Item::User { text, .. } => {
                    json!({"role":"user","text":clip(text.trim(), 2500)})
                }
                crate::types::Item::Assistant { text, .. } => {
                    json!({"role":"assistant","text":clip(text.trim(), 2500)})
                }
                crate::types::Item::Notice { text } => {
                    json!({"role":"notice","text":clip(text.trim(), 2500)})
                }
                _ => continue,
            };
            result.push(json!({"seq":message.seq,"item":item}));
        }
        Ok(json!({
            "ok": true,
            "chat_id": target.id,
            "title": target.title,
            "project_id": target.project_id,
            "mode": target.mode,
            "run_state": run_state,
            "has_more": has_more,
            "oldest_seq": oldest_seq,
            "messages": result,
        }))
    }
}

pub(crate) const MANAGER_HINT: &str = "You are the registered project manager. Use search_chats (active_only=true for ongoing work) and read_chat for the status and history of this project's conversations, including independently created chats. Use follow_up_chat with the exact chat_id to send instructions now or queue a separate next_turn. For conditional monitoring, use schedule_followup with the target chat_id and condition in the reason, then read the chat again on wakeup.";

pub(crate) async fn project_follow_up(
    store: &Store,
    run: &Run,
    call_id: &str,
    args: Value,
) -> Result<Value> {
    let message = serde_json::from_value(args)
        .map_err(|e| Fault::invalid(format!("invalid project follow-up: {e}")))?;
    store.message_project_chat(run, call_id, message).await
}

pub(crate) async fn project_recheck(
    store: &Store,
    run: &Run,
    call_id: &str,
    args: Value,
) -> Result<Value> {
    if args.get("responsibility_id").is_some() {
        return Err(Fault::invalid(
            "a project recheck runs in the manager's own chat",
        ));
    }
    store.schedule_project_followup(run, call_id, args).await
}

fn clip(value: &str, count: usize) -> String {
    value.chars().take(count).collect()
}

/// Format structured tool outputs into line-oriented text for `pattern` search,
/// expanding string arrays (such as `read_file`'s `lines`) and multiline fields.
fn searchable_tool_output(output: &Value) -> String {
    let Some(map) = output.as_object() else {
        return output.to_string();
    };
    let mut out = String::new();
    for (key, value) in map {
        match value {
            Value::String(text) => {
                out.push_str(&format!("[{key}]\n{text}\n"));
            }
            Value::Array(items) if items.iter().all(Value::is_string) => {
                out.push_str(&format!("[{key}]\n"));
                for item in items.iter().filter_map(Value::as_str) {
                    out.push_str(item);
                    out.push('\n');
                }
            }
            other => {
                out.push_str(&format!("{key}: {other}\n"));
            }
        }
    }
    out
}

/// Lines containing `pattern` (case-insensitive) with two lines of context,
/// numbered from 1, within about `limit` bytes.
fn matching_lines(text: &str, pattern: &str, limit: usize) -> (usize, String) {
    let normalized = text.replace("\\n", "\n");
    let lines: Vec<&str> = normalized.lines().collect();
    let needle = pattern.to_lowercase();
    let mut matches = 0;
    let mut out = String::new();
    let mut next = 0;
    for (index, line) in lines.iter().enumerate() {
        if !line.to_lowercase().contains(&needle) {
            continue;
        }
        matches += 1;
        if out.len() >= limit {
            continue;
        }
        let from = index.saturating_sub(2).max(next);
        if from > next && !out.is_empty() {
            out.push_str("…\n");
        }
        let to = (index + 3).min(lines.len());
        for (number, context) in lines.iter().enumerate().take(to).skip(from) {
            out.push_str(&format!("{}: {}\n", number + 1, clip(context, 400)));
        }
        next = to;
    }
    (matches, out)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    #[test]
    fn matching_lines_returns_numbered_context() {
        let text = (1..=20)
            .map(|i| if i == 10 { "error[E0308]: mismatched".to_owned() } else { format!("line {i}") })
            .collect::<Vec<_>>()
            .join("\n");
        let (matches, excerpt) = super::matching_lines(&text, "E0308", 4096);
        assert_eq!(matches, 1);
        assert_eq!(excerpt, "8: line 8\n9: line 9\n10: error[E0308]: mismatched\n11: line 11\n12: line 12\n");
    }

    #[test]
    fn searchable_tool_output_expands_lines_array_and_stderr() {
        let output = json!({
            "ok": true,
            "path": "src/main.rs",
            "lines": ["fn a() {}", "fn target_fn() {}", "fn b() {}"]
        });
        let text = super::searchable_tool_output(&output);
        let (matches, excerpt) = super::matching_lines(&text, "target_fn", 4096);
        assert_eq!(matches, 1);
        assert!(excerpt.contains("fn a() {}"));
        assert!(excerpt.contains("fn target_fn() {}"));
        assert!(excerpt.contains("fn b() {}"));
    }
}
