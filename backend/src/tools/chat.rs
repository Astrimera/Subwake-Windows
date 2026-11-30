use super::Tools;
use crate::error::{Fault, Result};
use crate::store::{ChatFilter, Store};
use crate::types::Chat;
use serde_json::{Value, json};

impl Tools {
    pub(super) async fn search(&self, store: &Store, chat: &Chat, args: &Value) -> Result<Value> {
        let project = if chat.kind == "top" {
            args["project"].as_str()
        } else {
            chat.project_id.as_deref()
        };
        let scope = (chat.kind != "top").then_some(chat.id.as_str());
        let page = store
            .find_chats(ChatFilter {
                project,
                search: args["search"].as_str().unwrap_or_default(),
                archived: args["archived"].as_bool().unwrap_or(false),
                limit: Some(32),
                cursor: args["cursor"].as_str(),
                scope,
                ..Default::default()
            })
            .await?;
        Ok(json!({"ok":true,"chats":page.rows,"next_cursor":page.next_cursor}))
    }

    pub(super) async fn read_chat(
        &self,
        store: &Store,
        chat: &Chat,
        args: &Value,
    ) -> Result<Value> {
        let target = store
            .chat(args["chat_id"].as_str().unwrap_or(&chat.id))
            .await?;
        if chat.kind != "top"
            && target.id != chat.id
            && target.parent_id.as_deref() != Some(&chat.id)
        {
            return Err(Fault::missing("accessible chat"));
        }
        if let Some(seq) = args["message_seq"].as_i64() {
            let mut message = store.message(&target.id, seq).await?;
            crate::store::credentials::redact_item_secrets(&mut message.item);
            let (role, text) = match message.item {
                crate::types::Item::User { text, .. } => ("user", text),
                crate::types::Item::Assistant { text, .. } => ("assistant", text),
                crate::types::Item::Notice { text } => ("notice", text),
                crate::types::Item::Tool { output, .. } => ("tool", output.to_string()),
            };
            let start = text.floor_char_boundary(
                args["offset"].as_u64().unwrap_or(0).min(text.len() as u64) as usize,
            );
            let end = text.floor_char_boundary((start + 12 * 1024).min(text.len()));
            return Ok(
                json!({"ok":true,"chat_id":target.id,"seq":seq,"role":role,"text":&text[start..end],
                "offset":start,"next_offset":(end<text.len()).then_some(end)}),
            );
        }
        let messages = store
            .messages(&target.id, args["before_seq"].as_i64(), 14)
            .await?;
        let mut result = Vec::new();
        for message in messages {
            let item = match message.item {
                crate::types::Item::User { text, .. } => {
                    json!({"role":"user","text":clip(&text,2500)})
                }
                crate::types::Item::Assistant { text, .. } => {
                    json!({"role":"assistant","text":clip(&text,2500)})
                }
                crate::types::Item::Notice { text } => {
                    json!({"role":"notice","text":clip(&text,2500)})
                }
                _ => continue,
            };
            result.push(json!({"seq":message.seq,"item":item}));
        }
        Ok(json!({"ok":true,"chat_id":target.id,"messages":result}))
    }
}

fn clip(value: &str, count: usize) -> String {
    value.chars().take(count).collect()
}
