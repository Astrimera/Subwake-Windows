//! Coordinator context is a bounded view of one timeline. Resolve the focus
//! from this run, keep confirmed answers as sourced reference data and merge
//! other user turns in time order without splitting tool exchanges.
#[cfg(test)]
mod regressions;
mod source;

use super::Service;
use super::groups::item_content_bytes;
use super::world_state::RecallKey;
use crate::error::{Fault, Result};
use crate::store::commitments::focus::Focus;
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

fn user_text(msg: &Message) -> Option<&str> {
    match &msg.item {
        Item::User { text, .. } if !text.trim().is_empty() => Some(text.trim()),
        _ => None,
    }
}

fn continuation(text: &str) -> bool {
    let text = text
        .trim_end_matches(['。', '！', '!', '.', '？', '?'])
        .trim()
        .to_lowercase();
    matches!(
        text.as_str(),
        "继续"
            | "继续吧"
            | "接着"
            | "接着做"
            | "接着来"
            | "继续做"
            | "按刚才选的继续"
            | "go on"
            | "continue"
            | "keep going"
    )
}

fn recall_query(messages: &[Message], id: &str) -> Option<(i64, String)> {
    let latest = messages
        .iter()
        .rev()
        .find(|m| m.run_id.as_deref() == Some(id) && user_text(m).is_some())?;
    let text = user_text(latest)?;
    if continuation(text) {
        let earlier = || messages.iter().rev().filter(|m| m.seq < latest.seq);
        let seed = earlier()
            .filter(|m| m.run_id.as_deref() == Some(id))
            .filter_map(user_text)
            .find(|t| !continuation(t))
            .or_else(|| earlier().find_map(user_text).filter(|t| !continuation(t)));
        if let Some(seed) = seed {
            return Some((latest.seq, clip_chars(seed, 1024)));
        }
    }
    Some((latest.seq, text.to_owned()))
}

/// Only attach an advisory to the matching input still present in the
/// contiguous suffix. A cropped trigger cannot borrow a later user's slot.
fn plain_window_query(history: &[Item], later: usize, text: &str) -> Option<(usize, String)> {
    let (slot, item) = history
        .iter()
        .enumerate()
        .rev()
        .filter(|(_, item)| matches!(item, Item::User { .. }))
        .nth(later)?;
    if !matches!(item, Item::User { text: actual, .. } if actual == text) {
        return None;
    }
    if continuation(text)
        && let Some(seed) = history[..slot].iter().rev().find_map(|prior| match prior {
            Item::User { text, .. } if !text.trim().is_empty() => Some(text.trim()),
            _ => None,
        })
        && !continuation(seed)
    {
        return Some((slot, clip_chars(seed, 1024)));
    }
    Some((slot, text.trim().to_owned()))
}

impl Service {
    async fn turn_recall(
        &self,
        chat: &Chat,
        active_run: &Run,
        focus: Option<&Focus>,
        (seq, text): (i64, &str),
        report: Option<i64>,
    ) -> Result<Option<Item>> {
        let key = RecallKey {
            run_id: active_run.id.clone(),
            user_seq: seq,
            query_hash: crate::types::digest(text.as_bytes()),
            report_seq: report,
            turn_start_step: active_run.turn_start_step,
            revision: chat.history_revision,
            memory_version: self.store.memory_context_version(chat).await?,
            focus: focus
                .map(Focus::fingerprint)
                .transpose()?
                .unwrap_or_default(),
        };
        let recall = if let Some(block) = self.world_state.cached_turn_recall(&chat.id, &key).await
        {
            block
        } else {
            let mut scope = chat.clone();
            if let Some(project) = focus.and_then(|f| f.project.clone()) {
                scope.project_id = Some(project);
            }
            let block = self
                .store
                .hybrid_recall_for_turn(&scope, text, MAX_RECALL_BYTES)
                .await?;
            self.world_state
                .store_turn_recall(&chat.id, key, block.clone())
                .await;
            block
        };
        Ok((!recall.is_empty()).then(|| advisory(&recall)))
    }

    pub(super) async fn insert_window_recall(
        &self,
        chat: &Chat,
        run: &Run,
        focus: Option<&Focus>,
        budget: usize,
        history: &mut Vec<Item>,
    ) -> Result<()> {
        let spare = budget.saturating_sub(history.iter().map(item_content_bytes).sum());
        if spare == 0 {
            return Ok(());
        }
        let (slot, seq, query) = if let Some(selected) = focus {
            let (Some(slot), Some(text)) = (
                super::trigger_slot(history, selected),
                selected.query.as_deref(),
            ) else {
                return Ok(());
            };
            (slot, selected.seq, text.to_owned())
        } else {
            let Some((seq, later, text)) = self.store.plain_coordinator_input(run).await? else {
                return Ok(());
            };
            let Some((slot, query)) = plain_window_query(history, later, &text) else {
                return Ok(());
            };
            (slot, seq, query)
        };
        let report = focus.and_then(|selected| selected.report_hash.as_ref().map(|_| seq));
        if let Some(recalled) = self
            .turn_recall(chat, run, focus, (seq, &query), report)
            .await?
            && item_content_bytes(&recalled) <= spare.min(MAX_RECALL_BYTES + 160)
        {
            history.insert(slot, recalled);
        }
        Ok(())
    }

    pub(super) async fn personal_history(
        &self,
        chat: &Chat,
        active_run: &Run,
        budget: usize,
        focus: Option<Focus>,
    ) -> Result<Vec<Item>> {
        let previous_cut = self.world_state.trace_cut(chat, active_run).await;
        let source::Snapshot {
            messages,
            through,
            reports,
            mut cut,
        } = source::load(&self.store, active_run, budget, previous_cut).await?;
        let report = reports.last().copied();
        let id = active_run.id.as_str();
        // Explicit cards and worker events select their own context. A bare
        // "continue" on a card cannot inherit a different task's topic.
        let latest_user = if let Some(selected) = focus.as_ref() {
            selected.query.as_ref().map(|q| (selected.seq, q.clone()))
        } else {
            recall_query(&messages, id).filter(|(seq, _)| report.is_none_or(|r| *seq > r))
        };
        let recall = match &latest_user {
            Some((seq, text)) => {
                self.turn_recall(chat, active_run, focus.as_ref(), (*seq, text), report)
                    .await?
            }
            None => None,
        };
        let first_own = messages.iter().find(|m| m.run_id.as_deref() == Some(id));
        let last_own_user = messages
            .iter()
            .rev()
            .find(|m| m.run_id.as_deref() == Some(id) && matches!(m.item, Item::User { .. }));
        let latest_intervening = first_own.and_then(|start| {
            messages.iter().rev().find(|m| {
                m.seq > start.seq
                    && m.run_id.as_deref() != Some(id)
                    && matches!(m.item, Item::User { .. })
            })
        });
        let interleaved = latest_intervening.is_some();
        let mut refs = Vec::new();
        // Confirmed question cards may have fallen out of the active raw trace.
        if cut.is_some()
            || messages.iter().any(|m| {
                m.run_id.as_deref() == Some(id)
                    && matches!(&m.item,Item::Tool{name,..} if name=="ask_user")
            })
        {
            refs.extend(
                self.store
                    .answered_question_refs(&chat.id, id, through)
                    .await?,
            );
        }
        // Only carry decisions from the immediately preceding exchange. Never
        // import another task's choices on a worker wakeup or a scheduled run.
        if focus.is_none()
            && !interleaved
            && report.is_none()
            && active_run.wakeup_cause.is_none()
            && let Some(start) = first_own
            && let Some(current) = last_own_user.and_then(user_text)
            && (continuation(current)
                || current.contains("刚才选")
                || current.contains("刚才的选择"))
            && let Some(previous) = messages
                .iter()
                .rev()
                .find(|m| m.seq < start.seq && matches!(m.item, Item::User { .. }))
            && let Some(owner) = previous.run_id.as_deref()
        {
            refs.extend(
                self.store
                    .answered_question_refs(&chat.id, owner, start.seq - 1)
                    .await?
                    .into_iter()
                    .filter(|(seq, _)| *seq > previous.seq),
            );
        }
        let mut context = String::new();
        if interleaved {
            context.push_str("Concurrent tasks share this chat. The marked inputs belong to the resumed task. Other turns are chronological context. Respect later corrections, and do not act on unrelated requests again.\n");
        }
        let last_user_seq = last_own_user.map_or(0, |u| u.seq);
        let resume = report.filter(|seq| *seq > last_user_seq).map(|_| {
            advisory("This task resumed on a worker report. Use the reported outcome. Do not redispatch the original request or repeat completed actions.\n")
        });
        if !context.is_empty() {
            // Before the trigger, never after the final tool or worker result.
            refs.push((0, advisory(&context)));
        }

        let mandatory: usize = messages
            .iter()
            .filter(|m| {
                m.run_id.as_deref() == Some(id)
                    && (matches!(m.item, Item::User { .. }) || Some(m.seq) == report)
            })
            .map(|m| {
                let mut cost = item_content_bytes(&m.item);
                if interleaved && matches!(m.item, Item::User { .. }) {
                    cost += item_content_bytes(&resume_marker(m.seq));
                }
                cost
            })
            .sum();
        let ref_cost = group_bytes(&refs) + resume.as_ref().map_or(0, item_content_bytes);
        // Optional hints yield to user edits and the latest complete exchange.
        let latest_bytes = latest_intervening.map_or(0, |m| item_content_bytes(&m.item));
        let exchange = latest_exchange_bytes(&messages, id, report);
        let spare = budget.saturating_sub(mandatory + latest_bytes + ref_cost + exchange.max(2048));
        let mut material = vec![];
        let mut reserved = 0;
        let mut splice = latest_user.map(|x| x.0);
        let mut required = false;
        if let Some(selected) = focus {
            splice = Some(selected.seq);
            required = selected.explicit;
            let detail = selected
                .detail
                .filter(|d| required || item_content_bytes(d) <= spare);
            reserved = detail.as_ref().map_or(0, item_content_bytes);
            if let Some(index) = selected.index
                && reserved + item_content_bytes(&index) <= spare
            {
                reserved += item_content_bytes(&index);
                material.push(index);
            }
            material.extend(detail);
        }
        if let Some(recalled) = recall
            && item_content_bytes(&recalled) <= MAX_RECALL_BYTES + 160
            && reserved + item_content_bytes(&recalled) <= spare
        {
            reserved += item_content_bytes(&recalled);
            material.push(recalled);
        }
        let available = budget.saturating_sub(reserved + ref_cost);
        let prior = dialogue_budget(budget, available, mandatory, latest_bytes, exchange);
        let mut cleaned = build_clean_recent_window(
            &messages,
            id,
            prior,
            available.saturating_sub(prior),
            report,
            refs,
            &mut cut,
        )?;
        if let Some(hint) = resume {
            insert_resume_hint(&mut cleaned, &reports, last_user_seq, hint)?;
        }
        let history = assemble_personal_history(cleaned, material, splice, required)?;
        let used: usize = history.iter().map(item_content_bytes).sum();
        if used > budget {
            return Err(Fault::invalid(
                "Coordinator inputs and required evidence exceed the context window. Choose a larger context model.",
            ));
        }
        if let Some(through) = cut.filter(|c| Some(*c) != previous_cut) {
            self.world_state.keep_trace_cut(chat, active_run, through).await;
        }
        tracing::debug!(run=%id, through, interleaved, report, cut, used, budget, "compiled coordinator timeline");
        Ok(history)
    }
}

// The usual cap is for background dialogue. A single newer user correction
// may be larger, in which case borrow space from optional execution history.
/// Reserve the latest complete exchange and any later notices before
/// considering optional recall. User inputs and the report are counted above.
fn latest_exchange_bytes(messages: &[Message], id: &str, report: Option<i64>) -> usize {
    let mut bytes = 0;
    for msg in messages
        .iter()
        .rev()
        .filter(|m| m.run_id.as_deref() == Some(id))
    {
        if matches!(msg.item, Item::User { .. }) || Some(msg.seq) == report {
            continue;
        }
        bytes += item_content_bytes(&msg.item);
        if matches!(msg.item, Item::Assistant { .. }) {
            break;
        }
    }
    bytes
}

fn dialogue_budget(
    budget: usize,
    available: usize,
    mandatory: usize,
    latest: usize,
    exchange: usize,
) -> usize {
    let spare = available.saturating_sub(mandatory);
    // If even dropping all older dialogue would not fit this exchange, the
    // result must use a recovery handle anyway. Keep the usual dialogue share.
    let reserve = if exchange <= spare.saturating_sub(latest) {
        exchange.max(1024)
    } else {
        1024
    };
    (budget / 4)
        .min(MAX_COMPLETED_WINDOW_BYTES)
        .min(spare.saturating_sub(reserve))
        .max(latest.min(spare))
}

fn resume_marker(seq: i64) -> Item {
    advisory(&format!("Resumed task input #{seq} follows."))
}

fn advisory(text: &str) -> Item {
    Item::Notice {
        text: format!(
            "<reference_context_update authority=\"advisory_only\">\n{text}\n</reference_context_update>"
        ),
    }
}

/// Anchor the reminder once, at the first *visible* report after the last user
/// correction. Prepending it to the transcript discards the whole input cache.
/// Moving it to each new report would also keep rewriting previous exchanges.
fn insert_resume_hint(
    cleaned: &mut Vec<(i64, Item)>,
    reports: &BTreeSet<i64>,
    last_user: i64,
    hint: Item,
) -> Result<()> {
    let index = cleaned
        .iter()
        .position(|(seq, item)| {
            *seq > last_user && reports.contains(seq) && matches!(item, Item::Notice { .. })
        })
        .ok_or_else(|| Fault::conflict("Missing coordinator report in the current window"))?;
    // Grouping has already moved interleaved notices past all call outputs.
    // The trigger itself remains the last item with this sequence number.
    cleaned.insert(index, (cleaned[index].0, hint));
    Ok(())
}

/// Attach current references at an atomic boundary before the trigger.
fn assemble_personal_history(
    mut cleaned: Vec<(i64, Item)>,
    material: Vec<Item>,
    splice: Option<i64>,
    required: bool,
) -> Result<Vec<Item>> {
    if let Some(seq) = splice
        && !material.is_empty()
    {
        let slot = cleaned.iter().rposition(|(s, item)| {
            *s == seq && matches!(item, Item::User { .. } | Item::Notice { .. })
        });
        if let Some(index) = slot {
            // PendingExchange places notices after all paired tool results.
            // Insert here, not at the raw database sequence position.
            cleaned.splice(index..index, material.into_iter().map(|item| (seq, item)));
        } else if required {
            return Err(Fault::conflict(
                "Commitment reply no longer in current history",
            ));
        }
    }
    Ok(cleaned.into_iter().map(|(_, item)| item).collect())
}

struct PendingExchange {
    items: Vec<(i64, Item)>,
    waiting: BTreeSet<String>,
    deferred: Vec<(i64, Item)>,
}

impl PendingExchange {
    fn finish(self, groups: &mut Vec<Vec<(i64, Item)>>) {
        if !self.waiting.is_empty() {
            // An assistant turn with tool calls never received all matching tool outputs
            // (e.g. interrupted run or truncated window). Strip unmatched calls/outputs
            // so the provider never receives a dangling function_call or orphan output.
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
                        groups.push(vec![(seq, first)]);
                    }
                }
            }
        } else {
            groups.push(self.items);
        }
        // A steer or report can arrive before all parallel outputs commit.
        // Keep its original sequence, but splice it only after the exchange.
        groups.extend(self.deferred.into_iter().map(|row| vec![row]));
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
                        pending.take().unwrap().finish(&mut groups);
                    }
                }
                // Orphaned `Item::Tool` without a preceding matching assistant call
                // is intentionally discarded so provider APIs never reject it.
                continue;
            }
            Item::Notice { .. } | Item::User { .. } if pending.is_some() => {
                pending
                    .as_mut()
                    .unwrap()
                    .deferred
                    .push((msg.seq, msg.item.clone()));
                continue;
            }
            _ => {}
        }
        if let Some(exchange) = pending.take() {
            exchange.finish(&mut groups);
        }
        match &msg.item {
            Item::Assistant { calls, .. } if !calls.is_empty() => {
                let waiting: BTreeSet<String> = calls.iter().map(|c| c.id.clone()).collect();
                pending = Some(PendingExchange {
                    items: vec![(msg.seq, msg.item.clone())],
                    waiting,
                    deferred: Vec::new(),
                });
            }
            _ => {
                groups.push(vec![(msg.seq, msg.item.clone())]);
            }
        }
    }

    if let Some(exchange) = pending.take() {
        exchange.finish(&mut groups);
    }

    groups
}

fn group_bytes(group: &[(i64, Item)]) -> usize {
    group.iter().map(|(_, item)| item_content_bytes(item)).sum()
}

/// Select dialogue and atomic exchanges independently, then merge by source order.
fn build_clean_recent_window(
    messages: &[Message],
    active_run_id: &str,
    completed_budget: usize,
    active_budget: usize,
    report: Option<i64>,
    refs: Vec<(i64, Item)>,
    cut: &mut Option<i64>,
) -> Result<Vec<(i64, Item)>> {
    let first = messages
        .iter()
        .find(|m| m.run_id.as_deref() == Some(active_run_id))
        .map_or(i64::MAX, |m| m.seq);
    let mut completed_clean: Vec<(i64, Item)> = Vec::new();
    for msg in messages {
        if msg.run_id.as_deref() == Some(active_run_id) {
            continue;
        }
        match &msg.item {
            Item::User {
                text,
                files,
                injected_prefix,
            } => {
                completed_clean.push((
                    msg.seq,
                    if msg.seq > first {
                        msg.item.clone()
                    } else {
                        Item::User {
                            text: clip_chars(text.trim(), 3000),
                            files: files.clone(),
                            injected_prefix: injected_prefix
                                .as_deref()
                                .map(|p| clip_chars(p.trim(), 2000)),
                        }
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

    // Reserve the most recent prior question and its last visible no-call
    // answer before filling the remaining dialogue slots with progress.
    let previous = messages.iter().rev().find(|m| {
        m.run_id.as_deref() != Some(active_run_id) && matches!(m.item, Item::User { .. })
    });
    let answer = previous.and_then(|user| {
        messages.iter().rev().find(|m| {
            m.seq > user.seq
                && m.run_id == user.run_id
                && matches!(&m.item, Item::Assistant { text, calls, .. }
                    if calls.is_empty() && !text.trim().is_empty())
        })
    });
    let mut prior_used = 0usize;
    let mut prior_count = 0usize;
    let mut selected = BTreeSet::new();
    let concurrent = previous.is_some_and(|p| p.seq > first);
    let intervening = messages.iter().rev().filter(|m| {
        m.seq > first
            && m.run_id.as_deref() != Some(active_run_id)
            && matches!(m.item, Item::User { .. })
    });
    for anchor in intervening.chain([previous, answer].into_iter().flatten()) {
        if selected.contains(&anchor.seq) {
            continue;
        }
        if prior_count >= MAX_RECENT_HUMAN_TURNS {
            break;
        }
        if let Some((seq, item)) = completed_clean.iter().find(|(s, _)| *s == anchor.seq) {
            let bytes = item_content_bytes(item);
            if prior_used + bytes <= completed_budget {
                prior_used += bytes;
                prior_count += 1;
                selected.insert(*seq);
            } else {
                break;
            }
        }
    }
    for (seq, item) in completed_clean.iter().rev() {
        if selected.contains(seq) {
            continue;
        }
        let bytes = item_content_bytes(item);
        if prior_count >= MAX_RECENT_HUMAN_TURNS || prior_used + bytes > completed_budget {
            break;
        }
        prior_used += bytes;
        prior_count += usize::from(!matches!(item, Item::Notice { .. }));
        selected.insert(*seq);
    }
    let mut timeline: Vec<Vec<(i64, Item)>> = completed_clean
        .into_iter()
        .filter(|(s, _)| selected.contains(s))
        .map(|pair| vec![pair])
        .collect();
    let mut groups = group_active_run_messages(messages, active_run_id);
    if concurrent && previous.is_some_and(|p| !selected.contains(&p.seq)) {
        return Err(Fault::invalid(
            "Cannot fit the latest intervening user instruction in the coordinator window",
        ));
    }

    // Only the group key is sorted. Moving an interleaved foreign message
    // between a call and its outputs would make the provider reject the turn.
    let mut remaining = active_budget;
    let mut keep = BTreeSet::new();
    for (i, g) in groups.iter_mut().enumerate() {
        let is_user = matches!(g[0].1, Item::User { .. });
        if is_user && concurrent {
            let seq = g[0].0;
            g.insert(0, (seq, resume_marker(seq)));
        }
        if is_user || g.iter().any(|(s, _)| Some(*s) == report) {
            remaining = remaining.checked_sub(group_bytes(g)).ok_or_else(|| {
                Fault::invalid(
                    "Coordinator user inputs and latest report exceed the available model window",
                )
            })?;
            keep.insert(i);
        }
    }
    let group_count = groups.len();
    let latest_exchange = groups
        .iter()
        .rposition(|g| matches!(g[0].1, Item::Assistant { .. }));
    // A sliding byte suffix invalidates the entire prompt after every tool.
    // Advance a monotone cursor only on overflow. A quarter of the *optional*
    // trace is headroom, never a reason to drop a user or the latest exchange.
    let reserve = remaining / 4;
    let minimum = latest_exchange.unwrap_or(group_count.saturating_sub(1));
    let mut optional = Vec::<(usize, usize, i64)>::new();
    let hint_cost = cut.map_or(0, |seq| item_content_bytes(&trace_hint(seq)));
    for (i, g) in groups.iter_mut().enumerate().rev() {
        if keep.contains(&i) {
            continue;
        }
        let mut bytes = group_bytes(g);
        if bytes > remaining && (i + 1 == group_count || Some(i) == latest_exchange && g.len() > 1)
        {
            // An oversized latest result must not force a user correction out.
            // Keep each call ID paired and point to the exact public result.
            for (seq, item) in g.iter_mut() {
                if let Item::Tool { output, .. } = item {
                    let ok = output.get("ok").and_then(serde_json::Value::as_bool);
                    *output = serde_json::json!({"ok":ok,"truncated":true,"message_seq":*seq,"retrieve":"read_chat"});
                }
            }
            bytes = group_bytes(g);
            if bytes > remaining {
                return Err(Fault::invalid(
                    "Latest coordinator tool group exceeds the remaining context window",
                ));
            }
        }
        if bytes > remaining || (i < minimum && bytes + hint_cost > remaining) {
            let mut last = g.last().unwrap().0;
            while remaining < reserve
                && let Some(&(j, size, seq)) = optional.last()
                && j < minimum
            {
                optional.pop();
                keep.remove(&j);
                remaining += size;
                last = last.max(seq);
            }
            *cut = Some(last.max(cut.unwrap_or_default()));
            break;
        }
        remaining -= bytes;
        keep.insert(i);
        optional.push((i, bytes, g.last().unwrap().0));
    }
    if let Some(seq) = *cut {
        let notice = trace_hint(seq);
        if item_content_bytes(&notice) <= remaining {
            timeline.push(vec![(0, notice)]);
        }
    }
    for (i, g) in groups.into_iter().enumerate() {
        if keep.contains(&i) {
            timeline.push(g)
        }
    }
    for (seq, item) in refs {
        if seq == 0 || !timeline.iter().flatten().any(|(s, _)| *s == seq) {
            timeline.push(vec![(seq, item)]);
        }
    }
    timeline.sort_by_key(|g| g[0].0);
    Ok(timeline.into_iter().flatten().collect())
}

fn trace_hint(seq: i64) -> Item {
    advisory(&format!(
        "Earlier execution details were trimmed near #{seq}. User inputs were retained. Read exact tool results using read_chat by message sequence."
    ))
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
                    injected_prefix: None,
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
                    injected_prefix: None,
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

        let cleaned =
            build_clean_recent_window(&messages, "active-run", 24 * 1024, 64 * 1024, None, vec![], &mut None)
                .unwrap();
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
                    injected_prefix: None,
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
                    injected_prefix: None,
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
        let cleaned =
            build_clean_recent_window(&messages, "long-run", 8 * 1024, 1200, None, vec![], &mut None).unwrap();
        // Orphan tool output (seq 11) must NEVER appear
        assert!(!cleaned.iter().any(|(_, item)| matches!(
            item,
            Item::Tool { call_id, .. } if call_id == "orphan-call-492a"
        )));
        // Prior turns survived independently of active-run growth
        assert!(cleaned.iter().any(|(s, _)| *s == 1));
        assert!(cleaned.iter().any(|(s, _)| *s == 2));
        // Origin user prompt survived
        assert!(
            cleaned
                .iter()
                .any(|(s, item)| *s == 10 && matches!(item, Item::User { .. }))
        );
        // Latest exchange survived as a complete pair (14 + 15), mid exchange (12 + 13) dropped atomically
        assert!(!cleaned.iter().any(|(s, _)| *s == 12 || *s == 13));
        assert!(cleaned.iter().any(|(s, _)| *s == 14));
        assert!(cleaned.iter().any(|(s, _)| *s == 15));
    }

    #[test]
    fn personal_history_assembly_stays_prefix_stable_without_style_anchor_bloat() {
        let base_prior = vec![
            (
                1,
                Item::User {
                    text: "帮我看看项目状态".into(),
                    files: vec![],
                    injected_prefix: None,
                },
            ),
            (
                2,
                Item::Assistant {
                    text: "我先查一下。".into(),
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

        let recall = "project A summary";
        let step1 =
            assemble_personal_history(base_prior.clone(), vec![advisory(recall)], Some(1), false)
                .unwrap();
        assert!(matches!(&step1[0], Item::Notice { text } if text.contains(recall)));
        assert!(!step1.iter().any(
            |it| matches!(it, Item::Notice { text } if text.contains("[communication_style]"))
        ));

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
        let step2 =
            assemble_personal_history(step2_cleaned, vec![advisory(recall)], Some(1), false)
                .unwrap();
        assert_eq!(step2.len(), step1.len() + 1);
        for idx in 0..step1.len() {
            assert_eq!(
                serde_json::to_value(&step1[idx]).unwrap(),
                serde_json::to_value(&step2[idx]).unwrap()
            );
        }
    }
}
