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

/// Thread-safe registry of frozen prompt baselines per chat.
#[derive(Default)]
pub(crate) struct WorldStateRegistry {
    chats: Mutex<HashMap<String, FrozenChatState>>,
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

    /// Clear frozen state for a chat (e.g. after rewind or compaction epoch reset).
    pub(crate) async fn reset_chat(&self, chat_id: &str) {
        self.chats.lock().await.remove(chat_id);
    }
}

/// Format changed runtime sections into a cache-safe append-only context block.
pub(crate) fn format_context_deltas(deltas: &[(&'static str, String)]) -> String {
    let mut out = String::from("<system_context_update>\n");
    for (section, body) in deltas {
        out.push_str(&format!("[{section}]\n{body}\n"));
    }
    out.push_str("</system_context_update>");
    out
}

/// Detects repeated identical failing tool invocations within a run so a stuck
/// agent cannot burn unbounded tokens in a doom loop.
#[derive(Default)]
pub(crate) struct DoomLoopGuard {
    last_signature: Option<String>,
    streak: usize,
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

    pub(crate) fn observe_success(&mut self) {
        self.last_signature = None;
        self.streak = 0;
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
}
