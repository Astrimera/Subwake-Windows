//! Prefix-preserving runtime world state and doom-loop circuit breaker.
//!
//! Keep provider instructions stable during tool chains. Routine updates use
//! append-only notices. Revoked or changed memory is removed at once, and
//! a new top-level turn can adopt the current baseline.

use crate::store::commitments::focus::Focus;
use crate::types::digest;
use crate::types::{Chat, Run};
use std::collections::{HashMap, HashSet};
use tokio::sync::Mutex;

#[derive(Clone, Debug, Default)]
pub(crate) struct DynamicSections {
    pub project: String,
    pub manual_developer: String,
    pub manual_agents_md: String,
    pub memory: String,
    pub credentials: String,
    pub qq_hint: String,
    pub collaboration_mode: String,
    pub active_plan: String,
}

#[derive(Clone, Debug)]
struct FrozenChatState {
    baseline: DynamicSections,
    last_hashes: HashMap<&'static str, String>,
    loaded_nested_dirs: HashSet<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RecallKey {
    pub run_id: String,
    pub user_seq: i64,
    pub query_hash: String,
    pub report_seq: Option<i64>,
    pub turn_start_step: i64,
    pub revision: i64,
    pub memory_version: String,
    pub focus: String,
}

/// One bounded slot per chat, independently invalidated on a task or report change.
#[derive(Default)]
pub(crate) struct WorldStateRegistry {
    chats: Mutex<HashMap<String, FrozenChatState>>,
    turn_recalls: Mutex<HashMap<String, (RecallKey, String)>>,
    turn_quotes: Mutex<HashMap<String, (String, i64, Focus)>>,
    // Only the personal coordinator uses this cursor. It never contains text,
    // attachments or cached policy decisions. Rebuild on every scope change.
    trace_cut: Mutex<Option<TraceCut>>,
}

struct TraceCut {
    chat_id: String,
    run_id: String,
    model_id: String,
    revision: i64,
    through: i64,
}

impl WorldStateRegistry {
    pub(super) async fn trace_cut(&self, chat: &Chat, run: &Run) -> Option<i64> {
        self.trace_cut
            .lock()
            .await
            .as_ref()
            .filter(|cut| {
                cut.chat_id == chat.id
                    && cut.run_id == run.id
                    && cut.model_id == run.model_id
                    && cut.revision == chat.history_revision
            })
            .map(|cut| cut.through)
    }

    pub(super) async fn keep_trace_cut(&self, chat: &Chat, run: &Run, through: i64) {
        *self.trace_cut.lock().await = Some(TraceCut {
            chat_id: chat.id.clone(),
            run_id: run.id.clone(),
            model_id: run.model_id.clone(),
            revision: chat.history_revision,
            through,
        });
    }

    /// Keep a quote at the same place and version within one tool chain.
    /// This is reused only after the store has checked that every intervening
    /// update was a verification or scheduled recheck by the same input.
    pub(crate) async fn turn_quote(
        &self,
        chat_id: &str,
        run_id: &str,
        revision: i64,
        live: Option<Focus>,
    ) -> Option<Focus> {
        let mut quotes = self.turn_quotes.lock().await;
        if let Some(selected) = live.as_ref().filter(|f| f.explicit) {
            if selected.own_progress
                && let Some((id, old_revision, old)) = quotes.get(chat_id)
                && id == run_id
                && *old_revision == revision
                && old.seq == selected.seq
            {
                return Some(old.clone());
            }
            quotes.insert(
                chat_id.to_owned(),
                (run_id.to_owned(), revision, selected.clone()),
            );
        } else {
            quotes.remove(chat_id);
        }
        live
    }

    /// Resolve the frozen top-level baseline sections for `chat_id` and compute
    /// any changed sections since the last delivered snapshot.
    ///
    /// On the first call for a chat, the current sections become the frozen
    /// baseline (zero deltas emitted, preserving full compatibility with tests
    /// expecting initial project/memory/credentials in `instructions`).
    /// On subsequent calls, refresh withdrawn profile data in place and
    /// return other changed sections as append-only delta fragments.
    pub(crate) async fn resolve_and_diff(
        &self,
        chat_id: &str,
        live: DynamicSections,
    ) -> (DynamicSections, Vec<(&'static str, String)>) {
        let mut guard = self.chats.lock().await;
        if let Some(state) = guard.get_mut(chat_id) {
            // Additions can use append-only deltas. A correction, deletion,
            // revocation or expiry must also remove the old value from the
            // frozen instructions, including during a multi-step turn.
            if crate::store::work_memory::memory_profile_invalidated(
                &state.baseline.memory,
                &live.memory,
            ) {
                state.baseline.memory.clone_from(&live.memory);
                state
                    .last_hashes
                    .insert("work_memory", digest(live.memory.as_bytes()));
            }
            let mut deltas = Vec::new();
            let pairs: [(&'static str, &str); 8] = [
                ("project_instructions", &live.project),
                ("manual_developer_instructions", &live.manual_developer),
                ("manual_agents_md", &live.manual_agents_md),
                ("work_memory", &live.memory),
                ("credentials", &live.credentials),
                ("qq_hint", &live.qq_hint),
                ("collaboration_mode", &live.collaboration_mode),
                ("active_plan", &live.active_plan),
            ];
            for (section, value) in pairs {
                let hash = digest(value.as_bytes());
                let prev = state.last_hashes.get(section).map(String::as_str);
                if prev != Some(hash.as_str()) {
                    state.last_hashes.insert(section, hash);
                    let content = if value.trim().is_empty() {
                        format!("[{section} cleared]")
                    } else {
                        value.trim().to_owned()
                    };
                    deltas.push((section, content));
                }
            }
            (state.baseline.clone(), deltas)
        } else {
            let mut last_hashes = HashMap::new();
            last_hashes.insert("project_instructions", digest(live.project.as_bytes()));
            last_hashes.insert(
                "manual_developer_instructions",
                digest(live.manual_developer.as_bytes()),
            );
            last_hashes.insert("manual_agents_md", digest(live.manual_agents_md.as_bytes()));
            last_hashes.insert("work_memory", digest(live.memory.as_bytes()));
            last_hashes.insert("credentials", digest(live.credentials.as_bytes()));
            last_hashes.insert("qq_hint", digest(live.qq_hint.as_bytes()));
            last_hashes.insert(
                "collaboration_mode",
                digest(live.collaboration_mode.as_bytes()),
            );
            last_hashes.insert("active_plan", digest(live.active_plan.as_bytes()));
            let baseline = live.clone();
            guard.insert(
                chat_id.to_owned(),
                FrozenChatState {
                    baseline: live,
                    last_hashes,
                    loaded_nested_dirs: HashSet::new(),
                },
            );
            (baseline, Vec::new())
        }
    }

    /// Record whether a nested directory's `AGENTS.md`/`CLAUDE.md` has already
    /// been injected for `chat_id`. Returns `true` if newly seen and should be
    /// injected.
    pub(crate) async fn mark_nested_dir_seen(&self, chat_id: &str, dir_key: &str) -> bool {
        let mut guard = self.chats.lock().await;
        if let Some(state) = guard.get_mut(chat_id) {
            state.loaded_nested_dirs.insert(dir_key.to_owned())
        } else {
            let mut dirs = HashSet::new();
            dirs.insert(dir_key.to_owned());
            guard.insert(
                chat_id.to_owned(),
                FrozenChatState {
                    baseline: DynamicSections::default(),
                    last_hashes: HashMap::new(),
                    loaded_nested_dirs: dirs,
                },
            );
            true
        }
    }

    pub(crate) async fn cached_turn_recall(
        &self,
        chat_id: &str,
        key: &RecallKey,
    ) -> Option<String> {
        let guard = self.turn_recalls.lock().await;
        guard
            .get(chat_id)
            .filter(|(cached, _)| cached == key)
            .map(|(_, text)| text.clone())
    }

    pub(crate) async fn store_turn_recall(&self, chat_id: &str, key: RecallKey, text: String) {
        self.turn_recalls
            .lock()
            .await
            .insert(chat_id.to_owned(), (key, text));
    }

    /// Clear frozen state for a chat (e.g. after rewind or compaction epoch reset).
    pub(crate) async fn reset_chat(&self, chat_id: &str) {
        let prefix = format!("{chat_id}:resp:");
        self.chats
            .lock()
            .await
            .retain(|key, _| key != chat_id && !key.starts_with(&prefix));
        self.turn_recalls.lock().await.remove(chat_id);
        self.turn_quotes.lock().await.remove(chat_id);
        self.trace_cut.lock().await.take_if(|cut| cut.chat_id == chat_id);
    }

    /// Promote `live` into the frozen baseline if any dynamic section drifted from
    /// the stored baseline. Used at `run.steps == 0` on `top` (where `personal_history`
    /// drops prior completed runs' `<reference_context_update>` notices) so new or
    /// deleted preferences/credentials are never lost across turns, while keeping
    /// multi-step turns and unchanged turns 100% prompt-cache frozen.
    pub(crate) async fn promote_baseline_if_drifted(&self, chat_id: &str, live: &DynamicSections) {
        let mut guard = self.chats.lock().await;
        let Some(state) = guard.get_mut(chat_id) else {
            return;
        };
        let drifted = state.baseline.project != live.project
            || state.baseline.manual_developer != live.manual_developer
            || state.baseline.manual_agents_md != live.manual_agents_md
            || state.baseline.memory != live.memory
            || state.baseline.credentials != live.credentials
            || state.baseline.qq_hint != live.qq_hint
            || state.baseline.collaboration_mode != live.collaboration_mode
            || state.baseline.active_plan != live.active_plan;
        if drifted {
            state.baseline = live.clone();
            state
                .last_hashes
                .insert("project_instructions", digest(live.project.as_bytes()));
            state.last_hashes.insert(
                "manual_developer_instructions",
                digest(live.manual_developer.as_bytes()),
            );
            state
                .last_hashes
                .insert("manual_agents_md", digest(live.manual_agents_md.as_bytes()));
            state
                .last_hashes
                .insert("work_memory", digest(live.memory.as_bytes()));
            state
                .last_hashes
                .insert("credentials", digest(live.credentials.as_bytes()));
            state
                .last_hashes
                .insert("qq_hint", digest(live.qq_hint.as_bytes()));
            state.last_hashes.insert(
                "collaboration_mode",
                digest(live.collaboration_mode.as_bytes()),
            );
            state
                .last_hashes
                .insert("active_plan", digest(live.active_plan.as_bytes()));
        }
    }
}

/// Format changed runtime sections into cache-safe append-only context blocks.
///
/// Genuine runtime system directives (`project_instructions`, `collaboration_mode`)
/// are emitted inside `<system_context_update>` (`role: "developer"`), while
/// memory, credential metadata, active plan, and IM hints are emitted inside
/// `<reference_context_update authority="advisory_only">` (`role: "user"`) so
/// AI-authored notes can never outrank explicit user instructions in the
/// model's instruction hierarchy.
pub(crate) fn format_context_delta_notices(deltas: &[(&'static str, String)]) -> Vec<String> {
    let mut system_blocks = Vec::new();
    let mut advisory_blocks = Vec::new();
    for (section, body) in deltas {
        if matches!(
            *section,
            "project_instructions"
                | "manual_developer_instructions"
                | "manual_agents_md"
                | "collaboration_mode"
        ) {
            system_blocks.push((*section, body.as_str()));
        } else {
            advisory_blocks.push((*section, body.as_str()));
        }
    }
    let mut notices = Vec::new();
    if !system_blocks.is_empty() {
        let mut out = String::from("<system_context_update>\n");
        for (section, body) in system_blocks {
            out.push_str(&format!("[{section}]\n{body}\n"));
        }
        out.push_str("</system_context_update>");
        notices.push(out);
    }
    if !advisory_blocks.is_empty() {
        let mut out = String::from(
            "<reference_context_update authority=\"advisory_only\">\n\
             Updated background reference data (non-binding; the user's latest explicit request always takes precedence):\n",
        );
        for (section, body) in advisory_blocks {
            out.push_str(&format!("[{section}]\n{body}\n"));
        }
        out.push_str("</reference_context_update>");
        notices.push(out);
    }
    notices
}

#[allow(dead_code)]
pub(crate) fn format_context_deltas(deltas: &[(&'static str, String)]) -> String {
    format_context_delta_notices(deltas).join("\n")
}

/// Detects repeated identical failing tool invocations AND cyclic repeated
/// `view_image` inspections without intermediate file/command mutations so a
/// stuck agent cannot burn unbounded tokens in a doom loop.
#[derive(Default)]
pub(crate) struct DoomLoopGuard {
    last_signature: Option<String>,
    streak: usize,
    view_image_counts: HashMap<String, usize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DoomLoopAction {
    Continue,
    Warn(usize),
    Abort(usize),
}

impl DoomLoopGuard {
    pub(crate) const WARN_STREAK: usize = 4;
    pub(crate) const ABORT_STREAK: usize = 6;
    pub(crate) const VIEW_IMAGE_WARN_COUNT: usize = 3;
    pub(crate) const VIEW_IMAGE_ABORT_COUNT: usize = 5;

    pub(crate) fn observe_success(&mut self) {
        self.last_signature = None;
        self.streak = 0;
    }

    pub(crate) fn observe_success_tool(
        &mut self,
        tool_name: &str,
        arguments: &str,
    ) -> DoomLoopAction {
        self.observe_success();
        if tool_name == "view_image" {
            let key = serde_json::from_str::<serde_json::Value>(arguments)
                .ok()
                .and_then(|v| {
                    let path = v["path"].as_str()?.trim().to_owned();
                    let workdir = v["workdir"].as_str().unwrap_or("").trim().to_owned();
                    Some(format!("{workdir}\0{path}"))
                })
                .unwrap_or_else(|| arguments.trim().to_owned());
            let count = self.view_image_counts.entry(key).or_insert(0);
            *count += 1;
            if *count >= Self::VIEW_IMAGE_ABORT_COUNT {
                return DoomLoopAction::Abort(*count);
            } else if *count == Self::VIEW_IMAGE_WARN_COUNT {
                return DoomLoopAction::Warn(*count);
            }
        } else if matches!(
            tool_name,
            "run_command"
                | "exec_command"
                | "write_file"
                | "apply_patch"
                | "subwake_browser"
                | "computer_use_ultra"
        ) {
            // Mutating/interactive tools can regenerate image files on disk.
            self.view_image_counts.clear();
        }
        DoomLoopAction::Continue
    }

    pub(crate) fn observe_failure(
        &mut self,
        tool_name: &str,
        arguments: &str,
        error: &str,
    ) -> DoomLoopAction {
        let normalized_err: String = error.trim().chars().take(160).collect();
        let sig = digest(format!("{tool_name}\0{arguments}\0{normalized_err}").as_bytes());
        if self.last_signature.as_deref() == Some(sig.as_str()) {
            self.streak += 1;
        } else {
            self.last_signature = Some(sig);
            self.streak = 1;
        }
        if self.streak >= Self::ABORT_STREAK {
            DoomLoopAction::Abort(self.streak)
        } else if self.streak == Self::WARN_STREAK {
            DoomLoopAction::Warn(self.streak)
        } else {
            DoomLoopAction::Continue
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn own_proof_keeps_the_trigger_but_intervening_edits_replace_it() {
        let registry = WorldStateRegistry::default();
        let resolve = |seq, own_progress, query: &str| {
            registry.turn_quote(
                "top",
                "run",
                0,
                Some(Focus {
                    seq,
                    own_progress,
                    explicit: true,
                    query: Some(query.into()),
                    ..Default::default()
                }),
            )
        };
        assert_eq!(
            resolve(4, false, "original")
                .await
                .unwrap()
                .query
                .as_deref(),
            Some("original")
        );
        assert_eq!(
            resolve(4, true, "own evidence")
                .await
                .unwrap()
                .query
                .as_deref(),
            Some("original")
        );
        assert_eq!(
            resolve(4, false, "edited").await.unwrap().query.as_deref(),
            Some("edited")
        );
        assert_eq!(
            resolve(5, true, "new turn").await.unwrap().query.as_deref(),
            Some("new turn")
        );
        registry.reset_chat("top").await;
        assert_eq!(
            resolve(5, true, "rebuilt").await.unwrap().query.as_deref(),
            Some("rebuilt")
        );
    }

    #[tokio::test]
    async fn withdrawn_profile_entries_do_not_survive_the_frozen_prefix() {
        let registry = WorldStateRegistry::default();
        let mut sections=DynamicSections{
            memory:"<user_profile authority=\"advisory_only\">\n[{\"id\":\"a\",\"revision\":1,\"text\":\"old\"}]\n</user_profile>".into(),
            ..Default::default()
        };
        registry.resolve_and_diff("top", sections.clone()).await;
        sections.memory = sections
            .memory
            .replace("\":1,", "\":2,")
            .replace("old", "edited");
        let (edited, _) = registry.resolve_and_diff("top", sections.clone()).await;
        assert_eq!(edited.memory, sections.memory);
        sections.memory.clear();
        let (withdrawn, _) = registry.resolve_and_diff("top", sections).await;
        assert!(withdrawn.memory.is_empty());
    }

    #[tokio::test]
    async fn world_state_freezes_baseline_and_emits_only_changed_deltas() {
        let reg = WorldStateRegistry::default();
        let init = DynamicSections {
            project: "AGENTS v1".into(),
            memory: "mem v1".into(),
            ..Default::default()
        };
        let (base1, delta1) = reg.resolve_and_diff("chat-1", init.clone()).await;
        assert_eq!(base1.project, "AGENTS v1");
        assert!(delta1.is_empty());

        let (base2, delta2) = reg.resolve_and_diff("chat-1", init).await;
        assert_eq!(base2.project, "AGENTS v1");
        assert!(delta2.is_empty());

        let updated = DynamicSections {
            project: "AGENTS v1".into(),
            memory: "mem v2".into(),
            ..Default::default()
        };
        let (base3, delta3) = reg.resolve_and_diff("chat-1", updated.clone()).await;
        // Baseline remains frozen!
        assert_eq!(base3.memory, "mem v1");
        assert_eq!(delta3.len(), 1);
        assert_eq!(delta3[0].0, "work_memory");
        assert_eq!(delta3[0].1, "mem v2");

        // Next call with same updated state emits zero deltas again.
        let (_, delta4) = reg.resolve_and_diff("chat-1", updated).await;
        assert!(delta4.is_empty());
    }

    #[test]
    fn doom_loop_guard_warns_and_aborts_on_identical_failures() {
        let mut guard = DoomLoopGuard::default();
        for _ in 0..3 {
            assert_eq!(
                guard.observe_failure("run_command", "{\"command\":\"false\"}", "exit 1"),
                DoomLoopAction::Continue
            );
        }
        assert_eq!(
            guard.observe_failure("run_command", "{\"command\":\"false\"}", "exit 1"),
            DoomLoopAction::Warn(4)
        );
        assert_eq!(
            guard.observe_failure("run_command", "{\"command\":\"false\"}", "exit 1"),
            DoomLoopAction::Continue
        );
        assert_eq!(
            guard.observe_failure("run_command", "{\"command\":\"false\"}", "exit 1"),
            DoomLoopAction::Abort(6)
        );
        guard.observe_success();
        assert_eq!(
            guard.observe_failure("run_command", "{\"command\":\"false\"}", "exit 1"),
            DoomLoopAction::Continue
        );
    }

    #[test]
    fn doom_loop_guard_catches_cyclic_view_image_thrashing_and_resets_after_mutation() {
        let mut guard = DoomLoopGuard::default();
        let pages = [
            "{\"path\":\"p1.png\",\"workdir\":\"out\"}",
            "{\"path\":\"p2.png\",\"workdir\":\"out\"}",
            "{\"path\":\"p3.png\",\"workdir\":\"out\"}",
            "{\"path\":\"p4.png\",\"workdir\":\"out\"}",
        ];
        // Cycles 1 and 2 are allowed without warning
        for _ in 0..2 {
            for p in pages {
                assert_eq!(
                    guard.observe_success_tool("view_image", p),
                    DoomLoopAction::Continue
                );
            }
        }
        // Cycle 3 triggers warning on each repeated file
        assert_eq!(
            guard.observe_success_tool("view_image", pages[0]),
            DoomLoopAction::Warn(3)
        );
        // Cycle 4 continues, Cycle 5 aborts
        assert_eq!(
            guard.observe_success_tool("view_image", pages[0]),
            DoomLoopAction::Continue
        );
        assert_eq!(
            guard.observe_success_tool("view_image", pages[0]),
            DoomLoopAction::Abort(5)
        );
        // Mutating tool resets view_image counts so regenerated images can be re-inspected
        assert_eq!(
            guard.observe_success_tool("run_command", "{\"command\":\"render\"}"),
            DoomLoopAction::Continue
        );
        assert_eq!(
            guard.observe_success_tool("view_image", pages[0]),
            DoomLoopAction::Continue
        );
    }
}
