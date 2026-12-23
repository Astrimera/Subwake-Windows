use super::super::{
    Store,
    events::event,
    inputs::enqueue,
    runs::{change_state, require_run},
    task_review::missing_evidence,
    tasks::require_task,
};
use crate::error::Result;
use crate::types::{Item, Run, digest, now};
use serde_json::{Value, json};
use sqlx::SqliteConnection;
use std::collections::{BTreeMap, BTreeSet, VecDeque};

pub(crate) enum SuspendDecision {
    Suspended,
    WokeForStall,
    Finish,
}

#[derive(sqlx::FromRow)]
struct ChildRow {
    task_id: String,
    title: String,
    target_chat_id: String,
    run_id: String,
    run_state: String,
    started_at: Option<i64>,
}

#[derive(sqlx::FromRow)]
struct PrereqRow {
    task_id: String,
    state: String,
    run_state: Option<String>,
}

struct BlockingPrereq {
    task_id: String,
    title: String,
    active_run_id: Option<String>,
    missing_checks: Vec<String>,
    missing_artifacts: Vec<String>,
}

enum ProgressState {
    NoPending,
    Active,
    Stalled {
        stalled_children: Vec<ChildRow>,
        blocking_prereqs: Vec<BlockingPrereq>,
    },
}

fn is_live_run_state(state: &str) -> bool {
    matches!(
        state,
        "running" | "waiting_approval" | "waiting_workers" | "needs_recovery"
    )
}

async fn prerequisites(db: &mut SqliteConnection, task_id: &str) -> Result<Vec<PrereqRow>> {
    Ok(sqlx::query_as(
        "SELECT p.id AS task_id, p.state, pr.state AS run_state
         FROM task_dependencies d
         JOIN tasks p ON p.id = d.prerequisite
         LEFT JOIN runs pr ON pr.id = p.active_run_id
         WHERE d.task_id = ?
         ORDER BY p.id",
    )
    .bind(task_id)
    .fetch_all(db)
    .await?)
}

async fn analyze_supervisor(db: &mut SqliteConnection, run: &Run) -> Result<ProgressState> {
    // Tracked work has a durable, independent delivery path. Waiting here
    // would leave the originating turn parked forever without a wake event.
    let children: Vec<ChildRow> = sqlx::query_as(
        "SELECT t.id AS task_id,
                COALESCE(json_extract(t.spec,'$.title'), t.id) AS title,
                t.target_chat_id,
                child.id AS run_id,
                child.state AS run_state,
                child.started_at
         FROM tasks t
         JOIN runs child ON child.id = t.active_run_id
         WHERE t.supervisor_run_id = ?
           AND child.state NOT IN ('succeeded','failed','cancelled')
           AND NOT EXISTS(SELECT 1 FROM commitment_links l
             WHERE l.target_run_id=child.id AND l.role='dispatch')
         ORDER BY t.created_at, t.id",
    )
    .bind(&run.id)
    .fetch_all(&mut *db)
    .await?;

    if children.is_empty() {
        return Ok(ProgressState::NoPending);
    }

    // Any actively running / waiting-for-approval / waiting-for-workers / needs-recovery child
    // means the supervisor has genuinely live work in flight.
    if children.iter().any(|c| is_live_run_state(&c.run_state)) {
        return Ok(ProgressState::Active);
    }

    // All remaining children are queued. Walk each queued child's transitive unfinished
    // prerequisites to determine whether anything is active/claimable or stalled on `review`.
    let mut stalled_children = Vec::new();
    let mut review_prereq_ids = BTreeSet::new();

    for child in children {
        let mut queue = VecDeque::new();
        let mut visited = BTreeSet::new();
        let mut failed_blocked = false;
        let mut child_has_progress = false;
        let mut child_review_prereqs = Vec::new();

        let direct = prerequisites(db, &child.task_id).await?;
        let unfinished_direct: Vec<_> = direct
            .into_iter()
            .filter(|p| p.state != "completed")
            .collect();

        if unfinished_direct.is_empty() {
            // Immediately claimable by the scheduler!
            return Ok(ProgressState::Active);
        }

        for pre in unfinished_direct {
            if visited.insert(pre.task_id.clone()) {
                queue.push_back(pre);
            }
        }

        while let Some(node) = queue.pop_front() {
            match node.state.as_str() {
                "failed" | "cancelled" => {
                    failed_blocked = true;
                }
                "review" => {
                    child_review_prereqs.push(node.task_id);
                }
                "open" => {
                    if node.run_state.as_deref().is_some_and(is_live_run_state) {
                        child_has_progress = true;
                        break;
                    }
                    let nested = prerequisites(db, &node.task_id).await?;
                    let unfinished_nested: Vec<_> = nested
                        .into_iter()
                        .filter(|p| p.state != "completed")
                        .collect();
                    if unfinished_nested.is_empty() {
                        // This open prerequisite has no unfinished dependencies and can be claimed!
                        if node.run_state.as_deref() == Some("queued") {
                            child_has_progress = true;
                            break;
                        }
                    } else {
                        for next in unfinished_nested {
                            if visited.insert(next.task_id.clone()) {
                                queue.push_back(next);
                            }
                        }
                    }
                }
                _ => {}
            }
        }

        if child_has_progress {
            return Ok(ProgressState::Active);
        }
        if !failed_blocked && !child_review_prereqs.is_empty() {
            for pid in child_review_prereqs {
                review_prereq_ids.insert(pid);
            }
            stalled_children.push(child);
        }
    }

    if stalled_children.is_empty() {
        return Ok(ProgressState::NoPending);
    }

    let mut blocking_prereqs = Vec::with_capacity(review_prereq_ids.len());
    for pid in review_prereq_ids {
        let task = require_task(db, &pid).await?;
        let (missing_checks, missing_artifacts) = missing_evidence(db, &task).await?;
        blocking_prereqs.push(BlockingPrereq {
            task_id: task.id,
            title: task.spec.title,
            active_run_id: task.active_run_id,
            missing_checks,
            missing_artifacts,
        });
    }

    Ok(ProgressState::Stalled {
        stalled_children,
        blocking_prereqs,
    })
}

fn stall_signature(children: &[ChildRow], prereqs: &[BlockingPrereq]) -> String {
    let mut child_keys: Vec<(&str, &str)> = children
        .iter()
        .map(|c| (c.task_id.as_str(), c.run_id.as_str()))
        .collect();
    child_keys.sort_unstable();
    let prereq_keys: BTreeMap<&str, (&Option<String>, &[String], &[String])> = prereqs
        .iter()
        .map(|p| {
            (
                p.task_id.as_str(),
                (
                    &p.active_run_id,
                    p.missing_checks.as_slice(),
                    p.missing_artifacts.as_slice(),
                ),
            )
        })
        .collect();
    let payload = serde_json::to_vec(&(child_keys, prereq_keys)).unwrap_or_default();
    digest(&payload)
}

fn format_stall_notice(children: &[ChildRow], prereqs: &[BlockingPrereq]) -> String {
    let mut lines = vec![
        "依赖阻塞提醒 · 当前已无正在运行或可启动的子任务，剩余下游任务都在等待前置任务完成验收。".to_owned(),
    ];
    lines.push("受阻的排队下游任务：".to_owned());
    for child in children {
        lines.push(format!("- 「{}」（task_id={}）", child.title, child.task_id));
    }
    lines.push("停在 review 的前置任务及验收证据状态：".to_owned());
    for pre in prereqs {
        let run_label = pre.active_run_id.as_deref().unwrap_or("none");
        if pre.missing_checks.is_empty() && pre.missing_artifacts.is_empty() {
            lines.push(format!(
                "- 「{}」（task_id={}, active_run_id={}）：验收证据已齐备，请调用 review_task 验收通过以解锁下游任务。",
                pre.title, pre.task_id, run_label
            ));
        } else {
            let mut gaps = Vec::new();
            if !pre.missing_checks.is_empty() {
                gaps.push(format!("缺失验收命令：{}", pre.missing_checks.join("；")));
            }
            if !pre.missing_artifacts.is_empty() {
                gaps.push(format!("缺失交付物：{}", pre.missing_artifacts.join("、")));
            }
            lines.push(format!(
                "- 「{}」（task_id={}, active_run_id={}）：{}",
                pre.title,
                pre.task_id,
                run_label,
                gaps.join("；")
            ));
        }
    }
    lines.push(
        "请立即处理：1）证据已齐备的调用 review_task 验收；2）缺证据的使用 follow_up_task 通知子代理补跑缺失命令（run_command 传入对应 check_id）或补交产物；3）若确实无法补齐证据，请不要继续等待，直接向用户明确说明哪些代码已完成修改、哪项验收证据待处理，并说明已保留全部代码修改与产物。".to_owned(),
    );
    lines.join("\n")
}

fn stall_event_payload(children: &[ChildRow], prereqs: &[BlockingPrereq]) -> Value {
    json!({
        "stalled_tasks": children.iter().map(|c| json!({
            "task_id": c.task_id,
            "title": c.title,
            "run_id": c.run_id,
        })).collect::<Vec<_>>(),
        "blocking_prerequisites": prereqs.iter().map(|p| json!({
            "task_id": p.task_id,
            "title": p.title,
            "active_run_id": p.active_run_id,
            "missing_checks": p.missing_checks,
            "missing_artifacts": p.missing_artifacts,
        })).collect::<Vec<_>>(),
    })
}

async fn stall_already_reported(
    db: &mut SqliteConnection,
    run_id: &str,
    request_key: &str,
) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM inputs WHERE run_id=? AND request_key=?)",
    )
    .bind(run_id)
    .bind(request_key)
    .fetch_one(db)
    .await?)
}

async fn close_stalled_downstream(
    db: &mut SqliteConnection,
    source_chat_id: &str,
    children: &[ChildRow],
    prereqs: &[BlockingPrereq],
) -> Result<()> {
    let summary = prereqs
        .iter()
        .map(|p| {
            if !p.missing_checks.is_empty() {
                format!("{}（缺验收命令：{}）", p.title, p.missing_checks.join(", "))
            } else if !p.missing_artifacts.is_empty() {
                format!(
                    "{}（缺交付物：{}）",
                    p.title,
                    p.missing_artifacts.join(", ")
                )
            } else {
                format!("{}（待验收）", p.title)
            }
        })
        .collect::<Vec<_>>()
        .join("；");
    let reason = format!("前置验收未完成，依赖任务未启动：{summary}");
    let prereq_ids: Vec<&str> = prereqs.iter().map(|p| p.task_id.as_str()).collect();
    for child in children {
        if child.run_state != "queued" || child.started_at.is_some() {
            continue;
        }
        let child_run = require_run(db, &child.run_id).await?;
        change_state(db, &child_run, "cancelled", Some(&reason)).await?;
        sqlx::query("UPDATE tasks SET state='cancelled',updated_at=? WHERE id=? AND state='open'")
            .bind(now())
            .bind(&child.task_id)
            .execute(&mut *db)
            .await?;
        event(
            db,
            "task.state",
            Some(source_chat_id),
            Some(&child.run_id),
            Some(&child.task_id),
            json!({
                "state": "cancelled",
                "target_chat_id": child.target_chat_id,
                "reason": "blocked_missing_evidence",
                "error": reason,
                "blocking_prerequisites": prereq_ids,
            }),
        )
        .await?;
    }
    Ok(())
}

pub(crate) async fn evaluate_before_suspend(
    db: &mut SqliteConnection,
    run: &Run,
) -> Result<SuspendDecision> {
    match analyze_supervisor(db, run).await? {
        ProgressState::NoPending => Ok(SuspendDecision::Finish),
        ProgressState::Active => Ok(SuspendDecision::Suspended),
        ProgressState::Stalled {
            stalled_children,
            blocking_prereqs,
        } => {
            let sig = stall_signature(&stalled_children, &blocking_prereqs);
            let request_key = format!("stall:{sig}");
            if !stall_already_reported(db, &run.id, &request_key).await? {
                let notice = format_stall_notice(&stalled_children, &blocking_prereqs);
                let item = serde_json::to_string(&Item::Notice { text: notice })?;
                enqueue(db, run, &request_key, &item, false).await?;
                sqlx::query("UPDATE runs SET answer_ready=0,updated_at=? WHERE id=?")
                    .bind(now())
                    .bind(&run.id)
                    .execute(&mut *db)
                    .await?;
                event(
                    db,
                    "task.stalled",
                    Some(&run.chat_id),
                    Some(&run.id),
                    run.task_id.as_deref(),
                    stall_event_payload(&stalled_children, &blocking_prereqs),
                )
                .await?;
                return Ok(SuspendDecision::WokeForStall);
            }
            close_stalled_downstream(db, &run.chat_id, &stalled_children, &blocking_prereqs)
                .await?;
            Ok(SuspendDecision::Finish)
        }
    }
}

impl Store {
    pub(crate) async fn reconcile_stalled_supervisors(&self) -> Result<bool> {
        let waiting_ids: Vec<String> = sqlx::query_scalar(
            "SELECT r.id FROM runs r
             WHERE r.state='waiting_workers' AND r.cancel_requested=0
               AND NOT EXISTS(
                 SELECT 1 FROM tasks t JOIN runs child ON child.id=t.active_run_id
                 WHERE t.supervisor_run_id=r.id
                   AND child.state IN ('running','waiting_approval','waiting_workers','needs_recovery')
                   AND NOT EXISTS(SELECT 1 FROM commitment_links l
                       WHERE l.target_run_id=child.id AND l.role='dispatch')
               )
               AND NOT EXISTS(
                 SELECT 1 FROM calls c WHERE c.run_id=r.id AND c.state='waiting'
               )
               AND NOT EXISTS(
                 SELECT 1 FROM inputs i WHERE i.run_id=r.id AND i.rewound=0 AND i.message_seq IS NULL
               )
               AND NOT EXISTS(
                 SELECT 1 FROM delegation_reports rep
                 JOIN tasks t ON t.id=rep.task_id
                 WHERE rep.delivered_at IS NULL AND t.source_chat_id=r.chat_id
               )",
        )
        .fetch_all(&self.pool)
        .await?;
        if waiting_ids.is_empty() {
            return Ok(false);
        }
        let mut tx = self.write().await?;
        let mut mutated = false;
        for run_id in waiting_ids {
            let run = require_run(&mut tx, &run_id).await?;
            if run.state != "waiting_workers" || run.cancel_requested {
                continue;
            }
            match analyze_supervisor(&mut tx, &run).await? {
                ProgressState::Active => {}
                ProgressState::NoPending => {
                    // No live or claimable children remain; wake supervisor so it can conclude cleanly.
                    change_state(&mut tx, &run, "queued", None).await?;
                    mutated = true;
                }
                ProgressState::Stalled {
                    stalled_children,
                    blocking_prereqs,
                } => {
                    let sig = stall_signature(&stalled_children, &blocking_prereqs);
                    let request_key = format!("stall:{sig}");
                    if !stall_already_reported(&mut tx, &run.id, &request_key).await? {
                        let notice = format_stall_notice(&stalled_children, &blocking_prereqs);
                        let item = serde_json::to_string(&Item::Notice { text: notice })?;
                        enqueue(&mut tx, &run, &request_key, &item, false).await?;
                        event(
                            &mut tx,
                            "task.stalled",
                            Some(&run.chat_id),
                            Some(&run.id),
                            run.task_id.as_deref(),
                            stall_event_payload(&stalled_children, &blocking_prereqs),
                        )
                        .await?;
                    } else {
                        close_stalled_downstream(
                            &mut tx,
                            &run.chat_id,
                            &stalled_children,
                            &blocking_prereqs,
                        )
                        .await?;
                    }
                    change_state(&mut tx, &run, "queued", None).await?;
                    mutated = true;
                }
            }
        }
        if mutated {
            self.commit(tx).await?;
        }
        Ok(mutated)
    }
}
