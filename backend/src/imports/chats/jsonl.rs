use super::formats::{Format, Role, Transcript, text_blocks};
use super::gemini;
use crate::error::{Fault, Result};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};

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
    let mut output = Transcript::new(
        Format::CodexJsonl,
        metadata["title"].as_str(),
        metadata["id"].as_str(),
    );
    let mut last_role = None;
    // Pair each visible message with at most one mirror from the other record stream.
    let mut unmatched: HashMap<String, (bool, VecDeque<usize>)> = HashMap::new();
    for row in rows {
        let body = &row["payload"];
        let entry = match (row["type"].as_str(), body["type"].as_str()) {
            (Some("event_msg"), Some("user_message")) => Some((Role::User, event_text(body))),
            (Some("event_msg"), Some("agent_message")) => Some((Role::Assistant, event_text(body))),
            (Some("response_item"), Some("message")) => {
                let role = Role::from_name(body["role"].as_str());
                let text = text_blocks(&body["content"], false);
                role.filter(|role| *role != Role::User || !codex_context(&text))
                    .map(|role| (role, text))
            }
            (Some("event_msg"), Some("thread_rolled_back")) => {
                let count = body["num_turns"].as_u64().unwrap_or_default();
                rewind(&mut output, count);
                unmatched.clear();
                None
            }
            (
                Some("event_msg"),
                Some(
                    "task_started" | "task_complete" | "turn_started" | "turn_complete"
                    | "turn_aborted",
                ),
            ) => {
                unmatched.clear();
                None
            }
            _ => None,
        };
        let Some((role, text)) = entry.filter(|(_, text)| !text.trim().is_empty()) else {
            output.skipped += 1;
            continue;
        };
        if last_role != Some(role) {
            unmatched.clear();
            last_role = Some(role);
        }
        let event = row["type"] == "event_msg";
        let (source, indices) = unmatched
            .entry(text.clone())
            .or_insert_with(|| (event, VecDeque::new()));
        if *source != event
            && let Some(index) = indices.pop_front()
        {
            let prior = &mut output.turns[index];
            if prior.timestamp.is_none() {
                prior.timestamp = super::formats::transcript_timestamp(&row["timestamp"]);
            }
            output.skipped += 1;
            continue;
        }
        *source = event;
        indices.push_back(output.turns.len());
        output.message(Some(role), text, &row["timestamp"]);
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event(kind: &str, message: &str) -> Value {
        json!({"type":"event_msg","payload":{"type":kind,"message":message}})
    }

    fn item(role: &str, message: &str) -> Value {
        json!({"type":"response_item","payload":{"type":"message","role":role,
            "content":[{"type":if role == "user" {"input_text"} else {"output_text"},"text":message}]}})
    }

    #[test]
    fn either_codex_stream_can_supply_the_whole_transcript() {
        for rows in [
            [
                event("user_message", "question"),
                event("agent_message", "answer"),
            ],
            [item("user", "question"), item("assistant", "answer")],
        ] {
            let transcript = codex(&rows).unwrap();
            assert_eq!(transcript.turns.len(), 2);
            assert!(transcript.turns[0].role == Role::User);
            assert!(transcript.turns[1].role == Role::Assistant);
            assert_eq!(transcript.skipped, 0);
        }
    }

    #[test]
    fn mixed_codex_transcript_preserves_independent_rounds_and_pairs_mirrors() {
        let mut mirrored = event("user_message", "question");
        mirrored["timestamp"] = json!(123);
        let transcript = codex(&[
            item("user", "<environment_context>system</environment_context>"),
            item("user", "first"),
            event("agent_message", "reply one"),
            event("user_message", "second"),
            item("assistant", "reply two"),
            item("user", "question"),
            mirrored,
            event("agent_message", "thinking"),
            event("agent_message", "answer"),
            item("assistant", "thinking"),
            item("assistant", "answer"),
        ])
        .unwrap();
        assert_eq!(
            transcript
                .turns
                .iter()
                .map(|turn| turn.text.as_str())
                .collect::<Vec<_>>(),
            [
                "first",
                "reply one",
                "second",
                "reply two",
                "question",
                "thinking",
                "answer"
            ]
        );
        assert_eq!(transcript.turns[4].timestamp, Some(json!(123)));
        assert_eq!(transcript.skipped, 4);
    }

    #[test]
    fn codex_mirrors_match_once_and_stop_at_turn_or_rollback_boundaries() {
        let transcript = codex(&[
            event("user_message", "again"),
            event("user_message", "again"),
            item("user", "again"),
            item("user", "again"),
            event("task_started", ""),
            item("user", "again"),
            json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}}),
            event("user_message", "again"),
            item("assistant", "ok"),
            event("task_started", ""),
            event("agent_message", "ok"),
        ])
        .unwrap();
        assert_eq!(
            transcript
                .turns
                .iter()
                .map(|turn| turn.text.as_str())
                .collect::<Vec<_>>(),
            ["again", "again", "again", "ok", "ok"]
        );
    }
}
