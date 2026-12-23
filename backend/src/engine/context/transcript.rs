use super::HISTORY_PAGE;
use super::groups::trim_tool_output;
use crate::error::Result;
use crate::types::{Item, Message};

const RECORD_BYTES: usize = 8 * 1024;
const MIN_RECORD_BYTES: usize = 256;
const EXCERPT: &str = " … [excerpt; retrieve by message number] … ";

pub(super) struct Page {
    pub count: usize,
    pub through: i64,
    pub text: String,
}

// The checkpoint must never land in the middle of a parallel exchange. A
// notice can occur between a call and its results. The extra probe row tells
// us when more records exist beyond the requested page.
fn prefix_len(messages: &[Message], budget: usize) -> usize {
    let count = messages
        .len()
        .min(HISTORY_PAGE as usize)
        .min(budget / MIN_RECORD_BYTES);
    if count == messages.len() {
        return count;
    }
    let prior = &messages[..count];
    let Some(i) = prior
        .iter()
        .rposition(|msg| !matches!(msg.item, Item::Tool { .. } | Item::Notice { .. }))
    else {
        return count;
    };
    if let Item::Assistant { calls, .. } = &prior[i].item
        && calls.iter().any(|call| {
            !prior[i + 1..].iter().any(|msg| {
                msg.run_id == prior[i].run_id
                    && matches!(&msg.item, Item::Tool {call_id, ..} if call_id == &call.id)
            })
        })
    {
        return i;
    }
    count
}

fn record(item: &Item) -> Result<String> {
    Ok(match item {
        Item::Assistant { text, calls, .. } => serde_json::to_string(&Item::Assistant {
            text: text.clone(),
            calls: calls.clone(),
            provider_items: Vec::new(),
        })?,
        Item::Tool { .. } => {
            let mut item = item.clone();
            if let Item::Tool { output, .. } = &mut item {
                trim_tool_output(output, RECORD_BYTES / 2)?;
            }
            serde_json::to_string(&item)?
        }
        _ => serde_json::to_string(item)?,
    })
}

fn excerpt(text: &str, room: usize) -> String {
    if text.len() <= room {
        return text.to_owned();
    }
    let usable = room.saturating_sub(EXCERPT.len());
    let head = text.floor_char_boundary(usable * 2 / 3);
    let tail = text.ceil_char_boundary(text.len() - usable / 3);
    format!("{}{}{}", &text[..head], EXCERPT, &text[tail..])
}

/// Cover a continuous prefix, including the oldest instruction. Reserve an
/// excerpt for every record, then give spare space to user inputs first.
/// The caller may advance through exactly this page and no further.
pub(super) fn page(messages: &[Message], budget: usize) -> Result<Option<Page>> {
    let count = prefix_len(messages, budget);
    if count == 0 {
        return Ok(None);
    }
    let messages = &messages[..count];
    let mut records = Vec::with_capacity(count);
    let mut available = budget;
    for msg in messages {
        let header = format!("#{} ", msg.seq);
        let text = excerpt(&record(&msg.item)?, RECORD_BYTES);
        let room = text.len().min(MIN_RECORD_BYTES - header.len() - 1);
        available -= header.len() + room + 1;
        records.push((header, text, room));
    }
    // Distribute room evenly among long records in each class. Reclaim
    // leftover bytes from short records before clipping longer ones.
    for users in [true, false] {
        let mut order: Vec<_> = (0..count)
            .filter(|&i| matches!(messages[i].item, Item::User { .. }) == users)
            .collect();
        order.sort_unstable_by_key(|&i| records[i].1.len());
        let mut left = order.len();
        for i in order {
            let (_, text, room) = &mut records[i];
            let grant = (available / left).min(text.len() - *room);
            *room += grant;
            available -= grant;
            left -= 1;
        }
    }
    let mut text = String::new();
    for (header, record, room) in records {
        text.push_str(&header);
        text.push_str(&excerpt(&record, room));
        text.push('\n');
    }
    debug_assert!(text.len() <= budget);
    Ok(Some(Page {
        count,
        through: messages[count - 1].seq,
        text,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Call;
    use serde_json::json;

    fn row(seq: i64, item: Item) -> Message {
        Message {
            seq,
            item,
            chat_id: "fixture".into(),
            run_id: Some("run".into()),
            created_at: 0,
        }
    }

    #[test]
    fn large_pages_never_claim_skipped_rows_and_keep_both_ends() -> anyhow::Result<()> {
        let mut messages = vec![row(
            2,
            Item::User {
                text: "ORIGINAL INSTRUCTION".into(),
                files: vec![],
                injected_prefix: None,
            },
        )];
        for i in 1..=300 {
            messages.push(row(
                2 + i * 3,
                Item::Assistant {
                    text: format!("start-{i} {} end-{i}", "例子".repeat(2000)),
                    calls: vec![],
                    provider_items: vec![json!({"private":"opaque-fixture"})],
                },
            ));
        }
        let p = page(&messages, 128 * 1024)?.unwrap();
        assert_eq!(p.count, 300);
        assert_eq!(p.through, messages[p.count - 1].seq);
        assert!(p.text.starts_with("#2 ") && p.text.contains("ORIGINAL INSTRUCTION"));
        assert!(!p.text.contains("opaque-fixture"));
        assert!(p.text.len() <= 128 * 1024);
        for i in 1..300 {
            assert!(p.text.contains(&format!("#{} ", messages[i].seq)));
            assert!(p.text.contains(&format!("start-{i} ")));
            assert!(p.text.contains(&format!(" end-{i}")));
        }
        assert!(!p.text.contains("start-300 "));
        let small = page(&messages, 1024)?.unwrap();
        assert_eq!(small.count, 4);
        assert_eq!(small.through, messages[3].seq);
        assert!(page(&messages, 80)?.is_none());
        Ok(())
    }

    #[test]
    fn compactor_advances_only_past_whole_parallel_exchanges() -> anyhow::Result<()> {
        let calls = ["a", "b"].map(|id| Call {
            id: id.into(),
            name: "read".into(),
            arguments: "{}".into(),
        });
        let messages = vec![
            row(
                10,
                Item::Notice {
                    text: "start".into(),
                },
            ),
            row(
                11,
                Item::Assistant {
                    text: String::new(),
                    calls: calls.to_vec(),
                    provider_items: vec![],
                },
            ),
            row(
                12,
                Item::Tool {
                    call_id: "b".into(),
                    name: "read".into(),
                    output: json!({"ok":true}),
                },
            ),
            row(
                13,
                Item::Notice {
                    text: "steer".into(),
                },
            ),
            row(
                14,
                Item::Tool {
                    call_id: "a".into(),
                    name: "read".into(),
                    output: json!({"ok":true}),
                },
            ),
            row(
                15,
                Item::Notice {
                    text: "next".into(),
                },
            ),
        ];
        for count in 2..5 {
            assert_eq!(
                page(&messages, count * MIN_RECORD_BYTES)?.unwrap().through,
                10
            );
        }
        assert_eq!(page(&messages, 5 * MIN_RECORD_BYTES)?.unwrap().through, 14);
        Ok(())
    }
}
