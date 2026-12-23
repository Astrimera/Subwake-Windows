pub(crate) mod calibration;
mod checkpoint;
mod digest;
pub(crate) mod groups;
mod jobs;
mod ledger;
mod personal;
mod transcript;
pub(crate) mod world_state;

use super::Service;
use crate::error::{Fault, Result};
use crate::provider::RegistryReply;
use crate::store::agent_architecture::AgentArchitecture;
use crate::store::commitments::focus::Focus;
use crate::types::{Chat, Item, Message, Run};
use groups::{Group, group_messages};

const HISTORY_PAGE: i64 = 300;

fn is_memory_delta(item: &Item) -> bool {
    matches!(item, Item::Notice { text }
        if text.starts_with("<reference_context_update") && text.contains("\n[work_memory]\n"))
}

/// Checkpoint and ledger windows lose the source sequences. Use the original
/// report content to avoid moving the quote after later system notices.
fn trigger_slot(history: &[Item], focus: &Focus) -> Option<usize> {
    if let Some(hash) = &focus.report_hash {
        history
            .iter()
            .rposition(|item| {
                matches!(item, Item::Notice { text }
                if crate::types::digest(text.as_bytes()) == *hash)
            })
    } else {
        history
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, item)| matches!(item, Item::User { .. }))
            .nth(focus.later)
            .map(|(index, _)| index)
    }
}

impl Service {
    /// Compare immediately before sending. Retain neither a read transaction nor
    /// the actual reference text while loading attachments or calling a model.
    pub(super) async fn coordinator_stamp(&self, chat: &Chat, run: &Run) -> Result<Option<String>> {
        if chat.kind != "top" && !chat.is_responsibility {
            return Ok(None);
        }
        let version = self.store.memory_context_version(chat).await?;
        let focus = self
            .store
            .coordinator_focus(run)
            .await?
            .map(|f| f.fingerprint())
            .transpose()?;
        let (revision, latest): (i64, i64) = sqlx::query_as(
            "SELECT history_revision,COALESCE((SELECT MAX(seq) FROM messages m
                WHERE m.chat_id=c.id AND json_extract(m.item,'$.type')='user'),0)
               FROM chats c WHERE c.id=?",
        )
        .bind(&chat.id)
        .fetch_one(&self.store.pool)
        .await?;
        Ok(Some(crate::types::digest(&serde_json::to_vec(&(
            version, revision, latest, focus,
        ))?)))
    }

    async fn filter_context(
        &self,
        chat: &Chat,
        run: &Run,
        mut history: Vec<Item>,
    ) -> Result<Vec<Item>> {
        // A previous step may have saved the then-current profile as an
        // advisory delta. Removing it from the frozen prompt alone is insufficient.
        if history.iter().any(is_memory_delta) {
            let live = self.store.active_work_memory(chat, Some(run)).await?;
            history.retain(|item| {
                !matches!(item, Item::Notice { text } if is_memory_delta(item)
                    && crate::store::work_memory::memory_profile_invalidated(text, &live))
            });
        }
        self.store.filter_memory_history(&mut history).await?;
        Ok(history)
    }

    pub(super) async fn history(
        &self,
        chat: &Chat,
        run: &Run,
        budget: usize,
        selected: &RegistryReply,
        fallback_arch: AgentArchitecture,
    ) -> Result<Vec<Item>> {
        loop {
            let settings = self.store.agent_architecture().await?;
            let focus = if chat.kind == "top" || chat.is_responsibility {
                let live = self.store.coordinator_focus(run).await?;
                self.world_state
                    .turn_quote(&chat.id, &run.id, chat.history_revision, live)
                    .await
            } else {
                None
            };
            if chat.kind == "top" && settings.architecture == AgentArchitecture::Codex {
                let history = self.personal_history(chat, run, budget, focus).await;
                if self.store.agent_architecture().await? == settings {
                    return self.filter_context(chat, run, history?).await;
                }
                continue;
            }
            // Other architectures build a contiguous history suffix. Reserve
            // the quote before compaction, then insert the transient reference.
            let mut reference = Vec::new();
            if let Some(f) = &focus {
                if let Some(index) = &f.index {
                    reference.push(index.clone());
                }
                if let Some(detail) = &f.detail {
                    reference.push(detail.clone());
                }
                if !f.explicit
                    && reference
                        .iter()
                        .map(groups::item_content_bytes)
                        .sum::<usize>()
                        + 2048
                        > budget
                {
                    reference.clear();
                }
            }
            let reserved = reference.iter().map(groups::item_content_bytes).sum();
            let window_budget = budget.checked_sub(reserved).ok_or_else(|| {
                Fault::invalid("The quoted commitment exceeds the available context window")
            })?;
            let effective = match settings.architecture {
                // `Service::turn` only runs Subwake native loops; if global architecture
                // was switched to `codex` mid-run (or chat pinned `agent_mode = "subwake"`),
                // keep the run's non-Codex architecture (or cache-friendly `Ledger`).
                AgentArchitecture::Codex => match fallback_arch {
                    AgentArchitecture::Codex => AgentArchitecture::Ledger,
                    other => other,
                },
                other => other,
            };
            let mut history = match effective {
                AgentArchitecture::Checkpoint => {
                    self.checkpoint_history(chat, run, window_budget, selected, settings)
                        .await?
                }
                AgentArchitecture::RollingHistory => {
                    self.rolling_history(chat, run, window_budget, selected).await?
                }
                AgentArchitecture::Ledger | AgentArchitecture::Codex => {
                    self.ledger_history(chat, run, window_budget, selected, settings)
                        .await?
                }
            };
            // A settings save can race with the auxiliary model request.
            if self.store.agent_architecture().await? != settings {
                continue;
            }
            if let Some(f) = &focus
                && !reference.is_empty()
            {
                let slot = trigger_slot(&history, f).unwrap_or(0);
                history.splice(slot..slot, reference);
            }
            if chat.kind == "top" {
                // Only use spare space after the complete transcript and required
                // quotes. Transient recall must never enter a stored checkpoint.
                self.insert_window_recall(chat, run, focus.as_ref(), budget, &mut history)
                    .await?;
            }
            return self.filter_context(chat, run, history).await;
        }
    }

    async fn rolling_history(
        &self,
        chat: &Chat,
        run: &Run,
        budget: usize,
        selected: &RegistryReply,
    ) -> Result<Vec<Item>> {
        let messages = self.store.messages(&chat.id, None, HISTORY_PAGE).await?;
        let groups = group_messages(messages, budget, 0)?;
        let start = fit_recent(&groups, budget.saturating_sub(1800), budget)?;
        let mut history = vec![];
        if let Some(first) = groups.get(start)
            && let Some(summary) = self
                .context_summary(run, first.first, selected)
                .await?
            && !summary.is_empty()
        {
            history.push(Item::Notice {
                text: format!(
                    "Earlier context summary. Verify details against chat history.\n{summary}"
                ),
            });
        }
        history.extend(groups.into_iter().skip(start).flat_map(|group| group.items));
        Ok(history)
    }
}

fn fit_recent(groups: &[Group], limit: usize, budget: usize) -> Result<usize> {
    if groups
        .last()
        .is_some_and(|group| group.bytes > budget.saturating_add(4 * 1024))
    {
        return Err(Fault::invalid(
            "recent message or tool batch exceeds this model's context; choose a larger context model",
        ));
    }
    Ok(recent_start(groups, limit))
}

fn recent_start(groups: &[Group], limit: usize) -> usize {
    let mut start = groups.len();
    let mut used = 0;
    for (index, group) in groups.iter().enumerate().rev() {
        if used + group.bytes > limit && start != groups.len() {
            break;
        }
        used += group.bytes;
        start = index;
    }
    start
}

/// Drop the extra row fetched to detect a page that did not reach the start.
fn trim_probe_row(messages: &mut Vec<Message>) -> bool {
    let limited = messages.len() > HISTORY_PAGE as usize;
    if limited {
        messages.remove(0);
    }
    limited
}

#[test]
fn report_keeps_its_context_when_a_later_notice_arrives() {
    let history =
        ["summary", "worker report", "context update"].map(|s| Item::Notice { text: s.into() });
    let focus = Focus {
        report_hash: Some(crate::types::digest(b"worker report")),
        ..Default::default()
    };
    assert_eq!(trigger_slot(&history[..2], &focus), Some(1));
    assert_eq!(trigger_slot(&history, &focus), Some(1));
    assert_eq!(trigger_slot(&history[2..], &focus), None);
}
