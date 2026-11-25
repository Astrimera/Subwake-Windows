use super::formats::{Format, Role, Transcript, text_blocks};
use crate::error::{Fault, Result};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub fn transcript(metadata: &Value, messages: &[Value]) -> Transcript {
    let mut output = Transcript::new(
        Format::GeminiSession,
        metadata["summary"].as_str(),
        metadata["sessionId"].as_str(),
    );
    for message in messages {
        let role = match message["type"].as_str() {
            Some("user") => Some(Role::User),
            Some("gemini") => Some(Role::Assistant),
            _ => None,
        };
        let text = message
            .get("displayContent")
            .filter(|v| !v.is_null())
            .unwrap_or(&message["content"]);
        output.message(role, text_blocks(text, true), &message["timestamp"]);
    }
    output
}

pub fn journal(records: Vec<Value>) -> Result<Transcript> {
    let mut rows = records.into_iter();
    let mut metadata = rows
        .next()
        .filter(|row| row["sessionId"].is_string())
        .ok_or_else(|| Fault::invalid("Gemini session metadata is missing"))?;
    let mut messages = metadata
        .get_mut("messages")
        .and_then(|value| value.take().as_array().cloned())
        .unwrap_or_default();
    let mut positions = message_positions(&messages);
    let mut skipped = 0;
    for row in rows {
        if let Some(set) = row["$set"].as_object() {
            if let Some(snapshot) = set.get("messages").and_then(Value::as_array) {
                skipped += messages.len();
                messages.clone_from(snapshot);
                positions = message_positions(&messages);
            }
            if let Some(summary) = set.get("summary") {
                metadata["summary"] = summary.clone();
            }
        } else if let Some(patch) = row["$patch"].as_object() {
            let before = messages.len();
            apply_patch(&mut messages, &row["$patch"], patch.contains_key("updates"));
            skipped += before - messages.len();
            positions = message_positions(&messages);
        } else if let Some(rewind) = row["$rewindTo"].as_str() {
            if let Some(&index) = positions.get(rewind) {
                skipped += messages.len() - index;
                messages.truncate(index);
                positions.retain(|_, i| *i < index);
            }
        } else if let Some(id) = row["id"].as_str()
            && row["type"].is_string()
        {
            if let Some(&index) = positions.get(id) {
                messages[index] = row;
            } else {
                positions.insert(id.into(), messages.len());
                messages.push(row);
            }
        } else {
            skipped += 1;
        }
    }
    let mut output = transcript(&metadata, &messages);
    output.skipped += skipped;
    Ok(output)
}

fn message_positions(messages: &[Value]) -> HashMap<String, usize> {
    messages
        .iter()
        .enumerate()
        .filter_map(|(index, message)| Some((message["id"].as_str()?.into(), index)))
        .collect()
}

fn apply_patch(messages: &mut Vec<Value>, patch: &Value, batched: bool) {
    let updates: HashMap<&str, &Value> = if batched {
        patch["updates"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| Some((row["id"].as_str()?, row.get("content")?)))
            .collect()
    } else {
        patch["id"]
            .as_str()
            .zip(patch.get("content"))
            .into_iter()
            .collect()
    };
    let removed: HashSet<&str> = patch["removeIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    messages.retain_mut(|message| {
        let Some(id) = message["id"].as_str() else {
            return true;
        };
        if removed.contains(id) {
            return false;
        }
        if let Some(content) = updates.get(id) {
            message["content"] = (*content).clone();
            if let Some(message) = message.as_object_mut() {
                message.remove("displayContent");
            }
        }
        true
    });
    if let Some(order) = patch["orderIds"].as_array() {
        let positions: HashMap<_, _> = order
            .iter()
            .filter_map(Value::as_str)
            .enumerate()
            .map(|(i, id)| (id, i + 1))
            .collect();
        messages.sort_by_key(|row| {
            row["id"]
                .as_str()
                .and_then(|id| positions.get(id).copied())
                .unwrap_or(0)
        });
    }
}
