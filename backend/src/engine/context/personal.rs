//! Dot/Poke/ChatGPT-inspired 4-layer Personal Context Pipeline for the Global
//! Coordinator (`top`).
//!
//! Keeps project/coding chats on `ledger.rs` while giving `top` a clean,
//! multi-topic, cache-friendly working memory:
//! - Layer 1 (frozen in `instructions`): Core User Profile (`preference` only)
//! - Layer 2 (workstreams directory): compact 1-line index of active projects
//!   and active responsibilities (zero LLM cost, replaces single-objective ledger)
//! - Layer 3 (turn-time hybrid recall): CJK+ASCII topic recall across
//!   `personal_episodes`, archival memories, and recent factual check summaries,
//!   cached per `(chat_id, latest_user_seq)` and spliced right before the latest
//!   user message so multi-step tool loops keep 100% prompt cache hits
//! - Layer 4 (clean recent window): recent human-visible dialogue + active-run
//!   verbatim tool trace; completed prior runs automatically fold raw tool
//!   outputs and drop legacy pre-P1 cron prompt boilerplate

use super::Service;
use super::groups::item_content_bytes;
use crate::error::Result;
use crate::types::{Chat, Item, Message, Run};
use std::collections::BTreeSet;

const RECENT_MESSAGE_FETCH_LIMIT: i64 = 300;
const MAX_RECENT_HUMAN_TURNS: usize = 20;
const MAX_COMPLETED_WINDOW_BYTES: usize = 24 * 1024;
const MAX_RECALL_BYTES: usize = 5 * 1024;
const COMPLETED_NOTICE_MAX_CHARS: usize = 520;
const COMPLETED_ASSISTANT_MAX_CHARS: usize = 2400;

fn is_legacy_polluting_notice(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.starts_with("[定时任务提醒")
        || trimmed.starts_with("[预约复查提醒")
        || trimmed.starts_with("<reference_context_update")
        || (trimmed.starts_with("<system_context_update>")
            && !trimmed.contains("[collaboration_mode]")
            && !trimmed.contains("[project_instructions]")
            && !trimmed.contains("[nested_project_instructions]"))
}

fn clip_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_owned()
    } else {
        let mut s: String = text.chars().take(max_chars).collect();
        s.push('…');
        s
    }
}

impl Service {
    pub(super) async fn personal_history(
        &self,
        chat: &Chat,
        active_run: &Run,
        budget: usize,
    ) -> Result<Vec<Item>> {
        let mut messages = self
            .store
            .messages(&chat.id, None, RECENT_MESSAGE_FETCH_LIMIT)
            .await?;

        // If a very long active run exceeded the 300-row fetch window, keep its
        // original user objective anchored at the front so the model never loses
        // sight of what the user asked.
        if let Some(first) = messages.first()
            && first.run_id.as_deref() == Some(active_run.id.as_str())
            && !matches!(first.item, Item::User { .. })
            && let Some(origin_user) = self
                .store
                .first_run_user_message(&chat.id, &active_run.id)
                .await?
            && origin_user.seq < first.seq
        {
            messages.insert(0, origin_user);
        }

        // Identify the latest user message seq + text so Layer 2/3 can be
        // computed once per user turn and cached by `(chat_id, latest_user_seq)`
        // for byte-stable prefix caching across all steps of the same turn.
        let latest_user = messages.iter().rev().find_map(|m| match &m.item {
            Item::User { text, .. } if !text.trim().is_empty() => Some((m.seq, text.as_str())),
            _ => None,
        });

        let turn_context_block = if let Some((user_seq, user_text)) = latest_user {
            if let Some(cached) = self
                .world_state
                .cached_turn_recall(&chat.id, user_seq)
                .await
            {
                cached
            } else {
                let workstreams = self.store.active_workstreams_index().await?;
                let recalled = self
                    .store
                    .hybrid_recall_for_turn(chat, user_text, MAX_RECALL_BYTES)
                    .await?;
                let combined = match (workstreams.is_empty(), recalled.is_empty()) {
                    (true, true) => String::new(),
                    (false, true) => workstreams,
                    (true, false) => recalled,
                    (false, false) => format!("{workstreams}\n\n{recalled}"),
                };
                self.world_state
                    .store_turn_recall(&chat.id, user_seq, combined.clone())
                    .await;
                combined
            }
        } else {
            String::new()
        };

        // Keep completed prior-turn budget strictly independent of active-run size
        // so growing tool traces inside an active run never evict prior turns
        // mid-run and invalidate the prompt KV-cache prefix.
        let completed_budget = (budget / 4).min(MAX_COMPLETED_WINDOW_BYTES).max(2048);
        let active_budget = budget
            .saturating_sub(completed_budget + turn_context_block.len() + 2048)
            .max(8192);

        let cleaned = build_clean_recent_window(
            &messages,
            &active_run.id,
            completed_budget,
            active_budget,
        );
        let first_active_seq = messages
            .iter()
            .find(|m| m.run_id.as_deref() == Some(active_run.id.as_str()))
            .map(|m| m.seq);
        let splice_seq = latest_user.map(|(seq, _)| seq);
        Ok(assemble_personal_history(
            cleaned,
            &turn_context_block,
            splice_seq,
            first_active_seq,
        ))
    }
}

/// Splice Layer 3 advisory recall (before `latest_user`) and the high-authority
/// `role: "developer"` communication/delegation style anchor (at the exact boundary
/// before `active_run`'s first item, or at the tail on step 1 of a wakeup run so
/// step 1 and step 2+ share an identical byte-for-byte KV-cache prefix).
fn assemble_personal_history(
    cleaned: Vec<(i64, Item)>,
    turn_context_block: &str,
    splice_seq: Option<i64>,
    first_active_seq: Option<i64>,
) -> Vec<Item> {
    let mut history = Vec::with_capacity(cleaned.len() + 2);
    let mut recall_spliced = false;
    let mut style_spliced = false;

    for (seq, item) in cleaned {
        if !recall_spliced
            && !turn_context_block.is_empty()
            && splice_seq == Some(seq)
            && matches!(item, Item::User { .. })
        {
            history.push(Item::Notice {
                text: format!(
                    "<reference_context_update authority=\"advisory_only\">\n{turn_context_block}\n</reference_context_update>"
                ),
            });
            recall_spliced = true;
        }
        if !style_spliced && first_active_seq == Some(seq) {
            history.push(Item::Notice {
                text: crate::agents::TURN_STYLE_DEVELOPER_ANCHOR.to_owned(),
            });
            style_spliced = true;
        }
        history.push(item);
    }

    if !recall_spliced && !turn_context_block.is_empty() {
        history.insert(
            0,
            Item::Notice {
                text: format!(
                    "<reference_context_update authority=\"advisory_only\">\n{turn_context_block}\n</reference_context_update>"
                ),
            },
        );
    }
    if !style_spliced {
        history.push(Item::Notice {
            text: crate::agents::TURN_STYLE_DEVELOPER_ANCHOR.to_owned(),
        });
    }

    history
}

struct PendingExchange {
    items: Vec<(i64, Item)>,
    waiting: BTreeSet<String>,
    notices: Vec<(i64, Item)>,
}

impl PendingExchange {
    fn finish(mut self) -> Vec<(i64, Item)> {
        if !self.waiting.is_empty() {
            // An assistant turn with tool calls never received all matching tool outputs
            // (e.g. interrupted run or truncated window). Strip unmatched calls/outputs
            // so the provider never receives a dangling function_call or orphan output.
            let mut out = Vec::new();
            if let Some((seq, mut first)) = self.items.into_iter().next() {
                if let Item::Assistant {
                    text,
                    calls,
                    provider_items,
                } = &mut first
                {
                    calls.clear();
                    provider_items.clear();
                    if !text.trim().is_empty() {
                        out.push((seq, first));
                    }
                }
            }
            out.extend(self.notices);
            return out;
        }
        self.items.extend(self.notices);
        self.items
    }
}

/// Group active-run messages into atomic units so every `Item::Assistant` with
/// tool calls stays inseparably bound to all of its matching `Item::Tool`
/// outputs, and any orphaned leading `Item::Tool` (e.g. sliced by the 300-row
/// fetch limit) is safely dropped.
fn group_active_run_messages(messages: &[Message], active_run_id: &str) -> Vec<Vec<(i64, Item)>> {
    let mut groups: Vec<Vec<(i64, Item)>> = Vec::new();
    let mut pending: Option<PendingExchange> = None;

    for msg in messages {
        if msg.run_id.as_deref() != Some(active_run_id) {
            continue;
        }
        match &msg.item {
            Item::Tool { call_id, .. } => {
                if let Some(exchange) = &mut pending
                    && exchange.waiting.remove(call_id)
                {
                    exchange.items.push((msg.seq, msg.item.clone()));
                    if exchange.waiting.is_empty() {
                        let done = pending.take().unwrap().finish();
                        if !done.is_empty() {
                            groups.push(done);
                        }
                    }
                }
                // Orphaned `Item::Tool` without a preceding matching assistant call
                // is intentionally discarded so provider APIs never reject it.
                continue;
            }
            Item::Notice { .. } if pending.is_some() => {
                pending
                    .as_mut()
                    .unwrap()
                    .notices
                    .push((msg.seq, msg.item.clone()));
                continue;
            }
            _ => {}
        }
        if let Some(exchange) = pending.take() {
            let finished = exchange.finish();
            if !finished.is_empty() {
                groups.push(finished);
            }
        }
        match &msg.item {
            Item::Assistant { calls, .. } if !calls.is_empty() => {
                let waiting: BTreeSet<String> = calls.iter().map(|c| c.id.clone()).collect();
                pending = Some(PendingExchange {
                    items: vec![(msg.seq, msg.item.clone())],
                    waiting,
                    notices: Vec::new(),
                });
            }
            _ => {
                groups.push(vec![(msg.seq, msg.item.clone())]);
            }
        }
    }

    if let Some(exchange) = pending.take() {
        let finished = exchange.finish();
        if !finished.is_empty() {
            groups.push(finished);
        }
    }

    groups
}

fn group_bytes(group: &[(i64, Item)]) -> usize {
    group.iter().map(|(_, item)| item_content_bytes(item)).sum()
}

/// Filter and compact `top` messages into Layer 4 working RAM:
/// - Active run (`msg.run_id == active_run_id`) stays verbatim in atomic
///   tool-exchange groups so in-flight tool loops and encrypted reasoning
///   envelopes stay 100% paired and valid even across 300+ message runs.
/// - Completed prior runs drop raw tool outputs, drop empty tool-only assistant
///   turns, drop legacy pre-P1 cron/followup boilerplate, and keep crisp
///   human-visible conversation turns within `MAX_RECENT_HUMAN_TURNS` and
///   `completed_budget` (independent of active-run size for prefix cache stability).
fn build_clean_recent_window(
    messages: &[Message],
    active_run_id: &str,
    completed_budget: usize,
    active_budget: usize,
) -> Vec<(i64, Item)> {
    let mut completed_clean: Vec<(i64, Item)> = Vec::new();
    for msg in messages {
        if msg.run_id.as_deref() == Some(active_run_id) {
            continue;
        }
        match &msg.item {
            Item::User { text, files } => {
                completed_clean.push((
                    msg.seq,
                    Item::User {
                        text: clip_chars(text.trim(), 3000),
                        files: files.clone(),
                    },
                ));
            }
            Item::Assistant { text, .. } => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                completed_clean.push((
                    msg.seq,
                    Item::Assistant {
                        text: clip_chars(trimmed, COMPLETED_ASSISTANT_MAX_CHARS),
                        calls: Vec::new(),
                        provider_items: Vec::new(),
                    },
                ));
            }
            Item::Notice { text } => {
                if is_legacy_polluting_notice(text) {
                    continue;
                }
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                completed_clean.push((
                    msg.seq,
                    Item::Notice {
                        text: clip_chars(trimmed, COMPLETED_NOTICE_MAX_CHARS),
                    },
                ));
            }
            // Anthropic Tool-Result Clearing: completed prior runs never drag
            // raw DOM snapshots or multi-kilobyte tool dumps into new turns.
            Item::Tool { .. } => continue,
        }
    }

    // 1. Select prior completed turns within their own stable byte & turn budget.
    let mut selected_completed_rev: Vec<(i64, Item)> = Vec::new();
    let mut completed_used = 0usize;
    let mut completed_turns = 0usize;
    for (seq, item) in completed_clean.into_iter().rev() {
        let bytes = item_content_bytes(&item);
        if completed_turns >= MAX_RECENT_HUMAN_TURNS {
            break;
        }
        if completed_used + bytes > completed_budget && !selected_completed_rev.is_empty() {
            break;
        }
        if matches!(item, Item::User { .. } | Item::Assistant { .. }) {
            completed_turns += 1;
        }
        completed_used += bytes;
        selected_completed_rev.push((seq, item));
    }
    selected_completed_rev.reverse();

    // 2. Group active-run items atomically and enforce `active_budget` strictly
    //    on complete tool-exchange boundaries while preserving the run's opening user prompt.
    let active_groups = group_active_run_messages(messages, active_run_id);
    let mut active_selected: Vec<(i64, Item)> = Vec::new();
    if !active_groups.is_empty() {
        let first_user_idx = active_groups
            .iter()
            .position(|g| g.len() == 1 && matches!(g[0].1, Item::User { .. }));
        let pinned_bytes = first_user_idx.map_or(0, |idx| group_bytes(&active_groups[idx]));
        let tail_budget = active_budget.saturating_sub(pinned_bytes);

        let mut tail_indices = Vec::new();
        let mut active_used = 0usize;
        for (idx, group) in active_groups.iter().enumerate().rev() {
            if Some(idx) == first_user_idx {
                continue;
            }
            let bytes = group_bytes(group);
            if active_used + bytes > tail_budget && !tail_indices.is_empty() {
                break;
            }
            active_used += bytes;
            tail_indices.push(idx);
        }
        tail_indices.reverse();

        if let Some(pin_idx) = first_user_idx
            && !tail_indices.contains(&pin_idx)
        {
            tail_indices.push(pin_idx);
            tail_indices.sort_unstable();
        }
        for (pos, &idx) in tail_indices.iter().enumerate() {
            if pos > 0 && idx > tail_indices[pos - 1] + 1 {
                let seq_hint = active_groups[tail_indices[pos - 1]][0].0;
                active_selected.push((
                    seq_hint,
                    Item::Notice {
                        text: "<reference_context_update authority=\"advisory_only\">\n[active_run_window]\nEarlier intermediate tool exchanges in this long run were trimmed to stay within the active context budget. Use read_chat if you need an earlier verbatim tool result.\n</reference_context_update>".into(),
                    },
                ));
            }
            active_selected.extend(active_groups[idx].iter().cloned());
        }
    }

    let mut combined = Vec::with_capacity(selected_completed_rev.len() + active_selected.len());
    combined.extend(selected_completed_rev);
    combined.extend(active_selected);
    combined
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Call;
    use serde_json::json;

    fn msg(seq: i64, run_id: Option<&str>, item: Item) -> Message {
        Message {
            seq,
            chat_id: "top".into(),
            run_id: run_id.map(str::to_owned),
            item,
            created_at: seq * 1000,
        }
    }

    #[test]
    fn strips_completed_tool_dumps_and_legacy_cron_noise_while_keeping_active_run_verbatim() {
        let messages = vec![
            msg(
                1,
                Some("old-cron"),
                Item::Notice {
                    text: "[定时任务提醒 / Scheduled Responsibility] Canvas 只读巡检 不点测验标题"
                        .into(),
                },
            ),
            msg(
                2,
                Some("old-cron"),
                Item::Assistant {
                    text: "".into(),
                    calls: vec![Call {
                        id: "c1".into(),
                        name: "subwake_browser".into(),
                        arguments: "{}".into(),
                    }],
                    provider_items: vec![],
                },
            ),
            msg(
                3,
                Some("old-cron"),
                Item::Tool {
                    call_id: "c1".into(),
                    name: "subwake_browser".into(),
                    output: json!({"snapshot": "huge dom dump"}),
                },
            ),
            msg(
                4,
                Some("old-user"),
                Item::User {
                    text: "帮我看一下 GIS".into(),
                    files: vec![],
                },
            ),
            msg(
                5,
                Some("old-user"),
                Item::Assistant {
                    text: "GIS Reading Quiz 3 截止 12/8 23:59。".into(),
                    calls: vec![],
                    provider_items: vec![],
                },
            ),
            msg(
                6,
                Some("old-user"),
                Item::Notice {
                    text: "<system_context_update>\n[work_memory]\n不点测验标题\n</system_context_update>"
                        .into(),
                },
            ),
            msg(
                7,
                Some("active-run"),
                Item::User {
                    text: "现在帮我复习第二章".into(),
                    files: vec![],
                },
            ),
            msg(
                8,
                Some("active-run"),
                Item::Assistant {
                    text: "".into(),
                    calls: vec![Call {
                        id: "c2".into(),
                        name: "read_file".into(),
                        arguments: "{}".into(),
                    }],
                    provider_items: vec![],
                },
            ),
            msg(
                9,
                Some("active-run"),
                Item::Tool {
                    call_id: "c2".into(),
                    name: "read_file".into(),
                    output: json!({"ok": true, "text": "chapter 2 notes"}),
                },
            ),
        ];

        let cleaned = build_clean_recent_window(&messages, "active-run", 24 * 1024, 64 * 1024);
        let seqs: Vec<i64> = cleaned.iter().map(|(s, _)| *s).collect();
        assert_eq!(seqs, vec![4, 5, 7, 8, 9]);
    }

    #[test]
    fn drops_orphaned_tool_outputs_and_trims_long_active_runs_on_group_boundaries() {
        let messages = vec![
            // Prior completed dialogue stays stable regardless of active-run size
            msg(
                1,
                Some("old-user"),
                Item::User {
                    text: "previous topic".into(),
                    files: vec![],
                },
            ),
            msg(
                2,
                Some("old-user"),
                Item::Assistant {
                    text: "previous answer".into(),
                    calls: vec![],
                    provider_items: vec![],
                },
            ),
            // Active run starts with origin user + an orphaned Tool output whose parent
            // Assistant fell off the 300-row SQL fetch window (reproduces call_492a crash).
            msg(
                10,
                Some("long-run"),
                Item::User {
                    text: "original homework request".into(),
                    files: vec![],
                },
            ),
            msg(
                11,
                Some("long-run"),
                Item::Tool {
                    call_id: "orphan-call-492a".into(),
                    name: "run_command".into(),
                    output: json!({"ok": true, "stdout": "sliced off parent"}),
                },
            ),
            // Exchange 1 (large)
            msg(
                12,
                Some("long-run"),
                Item::Assistant {
                    text: "".into(),
                    calls: vec![Call {
                        id: "c-mid".into(),
                        name: "subwake_browser".into(),
                        arguments: "{}".into(),
                    }],
                    provider_items: vec![],
                },
            ),
            msg(
                13,
                Some("long-run"),
                Item::Tool {
                    call_id: "c-mid".into(),
                    name: "subwake_browser".into(),
                    output: json!({"snapshot": "x".repeat(4000)}),
                },
            ),
            // Exchange 2 (latest, must survive intact as a complete pair)
            msg(
                14,
                Some("long-run"),
                Item::Assistant {
                    text: "".into(),
                    calls: vec![Call {
                        id: "c-last".into(),
                        name: "view_image".into(),
                        arguments: "{\"path\":\"page4.png\"}".into(),
                    }],
                    provider_items: vec![],
                },
            ),
            msg(
                15,
                Some("long-run"),
                Item::Tool {
                    call_id: "c-last".into(),
                    name: "view_image".into(),
                    output: json!({"ok": true, "path": "page4.png"}),
                },
            ),
        ];

        // Tight active_budget (1200 bytes) forces Exchange 1 (4KB) to be trimmed,
        // while keeping prior completed turns (1, 2), origin user (10), and Exchange 2 (14, 15).
        let cleaned = build_clean_recent_window(&messages, "long-run", 8 * 1024, 1200);
        // Orphan tool output (seq 11) must NEVER appear
        assert!(!cleaned.iter().any(|(_, item)| matches!(
            item,
            Item::Tool { call_id, .. } if call_id == "orphan-call-492a"
        )));
        // Prior turns survived independently of active-run growth
        assert!(cleaned.iter().any(|(s, _)| *s == 1));
        assert!(cleaned.iter().any(|(s, _)| *s == 2));
        // Origin user prompt survived
        assert!(cleaned.iter().any(|(s, item)| *s == 10 && matches!(item, Item::User { .. })));
        // Latest exchange survived as a complete pair (14 + 15), mid exchange (12 + 13) dropped atomically
        assert!(!cleaned.iter().any(|(s, _)| *s == 12 || *s == 13));
        assert!(cleaned.iter().any(|(s, _)| *s == 14));
        assert!(cleaned.iter().any(|(s, _)| *s == 15));
    }

    #[test]
    fn developer_style_anchor_stays_prefix_stable_across_steps_and_wakeups() {
        let base_prior = vec![
            (
                1,
                Item::User {
                    text: "旧需求".into(),
                    files: vec![],
                },
            ),
            (
                2,
                Item::Assistant {
                    text: "旧防御回复，未修改 .local，游戏内尚未验收。".into(),
                    calls: vec![],
                    provider_items: vec![],
                },
            ),
            (
                3,
                Item::Notice {
                    text: "下属回报 · 进展 · 已完成回归".into(),
                },
            ),
        ];

        // Step 1 of wakeup run (active_run hasn't written a message yet): anchor sits right at the tail
        let step1 = assemble_personal_history(base_prior.clone(), "", Some(1), None);
        assert!(matches!(
            step1.last(),
            Some(Item::Notice { text }) if text.contains("[communication_style]")
        ));

        // Step 2 of same wakeup run (active_run wrote seq 4 assistant + seq 5 tool):
        // anchor stays at the exact same index right before seq 4 -> 100% prefix match!
        let mut step2_cleaned = base_prior;
        step2_cleaned.push((
            4,
            Item::Assistant {
                text: "".into(),
                calls: vec![Call {
                    id: "c1".into(),
                    name: "follow_up_chat".into(),
                    arguments: "{}".into(),
                }],
                provider_items: vec![],
            },
        ));
        let step2 = assemble_personal_history(step2_cleaned, "", Some(1), Some(4));
        assert_eq!(step2.len(), step1.len() + 1);
        for idx in 0..step1.len() {
            assert_eq!(
                serde_json::to_value(&step1[idx]).unwrap(),
                serde_json::to_value(&step2[idx]).unwrap()
            );
        }
    }
}
