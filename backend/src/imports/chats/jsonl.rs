use super::formats::{Format, Role, Transcript, text_blocks};
use super::gemini;
use crate::error::{Fault, Result};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub fn parse(text: &str, requested: Format) -> Result<Transcript> {
    let records = lines(text)?;
    let selected = match requested {
        Format::Auto if records.iter().any(|row| row["type"] == "session_meta") => {
            Format::CodexJsonl
        }
        Format::Auto
            if records
                .iter()
                .any(|row| row["sessionId"].is_string() && row["projectHash"].is_string()) =>
        {
            Format::GeminiSession
        }
        Format::Auto
            if records.iter().any(|row| {
                matches!(row["type"].as_str(), Some("user" | "assistant"))
                    && row["message"].is_object()
            }) =>
        {
            Format::ClaudeJsonl
        }
        requested => requested,
    };
    match selected {
        Format::CodexJsonl => codex(&records),
        Format::ClaudeJsonl => claude(&records),
        Format::GeminiSession => gemini::journal(records),
        _ => Err(Fault::invalid("unrecognized transcript format")),
    }
}

fn lines(text: &str) -> Result<Vec<Value>> {
    let mut records = Vec::new();
    for (index, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        if records.len() == 50_000 {
            return Err(Fault::invalid("transcript exceeds 50000 JSONL records"));
        }
        let row: Value = serde_json::from_str(line).map_err(|_| {
            Fault::invalid(format!("invalid JSON at transcript line {}", index + 1))
        })?;
        if !row.is_object() {
            return Err(Fault::invalid("JSONL transcript rows must be objects"));
        }
        records.push(row);
    }
    Ok(records)
}

fn codex(rows: &[Value]) -> Result<Transcript> {
    let metadata = rows
        .iter()
        .find(|row| row["type"] == "session_meta")
        .map(|row| &row["payload"])
        .unwrap_or(&Value::Null);
    let user_events = rows
        .iter()
        .any(|row| row["type"] == "event_msg" && row["payload"]["type"] == "user_message");
    let assistant_items = rows.iter().any(|row| {
        row["type"] == "response_item"
            && row["payload"]["type"] == "message"
            && row["payload"]["role"] == "assistant"
            && !text_blocks(&row["payload"]["content"], false)
                .trim()
                .is_empty()
    });
    let mut output = Transcript::new(
        Format::CodexJsonl,
        metadata["title"].as_str(),
        metadata["id"].as_str(),
    );
    for row in rows {
        let body = &row["payload"];
        let entry = match (row["type"].as_str(), body["type"].as_str()) {
            (Some("event_msg"), Some("user_message")) => Some((Role::User, event_text(body))),
            (Some("event_msg"), Some("agent_message")) if !assistant_items => {
                Some((Role::Assistant, event_text(body)))
            }
            (Some("response_item"), Some("message")) => {
                let role = Role::from_name(body["role"].as_str());
                let text = text_blocks(&body["content"], false);
                role.filter(|role| *role != Role::User || (!user_events && !codex_context(&text)))
                    .map(|role| (role, text))
            }
            (Some("event_msg"), Some("thread_rolled_back")) => {
                let count = body["num_turns"].as_u64().unwrap_or_default();
                rewind(&mut output, count);
                None
            }
            _ => None,
        };
        match entry {
            Some((role, text)) => output.message(Some(role), text, &row["timestamp"]),
            None => output.skipped += 1,
        }
    }
    Ok(output)
}

fn event_text(body: &Value) -> String {
    body["message"].as_str().unwrap_or_default().into()
}

fn codex_context(text: &str) -> bool {
    let text = text.trim_start();
    text.starts_with("<environment_context>") || text.starts_with("# AGENTS.md instructions")
}

fn rewind(output: &mut Transcript, count: u64) {
    if count == 0 {
        return;
    }
    let mut boundaries = output
        .turns
        .iter()
        .enumerate()
        .rev()
        .filter_map(|(index, turn)| (turn.role == Role::User).then_some(index));
    let keep = usize::try_from(count.saturating_sub(1))
        .ok()
        .and_then(|index| boundaries.nth(index))
        .unwrap_or(0);
    output.skipped += output.turns.len() - keep;
    output.turns.truncate(keep);
}

fn claude(rows: &[Value]) -> Result<Transcript> {
    let mut output = Transcript::new(
        Format::ClaudeJsonl,
        rows.iter()
            .rev()
            .find_map(|row| row["customTitle"].as_str()),
        rows.iter().find_map(|row| row["sessionId"].as_str()),
    );
    let branch = active_claude_branch(rows)?;
    for (index, row) in rows.iter().enumerate() {
        if !mainline(row) || branch.as_ref().is_some_and(|ids| !ids.contains(&index)) {
            output.skipped += 1;
            continue;
        }
        let message = &row["message"];
        let role = Role::from_name(row["type"].as_str());
        output.message(
            role,
            text_blocks(&message["content"], false),
            &row["timestamp"],
        );
    }
    Ok(output)
}

fn mainline(row: &Value) -> bool {
    row["isSidechain"] != true && row["isMeta"] != true && row["isCompactSummary"] != true
}

fn active_claude_branch(rows: &[Value]) -> Result<Option<HashSet<usize>>> {
    let mut parents = HashSet::new();
    let mut branched = false;
    let mut lookup = HashMap::new();
    let mut leaf = None;
    for (index, row) in rows
        .iter()
        .enumerate()
        .filter(|(_, row)| row["isSidechain"] != true)
    {
        if let Some(uuid) = row["uuid"].as_str() {
            lookup.insert(uuid, index);
            if Role::from_name(row["type"].as_str()).is_some() && mainline(row) {
                leaf = Some(index);
                if let Some(parent) = row["parentUuid"].as_str() {
                    branched |= !parents.insert(parent);
                }
            }
        }
    }
    if !branched {
        return Ok(None);
    }
    let mut selected = HashSet::new();
    while let Some(index) = leaf {
        if !selected.insert(index) {
            return Err(Fault::invalid(
                "Claude transcript contains a cyclic message history",
            ));
        }
        let row = &rows[index];
        leaf = row["parentUuid"]
            .as_str()
            .or(row["logicalParentUuid"].as_str())
            .and_then(|parent| lookup.get(parent).copied());
    }
    Ok(Some(selected))
}
