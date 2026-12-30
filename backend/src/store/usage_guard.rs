//! A usage pause is a user decision about the next segment of a visual task.
//! It must never authorize the underlying command, even in full-access mode.
use super::{
    approvals::record_request, effects::PendingCall, events::run_event,
    recovery::request_cancel_in, runs::change_state, usage_budget::CacheWindow,
};
use crate::engine::context::calibration::UsageMetrics;
use crate::error::{Fault, Result};
use crate::types::{Call, Run, now};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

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
    pub(super) paused: bool,
}

impl Window {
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

    fn detail(&self, rate: &CacheWindow) -> Value {
        let text = format!(
            "电脑或浏览器操作已暂停。{}继续会重新采样，工具权限仍单独检查。停止只结束本次运行。",
            rate.reason()
        );
        json!({"kind":KIND, "title":"用量保护", "tool":"用量保护",
            "summary":text, "text":text, "trigger":"cache_hit_rate", "cache_guard":rate, "usage":self})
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
    Some(window)
}

pub(super) async fn pause_if_needed(
    db: &mut SqliteConnection,
    run: &Run,
    window: Option<&Window>,
    rate: Option<&CacheWindow>,
) -> Result<bool> {
    let (Some(window), Some(rate)) = (window.filter(|w| w.paused), rate) else {
        return Ok(false);
    };
    let call: PendingCall = sqlx::query_as(
        "SELECT id,call,approved,protected_arguments FROM calls
         WHERE run_id=? AND state='pending' ORDER BY seq LIMIT 1",
    )
    .bind(&run.id)
    .fetch_one(&mut *db)
    .await?;
    record_request(db, run, &call, window.detail(rate)).await?;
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
    restore_call(db, run, call_id).await?;
    change_state(db, run, "queued", None).await?;
    Ok(())
}

// A shared resume only releases the usage hold. The real call must still
// pass normal tool authorization even when another worker resumed the task.
pub(super) async fn restore_call(
    db: &mut SqliteConnection,
    run: &Run,
    call_id: &str,
) -> Result<()> {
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

    async fn step(store: &Store, run: &Run, tool: &str, usage: Value) -> Result<()> {
        reply(store, run, &[tool], usage).await?;
        assert!(store.approvals(true).await?.is_empty());
        let call = store.next_call(run).await?.unwrap();
        store.finish_call(run, &call, &json!({"ok":true})).await?;
        Ok(())
    }

    #[tokio::test]
    async fn cold_short_and_unmeasured_requests_do_not_trip_visual_protection() -> Result<()> {
        let (_dir, store) = fresh().await?;
        store.submit("top", prompt("usage", "inspect")).await?;
        let run = claim(&store).await?;
        store.apply_inputs(&run).await?;
        step(
            &store,
            &run,
            crate::browser::TOOL,
            json!({"input_tokens":1_200_000,"cached_tokens":0}),
        )
        .await?;
        for _ in 0..8 {
            for raw in [
                Value::Null,
                json!({"input_tokens":500_000}),
                json!({"input_tokens":500_000,"cached_tokens":500_001}),
            ] {
                step(&store, &run, crate::browser::TOOL, raw).await?;
            }
        }
        store
            .account_helper(
                &run,
                "ledger",
                &json!({"input_tokens":950_000,"cached_tokens":0}),
            )
            .await;
        let current = store.latest_run_usage("top").await?;
        assert_eq!(current["task_budget"]["cache_guard"]["samples"], 0);
        assert_eq!(current["visual"]["unknown_cache"], 8_000_000);
        assert_eq!(current["total"]["context_tokens"], 950_000);
        for _ in 0..8 {
            step(
                &store,
                &run,
                crate::browser::TOOL,
                json!({"input_tokens":12_000,"cached_tokens":0,"output_tokens":150_000}),
            )
            .await?;
        }
        let current = store.latest_run_usage("top").await?;
        assert_eq!(current["task_budget"]["cache_guard"]["min_hit_percent"], 0);
        drop(
            store
                .reserve_usage(&store.run(&run.id).await?, false)
                .await?,
        );
        Ok(())
    }

    async fn warm_visual(store: &Store, run: &Run) -> Result<()> {
        step(
            store,
            run,
            crate::computer::TOOL,
            json!({"input_tokens":1_200_000,"input_tokens_details":{"cached_tokens":700_000}}),
        )
        .await?;
        for _ in 0..7 {
            step(
                store,
                run,
                "list_files",
                json!({"input_tokens":100_000,"cached_tokens":50_000}),
            )
            .await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn pause_survives_recovery_and_resumes_once_without_granting_a_tool() -> Result<()> {
        let (_dir, store) = fresh().await?;
        store
            .set_cache_guard_settings(crate::store::CacheGuardSettings {
                mode: crate::store::CacheGuardMode::Interrupt,
            })
            .await?;
        store.submit("top", prompt("usage", "inspect")).await?;
        let run = claim(&store).await?;
        store.apply_inputs(&run).await?;
        warm_visual(&store, &run).await?;
        // A dormant visual worker can lose its last SSE event when a busy
        // sibling fills the log before restart. The guard must not lose usage.
        sqlx::query(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1001)
             INSERT INTO events(kind,data,created_at) SELECT 'other.chat','{}',i FROM n",
        )
        .execute(&store.pool)
        .await?;
        assert!(store.prune_old_events(1000).await? > 0);
        assert_eq!(store.latest_context_usage("top").await?["used"], 100_000);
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
        assert_eq!(card["detail"]["usage"]["steps"], 9);
        assert_eq!(card["detail"]["usage"]["cached"], 1_150_010);
        assert_eq!(card["detail"]["trigger"], "cache_hit_rate");
        assert_eq!(card["detail"]["cache_guard"]["cached"], 450_010);
        assert_eq!(card["detail"]["cache_guard"]["avg_input"], 162_500);
        assert_eq!(card["detail"]["cache_guard"]["min_hit_percent"], 80);
        store
            .account_helper(&run, "ledger", &json!({"input_tokens":70}))
            .await;
        assert_eq!(
            store.latest_run_usage("top").await?["visual"]["paused"],
            true
        );
        let id = card["id"].as_str().unwrap();
        assert_eq!(
            store.decide_with_options(id, true, true).await?.state,
            "queued"
        );
        assert_eq!(store.decide(id, true).await?.state, "queued");
        assert!(store.decide(id, false).await.is_err());
        let resumed = claim(&store).await?;
        assert_eq!(resumed.id, run.id);
        assert_eq!(resumed.steps, 9);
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
        assert_eq!(
            store.segment_usage(&resumed.id).await?["cache_guard"]["samples"],
            0
        );
        step(
            &store,
            &resumed,
            "list_files",
            json!({"input_tokens":1_000_000,"cached_tokens":0}),
        )
        .await?;
        let usage = store.latest_run_usage("top").await?;
        assert_eq!(usage["direct"]["requests"], 11);
        assert_eq!(usage["direct"]["input"], 3_500_070);
        assert_eq!(usage["direct"]["measured_input"], 3_500_000);
        assert_eq!(usage["direct"]["cached"], 1_150_010);
        assert_eq!(usage["direct"]["output"], 10);
        assert_eq!(usage["visual"]["steps"], 1);
        assert_eq!(usage["task_budget"]["cache_guard"]["samples"], 1);
        Ok(())
    }

    async fn paused_worker(store: &Store) -> Result<(Run, Run)> {
        store
            .set_cache_guard_settings(crate::store::CacheGuardSettings {
                mode: crate::store::CacheGuardMode::Interrupt,
            })
            .await?;
        store.submit("top", prompt("parent", "inspect")).await?;
        let parent = claim(store).await?;
        store.apply_inputs(&parent).await?;
        drop(store.reserve_usage(&parent, false).await?);
        let mut spec = task_spec("browser", "");
        spec.target_chat_id = None;
        spec.task_kind = Some(crate::orchestration::TaskKind::BrowserResearch);
        let task = store.delegate("top", Some(&parent), spec).await?;
        let worker = claim(store).await?;
        assert_eq!(worker.task_id.as_deref(), Some(task.id.as_str()));
        store.apply_inputs(&worker).await?;
        warm_visual(store, &worker).await?;
        reply(
            store,
            &worker,
            &[crate::browser::TOOL, "list_files"],
            json!({"input_tokens":200_000,"cached_tokens":0}),
        )
        .await?;
        assert_eq!(store.run(&worker.id).await?.state, "waiting_approval");
        Ok((parent, worker))
    }

    #[tokio::test]
    async fn resuming_a_model_request_releases_the_worker_without_granting_its_tool() -> Result<()>
    {
        let (_dir, store) = fresh().await?;
        let (parent, worker) = paused_worker(&store).await?;
        assert_eq!(
            store
                .reserve_usage(&parent, false)
                .await
                .err()
                .unwrap()
                .code,
            "usage_paused"
        );
        let cards = store.approvals(true).await?;
        assert_eq!(cards.len(), 2);
        let hold = cards
            .iter()
            .find(|c| c["detail"]["task_budget"] == true)
            .unwrap();
        assert_eq!(hold["detail"]["trigger"], "paused");
        let id = hold["id"].as_str().unwrap();
        assert_eq!(store.decide(id, true).await?.state, "queued");
        assert_eq!(store.run(&worker.id).await?.state, "queued");
        assert!(store.approvals(true).await?.is_empty());
        let call = store.next_call(&worker).await?.unwrap();
        assert_eq!(call.call.name, crate::browser::TOOL);
        assert!(!call.approved);
        assert_eq!(
            store.segment_usage(&worker.id).await?["cache_guard"]["samples"],
            0
        );
        Ok(())
    }

    #[tokio::test]
    async fn stop_cancels_the_worker_and_all_pending_calls() -> Result<()> {
        let (_dir, store) = fresh().await?;
        let (parent, worker) = paused_worker(&store).await?;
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
        warm_visual(&store, &run).await?;
        reply(
            &store,
            &run,
            &[],
            json!({"input_tokens":120_000,"cached_tokens":0}),
        )
        .await?;
        assert!(store.approvals(true).await?.is_empty());
        assert!(store.run(&run.id).await?.answer_ready);
        Ok(())
    }
}
