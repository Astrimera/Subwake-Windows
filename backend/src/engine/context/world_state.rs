//! Prefix-preserving runtime world state and doom-loop circuit breaker.
//!
//! Keeps top-level provider `instructions` byte-immutable across turns of a
//! chat epoch so prompt caches stay warm even when work memory, credentials,
//! `AGENTS.md`, collaboration mode, or active plan change mid-session.
//! Any runtime change after the frozen baseline is emitted as an append-only
//! `<system_context_update>` notice at the tail of the chat transcript.

use crate::types::digest;
use std::collections::{HashMap, HashSet};
use tokio::sync::Mutex;

#[derive(Clone, Debug, Default)]
pub(crate) struct DynamicSections {
    pub project: String,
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

/// Thread-safe registry of frozen prompt baselines and per-turn recall caches per chat.
#[derive(Default)]
pub(crate) struct WorldStateRegistry {
    chats: Mutex<HashMap<String, FrozenChatState>>,
    turn_recalls: Mutex<HashMap<String, (i64, String)>>,
}

impl WorldStateRegistry {
    /// Resolve the frozen top-level baseline sections for `chat_id` and compute
    /// any changed sections since the last delivered snapshot.
    ///
    /// On the first call for a chat, the current sections become the frozen
    /// baseline (zero deltas emitted, preserving full compatibility with tests
    /// expecting initial project/memory/credentials in `instructions`).
    /// On subsequent calls, the frozen baseline is ALWAYS returned for
    /// `instructions` while changed sections are returned as delta fragments to
    /// append at the tail of the transcript.
    pub(crate) async fn resolve_and_diff(
        &self,
        chat_id: &str,
        live: DynamicSections,
    ) -> (DynamicSections, Vec<(&'static str, String)>) {
        let mut guard = self.chats.lock().await;
        if let Some(state) = guard.get_mut(chat_id) {
            let mut deltas = Vec::new();
            let pairs: [(&'static str, &str); 6] = [
                ("project_instructions", &live.project),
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

    /// Return the cached Layer 2+3 turn recall block for `(chat_id, latest_user_seq)`
    /// so multi-step tool loops inside the same user turn stay 100% prompt-cache-stable.
    pub(crate) async fn cached_turn_recall(&self, chat_id: &str, user_seq: i64) -> Option<String> {
        let guard = self.turn_recalls.lock().await;
        guard
            .get(chat_id)
            .filter(|(seq, _)| *seq == user_seq)
            .map(|(_, text)| text.clone())
    }

    pub(crate) async fn store_turn_recall(&self, chat_id: &str, user_seq: i64, text: String) {
        self.turn_recalls
            .lock()
            .await
            .insert(chat_id.to_owned(), (user_seq, text));
    }

    /// Clear frozen state for a chat (e.g. after rewind or compaction epoch reset).
    pub(crate) async fn reset_chat(&self, chat_id: &str) {
        self.chats.lock().await.remove(chat_id);
        self.turn_recalls.lock().await.remove(chat_id);
    }

    /// Promote `live` into the frozen baseline if any dynamic section drifted from
    /// the stored baseline. Used at `run.steps == 0` on `top` (where `personal_history`
    /// drops prior completed runs' `<reference_context_update>` notices) so new or
    /// deleted preferences/credentials are never lost across turns, while keeping
    /// multi-step turns and unchanged turns 100% prompt-cache frozen.
    pub(crate) async fn promote_baseline_if_drifted(
        &self,
        chat_id: &str,
        live: &DynamicSections,
    ) {
        let mut guard = self.chats.lock().await;
        let Some(state) = guard.get_mut(chat_id) else {
            return;
        };
        let drifted = state.baseline.project != live.project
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
        if matches!(*section, "project_instructions" | "collaboration_mode") {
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
