//! Browser screenshots live once as verified file blobs. Keep a small handle in
//! the context and checkpoint, then expand only the final visible tool batch.
//! Legacy inline outputs and manual image tools share the same count/byte cap.
use crate::error::Result;
use crate::files::context::{InlineImages, MAX_IMAGE_BYTES, ToolImages, is_capture};
use crate::store::Store;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const HANDLE: &str = "_subwake_capture";

fn omitted(reason: &str) -> Value {
    json!({"type":"input_text","text":format!("<image omitted: {reason}>")})
}

pub(super) fn add_capture_reference(wire: &mut Value, stored: &Value) {
    // Older versions already have an inline output array. Never attach twice.
    let Some(text) = wire.get_mut("output").filter(|v| v.is_string()) else {
        return;
    };
    let Some(id) = stored["artifact_files"]
        .as_array()
        .and_then(|a| a.last())
        .and_then(Value::as_str)
    else {
        return;
    };
    let Some(bytes) = stored["__codex_capture_bytes"].as_u64() else {
        return;
    };
    let original = text.take();
    *text = json!([
        {"type":"input_text","text":original},
        {"type":"input_image", (HANDLE): {"file":id, "bytes":bytes}},
    ]);
}

pub(super) fn is_reference(part: &Value) -> bool {
    part["type"] == "input_image"
        && part[HANDLE]["file"].is_string()
        && part[HANDLE]["bytes"].is_u64()
}

fn image_bytes(part: &Value) -> usize {
    if is_reference(part) {
        return part[HANDLE]["bytes"].as_u64().unwrap() as usize;
    }
    let Some(url) = super::context::extract_image_url(part) else {
        return usize::MAX;
    };
    let Some((_, data)) = url
        .trim()
        .strip_prefix("data:")
        .and_then(|s| s.split_once(','))
    else {
        // Remote URLs have no local payload. They still consume an image slot.
        return 0;
    };
    (data.len() / 4 * 3).saturating_sub(if data.ends_with("==") {
        2
    } else {
        usize::from(data.ends_with('='))
    })
}

/// Bound the working set when importing messages, and validate it once more
/// on the final wire copy. Original tool results stay in the transcript.
pub(super) fn limit_tool_images(items: &mut [Value], sampled: usize) -> usize {
    let mut positions = Vec::new();
    let mut captures = HashSet::new();
    let mut plan = ToolImages::default();
    for (i, item) in items.iter().enumerate() {
        if item["type"] == "function_call"
            && item["name"].as_str().is_some_and(is_capture)
            && let Some(id) = item["call_id"].as_str()
        {
            captures.insert(id);
        }
        let Some(parts) = item["output"].as_array() else {
            continue;
        };
        let capture = item["call_id"]
            .as_str()
            .is_some_and(|id| captures.contains(id));
        for (j, part) in parts.iter().enumerate() {
            if !matches!(part["type"].as_str(), Some("input_image" | "image_url")) {
                continue;
            }
            if capture || !is_reference(part) {
                plan.push(positions.len(), image_bytes(part), capture, MAX_IMAGE_BYTES);
            }
            positions.push((i, j));
        }
    }
    let mut released = 0;
    let mut selected = plan.indices().peekable();
    for (index, (i, j)) in positions.into_iter().enumerate() {
        if selected.next_if_eq(&index).is_none() {
            released += usize::from(i < sampled);
            items[i]["output"][j] = omitted(
                "outside the current tool image budget; the original tool result is retained",
            );
        }
    }
    released
}

/// A batch can fill a small context before reaching the transport caps.
/// Release already sampled screenshots before requesting a paid summary.
/// Preserve the newest observation and every output from the current batch.
/// User uploads and manual image reads stay intact.
pub(super) fn release_older_captures(
    items: &mut [Value],
    sampled: usize,
    estimated: usize,
) -> usize {
    let mut kept_latest = false;
    let mut release = Vec::new();
    for (i, item) in items.iter().enumerate().rev() {
        let Some(parts) = item["output"].as_array() else {
            continue;
        };
        for (j, _) in parts
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, part)| is_reference(part))
        {
            if !kept_latest || i >= sampled {
                kept_latest = true;
            } else {
                release.push((i, j));
            }
        }
    }
    // The part before the first change can still be reused. Require a
    // meaningful margin and compare only against the suffix that would
    // need replay. When text dominates, prefer the normal checkpoint.
    let tokens =
        super::truncate::approx_tokens_from_bytes(super::truncate::RESIZED_IMAGE_BYTES_ESTIMATE);
    let saved = release.len().saturating_mul(tokens);
    if release.len() < 3 || saved < estimated.div_ceil(3) {
        return 0;
    }
    let first = release.last().unwrap().0;
    let replay = super::compact::framed_tokens(&items[first..]).saturating_sub(saved);
    if saved < replay.saturating_mul(2) {
        return 0;
    }
    for &(i, j) in &release {
        items[i]["output"][j] = omitted("older screenshot; the original tool result is retained");
    }
    release.len()
}

/// Called after any final trimming, outside the session mutex. Scope, size,
/// format and the on-disk digest must all match before a blob can reach the wire.
pub(super) async fn resolve(store: &Store, chat: &str, items: &mut [Value]) -> Result<()> {
    let mut pending = Vec::new();
    for (i, item) in items.iter().enumerate() {
        let Some(parts) = item["output"].as_array() else {
            continue;
        };
        for (j, part) in parts.iter().enumerate() {
            if is_reference(part) {
                let id = part[HANDLE]["file"].as_str().unwrap();
                pending.push((i, j, id.to_owned(), image_bytes(part)));
            }
        }
    }
    if pending.is_empty() {
        return Ok(());
    }
    let ids: Vec<_> = pending.iter().map(|(_, _, id, _)| id.as_str()).collect();
    let files: HashMap<_, _> = store
        .message_files(chat, &ids)
        .await?
        .into_iter()
        .map(|file| (file.id.clone(), file))
        .collect();
    let mut inline = InlineImages::default();
    for (i, j, id, bytes) in pending {
        let part = &mut items[i]["output"][j];
        if let Some(file) = files.get(&id)
            && bytes <= MAX_IMAGE_BYTES
            && file.bytes as usize == bytes
            && matches!(
                file.media_type.as_str(),
                "image/png" | "image/jpeg" | "image/gif" | "image/webp"
            )
        {
            if let Some(first) = inline.previous(file) {
                *part = json!({"type":"input_text","text":format!(
                    "This screenshot is byte-identical to image {first} attached earlier in this request."
                )});
                continue;
            }
            let url = store.image_data_url(file).await?;
            *part = json!({"type":"input_image","image_url":null,"detail":"auto"});
            part["image_url"] = Value::String(url);
        } else {
            *part = omitted("screenshot is unavailable in this conversation");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codex_mode::context::normalize_history_for_prompt;
    use crate::files::context::MAX_TOOL_CONTEXT_IMAGES;

    fn add_shot(items: &mut Vec<Value>, id: &str, bytes: usize, inline: bool) {
        items.push(
            json!({"type":"function_call","name":"subwake_browser","call_id":id,"arguments":"{}"}),
        );
        let mut wire = json!({"type":"function_call_output","call_id":id,"output":"captured"});
        if inline {
            wire["output"] =
                json!([{"type":"input_image","image_url":"data:image/png;base64,AA=="}]);
        } else {
            add_capture_reference(
                &mut wire,
                &json!({
                    "artifact_files":["earlier-step",id], "__codex_capture_bytes":bytes
                }),
            );
        }
        items.push(wire);
    }

    #[test]
    fn window_pressure_preserves_new_observations_and_unrelated_attachments() {
        let mut items = vec![json!({"role":"user","content":[
            {"type":"input_image","image_url":"data:image/png;base64,AA=="}
        ]})];
        add_shot(&mut items, "legacy", 1, true);
        for i in 1..=10 {
            add_shot(&mut items, &i.to_string(), 1, false);
        }
        let before = items.clone();
        let sampled = items.len() - 6;
        assert_eq!(release_older_captures(&mut items, sampled, 49_152), 0);
        assert_eq!(items, before);
        assert_eq!(release_older_captures(&mut items, sampled, 24_000), 7);
        assert_eq!(&items[sampled..], &before[sampled..]);
        assert_eq!(items[..3], before[..3]);
        assert_eq!(
            items
                .iter()
                .filter(|i| i.to_string().contains(HANDLE))
                .count(),
            3
        );
        assert_eq!(release_older_captures(&mut items, sampled, 16_384), 0);
        assert_eq!(release_older_captures(&mut items, usize::MAX, 16_384), 0);
        add_shot(&mut items, "11", 1, false);
        add_shot(&mut items, "12", 1, false);
        assert_eq!(release_older_captures(&mut items, usize::MAX, 10_000), 4);
        assert!(items.last().unwrap().to_string().contains(HANDLE));
        assert_eq!(
            items
                .iter()
                .filter(|i| i.to_string().contains(HANDLE))
                .count(),
            1
        );
    }

    #[test]
    fn rotation_accounts_for_text_after_the_first_changed_observation() {
        let large = json!({"role":"assistant","content":"x".repeat(26_000)});
        let mut items = vec![large.clone()];
        for i in 1..=6 {
            add_shot(&mut items, &i.to_string(), 1, false);
        }
        let mut text_tail = items.clone();
        text_tail.remove(0);
        text_tail.insert(5, large);
        let original = text_tail.clone();
        assert_eq!(
            release_older_captures(&mut text_tail, usize::MAX, 20_000),
            0
        );
        assert_eq!(text_tail, original);
        assert_eq!(release_older_captures(&mut items, usize::MAX, 20_000), 5);
    }

    #[test]
    fn mixed_legacy_and_new_browser_images_share_the_wire_budget() {
        let mut items = vec![json!({"type":"message","role":"user","content":[
            {"type":"input_image","image_url":"data:image/png;base64,AA=="}
        ]})];
        let mut previous = Vec::new();
        let mut rotations = Vec::new();
        for i in 1..=35 {
            add_shot(&mut items, &i.to_string(), 1, i % 2 == 0);
            let wire = normalize_history_for_prompt(&items, "fixture", true);
            if !wire.starts_with(&previous) {
                rotations.push(i);
            }
            assert_eq!(wire.len(), items.len());
            assert_eq!(wire[0], items[0]);
            assert!(
                wire.last().unwrap()["output"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|part| part["type"] == "input_image")
            );
            let visible = json!(wire).to_string().matches("input_image").count();
            assert!(visible <= MAX_TOOL_CONTEXT_IMAGES + 1);
            previous = wire;
        }
        assert_eq!(rotations, [13, 24, 35]);
        let blind = json!(normalize_history_for_prompt(&items, "fixture", false)).to_string();
        assert!(!blind.contains("input_image") && !blind.contains(HANDLE));
        assert_eq!(
            normalize_history_for_prompt(&items, "fixture", true),
            previous
        );
    }

    #[tokio::test]
    async fn references_are_scoped_verified_and_never_sent_as_markers() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open(dunce::canonicalize(dir.path())?).await?;
        let file = store
            .store_file(
                "top",
                None,
                "small.png".into(),
                None,
                b"\x89PNG\r\n\x1a\nTEST".to_vec(),
            )
            .await?;
        let mut items = Vec::new();
        add_shot(&mut items, &file.id, file.bytes as usize, false);
        let normalized = normalize_history_for_prompt(&items, "top", true);
        let mut valid = normalized.clone();
        resolve(&store, "top", &mut valid).await?;
        let value = json!(valid).to_string();
        assert!(!value.contains(HANDLE) && value.contains("data:image/png;base64,"));
        let next = store
            .store_file(
                "top",
                None,
                "again.png".into(),
                None,
                b"\x89PNG\r\n\x1a\nTEST".to_vec(),
            )
            .await?;
        add_shot(&mut items, &next.id, next.bytes as usize, false);
        let mut both = normalize_history_for_prompt(&items, "top", true);
        resolve(&store, "top", &mut both).await?;
        let pair = json!(both).to_string();
        assert_eq!(pair.matches("data:image/png;base64,").count(), 1);
        assert!(pair.contains("byte-identical") && !pair.contains(HANDLE));
        let mut rotated = normalize_history_for_prompt(&items[2..], "top", true);
        resolve(&store, "top", &mut rotated).await?;
        let second = json!(rotated).to_string();
        assert!(second.contains("data:image/png;base64,") && !second.contains("byte-identical"));
        let mut foreign = normalized.clone();
        resolve(&store, "other", &mut foreign).await?;
        let value = json!(foreign).to_string();
        assert!(
            !value.contains(HANDLE)
                && !value.contains("data:image/")
                && value.contains("unavailable")
        );
        let mut wrong_size = normalized.clone();
        wrong_size[1]["output"][1][HANDLE]["bytes"] = json!(1);
        resolve(&store, "top", &mut wrong_size).await?;
        assert!(json!(wrong_size).to_string().contains("unavailable"));
        std::fs::write(store.attachment_path(&file), b"modified")?;
        let mut changed = normalized;
        assert!(resolve(&store, "top", &mut changed).await.is_err());
        Ok(())
    }

    #[test]
    fn oversized_or_forged_handles_are_not_read() {
        let mut items = vec![];
        add_shot(&mut items, "a", MAX_IMAGE_BYTES + 1, false);
        add_shot(&mut items, "b", 100, false);
        items[2]["name"] = json!("untrusted_tool");
        let wire = normalize_history_for_prompt(&items, "fixture", true);
        assert!(!json!(wire).to_string().contains(HANDLE));
    }
}
