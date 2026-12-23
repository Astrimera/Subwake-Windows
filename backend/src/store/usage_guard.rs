//! A usage pause is a user decision about the next segment of a visual task.
//! It must never authorize the underlying command, even in full-access mode.
use super::{
    approvals::record_request, effects::PendingCall, events::run_event,
    recovery::request_cancel_in, runs::change_state,
};
use crate::engine::context::calibration::UsageMetrics;
use crate::error::{Fault, Result};
use crate::types::{Call, Run, now};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

pub(super) const FRESH_LIMIT: u64 = 1_000_000;
pub(super) const TOTAL_LIMIT: u64 = 10_000_000;
pub(super) const MISSING_LIMIT: u64 = 100;
pub(super) const KIND: &str = "usage_pause";

#[derive(Default, Deserialize, Serialize)]
pub(super) struct Window {
    steps: u64,
    input: u64,
    cached: u64,
    #[serde(default)]
    unknown_cache: u64,
    output: u64,
    missing: u64,
    paused: bool,
}

impl Window {
    fn fresh(&self) -> u64 {
        self.input.saturating_sub(self.cached)
    }

    fn add(&mut self, usage: &Value) {
        let metrics = UsageMetrics::extract(usage);
        let input = metrics.input_tokens.unwrap_or(0);
        let cached = metrics.cached_tokens.filter(|&value| value <= input);
        if cached.is_none() {
            self.unknown_cache = self.unknown_cache.saturating_add(input);
        }
        self.steps = self.steps.saturating_add(1);
        self.missing = self.missing.saturating_add(u64::from(input == 0));
        self.input = self.input.saturating_add(input);
        self.cached = self.cached.saturating_add(cached.unwrap_or(0).min(input));
        self.output = self
            .output
            .saturating_add(metrics.output_tokens.unwrap_or(0));
    }

    pub(super) fn account_helper(&mut self, usage: &Value) {
        // A background response must not resume a paused segment or race the
        // real tool call. Check the threshold at the next acting completion.
        if !self.paused {
            self.add(usage);
        }
    }

    fn excessive(&self) -> bool {
        self.fresh().saturating_add(self.output) >= FRESH_LIMIT
            || self.input.saturating_add(self.output) >= TOTAL_LIMIT
            || self.missing >= MISSING_LIMIT
    }

    fn detail(&self) -> Value {
        let (trigger, limit, reason) = if self.missing >= MISSING_LIMIT {
            (
                "missing",
                MISSING_LIMIT,
                format!("已有 {MISSING_LIMIT} 轮未返回输入用量"),
            )
        } else if self.fresh().saturating_add(self.output) >= FRESH_LIMIT {
            (
                "fresh",
                FRESH_LIMIT,
                format!("未缓存输入和输出合计已达 {} 万 token", FRESH_LIMIT / 10_000),
            )
        } else {
            (
                "total",
                TOTAL_LIMIT,
                format!("含缓存的总用量已达 {} 万 token", TOTAL_LIMIT / 10_000),
            )
        };
        let unknown = if self.unknown_cache > 0 {
            format!(
                "其中 {} 个输入 token 未返回缓存统计，保护阈值按未命中计算。",
                self.unknown_cache
            )
        } else {
            String::new()
        };
        let text = format!(
            "电脑或浏览器操作已暂停。{reason}。本段共 {} 轮，按未缓存计入的输入 {}，缓存输入 {}，输出 {}。{unknown}继续将重新计数，工具权限仍单独检查。拒绝将停止本次任务。",
            self.steps,
            self.fresh(),
            self.cached,
            self.output,
        );
        json!({"kind":KIND, "title":"用量保护", "tool":"用量保护",
            "summary":text, "text":text, "trigger":trigger, "limit":limit, "usage":self})
    }
}

/// Advance only the current visual segment. The lifetime run counters in
/// run_usage survive an explicit resume and are never reset by this guard.
pub(super) fn account(previous: Option<Window>, usage: &Value, calls: &[Call]) -> Option<Window> {
    let visual_call = calls.iter().any(|c| {
        matches!(
            c.name.as_str(),
            crate::computer::TOOL | crate::browser::TOOL
        )
    });
    let mut window = match previous {
        Some(window) => window,
        None if visual_call => Window::default(),
        None => return None,
    };
    // A paused run cannot sample again until the user explicitly resumes it.
    if window.paused {
        window = Window::default();
    }
    window.add(usage);
    // A final answer needs no extra approval. Hold the first real pending
    // call; no synthetic tool result is inserted into the prompt.
    window.paused = !calls.is_empty() && window.excessive();
    Some(window)
}

pub(super) async fn pause_if_needed(
    db: &mut SqliteConnection,
    run: &Run,
    window: Option<&Window>,
) -> Result<bool> {
    let Some(window) = window.filter(|w| w.paused) else {
        return Ok(false);
    };
    let call: PendingCall = sqlx::query_as(
        "SELECT id,call,approved,protected_arguments FROM calls
         WHERE run_id=? AND state='pending' ORDER BY seq LIMIT 1",
    )
    .bind(&run.id)
    .fetch_one(&mut *db)
    .await?;
    record_request(db, run, &call, window.detail()).await?;
    Ok(true)
}

pub(super) async fn resolve(
    db: &mut SqliteConnection,
    run: &Run,
    approval: &str,
    call_id: &str,
    resume: bool,
) -> Result<()> {
    let decision = if resume { "approved" } else { "denied" };
    sqlx::query("UPDATE approvals SET state=?,resolved_at=? WHERE id=?")
        .bind(decision)
        .bind(now())
        .bind(approval)
        .execute(&mut *db)
        .await?;
    run_event(
        db,
        run,
        "approval.resolved",
        json!({
            "approval_id":approval, "decision":decision, "kind":KIND, "source":"user"
        }),
    )
    .await?;
    if !resume {
        return request_cancel_in(db, run).await;
    }
    if super::usage_budget::resume(db, run, approval).await? {
        return Ok(());
    }
    let changed = sqlx::query(
        "UPDATE calls SET state='pending',approved=0 WHERE id=? AND run_id=? AND state='approval'",
    )
    .bind(call_id)
    .bind(&run.id)
    .execute(&mut *db)
    .await?
    .rows_affected();
    if changed != 1 {
        return Err(Fault::conflict("usage pause no longer pending"));
    }
    change_state(db, run, "queued", None).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{
        Store,
        regressions::{claim, fresh, prompt, task_spec},
    };
    use crate::types::Item;
    use anyhow::Result;

    async fn reply(store: &Store, run: &Run, names: &[&str], usage: Value) -> Result<()> {
        let run = store.run(&run.id).await?;
        let calls: Vec<_> = names
            .iter()
            .enumerate()
            .map(|(i, name)| Call {
                id: format!("step-{}-{i}", run.steps),
                name: (*name).into(),
                arguments: "{}".into(),
            })
            .collect();
        store
            .record_reply(
                &run,
                &Item::Assistant {
                    text: String::new(),
                    calls: calls.clone(),
                    provider_items: vec![],
                },
                &calls,
                usage,
            )
            .await?;
        Ok(())
    }

    #[test]
    fn limits_include_cached_traffic_and_missing_usage() {
        let mut window = Window::default();
        window.add(&json!({"input_tokens":TOTAL_LIMIT-1,"input_tokens_details":{"cached_tokens":TOTAL_LIMIT-1}}));
        assert_eq!(window.fresh(), 0);
        assert!(!window.excessive());
        window.add(&json!({"input_tokens":1,"cached_tokens":1}));
        assert_eq!(window.detail()["trigger"], "total");
        assert!(window.excessive());
        let mut missing = Window::default();
        for _ in 0..MISSING_LIMIT {
            assert!(!missing.excessive());
            missing.add(&Value::Null);
        }
        assert!(missing.excessive());
        assert_eq!(missing.detail()["trigger"], "missing");
        let mut invalid = Window::default();
        invalid.add(&json!({"input_tokens": 15, "cached_tokens": 16}));
        assert_eq!(invalid.fresh(), 15);
        assert_eq!(invalid.unknown_cache, 15);
    }

    #[tokio::test]
    async fn compaction_counts_toward_visual_protection_without_manufacturing_approvals()
    -> Result<()> {
        let (_dir, store) = fresh().await?;
        store.submit("top", prompt("usage", "inspect")).await?;
        let run = claim(&store).await?;
        store.apply_inputs(&run).await?;
        reply(
            &store,
            &run,
            &[crate::browser::TOOL],
            json!({"input_tokens":900_000}),
        )
        .await?;
        let first = store.next_call(&run).await?.unwrap();
        store.finish_call(&run, &first, &json!({"ok":true})).await?;
        store
            .account_helper(&run, "ledger", &json!({"input_tokens":100_000}))
            .await;
        assert!(store.approvals(true).await?.is_empty());
        reply(&store, &run, &["list_files"], json!({"input_tokens":40})).await?;
        let cards = store.approvals(true).await?;
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0]["detail"]["usage"]["input"], 1_000_040);
        store
            .account_helper(&run, "ledger", &json!({"input_tokens":70}))
            .await;
        let current = store.latest_run_usage("top").await?;
        assert_eq!(current["visual"]["paused"], true);
        assert_eq!(current["visual"]["input"], 1_000_040);
        assert_eq!(current["total"]["input"], 1_000_110);
        Ok(())
    }

    #[tokio::test]
    async fn pause_survives_recovery_and_resumes_once_without_granting_a_tool() -> Result<()> {
        let (_dir, store) = fresh().await?;
        store.submit("top", prompt("usage", "inspect")).await?;
        let run = claim(&store).await?;
        store.apply_inputs(&run).await?;
        reply(
            &store,
            &run,
            &[crate::computer::TOOL],
            json!({
                "input_tokens":1_200_000,"input_tokens_details":{"cached_tokens":700_000}
            }),
        )
        .await?;
        assert!(store.approvals(true).await?.is_empty());
        let first = store.next_call(&run).await?.unwrap();
        store.finish_call(&run, &first, &json!({"ok":true})).await?;
        // A dormant visual worker can lose its last SSE event when a busy
        // sibling fills the log before restart. The guard must not lose usage.
        sqlx::query(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1001)
             INSERT INTO events(kind,data,created_at) SELECT 'other.chat','{}',i FROM n",
        )
        .execute(&store.pool)
        .await?;
        assert!(store.prune_old_events(1000).await? > 0);
        assert_eq!(store.latest_context_usage("top").await?["used"], 1_200_000);
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM events WHERE kind='model.completed'"
            )
            .fetch_one(&store.pool)
            .await?,
            0
        );
        reply(&store, &run, &["run_command", "list_files"], json!({
            "prompt_tokens":600_000,"prompt_tokens_details":{"cached_tokens":100_010},"completion_tokens":10
        })).await?;
        assert_eq!(store.run(&run.id).await?.state, "waiting_approval");
        store.recover().await?;
        let cards = store.approvals(true).await?;
        assert_eq!(cards.len(), 1);
        let card = &cards[0];
        assert_eq!(card["detail"]["kind"], KIND);
        assert_eq!(card["detail"]["usage"]["steps"], 2);
        assert_eq!(card["detail"]["usage"]["cached"], 800_010);
        assert_eq!(card["detail"]["trigger"], "fresh");
        let id = card["id"].as_str().unwrap();
        assert_eq!(
            store.decide_with_options(id, true, true).await?.state,
            "queued"
        );
        assert_eq!(store.decide(id, true).await?.state, "queued");
        assert!(store.decide(id, false).await.is_err());
        let resumed = claim(&store).await?;
        assert_eq!(resumed.id, run.id);
        assert_eq!(resumed.steps, 2);
        let held = store.next_call(&resumed).await?.unwrap();
        assert_eq!(card["call_id"], held.id);
        assert_eq!(held.call.name, "run_command");
        assert!(!held.approved);
        let mut tx = store.write().await?;
        let permission = crate::store::approvals::permission_request(
            &mut tx,
            &resumed,
            &held,
            json!({"kind":"permission","tool":"run_command"}),
            &json!({}),
            "fixture",
        )
        .await?;
        store.commit(tx).await?;
        assert_ne!(permission, id);
        assert_eq!(store.decide(id, true).await?.state, "waiting_approval");
        store.decide(&permission, true).await?;
        let resumed = claim(&store).await?;
        let held = store.next_call(&resumed).await?.unwrap();
        assert!(held.approved);
        store
            .finish_call(&resumed, &held, &json!({"ok":true}))
            .await?;
        let second = store.next_call(&resumed).await?.unwrap();
        assert_eq!(second.call.name, "list_files");
        store
            .finish_call(&resumed, &second, &json!({"ok":true}))
            .await?;
        reply(&store, &run, &["list_files"], json!({"input_tokens":1})).await?;
        assert!(store.approvals(true).await?.is_empty());
        let next = store.next_call(&resumed).await?.unwrap();
        store
            .finish_call(&resumed, &next, &json!({"ok":true}))
            .await?;
        reply(
            &store,
            &run,
            &["list_files"],
            json!({"input_tokens":FRESH_LIMIT-1}),
        )
        .await?;
        assert_eq!(
            store.approvals(true).await?[0]["detail"]["usage"]["input"],
            FRESH_LIMIT
        );
        let usage = store.latest_run_usage("top").await?;
        assert_eq!(usage["direct"]["requests"], 4);
        assert_eq!(usage["direct"]["input"], 2_800_000);
        assert_eq!(usage["direct"]["measured_input"], 1_800_000);
        assert_eq!(usage["direct"]["cached"], 800_010);
        assert_eq!(usage["direct"]["output"], 10);
        assert_eq!(usage["visual"]["unknown_cache"], FRESH_LIMIT);
        assert_eq!(usage["visual"]["steps"], 2);
        Ok(())
    }

    #[tokio::test]
    async fn stop_cancels_the_worker_and_all_pending_calls() -> Result<()> {
        let (_dir, store) = fresh().await?;
        store.submit("top", prompt("parent", "inspect")).await?;
        let parent = claim(&store).await?;
        store.apply_inputs(&parent).await?;
        let mut spec = task_spec("browser", "");
        spec.target_chat_id = None;
        spec.task_kind = Some(crate::orchestration::TaskKind::BrowserResearch);
        let task = store.delegate("top", Some(&parent), spec).await?;
        let worker = claim(&store).await?;
        assert_eq!(worker.task_id.as_deref(), Some(task.id.as_str()));
        store.apply_inputs(&worker).await?;
        reply(
            &store,
            &worker,
            &[crate::browser::TOOL, "list_files"],
            json!({"input_tokens":FRESH_LIMIT}),
        )
        .await?;
        let cards = store.approvals(true).await?;
        let id = cards[0]["id"].as_str().unwrap();
        assert_eq!(store.decide(id, false).await?.state, "cancelled");
        assert!(store.decide(id, true).await.is_err());
        assert!(store.approvals(true).await?.is_empty());
        assert!(store.next_call(&worker).await?.is_none());
        assert_eq!(store.run(&parent.id).await?.state, "running");
        Ok(())
    }

    #[tokio::test]
    async fn normal_runs_and_final_answers_do_not_prompt() -> Result<()> {
        let (_dir, store) = fresh().await?;
        store.submit("top", prompt("normal", "inspect")).await?;
        let run = claim(&store).await?;
        store.apply_inputs(&run).await?;
        for (tool, count) in [("list_files", TOTAL_LIMIT), (crate::browser::TOOL, 1)] {
            reply(&store, &run, &[tool], json!({"input_tokens":count})).await?;
            assert!(store.approvals(true).await?.is_empty());
            let call = store.next_call(&run).await?.unwrap();
            store.finish_call(&run, &call, &json!({"ok":true})).await?;
        }
        reply(&store, &run, &[], json!({"input_tokens":FRESH_LIMIT})).await?;
        assert!(store.approvals(true).await?.is_empty());
        assert!(store.run(&run.id).await?.answer_ready);
        Ok(())
    }
}
