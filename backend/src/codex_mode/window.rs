//! Durable compacted history. The cursor and replacement history are one unit.
//! Never persist live permission, skills or workspace instructions. Rebuild them
//! from the current world state at the same insertion point on every restore.
use super::compact::insert_initial_context_before_last_real_user_or_summary;
use super::context::{CodexContextState, WorldStateSnapshot};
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
}

impl Window {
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
    ) -> Result<()> {
        let Some(row) = store.summary(&self.thread_id, key).await? else {
            return Ok(());
        };
        let Some(saved) = Window::decode(&row.text).filter(|w| !w.items.is_empty()) else {
            tracing::warn!("Unreadable context checkpoint, rebuilding from message history");
            return Ok(());
        };
        self.items = insert_initial_context_before_last_real_user_or_summary(
            saved.items,
            world.render_initial_context_items(),
        );
        self.baseline = Some(world.clone());
        self.synced_through_seq = row.through_seq;
        self.last_injected_user_seq = saved.last_injected_user_seq;
        self.window_number = saved.generation;
        Ok(())
    }

    pub(super) async fn commit_window(
        &mut self,
        store: &Store,
        run: &Run,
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
            items: replaced,
            generation: self.window_number + 1,
            last_injected_user_seq: self.last_injected_user_seq,
        };
        let used_before = self.estimated_total_tokens();
        let encoded = next.encode()?;
        let items = insert_initial_context_before_last_real_user_or_summary(next.items, initial);
        let used_after = super::truncate::approx_token_count(&self.frozen_base_instructions)
            + self.tool_definition_tokens
            + super::truncate::estimate_wire_items_tokens(&items);
        store
            .save_codex_window(
                run,
                key,
                self.synced_through_seq,
                &encoded,
                json!({
                    "mode":mode, "window":next.generation, "model_id":run.model_id,
                    "tokens_before":used_before, "tokens_after":used_after,
                }),
            )
            .await?;
        self.items = items;
        self.baseline = Some(world.clone());
        self.window_number = next.generation;
        self.last_server_total_tokens = None;
        self.last_server_item_count = 0;
        self.pending_usage = None;
        Ok(())
    }
}
