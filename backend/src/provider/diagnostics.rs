//! Client-side observations only. Transport reuse is not proof of billed cache hits.
use super::{Reply, encoded::Prefix};
use crate::types::digest;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
};

#[derive(Default)]
struct Last {
    binding: String,
    revision: String,
    options: String,
    prefix: Prefix,
    compacted: bool,
}
fn history() -> &'static Mutex<HashMap<String, Last>> {
    static HISTORY: OnceLock<Mutex<HashMap<String, Last>>> = OnceLock::new();
    HISTORY.get_or_init(Default::default)
}
pub(crate) fn compacted(chat: &str) {
    let mut previous = history().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(last) = previous.get_mut(chat) {
        last.compacted = true;
    }
}

pub(super) fn options(request: &Value) -> String {
    let keys = [
        "model",
        "reasoning",
        "reasoning_effort",
        "service_tier",
        "parallel_tool_calls",
        "toolConfig",
        "generationConfig",
        "max_tokens",
        "tool_choice",
        "text",
        "include",
        "prompt_cache_retention",
        "store",
    ];
    digest(&serde_json::to_vec(&keys.map(|key| &request[key])).unwrap_or_default())
}

fn cause(
    last: &Last,
    binding: &str,
    revision: &str,
    options: &str,
    prefix: &Prefix,
) -> &'static str {
    if last.revision != revision {
        "edited"
    } else if last.binding != binding {
        "model"
    } else if last.compacted {
        "compacted"
    } else if last.prefix.instructions != prefix.instructions {
        "instructions"
    } else if last.prefix.tools != prefix.tools {
        "tools"
    } else if last.options != options {
        "settings"
    } else if prefix.items == last.prefix.items {
        "same"
    } else if prefix.items.starts_with(&last.prefix.items) {
        "append"
    } else if last.prefix.items.starts_with(&prefix.items) {
        "shorter"
    } else {
        "history"
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn finish(
    reply: &mut Reply,
    key: Option<&str>,
    binding: &str,
    options: &str,
    prefix: &Prefix,
    transport: &str,
    bytes: usize,
    retries: u32,
) {
    let Some(key) = key else { return };
    let (chat, rev) = key.split_once(":history:").unwrap_or((key, ""));
    let mut previous = history().lock().unwrap_or_else(|e| e.into_inner());
    let reason = previous
        .get(chat)
        .map_or(if rev.is_empty() { "first" } else { "edited" }, |last| {
            cause(last, binding, rev, options, prefix)
        });
    if previous.len() >= 256 && !previous.contains_key(chat) {
        if let Some(remove) = previous.keys().next().cloned() {
            previous.remove(&remove);
        }
    }
    previous.insert(
        chat.into(),
        Last {
            binding: binding.into(),
            revision: rev.into(),
            options: options.into(),
            prefix: prefix.clone(),
            compacted: false,
        },
    );
    drop(previous);
    if !reply.usage.is_object() {
        reply.usage = json!({});
    }
    reply.usage["subwake_transport"] = json!({"prefix":reason,"transport":transport,"bytes":bytes,
        "retries":retries,"time":crate::types::now()});
    tracing::debug!(
        prefix = reason,
        transport,
        bytes,
        retries,
        "Model request diagnostics"
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn labels_do_not_confuse_transport_with_cached_input() {
        let mut last = Last::default();
        last.prefix.items.push([1; 32]);
        let mut next = last.prefix.clone();
        next.items.push([2; 32]);
        assert_eq!(cause(&last, "", "", "", &next), "append");
        assert_eq!(cause(&last, "", "3", "", &next), "edited");
        assert_eq!(cause(&last, "provider", "", "", &next), "model");
        assert_eq!(cause(&last, "", "", "new", &next), "settings");
        next.tools = Some([4; 32]);
        assert_eq!(cause(&last, "", "", "", &next), "tools");
        last.compacted = true;
        assert_eq!(cause(&last, "", "", "", &next), "compacted");
    }
}
