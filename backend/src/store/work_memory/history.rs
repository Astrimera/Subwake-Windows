//! Remove superseded memory projections from a model request. This never edits
//! the transcript: user messages and the order/identity of calls stay intact.
use super::{Store, WorkMemory};
use crate::error::Result;
use crate::store::episodes::PersonalEpisode;
use crate::types::{Call, Item, now};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

struct Projection {
    assistant: usize,
    call: usize,
    output: usize,
    path: &'static str,
    episode: bool,
}

// A provider can reuse a call ID on a later turn. Only match the nearest
// assistant exchange, never build a global call_id -> result map.
fn projections(history: &[Item]) -> Vec<Projection> {
    let mut result = Vec::new();
    let mut assistant = None;
    for (index, item) in history.iter().enumerate() {
        match item {
            Item::Assistant { calls, .. } => assistant = Some((index, calls)),
            Item::User { .. } => assistant = None,
            Item::Tool {
                call_id,
                name,
                output,
            } if output.is_object() && output["ok"] != false => {
                let Some((at, calls)) = assistant else {
                    continue;
                };
                let Some((call, request)) = calls
                    .iter()
                    .enumerate()
                    .find(|(_, c)| c.id == *call_id && c.name == *name)
                else {
                    continue;
                };
                if let Some((path, episode)) = projection_path(request) {
                    result.push(Projection {
                        assistant: at,
                        call,
                        output: index,
                        path,
                        episode,
                    });
                }
            }
            _ => {}
        }
    }
    result
}

fn projection_path(call: &Call) -> Option<(&'static str, bool)> {
    if !matches!(
        call.name.as_str(),
        "long_term_memory" | "manage_preference" | "subwake_app"
    ) {
        return None;
    }
    let args: Value = serde_json::from_str(&call.arguments).ok()?;
    match (call.name.as_str(), args["action"].as_str()?) {
        ("manage_preference", "set") => Some(("", false)),
        ("long_term_memory", "remember") => Some(("/memory", false)),
        ("long_term_memory", "recall") => Some(("/items", false)),
        ("subwake_app", "memory") => Some(("/data/items", false)),
        ("subwake_app", "memory.add" | "memory.update") => Some(("/data", false)),
        ("subwake_app", "memory.episodes") => Some(("/data/episodes", true)),
        ("subwake_app", "memory.episode_update") => Some(("/data", true)),
        _ => None,
    }
}

// Compare the fields actually returned, including revision when available.
// Older clients have no revision and subwake_app can project selected fields.
fn current(row: &Value, live: &HashMap<String, Value>) -> bool {
    let Some(actual) = row["id"].as_str().and_then(|id| live.get(id)) else {
        return false;
    };
    if let Some(revision) = row.get("revision") {
        return actual["revision"] == *revision;
    }
    row.as_object()
        .is_some_and(|fields| fields.iter().all(|(k, v)| actual.get(k) == Some(v)))
}

impl Store {
    pub(crate) async fn filter_memory_history(&self, history: &mut [Item]) -> Result<()> {
        let slots = projections(history);
        if slots.is_empty() {
            return Ok(());
        }
        let mut ids = HashSet::new();
        let mut episode_ids = HashSet::new();
        for slot in &slots {
            let Item::Tool { output, .. } = &history[slot.output] else {
                unreachable!()
            };
            let Some(data) = output.pointer(slot.path) else {
                continue;
            };
            let keys = if slot.episode {
                &mut episode_ids
            } else {
                &mut ids
            };
            let rows = data
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(std::slice::from_ref(data));
            keys.extend(
                rows.iter()
                    .filter_map(|row| row["id"].as_str().map(str::to_owned)),
            );
        }
        let mut memories = HashMap::new();
        let mut episodes = HashMap::new();
        // Read only records named by this window, in one snapshot. Do not
        // replace historical content with potentially broader current data.
        let mut tx = self.pool.begin().await?;
        if !ids.is_empty() {
            let rows: Vec<WorkMemory> = sqlx::query_as(
                "SELECT * FROM work_memories WHERE id IN (SELECT value FROM json_each(?))
                 AND (expires_at IS NULL OR expires_at>?)",
            )
            .bind(serde_json::to_string(&ids)?)
            .bind(now())
            .fetch_all(&mut *tx)
            .await?;
            for row in rows {
                memories.insert(row.id.clone(), serde_json::to_value(row)?);
            }
        }
        if !episode_ids.is_empty() {
            let rows: Vec<PersonalEpisode> = sqlx::query_as(
                "SELECT * FROM personal_episodes WHERE id IN (SELECT value FROM json_each(?))",
            )
            .bind(serde_json::to_string(&episode_ids)?)
            .fetch_all(&mut *tx)
            .await?;
            for row in rows {
                episodes.insert(row.id.clone(), serde_json::to_value(row)?);
            }
        }
        tx.commit().await?;

        for slot in slots {
            let (before, after) = history.split_at_mut(slot.output);
            let Item::Tool { output, .. } = &mut after[0] else {
                unreachable!()
            };
            let Item::Assistant {
                calls,
                provider_items,
                ..
            } = &mut before[slot.assistant]
            else {
                unreachable!()
            };
            let live = if slot.episode { &episodes } else { &memories };
            let mut obsolete = Vec::new();
            let mut valid = |row: &Value| {
                if current(row, live) {
                    return true;
                }
                collect_text(row, &mut obsolete);
                false
            };
            let changed = match output.pointer_mut(slot.path) {
                Some(Value::Array(rows)) => {
                    let len = rows.len();
                    rows.retain(valid);
                    rows.len() != len
                }
                Some(row) if valid(row) => false,
                Some(row) => {
                    if !slot.path.is_empty() {
                        *row = json!({"stale_memory":true});
                    }
                    true
                }
                // The window may retain only a truncated receipt. Its text
                // arguments have no verifiable revision in that case.
                None => true,
            };
            if !changed {
                continue;
            }
            output["stale_memory"] = json!(true);
            let call = &mut calls[slot.call];
            let args: Value = serde_json::from_str(&call.arguments)?;
            collect_text(&args, &mut obsolete);
            call.arguments = json!({"action":args["action"]}).to_string();
            // Responses replay would otherwise restore the original arguments.
            // Keep a Chat Completions replay string if it contains no old data.
            provider_items.retain(|item| {
                item["wire"] == "chat_completions"
                    && item["reasoning_content"]
                        .as_str()
                        .is_some_and(|content| !obsolete.iter().any(|text| content.contains(text)))
            });
        }
        Ok(())
    }
}

fn collect_text(row: &Value, obsolete: &mut Vec<String>) {
    for key in ["text", "summary", "topic", "query", "source"] {
        if let Some(s) = row[key].as_str().filter(|s| !s.is_empty()) {
            obsolete.push(s.to_owned());
        }
    }
    for key in ["memory", "body"] {
        if let Some(nested) = row.get(key) {
            collect_text(nested, obsolete);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::regressions::fresh;
    use anyhow::Result;

    async fn save(store: &Store, text: &str) -> Result<Value> {
        let input = serde_json::from_value(json!({
            "request_id":text,
            "memory":{"kind":"preference","text":text,"source":"User"}
        }))?;
        Ok(serde_json::to_value(store.remember(input).await?)?)
    }

    fn pair(name: &str, args: Value, output: Value) -> [Item; 2] {
        let call = Call {
            id: "reused".into(),
            name: name.into(),
            arguments: args.to_string(),
        };
        [
            Item::Assistant {
                text: "".into(),
                calls: vec![call.clone()],
                provider_items: vec![
                    json!({"wire":"responses","items":[{"arguments":call.arguments}]}),
                    json!({"wire":"chat_completions","reasoning_content":"safe replay"}),
                ],
            },
            Item::Tool {
                call_id: call.id,
                name: call.name,
                output,
            },
        ]
    }

    #[tokio::test]
    async fn revised_preference_masks_only_the_matching_exchange() -> Result<()> {
        let (_temp, store) = fresh().await?;
        let original = save(&store, "earlier-fixture").await?;
        let mut history = vec![Item::User {
            text: "user-original".into(),
            files: vec![],
            injected_prefix: None,
        }];
        history.extend(pair(
            "manage_preference",
            json!({"action":"set","key":"language","text":original["text"]}),
            json!({"ok":true,"id":original["id"],"revision":original["revision"]}),
        ));
        let initial = serde_json::to_vec(&history)?;
        store.filter_memory_history(&mut history).await?;
        assert_eq!(serde_json::to_vec(&history)?, initial);
        let edit = serde_json::from_value(json!({
            "kind":"preference","text":"updated-fixture","source":"User",
            "expected_revision":original["revision"]
        }))?;
        let edited = store
            .edit_work_memory(original["id"].as_str().unwrap(), edit)
            .await?;
        let next = pair(
            "manage_preference",
            json!({"action":"set","key":"language","text":edited.text}),
            json!({"ok":true,"id":edited.id,"revision":edited.revision}),
        );
        history.extend(next.clone());
        store.filter_memory_history(&mut history).await?;
        assert!(!serde_json::to_string(&history)?.contains("earlier-fixture"));
        assert_eq!(
            serde_json::to_value(&history[3..])?,
            serde_json::to_value(next)?
        );
        assert!(matches!(&history[0],Item::User{text,..} if text=="user-original"));
        let Item::Assistant {
            calls,
            provider_items,
            ..
        } = &history[1]
        else {
            panic!()
        };
        assert_eq!(calls[0].id, "reused");
        assert_eq!(provider_items.len(), 1);
        assert_eq!(provider_items[0]["reasoning_content"], "safe replay");
        assert!(matches!(&history[2],Item::Tool{call_id,output,..}
            if call_id=="reused" && output["stale_memory"]==true && output["ok"]==true));
        Ok(())
    }

    #[tokio::test]
    async fn recall_omits_expired_and_deleted_records_without_losing_live_rows() -> Result<()> {
        let (_temp, store) = fresh().await?;
        let live = save(&store, "live-fixture").await?;
        let expired = save(&store, "expired-fixture").await?;
        let gone = save(&store, "gone-fixture").await?;
        sqlx::query("UPDATE work_memories SET expires_at=1 WHERE id=?")
            .bind(expired["id"].as_str())
            .execute(&store.pool)
            .await?;
        sqlx::query("DELETE FROM work_memories WHERE id=?")
            .bind(gone["id"].as_str())
            .execute(&store.pool)
            .await?;
        let mut history = Vec::new();
        history.extend(pair(
            "long_term_memory",
            json!({"action":"remember","key":"k","text":gone["text"]}),
            json!({"ok":true,"memory":gone}),
        ));
        if let Item::Assistant { provider_items, .. } = &mut history[0] {
            provider_items[1]["reasoning_content"] = json!("saw gone-fixture");
        }
        let rows = json!([expired, live, gone]);
        history.extend(pair(
            "long_term_memory",
            json!({"action":"recall"}),
            json!({"ok":true,"items":rows}),
        ));
        history.extend(pair(
            "subwake_app",
            json!({"action":"memory"}),
            json!({"ok":true,"data":{"items":rows}}),
        ));
        store.filter_memory_history(&mut history).await?;
        let serialized = serde_json::to_string(&history)?;
        assert!(!serialized.contains("gone-fixture"));
        assert!(!serialized.contains("expired-fixture"));
        assert!(
            matches!(&history[0],Item::Assistant{provider_items,..} if provider_items.is_empty())
        );
        for (index, path) in [(3, "/items"), (5, "/data/items")] {
            let Item::Tool { output, .. } = &history[index] else {
                panic!()
            };
            assert_eq!(output.pointer(path), Some(&json!([live])));
        }
        Ok(())
    }
}
