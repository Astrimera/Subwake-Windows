//! Durable compacted history. The cursor and replacement history are one unit.
//! Never persist live permission, skills or workspace instructions. Rebuild them
//! from the current world state at the same insertion point on every restore.
use super::compact::{insert_initial_context_before_last_real_user_or_summary, is_summary_message};
use super::context::is_real_user_message;
use super::context::{CodexContextState, WorldStateSnapshot};
use super::prompts::{HISTORY_DIGEST_PREFIX, LOCAL_COMPACT_SUMMARY_PREFIX};
use super::truncate::{TruncationPolicy, truncate_text};
use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::Run;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Serialize, Deserialize)]
struct Window {
    items: Vec<Value>,
    generation: u64,
    last_injected_user_seq: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    portable: Option<String>,
}

fn visible_text(item: &Value) -> String {
    let text = if let Some(text) = item["content"].as_str() {
        text.to_owned()
    } else {
        item["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|p| {
                matches!(
                    p["type"].as_str(),
                    Some("input_text" | "output_text" | "text")
                )
            })
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
    };
    crate::store::secret_history::scrub_inline_secrets(&text).unwrap_or(text)
}

fn opaque(item: &Value) -> bool {
    matches!(
        item["type"].as_str(),
        Some("compaction" | "context_compaction")
    )
}

fn strip_summary_prefix(text: &str) -> &str {
    text.trim()
        .trim_start_matches(LOCAL_COMPACT_SUMMARY_PREFIX)
        .trim_start_matches(HISTORY_DIGEST_PREFIX)
        .trim()
}

/// Keep a bounded, readable handoff even if a future model can't consume the
/// encrypted state. Include visible assistant text, tool names and result references.
/// User messages are retained separately by the normal replacement policy.
pub(super) fn history_digest(items: &[Value], previous: Option<&str>) -> String {
    let mut notes = Vec::new();
    let mut tools = std::collections::BTreeMap::new();
    let mut references = Vec::new();
    let mut remaining = 4096;
    for item in items.iter().rev() {
        // A legacy remote marker comes *after* the visible messages. Those
        // messages are the only record of progress if no companion exists.
        if (opaque(item) && previous.is_some()) || is_summary_message(item) {
            break;
        }
        if references.len() < 24
            && let Some(seq) = item["_subwake_result_seq"].as_i64()
        {
            references.push(match item["_subwake_result_ok"].as_bool() {
                Some(true) => format!("{seq} (ok)"),
                Some(false) => format!("{seq} (failed)"),
                None => seq.to_string(),
            });
        }
        if opaque(item) {
            continue;
        }
        if (item["role"] == "assistant" || item["_subwake_chat_text"].is_string()) && remaining > 32
        {
            let text = if let Some(text) = item["_subwake_chat_text"].as_str() {
                crate::store::secret_history::scrub_inline_secrets(text)
                    .unwrap_or_else(|| text.to_owned())
            } else {
                visible_text(item)
            };
            if !text.trim().is_empty() {
                let note = truncate_text(&text, TruncationPolicy::Tokens(remaining.min(768)));
                remaining = remaining.saturating_sub(note.len().div_ceil(4) + 1);
                notes.push(note);
            }
        }
        if matches!(
            item["type"].as_str(),
            Some("function_call" | "custom_tool_call" | "tool_search_call")
        ) {
            let name = item["name"].as_str().unwrap_or("tool_search");
            if name.len() <= 100
                && name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "_-.".contains(c))
            {
                *tools.entry(name).or_insert(0usize) += 1;
            }
        }
    }
    notes.reverse();
    let mut prior = items
        .iter()
        .rev()
        .find(|it| is_summary_message(it))
        .map(visible_text)
        .unwrap_or_else(|| previous.unwrap_or_default().to_owned());
    prior = truncate_text(strip_summary_prefix(&prior), TruncationPolicy::Tokens(4096));
    let calls = tools
        .iter()
        .take(64)
        .map(|(name, n)| format!("{name} x{n}"))
        .collect::<Vec<_>>()
        .join(", ");
    let mut digest = format!(
        "{prior}\nPartial history from visible messages. Verify any missing details before acting.\n{}",
        notes.join("\n")
    );
    if !calls.is_empty() {
        digest.push_str(&format!("\nTool calls (outcomes unverified): {calls}"));
    }
    if !references.is_empty() {
        digest.push_str(&format!(
            "\nRecent tool results via read_history, newest message_seq first: {}",
            references.join(", ")
        ));
    }
    digest
}

impl Window {
    /// Rebuild messages from an allowlist. Never forward provider IDs, media,
    /// replay fields, encrypted tokens, tool schemas, or old world state.
    fn portable_items(&self) -> Option<Vec<Value>> {
        let mut items = Vec::new();
        for item in &self.items {
            if item["_subwake_user"] != false && is_real_user_message(item) {
                let text = visible_text(item);
                if !text.trim().is_empty() {
                    items.push(json!({"type":"message","role":"user","_subwake_user":true,
                        "content":[{"type":"input_text","text":text}]}));
                }
            }
        }
        let summary =
            if let Some(marker) = self.items.iter().rev().find(|it| is_summary_message(it)) {
                visible_text(marker)
            } else if self.items.iter().any(opaque) {
                // v1 windows written before the companion field retain visible
                // messages. Don't advance the cursor on opaque-only legacy data.
                if self.portable.is_none()
                    && items.is_empty()
                    && !self
                        .items
                        .iter()
                        .any(|it| it["role"] == "assistant" && !visible_text(it).trim().is_empty())
                {
                    return None;
                }
                let digest = self
                    .portable
                    .clone()
                    .unwrap_or_else(|| history_digest(&self.items, None));
                let digest =
                    crate::store::secret_history::scrub_inline_secrets(&digest).unwrap_or(digest);
                format!("{HISTORY_DIGEST_PREFIX}\n{digest}")
            } else {
                return None;
            };
        if strip_summary_prefix(&summary).is_empty() {
            return None;
        }
        items.push(json!({"type":"message","role":"user","_subwake_user":false,
            "content":[{"type":"input_text","text":summary}]}));
        Some(items)
    }
    fn encode(&self) -> Result<String> {
        let data = serde_json::to_string(self)?;
        #[cfg(windows)]
        {
            use base64::{Engine, engine::general_purpose::STANDARD};
            return Ok(STANDARD.encode(crate::provider::secret::protect(&data)?));
        }
        #[cfg(not(windows))]
        Ok(data)
    }

    fn decode(data: &str) -> Option<Self> {
        #[cfg(windows)]
        let data = {
            use base64::{Engine, engine::general_purpose::STANDARD};
            crate::provider::secret::unprotect(&STANDARD.decode(data).ok()?).ok()?
        };
        serde_json::from_str(&data).ok()
    }
}

impl CodexContextState {
    pub(super) async fn restore_window(
        &mut self,
        store: &Store,
        key: &str,
        world: &WorldStateSnapshot,
    ) -> Result<Option<&'static str>> {
        // Freshness first. Prefer exact replay for equally recent checkpoints.
        // Leave the original intact so switching back is lossless.
        let recovery_key = format!("{key}:recovery");
        let keys: Vec<String> = sqlx::query_scalar(
            "SELECT kind FROM summaries s WHERE chat_id=? AND kind GLOB 'codex_window_v1:*'
             AND error IS NULL AND through_seq>0 AND EXISTS
               (SELECT 1 FROM messages m WHERE m.chat_id=s.chat_id AND m.seq=s.through_seq)
             ORDER BY through_seq DESC,(kind=?) DESC,(kind=?) DESC,updated_at DESC",
        )
        .bind(&self.thread_id)
        .bind(key)
        .bind(&recovery_key)
        .fetch_all(&store.pool)
        .await?;
        for kind in keys {
            let Some(row) = store.summary(&self.thread_id, &kind).await? else {
                continue;
            };
            let Some(saved) = Window::decode(&row.text).filter(|w| {
                w.last_injected_user_seq <= row.through_seq
                    && w.items.iter().any(|i| opaque(i) || is_summary_message(i))
            }) else {
                tracing::warn!("Unreadable context checkpoint, trying earlier history");
                continue;
            };
            let exact = kind == key || kind == recovery_key;
            let items = if exact {
                self.portable_summary = saved.portable;
                saved.items
            } else if let Some(items) = saved.portable_items() {
                items
            } else {
                continue;
            };
            self.items = insert_initial_context_before_last_real_user_or_summary(
                items,
                world.render_initial_context_items(),
            );
            self.baseline = Some(world.clone());
            self.synced_through_seq = row.through_seq;
            self.last_injected_user_seq = saved.last_injected_user_seq;
            self.window_number = saved.generation;
            return Ok(Some(if kind == recovery_key {
                "recovery"
            } else if exact {
                "exact"
            } else {
                "portable"
            }));
        }
        Ok(None)
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn commit_window(
        &mut self,
        store: &Store,
        run: &Run,
        history_revision: i64,
        key: &str,
        mode: &str,
        mut replaced: Vec<Value>,
        world: &WorldStateSnapshot,
    ) -> Result<()> {
        let initial = world.render_initial_context_items();
        let pos = replaced
            .windows(initial.len())
            .position(|w| w == initial)
            .ok_or_else(|| Fault::conflict("compacted history lacks its initial context"))?;
        replaced.drain(pos..pos + initial.len());
        let next = Window {
            portable: replaced
                .iter()
                .any(opaque)
                .then(|| history_digest(&self.items, self.portable_summary.as_deref())),
            items: replaced,
            generation: self.window_number + 1,
            last_injected_user_seq: self.last_injected_user_seq,
        };
        let used_before = self.estimated_total_tokens();
        let encoded = next.encode()?;
        let items = insert_initial_context_before_last_real_user_or_summary(next.items, initial);
        let used_after = super::truncate::approx_token_count(&self.frozen_base_instructions)
            + self.tool_definition_tokens
            + self.estimate_items(&items);
        store
            .save_codex_window(
                run,
                history_revision,
                key,
                self.synced_through_seq,
                &encoded,
                json!({
                    "mode":mode, "window":next.generation, "model_id":run.model_id,
                    "tokens_before":used_before, "tokens_after":used_after,
                }),
            )
            .await?;
        crate::provider::diagnostics::compacted(&run.chat_id);
        self.portable_summary = next.portable;
        self.items = items;
        self.baseline = Some(world.clone());
        self.window_number = next.generation;
        self.last_server_total_tokens = None;
        self.last_server_item_count = 0;
        self.pending_usage = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn legacy() -> Window {
        Window {
            items: vec![
                json!({"role":"developer","content":"old permissions"}),
                json!({"role":"user","_subwake_user":false,"content":"old notice"}),
                json!({"role":"user","id":"provider-id","content":[
                    {"type":"input_text","text":"original task"},
                    {"type":"input_image","image_url":"private-media"}
                ]}),
                json!({"role":"assistant","content":[{"type":"output_text","text":"visible progress"},
                    {"type":"reasoning","text":"hidden text"}],"reasoning_content":"private-state"}),
                json!({"type":"compaction","encrypted_content":"opaque-state"}),
            ],
            generation: 4,
            last_injected_user_seq: 0,
            portable: None,
        }
    }

    #[test]
    fn portable_is_a_text_allowlist_and_never_mutates_native_state() {
        let old = legacy();
        let mut saved = Window::decode(&old.encode().unwrap()).unwrap();
        let items = saved.portable_items().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["content"][0]["text"], "original task");
        assert!(is_summary_message(&items[1]));
        let text = json!(items).to_string();
        assert!(text.contains("visible progress"));
        for secret in [
            "old permissions",
            "old notice",
            "provider-id",
            "private-media",
            "hidden text",
            "private-state",
            "opaque-state",
        ] {
            assert!(!text.contains(secret));
        }
        assert_eq!(saved.items, old.items);
        saved.items.retain(opaque);
        assert!(saved.portable_items().is_none());
        saved.portable = Some("checkpoint companion".into());
        assert!(
            json!(saved.portable_items().unwrap())
                .to_string()
                .contains("checkpoint companion")
        );
    }

    #[tokio::test]
    async fn restore_uses_freshest_valid_window_and_prefers_exact_ties() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::open(root.path().to_path_buf()).await?;
        let chat = store
            .create_chat(crate::store::NewChat {
                mode: crate::store::ChatMode::Quick,
                ..Default::default()
            })
            .await?;
        let world = WorldStateSnapshot {
            model_slug: "current".into(),
            model_base_instructions: "base".into(),
            developer_instructions: None,
            role_context: String::new(),
            skills_catalog: None,
            tools_fragment: None,
            permissions_fragment: "fresh policy".into(),
            collaboration_mode: "default".into(),
            collaboration_fragment: String::new(),
            agents_md_text: String::new(),
            agents_md_dir: None,
            environment_xml: "<environment_context/>".into(),
        };
        let native = legacy().encode()?;
        for (seq, kind, value) in [
            (1, "exact", &native[..]),
            (2, "other", &native),
            (3, "bad", "corrupt"),
        ] {
            sqlx::query("INSERT INTO messages(seq,chat_id,item,created_at) VALUES (?,?,?,1)")
                .bind(seq)
                .bind(&chat.id)
                .bind(json!({"type":"user","text":"task","files":[]}).to_string())
                .execute(&store.pool)
                .await?;
            sqlx::query("INSERT INTO summaries(chat_id,kind,through_seq,through_offset,attempted_seq,text,model_id,updated_at)
                VALUES (?,?,?,0,?,?,?,1)")
                .bind(&chat.id).bind(format!("codex_window_v1:{kind}")).bind(seq).bind(seq).bind(value).bind("id")
                .execute(&store.pool).await?;
        }
        for (kind, mode) in [("exact", "portable"), ("other", "exact")] {
            let mut ctx = CodexContextState::new(chat.id.clone(), "base".into());
            assert_eq!(
                ctx.restore_window(&store, &format!("codex_window_v1:{kind}"), &world)
                    .await?,
                Some(mode)
            );
            assert_eq!(ctx.synced_through_seq, 2);
            assert_eq!(ctx.window_number, 4);
            assert_eq!(ctx.items.iter().any(opaque), mode == "exact");
            assert!(json!(ctx.items).to_string().contains("fresh policy"));
        }
        Ok(())
    }
}
