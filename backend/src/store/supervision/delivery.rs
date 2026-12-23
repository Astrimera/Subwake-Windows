use super::super::{
    Store,
    events::{append, event},
    inputs::enqueue,
    requests::{Submission, insert_report_submission},
    require_chat,
    runs::{change_state, require_run},
    tasks::{Task, require_task},
};
use crate::agents::Tier;
use crate::error::{Fault, Result};
use crate::orchestration::{ProgressWakeups, read_global};
use crate::provider::capabilities::selection;
use crate::types::{Input, Item, Run, id, now};
use serde_json::json;
use sqlx::SqliteConnection;

#[derive(sqlx::FromRow)]
struct Pending {
    seq: i64,
    task_id: String,
    detail: String,
    child_run_id: String,
    automatic: bool,
}

// Keep the first two updates responsive. A burst across many children then
// shares this budget, even if the supervisor has just restarted.
const AUTO_WAKE_WINDOW_MS: i64 = 15 * 60_000;

pub(super) async fn passive_progress(
    db: &mut SqliteConnection,
    parent: Option<&Run>,
    child_run_id: &str,
    seq: i64,
) -> Result<bool> {
    match read_global(db).await?.progress_wakeups {
        ProgressWakeups::All => return Ok(false),
        ProgressWakeups::ManualOnly => return Ok(true),
        ProgressWakeups::Adaptive => {}
    }
    // On unarchive/retry a later report may already supersede this one.
    // Count only routed auto updates. A visible-only notice cannot consume
    // budget or continually postpone the next update. Also count this child
    // across standalone follow-up runs without coupling unrelated chats.
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM delegation_reports WHERE child_run_id=?1 AND seq>?2)
             OR EXISTS(
               SELECT 1 FROM delegation_reports WHERE wake_run_id IS NOT NULL
                 AND (wake_run_id=?3 OR child_run_id=?1)
                 AND kind='progress' AND report_key GLOB 'auto-progress:*'
                 AND delivered_at>?4 LIMIT 1 OFFSET 1
             )",
    )
    .bind(child_run_id)
    .bind(seq)
    .bind(parent.map(|r| r.id.as_str()))
    .bind(now() - AUTO_WAKE_WINDOW_MS)
    .fetch_one(db)
    .await?)
}

pub(super) async fn active_supervisor(
    db: &mut SqliteConnection,
    task: &Task,
) -> Result<Option<Run>> {
    if let Some(id) = &task.supervisor_run_id {
        let run = require_run(db, id).await?;
        if valid_receiver(&run, task) && !run.terminal() && !run.cancel_requested {
            return Ok(Some(run));
        }
    }
    if let Some(assignment) = assignment(db, task).await?
        && let Some(run) = assignment.active_run_id.as_deref()
    {
        let active = require_run(db, run).await?;
        if valid_receiver(&active, task) && !active.terminal() && !active.cancel_requested {
            return Ok(Some(active));
        }
    }
    Ok(None)
}

fn valid_receiver(run: &Run, task: &Task) -> bool {
    run.chat_id == task.source_chat_id && run.task_id == task.parent_task_id
}

async fn assignment(db: &mut SqliteConnection, task: &Task) -> Result<Option<Task>> {
    let Some(id) = task.parent_task_id.as_deref() else {
        return Ok(None);
    };
    let parent = require_task(db, id).await?;
    Ok((parent.target_chat_id == task.source_chat_id).then_some(parent))
}

pub(super) async fn deliver(
    db: &mut SqliteConnection,
    parent: &Run,
    seq: i64,
    text: &str,
) -> Result<()> {
    let input = serde_json::to_string(&Item::Notice { text: text.into() })?;
    let key = request_key(seq);
    enqueue(db, parent, &key, &input, false).await?;
    if parent.state == "waiting_workers" {
        // Previously suspended calls are now nonblocking status checks.
        sqlx::query(
            "UPDATE calls SET state='pending',wait_task=NULL WHERE run_id=? AND state='waiting'",
        )
        .bind(&parent.id)
        .execute(&mut *db)
        .await?;
        change_state(db, parent, "queued", None).await?;
    }
    mark_delivered(db, &parent.chat_id, seq, Some((parent, &key))).await
}

pub(super) async fn show_only(
    db: &mut SqliteConnection,
    chat: &str,
    seq: i64,
    text: String,
) -> Result<()> {
    append(db, chat, None, &Item::Notice { text }).await?;
    mark_delivered(db, chat, seq, None).await
}

async fn mark_delivered(
    db: &mut SqliteConnection,
    chat: &str,
    seq: i64,
    receiver: Option<(&Run, &str)>,
) -> Result<()> {
    let wake_run_id = receiver.map(|(run, _)| run.id.as_str());
    sqlx::query("UPDATE delegation_reports SET wake_run_id=?,delivered_at=? WHERE seq=?")
        .bind(wake_run_id)
        .bind(now())
        .bind(seq)
        .execute(&mut *db)
        .await?;
    event(
        db,
        "delegation.delivered",
        Some(chat),
        wake_run_id,
        receiver.and_then(|(run, _)| run.task_id.as_deref()),
        json!({"report_seq":seq,"wake_run_id":wake_run_id,
            "request_id":receiver.map(|(_, key)| key)}),
    )
    .await?;
    Ok(())
}

pub(super) async fn pending(store: &Store) -> Result<()> {
    let Some(first) = next(store).await? else {
        return Ok(());
    };
    let mut tx = store.write().await?;
    let records: Vec<Pending> = sqlx::query_as(
        "SELECT r.seq,r.task_id,r.detail,r.child_run_id,
                (r.kind='progress' AND r.report_key GLOB 'auto-progress:*') AS automatic
         FROM delegation_reports r
         JOIN tasks t ON t.id=r.task_id JOIN chats c ON c.id=t.source_chat_id
         WHERE r.delivered_at IS NULL AND r.retry_at<=? AND r.seq>=? AND c.archived=0
         ORDER BY r.seq LIMIT 24",
    )
    .bind(now())
    .bind(first)
    .fetch_all(&mut *tx)
    .await?;
    for record in records {
        if super::super::commitments::dispatch::route_report(&mut tx, record.seq).await? {
            continue;
        }
        let task = require_task(&mut tx, &record.task_id).await?;
        let parent = active_supervisor(&mut tx, &task).await?;
        if record.automatic
            && passive_progress(&mut tx, parent.as_ref(), &record.child_run_id, record.seq).await?
        {
            show_only(&mut tx, &task.source_chat_id, record.seq, record.detail).await?;
            continue;
        }
        if let Some(parent) = parent {
            deliver(&mut tx, &parent, record.seq, &record.detail).await?;
            continue;
        }
        wake(&mut tx, &task, record).await?;
    }
    store.commit(tx).await
}

async fn next(store: &Store) -> Result<Option<i64>> {
    Ok(sqlx::query_scalar(
        "SELECT r.seq FROM delegation_reports r JOIN tasks t ON t.id=r.task_id
         JOIN chats c ON c.id=t.source_chat_id
         WHERE r.delivered_at IS NULL AND r.retry_at<=? AND c.archived=0 ORDER BY r.seq LIMIT 1",
    )
    .bind(now())
    .fetch_optional(&store.pool)
    .await?)
}

async fn wake(db: &mut SqliteConnection, task: &Task, record: Pending) -> Result<()> {
    let mut chat = require_chat(db, &task.source_chat_id).await?;
    let old = if let Some(run) = &task.supervisor_run_id {
        Some(require_run(db, run).await?)
    } else {
        None
    };
    let parent = assignment(db, task).await?;
    let can_wake = Tier::of(&chat).supervises() || chat.kind == "project";
    if (!can_wake && task.supervisor_run_id.is_none())
        || old
            .as_ref()
            .is_some_and(|run| run.cancel_requested || run.state == "cancelled")
        || parent
            .as_ref()
            .is_some_and(|task| task.state == "cancelled")
    {
        return show_only(db, &chat.id, record.seq, record.detail).await;
    }

    let track = parent.filter(|task| task.state != "completed");
    let prior = if let Some(parent) = &track
        && let Some(run) = parent.active_run_id.as_deref()
    {
        Some(require_run(db, run).await?)
    } else {
        old
    };
    let scope = track.as_ref().map(|task| task.id.as_str());
    if chat.settings.model_id.is_none()
        && chat.settings.role_id.is_none()
        && chat.settings.effort.is_none()
        && let Some(previous) = &prior
    {
        let needs = selection::task_requirements(db, scope).await?;
        match selection::choose(
            db,
            &needs,
            Some(&previous.model_id),
            None,
            previous.effort.as_deref(),
        )
        .await
        {
            Ok(_) => {
                chat.settings.model_id = Some(previous.model_id.clone());
                chat.settings.effort = previous.effort.clone();
            }
            Err(fault) if retryable(&fault) => {}
            Err(fault) => return Err(fault),
        }
    }

    let key = request_key(record.seq);
    let submission = Submission {
        request_id: key.clone(),
        input: Input {
            text: record.detail,
            files: vec![],
            injected_prefix: None,
        },
        model_id: None,
        effort: None,
        max_steps: None,
        step_budget: None,
    };
    let run = match insert_report_submission(db, &chat, scope, submission).await {
        Ok(run) => run,
        Err(fault) if retryable(&fault) => {
            sqlx::query("UPDATE delegation_reports SET retry_at=? WHERE seq=?")
                .bind(now() + 15_000)
                .bind(record.seq)
                .execute(&mut *db)
                .await?;
            return Ok(());
        }
        Err(fault) => return Err(fault),
    };
    if let Some(parent) = track {
        super::super::task_followup::attach_run(db, &parent, &run).await?;
    }
    // Later replies for this assignment go to the new turn until it finishes.
    // A closed parent assignment remains closed and receives standalone updates.
    if run.task_id == task.parent_task_id {
        sqlx::query("UPDATE tasks SET supervisor_run_id=? WHERE id=?")
            .bind(&run.id)
            .bind(&task.id)
            .execute(&mut *db)
            .await?;
    }
    mark_delivered(db, &chat.id, record.seq, Some((&run, &key))).await
}

fn request_key(seq: i64) -> String {
    format!("delegation-report:{seq}:{}", id())
}

fn retryable(fault: &Fault) -> bool {
    matches!(fault.code, "invalid_request" | "not_found" | "conflict")
}
