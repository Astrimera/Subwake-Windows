use super::Service;
use crate::error::{Fault, Result};
use crate::provider::RegistryReply;
use crate::types::{Chat, Item, Message};
use std::collections::BTreeSet;

struct Group {
    first: i64,
    entries: Vec<Item>,
}

impl Service {
    pub(super) async fn history(
        &self,
        chat: &Chat,
        budget: usize,
        selected: &RegistryReply,
    ) -> Result<Vec<Item>> {
        let messages = self.store.messages(&chat.id, None, 300).await?;
        let mut groups = groups(messages);
        for group in &mut groups {
            let tool_count = group.entries.len().saturating_sub(1).max(1);
            let cap = (budget / (2 * tool_count)).clamp(384, 32 * 1024);
            for item in &mut group.entries {
                if let Item::Tool { output, .. } = item {
                    let rendered = serde_json::to_string(output)?;
                    if rendered.len() > cap {
                        let preview = &rendered[..rendered.floor_char_boundary(cap / 2)];
                        let files = output.get("artifact_files").cloned();
                        let task_id = output.get("task_id").cloned();
                        *output = serde_json::json!({"context_truncated":true,"preview":preview,"artifact_files":files,"task_id":task_id});
                    }
                }
            }
        }
        let mut fit = groups.len();
        let mut used = 0;
        for (index, group) in groups.iter().enumerate().rev() {
            let size = serde_json::to_vec(&group.entries)?.len();
            if used + size > budget.saturating_sub(1800) && fit != groups.len() {
                break;
            }
            if size > budget.saturating_add(4 * 1024) && fit == groups.len() {
                return Err(Fault::invalid(
                    "recent message or tool batch exceeds this model's context; choose a larger context model",
                ));
            }
            used += size;
            fit = index;
        }
        let mut retained = groups.split_off(fit);
        let mut history = vec![];
        if let Some(first) = retained.iter().map(|g| g.first).min()
            && let Some(summary) = self.context_summary(&chat.id, first, selected).await?
            && !summary.is_empty()
        {
            history.push(Item::Notice {
                text: format!(
                    "Earlier context summary. Verify details against chat history.\n{summary}"
                ),
            });
        }
        for group in &mut retained {
            history.append(&mut group.entries);
        }
        Ok(history)
    }
}

// Keep a complete function exchange together. Asynchronous task notices are
// emitted after its tool results in provider input, while UI order stays intact.
fn groups(messages: Vec<Message>) -> Vec<Group> {
    let mut result = Vec::new();
    let mut active = None::<(Group, BTreeSet<String>)>;
    let mut notices = Vec::new();
    for message in messages {
        let seq = message.seq;
        if let Some((group, pending)) = &mut active {
            if let Item::Tool { call_id, .. } = &message.item {
                if pending.remove(call_id) {
                    group.entries.push(message.item);
                }
            } else {
                notices.push(Group {
                    first: seq,
                    entries: vec![message.item],
                });
            }
            if pending.is_empty() {
                result.push(active.take().unwrap().0);
                result.append(&mut notices);
            }
            continue;
        }
        match &message.item {
            Item::Assistant { calls, .. } if !calls.is_empty() => {
                let pending = calls.iter().map(|call| call.id.clone()).collect();
                active = Some((
                    Group {
                        first: seq,
                        entries: vec![message.item],
                    },
                    pending,
                ));
            }
            Item::Tool { .. } => {}
            _ => result.push(Group {
                first: seq,
                entries: vec![message.item],
            }),
        }
    }
    result
}
