use super::groups::trim_tool_output;
use crate::error::Result;
use crate::types::{Item, Message};

const RECORD_BYTES: usize = 8 * 1024;
const EXCERPT: &str = "\n[Excerpt. Retrieve the full record by message sequence.]";

/// Bound the compactor's input separately from the active model window. Records
/// are data excerpts, with stable references to the original transcript.
pub(super) fn render(
    messages: Vec<Message>,
    budget: usize,
    page_was_limited: bool,
) -> Result<String> {
    let mut used = 0;
    let mut snippets = Vec::new();
    let mut omitted = page_was_limited;
    for Message { seq, mut item, .. } in messages.into_iter().rev() {
        let available = budget.saturating_sub(used);
        if available < 256 {
            omitted = true;
            break;
        }
        match &mut item {
            Item::Assistant { provider_items, .. } => provider_items.clear(),
            Item::Tool { output, .. } => trim_tool_output(output, RECORD_BYTES / 2)?,
            _ => {}
        }
        let record = serde_json::to_string(&item)?;
        let cap = available.min(RECORD_BYTES).saturating_sub(96);
        let snippet = if record.len() > cap {
            format!(
                "#{seq} {}{EXCERPT}\n",
                &record[..record.floor_char_boundary(cap)]
            )
        } else {
            format!("#{seq} {record}\n")
        };
        used += snippet.len();
        snippets.push(snippet);
    }
    let mut text = if omitted {
        String::from(
            "[Older source records omitted from this excerpt. They remain in chat history.]\n",
        )
    } else {
        String::new()
    };
    for snippet in snippets.into_iter().rev() {
        text.push_str(&snippet);
    }
    Ok(text)
}
