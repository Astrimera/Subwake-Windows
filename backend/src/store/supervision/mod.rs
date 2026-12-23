mod delivery;
mod stall;
#[cfg(test)]
mod tests;

pub(crate) use stall::SuspendDecision;

use super::{
    Store,
    effects::assert_active,
    events::event,
    runs::change_state,
    tasks::{Task, require_task},
};
use crate::agents::Tier;
use crate::error::{Fault, Result};
use crate::types::{Run, nonempty, now};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

/// Minimum elapsed time since a supervised run started before automatic
/// mid-run progress updates are forwarded to its supervisor.
pub(crate) const AUTO_PROGRESS_MIN_RUN_AGE_MS: i64 = 60_000;
/// Minimum cooldown between automatic mid-run progress reports for a single run.
/// Milestones written during cooldown are buffered and flushed together once
/// the cooldown elapses so important updates are never lost.
pub(crate) const AUTO_PROGRESS_COOLDOWN_MS: i64 = 180_000;

#[derive(Clone, Copy)]
pub(super) enum ReportKind {
    Progress,
    Result,
    Blocked,
    Failed,
    Cancelled,
}

impl ReportKind {
    fn key(self) -> &'static str {
        match self {
            Self::Progress => "progress",
            Self::Result => "result",
            Self::Blocked => "blocked",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Progress => "进展",
            Self::Result => "已回报",
            Self::Blocked => "需要处理",
            Self::Failed => "执行失败",
            Self::Cancelled => "已取消",
        }
    }
}

pub(super) struct Report<'a> {
    pub key: &'a str,
    pub kind: ReportKind,
    pub text: &'a str,
    pub message_seq: Option<i64>,
    pub approval_id: Option<&'a str>,
}

pub(super) async fn report(
    db: &mut SqliteConnection,
    run: &Run,
    update: Report<'_>,
) -> Result<Option<i64>> {
    let Some(id) = run.task_id.as_deref() else {
        return Ok(None);
    };
    let task = require_task(db, id).await?;
    if task.active_run_id.as_deref() != Some(&run.id) {
        return Ok(None);
    }
    let report_text = format_report(&task, run, &update);
    let seq: Option<i64> = sqlx::query_scalar(
        "INSERT INTO delegation_reports(task_id,child_run_id,report_key,kind,detail,created_at)
         VALUES(?,?,?,?,?,?) ON CONFLICT(child_run_id,report_key) DO NOTHING RETURNING seq",
    )
    .bind(id)
    .bind(&run.id)
    .bind(update.key)
    .bind(update.kind.key())
    .bind(&report_text)
    .bind(now())
    .fetch_optional(&mut *db)
    .await?;
    let Some(seq) = seq else {
        return sqlx::query_scalar(
            "SELECT seq FROM delegation_reports WHERE child_run_id=? AND report_key=?",
        )
        .bind(&run.id)
        .bind(update.key)
        .fetch_optional(db)
        .await
        .map_err(Into::into);
    };
    event(
        db,
        "delegation.reported",
        Some(&task.source_chat_id),
        Some(&run.id),
        Some(id),
        json!({"report_seq":seq,"kind":update.kind.key(),"child_chat_id":run.chat_id,
            "child_message_seq":update.message_seq,"approval_id":update.approval_id}),
    )
    .await?;
    if super::project_goals::on_report(db, run, seq, update.kind.key(), update.text).await? {
        return Ok(Some(seq));
    }
    // The local work ledger owns delivery for tracked child runs. Never
    // enqueue the same report into the ordinary supervisor conversation.
    if super::commitments::dispatch::route_report(db, seq).await? {
        return Ok(Some(seq));
    }
    let source = super::require_chat(db, &task.source_chat_id).await?;
    let can_receive = Tier::of(&source).supervises() || source.kind == "project";
    if !can_receive && task.supervisor_run_id.is_none() {
        // Work saved by earlier releases can have a worker as its task source.
        delivery::show_only(db, &source.id, seq, report_text).await?;
    } else if !source.archived {
        let parent = delivery::active_supervisor(db, &task).await?;
        if matches!(update.kind, ReportKind::Progress)
            && update.key.starts_with("auto-progress:")
            && delivery::passive_progress(db, parent.as_ref(), &run.id, seq).await?
        {
            delivery::show_only(db, &source.id, seq, report_text).await?;
        } else if let Some(parent) = parent {
            delivery::deliver(db, &parent, seq, &report_text).await?;
        }
    }
    Ok(Some(seq))
}

fn format_report(task: &Task, run: &Run, update: &Report<'_>) -> String {
    let text: String = update.text.trim().chars().take(3500).collect();
    let mut message = format!("下属回报 · {} · {}", task.spec.title, update.kind.label());
    if !text.is_empty() {
        message.push('\n');
        message.push_str(&text);
    }
    message.push_str(&format!(
        "\n任务 {} · 对话 {} · 执行 {}",
        task.id, run.chat_id, run.id
    ));
    if let Some(seq) = update.message_seq {
        message.push_str(&format!(" · 消息 {seq}"));
    }
    if let Some(id) = update.approval_id {
        message.push_str(&format!(" · 待处理审批 {id}"));
    }
    message
}

pub(super) async fn last_reply(
    db: &mut SqliteConnection,
    run: &Run,
) -> Result<Option<(i64, String)>> {
    Ok(sqlx::query_as(
        "SELECT seq,substr(json_extract(item,'$.text'),1,4000) FROM messages
         WHERE run_id=? AND json_extract(item,'$.type')='assistant'
           AND json_array_length(item,'$.calls')=0 ORDER BY seq DESC LIMIT 1",
    )
    .bind(&run.id)
    .fetch_optional(db)
    .await?)
}

/// Collect all human-visible (non-empty) assistant replies produced during `run`
/// in chronological order (progress commentary updates + final reply), keeping
/// raw tool calls and tool outputs completely out of the supervisor's context.
pub(super) async fn run_visible_replies(
    db: &mut SqliteConnection,
    run: &Run,
) -> Result<Option<(i64, String)>> {
    let mut rows: Vec<(i64, String)> = sqlx::query_as(
        "SELECT seq, substr(json_extract(item,'$.text'),1,4000) FROM messages
         WHERE run_id=? AND json_extract(item,'$.type')='assistant'
           AND trim(COALESCE(json_extract(item,'$.text'),''))!=''
         ORDER BY seq DESC LIMIT 32",
    )
    .bind(&run.id)
    .fetch_all(&mut *db)
    .await?;
    rows.reverse();
    let cleaned: Vec<(i64, String)> = rows
        .into_iter()
        .map(|(seq, text)| (seq, text.trim().to_owned()))
        .filter(|(_, text)| !text.is_empty())
        .collect();
    if cleaned.is_empty() {
        return last_reply(db, run).await;
    }
    let last_seq = cleaned.last().expect("non-empty").0;
    if cleaned.len() == 1 {
        return Ok(Some((last_seq, cleaned[0].1.clone())));
    }
    const BUDGET: usize = 3400;
    let final_text = cleaned.last().expect("non-empty").1.clone();
    let final_chars = final_text.chars().count();
    if final_chars >= BUDGET {
        return Ok(Some((last_seq, final_text)));
    }
    let remaining_budget = BUDGET.saturating_sub(final_chars + 4);
    let mut prior: Vec<String> = Vec::new();
    let mut used = 0usize;
    // Keep the most recent preceding progress replies (plus opening if it fits)
    for (_, text) in cleaned[..cleaned.len() - 1].iter().rev() {
        let len = text.chars().count() + 2;
        if used + len > remaining_budget {
            if prior.is_empty() && remaining_budget > 80 {
                let clipped: String = text.chars().take(remaining_budget - 1).collect();
                prior.push(format!("{clipped}…"));
            }
            break;
        }
        used += len;
        prior.push(text.clone());
    }
    prior.reverse();
    let mut parts = prior;
    parts.push(final_text);
    Ok(Some((last_seq, parts.join("\n\n"))))
}

/// Automatically forward mid-run human-visible assistant commentary from a
/// supervised run (such as a Codex-mode project chat) to its supervisor as a
/// throttled `ReportKind::Progress` update so the Coordinator can proactively
/// brief the user during long-running tasks without waiting for completion.
pub(super) async fn maybe_report_midrun_progress(
    db: &mut SqliteConnection,
    run: &Run,
) -> Result<Option<i64>> {
    maybe_report_midrun_progress_with_thresholds(
        db,
        run,
        AUTO_PROGRESS_MIN_RUN_AGE_MS,
        AUTO_PROGRESS_COOLDOWN_MS,
    )
    .await
}

pub(super) async fn maybe_report_midrun_progress_with_thresholds(
    db: &mut SqliteConnection,
    run: &Run,
    min_run_age_ms: i64,
    cooldown_ms: i64,
) -> Result<Option<i64>> {
    if run.task_id.is_none() || run.steps < 1 {
        return Ok(None);
    }
    let now_ms = now();
    let started = run.started_at.unwrap_or(run.created_at);
    if now_ms.saturating_sub(started) < min_run_age_ms {
        return Ok(None);
    }
    let last_progress: Option<(i64, String)> = sqlx::query_as(
        "SELECT created_at, report_key FROM delegation_reports
         WHERE child_run_id=? AND kind='progress'
         ORDER BY seq DESC LIMIT 1",
    )
    .bind(&run.id)
    .fetch_optional(&mut *db)
    .await?;
    if let Some((last_at, _)) = &last_progress
        && now_ms.saturating_sub(*last_at) < cooldown_ms
    {
        return Ok(None);
    }
    let after_seq: i64 = if let Some((last_at, key)) = &last_progress {
        if let Some(parsed) = key
            .strip_prefix("auto-progress:")
            .or_else(|| key.strip_prefix("yield:"))
            .and_then(|s| s.parse::<i64>().ok())
        {
            parsed
        } else {
            sqlx::query_scalar(
                "SELECT COALESCE(MAX(seq), 0) FROM messages
                 WHERE run_id=? AND created_at<=?",
            )
            .bind(&run.id)
            .bind(*last_at)
            .fetch_one(&mut *db)
            .await?
        }
    } else {
        let last_user_seq: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(seq), 0) FROM messages
             WHERE run_id=? AND json_extract(item,'$.type')='user'",
        )
        .bind(&run.id)
        .fetch_one(&mut *db)
        .await?;
        sqlx::query_scalar(
            "SELECT COALESCE(MIN(seq), ?) FROM messages
             WHERE run_id=? AND seq>? AND json_extract(item,'$.type')='assistant'",
        )
        .bind(last_user_seq)
        .bind(&run.id)
        .bind(last_user_seq)
        .fetch_one(&mut *db)
        .await?
    };
    // Apply the minimum length before pagination. Otherwise a single page of
    // short updates can hide every future milestone behind an unchanged cursor.
    let rows: Vec<(i64, String)> = sqlx::query_as(
        "SELECT seq, substr(json_extract(item,'$.text'),1,2000) FROM messages
         WHERE run_id=? AND seq>? AND json_extract(item,'$.type')='assistant'
           AND length(trim(substr(json_extract(item,'$.text'),1,2000),char(9,10,11,12,13,32,160,12288)))>=12
         ORDER BY seq ASC LIMIT 16",
    )
    .bind(&run.id)
    .bind(after_seq)
    .fetch_all(&mut *db)
    .await?;
    let cleaned: Vec<(i64, String)> = rows
        .into_iter()
        .map(|(seq, text)| (seq, text.trim().to_owned()))
        .filter(|(_, text)| text.chars().count() >= 12)
        .collect();
    let Some((latest_seq, latest_text)) = cleaned.last().cloned() else {
        return Ok(None);
    };
    let summary = if cleaned.len() == 1 {
        latest_text
    } else {
        const BUDGET: usize = 2200;
        let latest_chars = latest_text.chars().count();
        if latest_chars >= BUDGET {
            latest_text
        } else {
            let remaining = BUDGET.saturating_sub(latest_chars + 4);
            let mut prior = Vec::new();
            let mut used = 0usize;
            for (_, text) in cleaned[..cleaned.len() - 1].iter().rev() {
                let len = text.chars().count() + 2;
                if used + len > remaining {
                    break;
                }
                used += len;
                prior.push(text.clone());
            }
            prior.reverse();
            prior.push(latest_text);
            prior.join("\n\n")
        }
    };
    report(
        db,
        run,
        Report {
            key: &format!("auto-progress:{latest_seq}"),
            kind: ReportKind::Progress,
            text: &summary,
            message_seq: Some(latest_seq),
            approval_id: None,
        },
    )
    .await
}

pub(super) async fn suspend_if_pending(
    db: &mut SqliteConnection,
    run: &Run,
) -> Result<SuspendDecision> {
    match stall::evaluate_before_suspend(db, run).await? {
        SuspendDecision::Finish => return Ok(SuspendDecision::Finish),
        SuspendDecision::WokeForStall => return Ok(SuspendDecision::WokeForStall),
        SuspendDecision::Suspended => {}
    }
    sqlx::query("UPDATE runs SET awaiting_reports=1,answer_ready=0 WHERE id=?")
        .bind(&run.id)
        .execute(&mut *db)
        .await?;
    change_state(db, run, "waiting_workers", None).await?;
    if run.task_id.is_some()
        && let Some((seq, text)) = last_reply(db, run).await?
        && !text.trim().is_empty()
    {
        report(
            db,
            run,
            Report {
                key: &format!("yield:{seq}"),
                kind: ReportKind::Progress,
                text: &text,
                message_seq: Some(seq),
                approval_id: None,
            },
        )
        .await?;
    }
    Ok(SuspendDecision::Suspended)
}

#[derive(serde::Serialize, sqlx::FromRow)]
pub(crate) struct TaskReport {
    pub seq: i64,
    pub detail: String,
    pub created_at: i64,
    pub pending: bool,
}

impl Store {
    /// Page the notices visible to the supervisor, independently of the size
    /// of its transcript. The ledger also keeps private work-card reports and
    /// deleted notices, so a ledger row alone is never permission to show it.
    pub(crate) async fn task_reports(
        &self,
        task: &str,
        before: Option<i64>,
        limit: i64,
    ) -> Result<(Vec<TaskReport>, Option<i64>)> {
        let task = self.task(task).await?;
        let limit = limit.clamp(1, 100);
        let mut rows: Vec<TaskReport> = sqlx::query_as(
            "SELECT d.seq,d.detail,d.created_at,
                    (i.seq IS NOT NULL AND i.message_seq IS NULL
                     AND r.state NOT IN ('succeeded','failed','cancelled')) AS pending
             FROM delegation_reports d
             LEFT JOIN runs r ON r.id=d.wake_run_id AND r.chat_id=?1
             LEFT JOIN inputs i ON i.run_id=r.id AND i.rewound=0 AND i.user_authored=0
                 AND i.request_key GLOB 'delegation-report:'||d.seq||':*'
             WHERE d.task_id=?2 AND d.seq<?3 AND d.delivered_at IS NOT NULL AND (
                 (i.seq IS NOT NULL AND json_extract(i.item,'$.type')='notice'
                     AND json_extract(i.item,'$.text')=d.detail)
                 OR (d.wake_run_id IS NULL AND EXISTS (
                     SELECT 1 FROM messages m WHERE m.chat_id=?1 AND m.run_id IS NULL
                         AND m.created_at>=d.created_at AND json_extract(m.item,'$.type')='notice'
                         AND json_extract(m.item,'$.text')=d.detail
                 ))
             ) ORDER BY d.seq DESC LIMIT ?4",
        )
        .bind(&task.source_chat_id)
        .bind(&task.id)
        .bind(before.unwrap_or(i64::MAX))
        .bind(limit + 1)
        .fetch_all(&self.pool)
        .await?;
        let next = if rows.len() > limit as usize {
            rows.pop();
            rows.last().map(|row| row.seq)
        } else {
            None
        };
        Ok((rows, next))
    }

    pub async fn report_to_parent(
        &self,
        run: &Run,
        call: &str,
        status: &str,
        text: &str,
    ) -> Result<Value> {
        nonempty(text, 2048, "report message")?;
        let kind = match status {
            "progress" => ReportKind::Progress,
            "blocked" => ReportKind::Blocked,
            _ => return Err(Fault::invalid("report status must be progress or blocked")),
        };
        let mut tx = self.write().await?;
        assert_active(&mut tx, run).await?;
        let seq = report(
            &mut tx,
            run,
            Report {
                key: &format!("report:{call}"),
                kind,
                text,
                message_seq: None,
                approval_id: None,
            },
        )
        .await?
        .ok_or_else(|| Fault::conflict("this run has no current parent assignment"))?;
        self.commit(tx).await?;
        Ok(json!({"ok":true,"report_seq":seq}))
    }

    pub async fn deliver_pending_reports(&self) -> Result<()> {
        delivery::pending(self).await
    }

    /// One read-only pass for the common idle case. No reservations are made
    /// here. Each indicated operation rechecks eligibility under its write
    /// transaction, including claims and report delivery.
    pub(crate) async fn prepare_dispatch(&self) -> Result<bool> {
        let (queued, waiting, ready, reports): (bool, bool, bool, bool) = sqlx::query_as(
            "SELECT
                EXISTS(SELECT 1 FROM runs WHERE state='queued' AND cancel_requested=0
                       AND (rest_until IS NULL OR rest_until<=?1)),
                EXISTS(SELECT 1 FROM runs WHERE state='waiting_workers' AND cancel_requested=0),
                EXISTS(SELECT 1 FROM calls c JOIN runs r ON r.id=c.run_id
                       JOIN tasks t ON t.id=c.wait_task
                       WHERE c.state='waiting' AND r.state='waiting_workers' AND t.state<>'open'),
                EXISTS(SELECT 1 FROM delegation_reports r JOIN tasks t ON t.id=r.task_id
                       JOIN chats c ON c.id=t.source_chat_id
                       WHERE r.delivered_at IS NULL AND r.retry_at<=?1 AND c.archived=0)",
        )
        .bind(now())
        .fetch_one(&self.pool)
        .await?;
        if reports {
            self.deliver_pending_reports().await?;
        }
        if ready {
            self.wake_waiters().await?;
        }
        let resumed = waiting && self.reconcile_stalled_supervisors().await?;
        Ok(queued || resumed || ready || reports)
    }
}

pub(super) async fn deliver_without_waking(db: &mut SqliteConnection) -> Result<()> {
    let reports: Vec<(i64, String, String)> = sqlx::query_as(
        "SELECT r.seq,t.source_chat_id,r.detail FROM delegation_reports r
         JOIN tasks t ON t.id=r.task_id WHERE r.delivered_at IS NULL ORDER BY r.seq",
    )
    .fetch_all(&mut *db)
    .await?;
    for (seq, chat, text) in reports {
        if super::commitments::dispatch::route_report(db, seq).await? {
            continue;
        }
        delivery::show_only(db, &chat, seq, text).await?;
    }
    Ok(())
}

pub(super) async fn report_failed_dependencies(
    db: &mut SqliteConnection,
    task_id: &str,
) -> Result<()> {
    let blocked: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT child.id, prerequisite.id, json_extract(prerequisite.spec,'$.title')
         FROM task_dependencies d
         JOIN tasks prerequisite ON prerequisite.id=d.prerequisite
         JOIN tasks waiting ON waiting.id=d.task_id
         JOIN runs child ON child.id=waiting.active_run_id
         WHERE prerequisite.state IN ('failed','cancelled') AND child.state='queued'
           AND (waiting.id=? OR prerequisite.id=?)",
    )
    .bind(task_id)
    .bind(task_id)
    .fetch_all(&mut *db)
    .await?;
    for (run_id, prerequisite, title) in blocked {
        let waiting = super::runs::require_run(db, &run_id).await?;
        report(
            db,
            &waiting,
            Report {
                key: &format!("prerequisite:{prerequisite}"),
                kind: ReportKind::Blocked,
                text: &format!("前置任务「{title}」已失败或取消，当前任务尚未启动。"),
                message_seq: None,
                approval_id: None,
            },
        )
        .await?;
    }
    Ok(())
}
