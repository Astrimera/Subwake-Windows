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
    let source = super::require_chat(db, &task.source_chat_id).await?;
    if !Tier::of(&source).supervises() && task.supervisor_run_id.is_none() {
        // Work saved by earlier releases can have a worker as its task source.
        delivery::show_only(db, &source.id, seq, report_text).await?;
    } else if !source.archived
        && let Some(parent) = delivery::active_supervisor(db, &task).await?
    {
        delivery::deliver(db, &parent, seq, &report_text).await?;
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

impl Store {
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
}

pub(super) async fn deliver_without_waking(db: &mut SqliteConnection) -> Result<()> {
    let reports: Vec<(i64, String, String)> = sqlx::query_as(
        "SELECT r.seq,t.source_chat_id,r.detail FROM delegation_reports r
         JOIN tasks t ON t.id=r.task_id WHERE r.delivered_at IS NULL ORDER BY r.seq",
    )
    .fetch_all(&mut *db)
    .await?;
    for (seq, chat, text) in reports {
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
