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
use crate::types::{Chat, Item, Message, Run};
use groups::{Group, group_messages};

const HISTORY_PAGE: i64 = 300;

impl Service {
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
            if chat.kind == "top" && settings.architecture == AgentArchitecture::Codex {
                let history = self.personal_history(chat, run, budget).await;
                if self.store.agent_architecture().await? == settings {
                    return history;
                }
                continue;
            }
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
            let history = match effective {
                AgentArchitecture::Checkpoint => {
                    self.checkpoint_history(chat, budget, selected, settings)
                        .await?
                }
                AgentArchitecture::RollingHistory => {
                    self.rolling_history(chat, budget, selected).await?
                }
                AgentArchitecture::Ledger | AgentArchitecture::Codex => {
                    self.ledger_history(chat, budget, selected, settings)
                        .await?
                }
            };
            // A settings save can race with the auxiliary model request.
            if self.store.agent_architecture().await? == settings {
                return Ok(history);
            }
        }
    }

    async fn rolling_history(
        &self,
        chat: &Chat,
        budget: usize,
        selected: &RegistryReply,
    ) -> Result<Vec<Item>> {
        let messages = self.store.messages(&chat.id, None, HISTORY_PAGE).await?;
        let groups = group_messages(messages, budget, 0)?;
        let start = fit_recent(&groups, budget.saturating_sub(1800), budget)?;
        let mut history = vec![];
        if let Some(first) = groups.get(start)
            && let Some(summary) = self
                .context_summary(&chat.id, first.first, selected)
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
