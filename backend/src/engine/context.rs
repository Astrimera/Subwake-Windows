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
            let mut history = match effective {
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
                splice_turn_style_anchor(&mut history, crate::agents::Tier::of(chat));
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

/// Insert a high-authority `role: "developer"` style anchor immediately before
/// the latest `Item::User` in non-`personal` Subwake native histories (Ledger /
/// Checkpoint / Rolling) so older defensive turns in existing project/worker
/// chats do not override the anti-defensiveness instructions via in-context
/// imitation, while keeping the prefix 100% cache-stable across all tool steps
/// of the active run.
fn splice_turn_style_anchor(history: &mut Vec<Item>, tier: crate::agents::Tier) {
    if history.iter().any(|item| {
        matches!(item, Item::Notice { text } if text.contains("[communication_style]"))
    }) {
        return;
    }
    let anchor = if matches!(
        tier,
        crate::agents::Tier::Coordinator | crate::agents::Tier::Manager
    ) {
        crate::agents::TURN_STYLE_DEVELOPER_ANCHOR
    } else {
        crate::agents::TURN_STYLE_DEVELOPER_ANCHOR_DIRECT
    };
    let notice = Item::Notice {
        text: anchor.to_owned(),
    };
    if let Some(pos) = history
        .iter()
        .rposition(|item| matches!(item, Item::User { .. }))
    {
        history.insert(pos, notice);
    } else {
        history.push(notice);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_history_style_anchor_sits_before_latest_user_and_stays_cache_stable() {
        let mut step1 = vec![
            Item::User {
                text: "old".into(),
                files: vec![],
            },
            Item::Assistant {
                text: "旧防御回复，不启动客户端，也不扩展注入机制。".into(),
                calls: vec![],
                provider_items: vec![],
            },
            Item::User {
                text: "继续把架点练习做成真正能用的程序".into(),
                files: vec![],
            },
        ];
        splice_turn_style_anchor(&mut step1, crate::agents::Tier::Quick);
        assert!(matches!(
            &step1[2],
            Item::Notice { text } if text.contains("[communication_style]")
        ));

        let mut step2 = vec![
            Item::User {
                text: "old".into(),
                files: vec![],
            },
            Item::Assistant {
                text: "旧防御回复，不启动客户端，也不扩展注入机制。".into(),
                calls: vec![],
                provider_items: vec![],
            },
            Item::User {
                text: "继续把架点练习做成真正能用的程序".into(),
                files: vec![],
            },
            Item::Assistant {
                text: "好，我先查调度链路。".into(),
                calls: vec![],
                provider_items: vec![],
            },
        ];
        splice_turn_style_anchor(&mut step2, crate::agents::Tier::Quick);
        assert_eq!(step2.len(), step1.len() + 1);
        for idx in 0..step1.len() {
            assert_eq!(
                serde_json::to_value(&step1[idx]).unwrap(),
                serde_json::to_value(&step2[idx]).unwrap()
            );
        }
    }
}
