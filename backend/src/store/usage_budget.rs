//! A protection segment belongs to one dispatch tree, never to a project.
//! Persist completed usage transactionally with run_usage. In-flight estimates
//! live only as long as their futures (including cancellation or preemption).
use super::{
    Store,
    approvals::record_request,
    effects::PendingCall,
    events::run_event,
    runs::{change_state, require_run},
    usage_guard::{FRESH_LIMIT, KIND, MISSING_LIMIT, TOTAL_LIMIT},
};
use crate::{
    engine::context::calibration::UsageMetrics,
    error::{Fault, Result},
    types::{Call, Item, Run, id, now},
};
use serde_json::{Value, json};
use sqlx::SqliteConnection;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

#[derive(Default, Clone)]
pub(super) struct Slots(Arc<Mutex<HashMap<String, Estimate>>>);
struct Estimate {
    root: String,
    fresh: u64,
    total: u64,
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

async fn member(db: &mut SqliteConnection, run: &Run) -> Result<(String, i64, i64)> {
    let get = "SELECT root_id,last_cached,last_output FROM usage_members WHERE run_id=?";
    if let Some(row) = sqlx::query_as(get)
        .bind(&run.id)
        .fetch_optional(&mut *db)
        .await?
    {
        return Ok(row);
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
    Ok(sqlx::query_as(get).bind(&run.id).fetch_one(db).await?)
}

pub(super) async fn charge(
    db: &mut SqliteConnection,
    run: &Run,
    usage: &Value,
    helper: bool,
) -> Result<()> {
    member(db, run).await?;
    let m = UsageMetrics::extract(usage);
    // Clamp a single malformed response well above both limits without
    // overflowing SQLite's signed integer aggregation.
    let input = m.input_tokens.unwrap_or(0).min(1_000_000_000);
    let output = m.output_tokens.unwrap_or(0).min(1_000_000_000);
    let cached = m.cached_tokens.filter(|&c| c <= input).unwrap_or(0);
    sqlx::query(
        "UPDATE usage_members SET fresh=fresh+?1,total=total+?2,missing=missing+?3,
        context_tokens=context_tokens+CASE WHEN ?4 THEN ?2 ELSE 0 END,
        last_cached=CASE WHEN ?4 THEN last_cached ELSE ?5 END,
        last_output=CASE WHEN ?4 THEN last_output ELSE ?6 END WHERE run_id=?7",
    )
    .bind((input - cached + output) as i64)
    .bind((input + output) as i64)
    .bind(input == 0)
    .bind(helper)
    .bind(cached as i64)
    .bind(output as i64)
    .bind(&run.id)
    .execute(db)
    .await?;
    Ok(())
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
    pub(crate) async fn reserve_helper_usage(
        &self,
        run: &Run,
        items: &[Item],
    ) -> Result<Reservation> {
        let estimate = items
            .iter()
            .map(|x| match x {
                Item::User { text, .. } => text.len().div_ceil(4),
                _ => 0,
            })
            .sum::<usize>();
        self.reserve_usage(run, estimate.saturating_add(256), true)
            .await
    }

    pub(crate) async fn reserve_usage(
        &self,
        run: &Run,
        input: usize,
        optional: bool,
    ) -> Result<Reservation> {
        // BEGIN IMMEDIATE serializes the balance check and the reservation with
        // worker settlement. No lock is held during the remote request.
        let mut tx = self.write().await?;
        let (root, cached, output) = member(&mut tx, run).await?;
        let spent = balance(&mut tx, &root).await?;
        let input = input as u64;
        let output = if optional {
            256
        } else {
            (output as u64).clamp(128, 8192)
        };
        let next = Estimate {
            root: root.clone(),
            fresh: input
                .saturating_sub(if optional { 0 } else { cached as u64 })
                .saturating_add(output),
            total: input.saturating_add(output),
        };
        let (inflight, reserved_fresh, reserved_total) = {
            let slots = self.usage_slots.0.lock().unwrap_or_else(|e| e.into_inner());
            slots
                .values()
                .filter(|v| v.root == root)
                .fold((0u64, 0u64, 0u64), |(n, f, t), v| {
                    (n + 1, f.saturating_add(v.fresh), t.saturating_add(v.total))
                })
        };
        let fresh = (spent.fresh as u64)
            .saturating_add(reserved_fresh)
            .saturating_add(next.fresh);
        let total = (spent.total as u64)
            .saturating_add(reserved_total)
            .saturating_add(next.total);
        let waiting:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM usage_members m JOIN approvals a ON a.run_id=m.run_id
            WHERE m.root_id=? AND a.state='pending' AND json_extract(a.detail,'$.kind')='usage_pause')")
            .bind(&root).fetch_one(&mut *tx).await?;
        // Allow one oversized request in a fresh segment. Otherwise the user
        // could repeatedly approve a pause and never make progress.
        let empty = spent.total == 0 && spent.missing == 0 && inflight == 0;
        let trigger = if waiting {
            Some(("paused", 0))
        } else if spent.missing as u64 >= MISSING_LIMIT {
            Some(("missing", MISSING_LIMIT))
        } else if !empty && fresh >= FRESH_LIMIT {
            Some(("fresh", FRESH_LIMIT))
        } else if !empty && total >= TOTAL_LIMIT {
            Some(("total", TOTAL_LIMIT))
        } else {
            None
        };
        if let Some((reason, limit)) = trigger {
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
            let top: (i64, i64) = sqlx::query_as(
                "SELECT r.seq,m.fresh FROM usage_members m JOIN runs r ON r.id=m.run_id
                WHERE m.root_id=? ORDER BY m.fresh DESC,r.seq LIMIT 1",
            )
            .bind(&root)
            .fetch_one(&mut *tx)
            .await?;
            let why = match reason {
                "missing" => format!("已有 {} 次请求缺少输入用量", spent.missing),
                "paused" => "同一任务中的其他运行正在等待用量确认".to_owned(),
                "fresh" => format!("含预留的未缓存输入和输出预计达 {fresh} token"),
                _ => format!("含预留的总用量预计达 {total} token"),
            };
            let text = format!(
                "任务用量保护。{why}。本段共 {} 个运行，已计入未缓存输入和输出 {}，其中缓存未知按未命中计。摘要总用量 {}。运行 #{} 用量最高（{}）。仍有 {inflight} 个在途请求。继续将恢复同一任务暂停的模型请求并重新计数，工具权限仍单独检查。拒绝只停止本次运行。",
                spent.members, spent.fresh, spent.context_tokens, top.0, top.1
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
            record_request(&mut tx,run,&call,json!({
                "kind":KIND,"title":"任务用量保护","tool":"任务用量保护","summary":text,"text":text,
                "task_budget":true,"trigger":reason,"limit":limit,"budget":spent,"top_run":top.0,
                "in_flight":inflight,"reserved_fresh":reserved_fresh,"reserved_total":reserved_total,
                "next_fresh":next.fresh,"next_total":next.total
            })).await?;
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
            .insert(permit.key.clone(), next);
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
        let spent = balance(&mut db, &root).await?;
        Ok(
            json!({"fresh":spent.fresh,"total":spent.total,"missing":spent.missing,
             "members":spent.members,"segment":spent.segment,"context_tokens":spent.context_tokens,
             "fresh_limit":FRESH_LIMIT,"total_limit":TOTAL_LIMIT,"missing_limit":MISSING_LIMIT}),
        )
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
    sqlx::query("UPDATE usage_members SET fresh=0,total=0,missing=0,context_tokens=0,segment=segment+1 WHERE root_id=?")
        .bind(&root).execute(&mut *db).await?;
    // Only resume budget holds. Never approve tools, permissions or user questions.
    let waiters:Vec<(String,String)>=sqlx::query_as("SELECT a.id,a.run_id FROM usage_members m
        JOIN approvals a ON a.run_id=m.run_id JOIN runs r ON r.id=a.run_id WHERE m.root_id=?
        AND a.state='pending' AND r.state='waiting_approval' AND r.cancel_requested=0
        AND json_extract(a.detail,'$.kind')='usage_pause' AND json_extract(a.detail,'$.task_budget')=1")
        .bind(&root).fetch_all(&mut *db).await?;
    for (aid, rid) in waiters {
        let other = require_run(db, &rid).await?;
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
        let permit = store.reserve_usage(&root, 600000, false).await?;
        assert!(store.reserve_usage(&child, 500000, true).await.is_err());
        assert!(store.approvals(true).await?.is_empty());
        assert_eq!(
            store
                .reserve_usage(&child, 500000, false)
                .await
                .err()
                .unwrap()
                .code,
            "usage_paused"
        );
        let cards = store.approvals(true).await?;
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0]["detail"]["in_flight"], 1);
        assert_eq!(cards[0]["detail"]["task_budget"], true);
        assert_eq!(store.run(&child.id).await?.state, "waiting_approval");
        drop(permit);
        store.recover().await?;
        let aid = cards[0]["id"].as_str().unwrap();
        assert_eq!(store.decide(aid, true).await?.state, "queued");
        store.decide(aid, true).await?;
        assert!(store.next_call(&child).await?.is_none());
        assert_eq!(store.segment_usage(&child.id).await?["segment"], 1);
        let emitted: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM messages WHERE run_id=? AND item LIKE '%_usage_reservation%'",
        )
        .bind(&child.id)
        .fetch_one(&store.pool)
        .await?;
        assert_eq!(emitted, 0);
        Ok(())
    }

    #[tokio::test]
    async fn aggregate_guard_includes_helpers_and_clears_dropped_estimates() -> anyhow::Result<()> {
        let (_dir, store) = fresh().await?;
        store.submit("top", prompt("group", "inspect")).await?;
        let root = claim(&store).await?;
        store.apply_inputs(&root).await?;
        let mut spec = task_spec("inspect", "");
        spec.target_chat_id = None;
        store.delegate("top", Some(&root), spec).await?;
        let child = claim(&store).await?;
        store.apply_inputs(&child).await?;
        drop(store.reserve_usage(&root, 999900, false).await?);
        drop(store.reserve_usage(&child, 400000, false).await?);
        for run in [&root, &child] {
            store
                .account_helper(
                    run,
                    "ledger",
                    &json!({"input_tokens":800000,"cached_tokens":300000}),
                )
                .await;
        }
        let view = store.segment_usage(&root.id).await?;
        assert_eq!(view["fresh"], 1000000);
        assert_eq!(view["context_tokens"], 1600000);
        assert_eq!(
            store
                .reserve_usage(&child, 10, false)
                .await
                .err()
                .unwrap()
                .code,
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
        assert_eq!(store.run(&root.id).await?.state, "running");
        assert_eq!(store.segment_usage(&root.id).await?["fresh"], 1000000);
        Ok(())
    }
}
