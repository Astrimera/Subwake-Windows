use super::digest::digest_output;
use crate::error::Result;
use crate::types::{Item, Message};
use std::collections::BTreeSet;

pub(super) struct Group {
    pub first: i64,
    pub items: Vec<Item>,
    /// Source message sequence of each item, used as a recovery handle.
    pub seqs: Vec<i64>,
    pub bytes: usize,
}

/// How large tool outputs are reduced before they enter the working context.
#[derive(Clone, Copy)]
pub(super) enum Bound {
    /// Share of the request budget. The cap varies with the budget.
    Budget(usize),
    /// A fixed cap, so the rendered prefix stays byte-stable between requests.
    Fixed(usize),
}

impl Group {
    fn new(first: i64, item: Item) -> Self {
        Self {
            first,
            items: vec![item],
            seqs: vec![first],
            bytes: 0,
        }
    }

    fn push(&mut self, seq: i64, item: Item) {
        self.items.push(item);
        self.seqs.push(seq);
    }

    fn size_and_bound_tools(&mut self, bound: Bound) -> Result<()> {
        let cap = match bound {
            Bound::Budget(budget) => {
                let count = self
                    .items
                    .iter()
                    .filter(|item| matches!(item, Item::Tool { .. }))
                    .count();
                (budget / (2 * count.max(1))).clamp(384, 32 * 1024)
            }
            Bound::Fixed(cap) => cap,
        };
        for (item, seq) in self.items.iter_mut().zip(&self.seqs) {
            if let Item::Tool { output, .. } = item {
                *output = digest_output(output, cap, Some(*seq));
            }
        }
        self.bytes = self.items.iter().map(item_content_bytes).sum();
        Ok(())
    }
}

/// Approximate token-bearing byte size of an item, excluding opaque provider
/// envelopes such as Responses encrypted reasoning ciphertext (which can be
/// tens of kilobytes of base64 for a small number of reasoning tokens).
pub(crate) fn item_content_bytes(item: &Item) -> usize {
    match item {
        Item::User {
            text,
            files,
            injected_prefix,
        } => {
            text.len()
                + injected_prefix.as_deref().map_or(0, str::len)
                + files.len() * 64
                + 32
        }
        Item::Assistant { text, calls, .. } => {
            let call_bytes: usize = calls
                .iter()
                .map(|call| call.id.len() + call.name.len() + call.arguments.len() + 64)
                .sum();
            // Text and tool calls are separate Responses input items.
            text.len() + call_bytes + if text.is_empty() { 16 } else { 96 }
        }
        Item::Tool {
            call_id,
            name,
            output,
        } => {
            // Structured output is a JSON string inside the wire envelope.
            // Captures also carry an attachment message or an omission note.
            // Charge the same framing cost either way, so an image rotation
            // cannot move the text-history boundary by itself.
            let json = output.to_string();
            let escapes = json.bytes().filter(|ch| matches!(ch, b'"' | b'\\')).count();
            let media = if crate::files::context::is_capture(name)
                && output["artifact_files"].as_array().is_some_and(|ids| !ids.is_empty())
            {
                164
            } else {
                0
            };
            call_id.len() + name.len() + json.len() + escapes + 56 + media
        }
        Item::Notice { text } => text.len() + 48,
    }
}

struct Exchange {
    group: Group,
    run_id: Option<String>,
    waiting: BTreeSet<String>,
    notices: Vec<(i64, Item)>,
}

impl Exchange {
    fn finish(mut self) -> Group {
        if !self.waiting.is_empty() {
            let mut first = self.group.items.remove(0);
            if let Item::Assistant {
                calls,
                provider_items,
                ..
            } = &mut first
            {
                calls.clear();
                provider_items.clear();
            }
            self.group.items = vec![
                first,
                Item::Notice {
                    text: format!(
                        "Tool exchange at message #{} is incomplete. Check chat history for any recorded results before retrying.",
                        self.group.first
                    ),
                },
            ];
            self.group.seqs = vec![self.group.first, self.group.first];
        }
        for (seq, notice) in self.notices {
            self.group.push(seq, notice);
        }
        self.group
    }
}

// Keep an exchange and any interleaved notices on the same side of a checkpoint.
pub(super) fn group_messages(
    messages: Vec<Message>,
    budget: usize,
    rebuild_responses_through: i64,
) -> Result<Vec<Group>> {
    group_with(messages, rebuild_responses_through, Bound::Budget(budget))
}

pub(super) fn group_with(
    messages: Vec<Message>,
    rebuild_responses_through: i64,
    bound: Bound,
) -> Result<Vec<Group>> {
    let mut groups = Vec::new();
    let mut active = None::<Exchange>;
    for Message {
        seq,
        run_id,
        mut item,
        ..
    } in messages
    {
        if let Item::Assistant { provider_items, .. } = &mut item
            && seq <= rebuild_responses_through
        {
            // The previous request used a different prefix. Keep replayable calls
            // and text, without Responses' old opaque reasoning envelopes.
            provider_items.retain(|entry| entry["wire"] != "responses");
        }
        match &item {
            Item::Tool { call_id, .. } => {
                if let Some(exchange) = &mut active
                    && exchange.run_id == run_id
                    && exchange.waiting.remove(call_id)
                {
                    exchange.group.push(seq, item);
                    if exchange.waiting.is_empty() {
                        groups.push(active.take().unwrap().finish());
                    }
                }
                continue;
            }
            Item::Notice { .. } if active.is_some() => {
                active.as_mut().unwrap().notices.push((seq, item));
                continue;
            }
            _ => {}
        }
        if let Some(exchange) = active.take() {
            groups.push(exchange.finish());
        }
        if let Item::Assistant { calls, .. } = &item
            && !calls.is_empty()
        {
            active = Some(Exchange {
                waiting: calls.iter().map(|call| call.id.clone()).collect(),
                group: Group::new(seq, item),
                run_id,
                notices: vec![],
            });
        } else {
            groups.push(Group::new(seq, item));
        }
    }
    if let Some(exchange) = active {
        groups.push(exchange.finish());
    }
    for group in &mut groups {
        group.size_and_bound_tools(bound)?;
    }
    Ok(groups)
}

/// Reduce a tool output for the compactor's input. The record keeps its head,
/// its tail and failure lines instead of only a leading preview.
pub(super) fn trim_tool_output(output: &mut serde_json::Value, cap: usize) -> Result<()> {
    *output = digest_output(output, cap, None);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Call;
    use serde_json::json;

    fn message(seq: i64, run_id: &str, item: Item) -> Message {
        Message {
            seq,
            chat_id: "fixture".into(),
            run_id: Some(run_id.into()),
            item,
            created_at: 0,
        }
    }

    fn assistant_call() -> Item {
        Item::Assistant {
            text: String::new(),
            calls: vec![Call {
                id: "call".into(),
                name: "read_file".into(),
                arguments: "{}".into(),
            }],
            provider_items: vec![json!({"wire":"responses","items":[{"type":"reasoning"}]})],
        }
    }

    #[test]
    fn interleaved_notice_stays_with_its_tool_exchange_after_prefix_replacement() -> Result<()> {
        let groups = group_messages(
            vec![
                message(1, "run", assistant_call()),
                message(
                    2,
                    "run",
                    Item::Notice {
                        text: "Child replied.".into(),
                    },
                ),
                message(
                    3,
                    "run",
                    Item::Tool {
                        call_id: "call".into(),
                        name: "read_file".into(),
                        output: json!({"ok":true}),
                    },
                ),
            ],
            40_000,
            3,
        )?;
        assert_eq!(groups.len(), 1);
        assert!(matches!(
            &groups[0].items[..],
            [Item::Assistant { calls, provider_items, .. }, Item::Tool { .. }, Item::Notice { .. }]
                if calls.len() == 1 && provider_items.is_empty()
        ));
        Ok(())
    }

    #[test]
    fn incomplete_exchange_cannot_hide_a_later_user_message() -> Result<()> {
        let groups = group_messages(
            vec![
                message(1, "cancelled", assistant_call()),
                message(
                    2,
                    "new",
                    Item::User {
                        text: "Resume".into(),
                        files: vec![],
                        injected_prefix: None,
                    },
                ),
            ],
            40_000,
            0,
        )?;
        assert_eq!(groups.len(), 2);
        assert!(matches!(
            &groups[0].items[..],
            [Item::Assistant { calls, provider_items, .. }, Item::Notice { .. }]
                if calls.is_empty() && provider_items.is_empty()
        ));
        assert!(matches!(&groups[1].items[..], [Item::User { text, .. }] if text == "Resume"));
        Ok(())
    }
}
