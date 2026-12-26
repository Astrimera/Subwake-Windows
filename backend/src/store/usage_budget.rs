//! A protection segment belongs to one dispatch tree, never to a project.
//! Decisions use measured input length and cache hits only. In-flight calls
//! remain visible for diagnostics, but can never make a task look uncached.
use super::{
    Store,
    approvals::record_request,
    effects::PendingCall,
    events::run_event,
    runs::{change_state, require_run},
    usage_guard::KIND,
};
use crate::{
    engine::context::calibration::UsageMetrics,
    error::{Fault, Result},
    types::{Call, Run, id, now},
};
use serde_json::{Value, json};
use sqlx::SqliteConnection;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

#[derive(Default, Clone)]
pub(super) struct Slots(Arc<Mutex<HashMap<String, String>>>);

const SAMPLE_COUNT: i64 = 8;
// Mean observed input per acting request, minimum acceptable cached share (%).
// Short prompts can legitimately have no reusable prefix.
const BANDS: [(i64, i64); 3] = [(32_000, 50), (64_000, 70), (128_000, 80)];

#[derive(serde::Serialize, Debug)]
pub(super) struct CacheWindow {
    samples: i64,
    window_size: i64,
    measured_input: i64,
    cached: i64,
    avg_input: i64,
    min_hit_percent: i64,
    bands: &'static [(i64, i64)],
}

impl CacheWindow {
    fn new(samples: i64, input: i64, cached: i64) -> Self {
        let avg_input = input.checked_div(samples).unwrap_or(0);
        let min_hit_percent = BANDS
            .iter()
            .rev()
            .find(|&&(length, _)| avg_input >= length)
            .map_or(0, |&(_, percent)| percent);
        Self {
            samples,
            window_size: SAMPLE_COUNT,
            measured_input: input,
            cached,
            avg_input,
            min_hit_percent,
            bands: &BANDS,
        }
    }

    pub(super) fn low(&self) -> bool {
        self.samples == SAMPLE_COUNT
            && self.min_hit_percent > 0
            && self.cached * 100 < self.measured_input * self.min_hit_percent
    }

    pub(super) fn reason(&self) -> String {
        // Round down so e.g. 69.999% cannot be displayed as meeting 70%.
        let pct = self.cached * 10_000 / self.measured_input.max(1);
        format!(
            "最近 {} 次有效请求平均输入 {} token，缓存命中率 {}.{:02}%，低于当前长度要求的 {}%。",
            self.samples,
            self.avg_input,
            pct / 100,
            pct % 100,
            self.min_hit_percent
        )
    }
}

pub(super) async fn cache_window(db: &mut SqliteConnection, root: &str) -> Result<CacheWindow> {
    let (samples, input, cached): (i64, i64, i64) = sqlx::query_as(
        "SELECT COUNT(*),COALESCE(SUM(input),0),COALESCE(SUM(cached),0) FROM
         (SELECT input,cached FROM usage_cache_samples WHERE root_id=? ORDER BY seq DESC LIMIT ?)",
    )
    .bind(root)
    .bind(SAMPLE_COUNT)
    .fetch_one(db)
    .await?;
    Ok(CacheWindow::new(samples, input, cached))
}

// A manual turn creates a new run, but can still reuse the preceding chat
// prefix. Track only measured continuations where the plan reported neither a
// read nor a write. This is independent of the normal task-wide hit-rate rule.
const PLAN_MIN_INPUT: i64 = 8_192;
const PLAN_LONG_INPUT: i64 = 32_000;
const PLAN_STREAK_TTL: i64 = 30 * 60 * 1_000;

async fn observe_plan_cache(
    db: &mut SqliteConnection,
    run: &Run,
    usage: &Value,
    input: u64,
) -> Result<()> {
    let details = &usage["input_tokens_details"];
    let continuation = matches!(
        usage["subwake_transport"]["prefix"].as_str(),
        Some("append" | "same")
    );
    let missed = continuation
        && input >= PLAN_MIN_INPUT as u64
        && details["cached_tokens"].as_u64() == Some(0)
        && details["cache_write_tokens"].as_u64() == Some(0);
    if !missed {
        sqlx::query("DELETE FROM chatgpt_plan_cache_streak WHERE chat_id=?")
            .bind(&run.chat_id)
            .execute(db)
            .await?;
        return Ok(());
    }
    // Check the stored model type rather than trusting provider-supplied JSON.
    let at = now();
    sqlx::query(
        "INSERT OR REPLACE INTO chatgpt_plan_cache_streak
         (chat_id,model_id,key_epoch,history_revision,newest,prior,oldest,updated_at)
         SELECT c.id,m.id,m.key_epoch,c.history_revision,?3,
                COALESCE(w.newest,0),COALESCE(w.prior,0),?4
           FROM chats c JOIN models m ON m.id=?2
           LEFT JOIN chatgpt_plan_cache_streak w
             ON w.chat_id=c.id AND w.model_id=m.id AND w.key_epoch=m.key_epoch
            AND w.history_revision=c.history_revision AND w.updated_at BETWEEN ?5 AND ?4
          WHERE c.id=?1 AND json_extract(m.spec,'$.auth')='chatgpt'",
    )
    .bind(&run.chat_id)
    .bind(&run.model_id)
    .bind(input as i64)
    .bind(at)
    .bind(at - PLAN_STREAK_TTL)
    .execute(db)
    .await?;
    Ok(())
}

async fn plan_cache_pause(db: &mut SqliteConnection, run: &Run) -> Result<Option<CacheWindow>> {
    let at = now();
    let row: Option<(i64, i64, i64)> = sqlx::query_as(
        "SELECT w.newest,w.prior,w.oldest FROM chatgpt_plan_cache_streak w
         JOIN chats c ON c.id=w.chat_id AND c.history_revision=w.history_revision
         JOIN models m ON m.id=w.model_id AND m.key_epoch=w.key_epoch
         WHERE w.chat_id=?1 AND w.model_id=?2 AND w.updated_at BETWEEN ?3 AND ?4
           AND json_extract(m.spec,'$.auth')='chatgpt'",
    )
    .bind(&run.chat_id)
    .bind(&run.model_id)
    .bind(at - PLAN_STREAK_TTL)
    .bind(at)
    .fetch_optional(db)
    .await?;
    let Some((last, prior, oldest)) = row else {
        return Ok(None);
    };
    let (samples, total) = if last.min(prior) >= PLAN_LONG_INPUT {
        (2, last + prior)
    } else if last.min(prior).min(oldest) >= PLAN_MIN_INPUT {
        (3, last + prior + oldest)
    } else {
        return Ok(None);
    };
    let mut window = CacheWindow::new(samples, total, 0);
    window.window_size = samples;
    Ok(Some(window))
}

#[must_use]
pub(crate) struct Reservation {
    slots: Slots,
    key: String,
}
impl Drop for Reservation {
    fn drop(&mut self) {
        self.slots
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.key);
    }
}

pub(super) async fn link_fork(db: &mut SqliteConnection, child: &Run, source: &str) -> Result<()> {
    // The creator is the currently executing source run. Never infer ownership
    // from a chat title, a previous completed run or a shared working directory.
    let parent:Option<String> = sqlx::query_scalar(
        "SELECT id FROM runs WHERE chat_id=? AND state='running' AND cancel_requested=0 AND seq<? ORDER BY seq DESC LIMIT 1"
    ).bind(source).bind(child.seq).fetch_optional(&mut *db).await?;
    if let Some(parent) = parent {
        bind(db, child, &parent).await?;
    }
    Ok(())
}

async fn bind(db: &mut SqliteConnection, run: &Run, parent: &str) -> Result<()> {
    sqlx::query(
        "INSERT OR IGNORE INTO usage_members(run_id,root_id,parent_id,segment)
        SELECT ?1,COALESCE(m.root_id,p.id),p.id,COALESCE(m.segment,0)
        FROM runs p LEFT JOIN usage_members m ON m.run_id=p.id
        WHERE p.id=?2 AND p.seq<?3",
    )
    .bind(&run.id)
    .bind(parent)
    .bind(run.seq)
    .execute(db)
    .await?;
    Ok(())
}

async fn member(db: &mut SqliteConnection, run: &Run) -> Result<String> {
    let get = "SELECT root_id FROM usage_members WHERE run_id=?";
    if let Some(root) = sqlx::query_scalar(get)
        .bind(&run.id)
        .fetch_optional(&mut *db)
        .await?
    {
        return Ok(root);
    }
    let parent: Option<String> = sqlx::query_scalar(
        "SELECT p.id FROM runs r
         LEFT JOIN run_usage u ON u.run_id=r.id
         LEFT JOIN tasks t ON t.id=r.task_id AND t.target_chat_id=r.chat_id
         JOIN runs p ON p.id=COALESCE(u.parent_run_id,t.supervisor_run_id)
         WHERE r.id=? AND p.seq<r.seq AND (p.id=u.parent_run_id OR p.chat_id=t.source_chat_id)",
    )
    .bind(&run.id)
    .fetch_optional(&mut *db)
    .await?;
    if let Some(parent) = parent {
        bind(db, run, &parent).await?;
    }
    sqlx::query("INSERT OR IGNORE INTO usage_members(run_id,root_id) VALUES(?,?)")
        .bind(&run.id)
        .bind(&run.id)
        .execute(&mut *db)
        .await?;
    Ok(sqlx::query_scalar(get).bind(&run.id).fetch_one(db).await?)
}

pub(super) async fn charge(
    db: &mut SqliteConnection,
    run: &Run,
    usage: &Value,
    helper: Option<&str>,
) -> Result<String> {
    let root = member(db, run).await?;
    let m = UsageMetrics::extract(usage);
    // Keep lifetime/segment telemetry independent of protection. Only actual
    // acting completions with a valid cache receipt enter the rolling window.
    let input = m.input_tokens.unwrap_or(0).min(1_000_000_000);
    let output = m.output_tokens.unwrap_or(0).min(1_000_000_000);
    let cached = m.cached_tokens.filter(|&c| c <= input);
    sqlx::query(
        "UPDATE usage_members SET fresh=fresh+?1,total=total+?2,missing=missing+?3,
        context_tokens=context_tokens+CASE WHEN ?4 THEN ?2 ELSE 0 END WHERE run_id=?5",
    )
    .bind((input - cached.unwrap_or(0) + output) as i64)
    .bind((input + output) as i64)
    .bind(input == 0)
    .bind(helper.is_some_and(|source| source != "receipt"))
    .bind(&run.id)
    .execute(&mut *db)
    .await?;
    if helper.is_none() {
        observe_plan_cache(db, run, usage, input).await?;
    }
    // The first response on each branch may be a cold start. Unknown, missing
    // or invalid measurements do not count as misses or evict good samples.
    if helper.is_none()
        && run.steps > 0
        && input > 0
        && m.input_tokens == Some(input)
        && let Some(cached) = cached
    {
        sqlx::query("INSERT INTO usage_cache_samples(root_id,run_id,input,cached) VALUES(?,?,?,?)")
            .bind(&root)
            .bind(&run.id)
            .bind(input as i64)
            .bind(cached as i64)
            .execute(&mut *db)
            .await?;
        sqlx::query(
            "DELETE FROM usage_cache_samples WHERE root_id=?1 AND seq<=(
             SELECT seq FROM usage_cache_samples WHERE root_id=?1 ORDER BY seq DESC LIMIT 1 OFFSET ?2)",
        )
        .bind(&root)
        .bind(SAMPLE_COUNT)
        .execute(&mut *db)
        .await?;
    }
    Ok(root)
}

#[derive(sqlx::FromRow, serde::Serialize)]
struct Balance {
    fresh: i64,
    total: i64,
    missing: i64,
    context_tokens: i64,
    members: i64,
    segment: i64,
}
async fn balance(db: &mut SqliteConnection, root: &str) -> Result<Balance> {
    Ok(sqlx::query_as(
        "SELECT SUM(fresh) fresh,SUM(total) total,SUM(missing) missing,
        SUM(context_tokens) context_tokens,COUNT(*) members,MAX(segment) segment
        FROM usage_members WHERE root_id=?",
    )
    .bind(root)
    .fetch_one(db)
    .await?)
}

impl Store {
    pub(crate) async fn reserve_usage(&self, run: &Run, optional: bool) -> Result<Reservation> {
        // Serialize the cache check with completions, resumes and sibling holds.
        let mut tx = self.write().await?;
        let root = member(&mut tx, run).await?;
        let window = cache_window(&mut tx, &root).await?;
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM usage_members m JOIN approvals a ON a.run_id=m.run_id
             WHERE m.root_id=? AND a.state='pending' AND json_extract(a.detail,'$.kind')='usage_pause')",
        )
        .bind(&root)
        .fetch_one(&mut *tx)
        .await?;
        let plan_pause = if waiting || window.low() {
            None
        } else {
            plan_cache_pause(&mut tx, run).await?
        };
        if waiting || window.low() || plan_pause.is_some() {
            if optional {
                return Err(Fault::conflict(
                    "optional model request deferred by task usage guard",
                ));
            }
            let current = require_run(&mut tx, &run.id).await?;
            if current.state != "running"
                || current.cancel_requested
                || current.model_id != run.model_id
                || current.steps != run.steps
                || current.effort != run.effort
            {
                return Err(Fault::conflict("run changed before usage pause"));
            }
            let spent = balance(&mut tx, &root).await?;
            let inflight = self
                .usage_slots
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .values()
                .filter(|id| **id == root)
                .count();
            let (reason, why) = if waiting {
                (
                    "paused",
                    "同一任务中的其他运行正在等待用量确认。".to_owned(),
                )
            } else if let Some(plan) = &plan_pause {
                (
                    "plan_cache_miss",
                    format!(
                        "此对话最近 {} 次续接平均输入 {} token，ChatGPT 套餐返回的缓存读取和写入均为 0。",
                        plan.samples, plan.avg_input
                    ),
                )
            } else {
                ("cache_hit_rate", window.reason())
            };
            let text = format!(
                "{why}继续会清空本任务的保护样本并恢复等待的请求。工具权限仍单独检查。停止只结束本次运行。"
            );
            // The approvals schema requires a call FK. This internal anchor
            // never reaches a tool executor, messages, the prompt or a grant.
            let call_id = id();
            let anchor = Call {
                id: id(),
                name: "_usage_reservation".into(),
                arguments: "{}".into(),
            };
            let call: PendingCall = sqlx::query_as(
                "INSERT INTO calls(id,run_id,call,state) VALUES(?,?,?,'pending')
                RETURNING id,call,approved,protected_arguments",
            )
            .bind(&call_id)
            .bind(&run.id)
            .bind(serde_json::to_string(&anchor)?)
            .fetch_one(&mut *tx)
            .await?;
            let detail = json!({
                "kind": KIND, "title": "任务用量保护", "tool": "任务用量保护",
                "summary": text, "text": text, "task_budget": true, "trigger": reason,
                "budget": spent, "cache_guard": plan_pause.as_ref().unwrap_or(&window), "in_flight": inflight
            });
            record_request(&mut tx, run, &call, detail).await?;
            sqlx::query("UPDATE calls SET state='done' WHERE id=?")
                .bind(call_id)
                .execute(&mut *tx)
                .await?;
            self.commit(tx).await?;
            return Err(Fault::new(
                axum::http::StatusCode::CONFLICT,
                "usage_paused",
                "task usage decision pending",
            ));
        }
        let permit = Reservation {
            key: id(),
            slots: self.usage_slots.clone(),
        };
        self.usage_slots
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(permit.key.clone(), root);
        tx.commit().await?;
        Ok(permit)
    }

    pub(super) async fn segment_usage(&self, run: &str) -> Result<Value> {
        let mut db = self.pool.acquire().await?;
        let root: Option<String> =
            sqlx::query_scalar("SELECT root_id FROM usage_members WHERE run_id=?")
                .bind(run)
                .fetch_optional(&mut *db)
                .await?;
        let Some(root) = root else {
            return Ok(Value::Null);
        };
        let mut value = json!(balance(&mut db, &root).await?);
        value["cache_guard"] = json!(cache_window(&mut db, &root).await?);
        Ok(value)
    }
}

pub(super) async fn resume(db: &mut SqliteConnection, run: &Run, approval: &str) -> Result<bool> {
    let own: bool = sqlx::query_scalar(
        "SELECT COALESCE(json_extract(detail,'$.task_budget'),0) FROM approvals WHERE id=?",
    )
    .bind(approval)
    .fetch_one(&mut *db)
    .await?;
    let root: Option<String> =
        sqlx::query_scalar("SELECT root_id FROM usage_members WHERE run_id=?")
            .bind(&run.id)
            .fetch_optional(&mut *db)
            .await?;
    let Some(root) = root else { return Ok(false) };
    sqlx::query(
        "DELETE FROM chatgpt_plan_cache_streak WHERE chat_id IN (
        SELECT r.chat_id FROM usage_members m JOIN runs r ON r.id=m.run_id WHERE m.root_id=?)",
    )
    .bind(&root)
    .execute(&mut *db)
    .await?;
    sqlx::query("DELETE FROM usage_cache_samples WHERE root_id=?")
        .bind(&root)
        .execute(&mut *db)
        .await?;
    sqlx::query("UPDATE usage_members SET fresh=0,total=0,missing=0,context_tokens=0,segment=segment+1 WHERE root_id=?")
        .bind(&root).execute(&mut *db).await?;
    // Only release usage holds. Tool permissions and user questions stay pending.
    let waiters: Vec<(String, String, String, bool)> = sqlx::query_as(
        "SELECT a.id,a.run_id,a.call_id,COALESCE(json_extract(a.detail,'$.task_budget'),0) FROM usage_members m
        JOIN approvals a ON a.run_id=m.run_id JOIN runs r ON r.id=a.run_id WHERE m.root_id=?
        AND a.state='pending' AND r.state='waiting_approval' AND r.cancel_requested=0
        AND json_extract(a.detail,'$.kind')='usage_pause'",
    )
    .bind(&root)
    .fetch_all(&mut *db)
    .await?;
    for (aid, rid, call_id, model_hold) in waiters {
        let other = require_run(db, &rid).await?;
        if !model_hold {
            super::usage_guard::restore_call(db, &other, &call_id).await?;
        }
        sqlx::query("UPDATE approvals SET state='approved',resolved_at=? WHERE id=?")
            .bind(now())
            .bind(&aid)
            .execute(&mut *db)
            .await?;
        run_event(
            db,
            &other,
            "approval.resolved",
            json!({"approval_id":aid,"decision":"approved","kind":KIND,"source":"shared_budget"}),
        )
        .await?;
        change_state(db, &other, "queued", None).await?;
    }
    if own {
        change_state(db, run, "queued", None).await?;
    }
    Ok(own)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::regressions::{claim, fresh, prompt, task_spec};

    #[test]
    fn only_measured_hit_rate_and_mean_context_determine_holds() {
        let n = SAMPLE_COUNT;
        assert!(!CacheWindow::new(0, 0, 0).low());
        assert!(!CacheWindow::new(n - 1, 500_000 * (n - 1), 0).low());
        assert!(!CacheWindow::new(n, 31_999 * n, 0).low());
        for (length, percent) in [
            (32_000, 50),
            (63_999, 50),
            (64_000, 70),
            (127_999, 70),
            (128_000, 80),
        ] {
            let input = length * n;
            let boundary = (input * percent + 99) / 100;
            assert_eq!(CacheWindow::new(n, input, 0).min_hit_percent, percent);
            assert!(!CacheWindow::new(n, input, boundary).low());
            assert!(CacheWindow::new(n, input, boundary - 1).low());
        }
        assert!(!CacheWindow::new(n, 20_000_000, 19_500_000).low());
        // Last eight measured requests in the high-hit, long-running regression.
        assert!(!CacheWindow::new(n, 1_347_152, 1_341_378).low());
        assert!(
            CacheWindow::new(n, 128_000 * n, 128_000 * n * 80 / 100 - 1)
                .reason()
                .contains("79.99%")
        );
    }

    fn plan_receipt(input: u64, prefix: &str, cached: u64, written: u64) -> Value {
        json!({"input_tokens":input, "input_tokens_details":{"cached_tokens":cached,"cache_write_tokens":written},
               "subwake_transport":{"prefix":prefix}})
    }

    #[tokio::test]
    async fn plan_zero_reads_and_writes_pause_before_next_turn_and_resume() -> anyhow::Result<()> {
        let (_dir, store) = fresh().await?;
        store.submit("top", prompt("plan", "check")).await?;
        let run = claim(&store).await?;
        store.apply_inputs(&run).await?;
        // Every request below has steps=0, as in successive short manual turns.
        assert_eq!(run.steps, 0);
        let mut tx = store.write().await?;
        let miss = plan_receipt(10_358, "append", 0, 0);
        for _ in 0..3 {
            charge(&mut tx, &run, &miss, None).await?;
        }
        assert!(
            plan_cache_pause(&mut tx, &run).await?.is_none(),
            "custom API must be unaffected"
        );
        sqlx::query("UPDATE models SET spec=json_set(spec,'$.auth','chatgpt') WHERE id=?")
            .bind(&run.model_id)
            .execute(&mut *tx)
            .await?;
        charge(&mut tx, &run, &plan_receipt(10_358, "first", 0, 0), None).await?;
        charge(&mut tx, &run, &miss, Some("ledger")).await?;
        for _ in 0..2 {
            charge(&mut tx, &run, &miss, None).await?;
        }
        assert!(plan_cache_pause(&mut tx, &run).await?.is_none());
        charge(&mut tx, &run, &miss, None).await?;
        store.commit(tx).await?;
        assert!(store.reserve_usage(&run, true).await.is_err());
        assert!(store.approvals(true).await?.is_empty());
        assert_eq!(
            store.reserve_usage(&run, false).await.err().unwrap().code,
            "usage_paused"
        );
        let cards = store.approvals(true).await?;
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0]["detail"]["trigger"], "plan_cache_miss");
        assert_eq!(cards[0]["detail"]["cache_guard"]["samples"], 3);
        let aid = cards[0]["id"].as_str().unwrap();
        assert_eq!(store.decide(aid, true).await?.state, "queued");
        let mut db = store.pool.acquire().await?;
        assert!(plan_cache_pause(&mut db, &run).await?.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn plan_streak_requires_consecutive_confirmed_continuations_and_same_scope()
    -> anyhow::Result<()> {
        let (_dir, store) = fresh().await?;
        store.submit("top", prompt("plan", "inspect")).await?;
        let run = claim(&store).await?;
        let mut tx = store.write().await?;
        sqlx::query("UPDATE models SET spec=json_set(spec,'$.auth','chatgpt') WHERE id=?")
            .bind(&run.model_id)
            .execute(&mut *tx)
            .await?;
        let miss = plan_receipt(32_000, "same", 0, 0);
        for reset in [
            plan_receipt(32_000, "append", 1, 0),
            plan_receipt(32_000, "append", 0, 1),
            plan_receipt(32_000, "edited", 0, 0),
            plan_receipt(32_000, "tools", 0, 0),
            plan_receipt(8191, "append", 0, 0),
            json!({"input_tokens":32_000,"input_tokens_details":{"cached_tokens":0},"subwake_transport":{"prefix":"append"}}),
            json!({"input_tokens":32_000,"input_tokens_details":{"cache_write_tokens":0},"subwake_transport":{"prefix":"append"}}),
        ] {
            charge(&mut tx, &run, &miss, None).await?;
            charge(&mut tx, &run, &reset, None).await?;
            charge(&mut tx, &run, &miss, None).await?;
            assert!(plan_cache_pause(&mut tx, &run).await?.is_none());
        }
        for sql in [
            "UPDATE models SET key_epoch=lower(hex(randomblob(16)))",
            "UPDATE chats SET history_revision=history_revision+1",
            "UPDATE chatgpt_plan_cache_streak SET updated_at=0",
        ] {
            for _ in 0..2 {
                charge(&mut tx, &run, &miss, None).await?;
            }
            assert_eq!(plan_cache_pause(&mut tx, &run).await?.unwrap().samples, 2);
            sqlx::query(sql).execute(&mut *tx).await?;
            assert!(plan_cache_pause(&mut tx, &run).await?.is_none());
        }
        Ok(())
    }

    async fn sample(store: &Store, run: &Run, input: u64, cached: u64) -> anyhow::Result<()> {
        let mut tx = store.write().await?;
        let mut acting = run.clone();
        acting.steps = 1;
        charge(
            &mut tx,
            &acting,
            &json!({"input_tokens":input, "input_tokens_details":{"cached_tokens":cached}}),
            None,
        )
        .await?;
        store.commit(tx).await?;
        Ok(())
    }

    #[tokio::test]
    async fn concurrent_tree_reservations_pause_once_and_resume_without_tool_permission()
    -> anyhow::Result<()> {
        let (_dir, store) = fresh().await?;
        store.submit("top", prompt("group", "inspect")).await?;
        let root = claim(&store).await?;
        store.apply_inputs(&root).await?;
        let mut spec = task_spec("inspect", "");
        spec.target_chat_id = None;
        store.delegate("top", Some(&root), spec).await?;
        let child = claim(&store).await?;
        store.apply_inputs(&child).await?;
        let permit = store.reserve_usage(&root, false).await?;
        // Reservations, cold starts and summary/receipt helpers are never samples.
        drop(store.reserve_usage(&child, true).await?);
        let mut tx = store.write().await?;
        for r in [&root, &child] {
            charge(
                &mut tx,
                r,
                &json!({"input_tokens":1_400_000,"cached_tokens":0}),
                None,
            )
            .await?;
        }
        store.commit(tx).await?;
        for src in ["ledger", "receipt"] {
            store
                .account_helper(
                    &root,
                    src,
                    &json!({"input_tokens":800_000,"cached_tokens":0}),
                )
                .await;
        }
        let view = store.segment_usage(&root.id).await?;
        assert_eq!(view["context_tokens"], 800_000);
        assert_eq!(view["cache_guard"]["samples"], 0);
        // The task shares an input-weighted rate, not the arithmetic mean
        // of percentages. Seven perfect small requests cannot hide a big miss.
        for _ in 1..SAMPLE_COUNT {
            sample(&store, &root, 16_000, 16_000).await?;
        }
        drop(store.reserve_usage(&child, false).await?);
        sample(&store, &child, 400_000, 0).await?;
        let guard = &store.segment_usage(&root.id).await?["cache_guard"];
        assert_eq!(guard["samples"], 8);
        assert_eq!(guard["avg_input"], 64_000);
        assert_eq!(guard["cached"], 112_000);
        assert_eq!(guard["min_hit_percent"], 70);
        assert!(store.reserve_usage(&child, true).await.is_err());
        assert!(store.approvals(true).await?.is_empty());
        assert_eq!(
            store.reserve_usage(&child, false).await.err().unwrap().code,
            "usage_paused"
        );
        let cards = store.approvals(true).await?;
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0]["detail"]["in_flight"], 1);
        assert_eq!(cards[0]["detail"]["task_budget"], true);
        assert_eq!(cards[0]["detail"]["trigger"], "cache_hit_rate");
        assert_eq!(cards[0]["detail"]["cache_guard"], *guard);
        assert_eq!(store.run(&child.id).await?.state, "waiting_approval");
        drop(permit);
        assert_eq!(
            store.reserve_usage(&root, false).await.err().unwrap().code,
            "usage_paused"
        );
        let both = store.approvals(true).await?;
        assert!(
            both.iter()
                .any(|card| card["detail"]["trigger"] == "paused")
        );
        store.recover().await?;
        let aid = cards[0]["id"].as_str().unwrap();
        assert_eq!(store.decide(aid, true).await?.state, "queued");
        store.decide(aid, true).await?;
        assert_eq!(store.run(&root.id).await?.state, "queued");
        assert!(store.approvals(true).await?.is_empty());
        assert!(store.next_call(&child).await?.is_none());
        let view = store.segment_usage(&child.id).await?;
        assert_eq!(view["segment"], 1);
        assert_eq!(view["cache_guard"]["samples"], 0);
        let emitted: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM messages WHERE run_id=? AND item LIKE '%_usage_reservation%'",
        )
        .fetch_one(&store.pool)
        .await?;
        assert_eq!(emitted, 0);
        Ok(())
    }

    #[tokio::test]
    async fn window_is_bounded_and_survives_restart_without_reconstructing_from_totals()
    -> anyhow::Result<()> {
        let (_dir, store) = fresh().await?;
        store.submit("top", prompt("group", "inspect")).await?;
        let root = claim(&store).await?;
        store.apply_inputs(&root).await?;
        for _ in 0..100 {
            sample(&store, &root, 172_000, 170_000).await?;
        }
        drop(store.reserve_usage(&root, false).await?);
        let view = store.segment_usage(&root.id).await?;
        assert_eq!(view["cache_guard"]["samples"], 8);
        assert_eq!(view["total"], 17_200_000);
        for _ in 0..2 {
            sample(&store, &root, 172_000, 0).await?;
        }
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM usage_cache_samples")
            .fetch_one(&store.pool)
            .await?;
        assert_eq!(count, 8);
        let snapshot = store.segment_usage(&root.id).await?;
        let path = store.root.clone();
        store.pool.close().await;
        let store = Store::open(path).await?;
        assert_eq!(store.segment_usage(&root.id).await?, snapshot);
        assert_eq!(
            store.reserve_usage(&root, false).await.err().unwrap().code,
            "usage_paused"
        );
        let cards = store.approvals(true).await?;
        assert_eq!(
            store
                .decide(cards[0]["id"].as_str().unwrap(), false)
                .await?
                .state,
            "cancelled"
        );
        assert_eq!(store.segment_usage(&root.id).await?, snapshot);
        Ok(())
    }
}
