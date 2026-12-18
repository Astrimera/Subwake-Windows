//! An opted-in responsibility remains the sole scheduler. Its confirmed plan
//! owns the subscription and every trigger binds its result route at enqueue.
use super::{publish, signal};
use crate::error::{Fault, Result};
use crate::store::{
    emit, recovery,
    responsibilities::{PendingCoalescedEvent, Responsibility, WorkTrigger},
    secret_history::scrub_inline_secrets,
};
use crate::types::{Run, digest, id, now};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

pub(in crate::store) fn route(requested: Option<&str>, old: &str) -> Result<String> {
    if matches!(requested, Some("changes" | "each")) && !matches!(old, "changes" | "each") {
        super::require_admission()?;
    }
    match requested {
        None => Ok(old.to_owned()),
        Some(s @ ("changes" | "each" | "off")) => Ok(s.to_owned()),
        Some(_) => Err(Fault::invalid("use local_delivery=off|changes|each")),
    }
}

fn clipped(text: &str, max: usize) -> String {
    let safe = scrub_inline_secrets(text).unwrap_or_else(|| text.to_owned());
    safe.trim().chars().take(max).collect()
}

pub(in crate::store) async fn sync(
    db: &mut SqliteConnection,
    item: &Responsibility,
    ts: i64,
    same_plan: bool,
) -> Result<()> {
    let live: Option<String> = sqlx::query_scalar(
        "SELECT id FROM commitments WHERE kind='recurring' AND responsibility_id=? AND state<>'closed'",
    ).bind(&item.id).fetch_optional(&mut *db).await?;
    if matches!(item.local_delivery.as_str(), "off" | "stopped") {
        if let Some(cid) = live {
            sqlx::query(
                "UPDATE commitments SET state='closed',rev=rev+1,
                         change_seq=change_seq+1,updated_at=? WHERE id=?",
            )
            .bind(ts)
            .bind(&cid)
            .execute(&mut *db)
            .await?;
            super::retire(db, &cid, ts).await?;
            signal(db, &cid).await?;
        }
        return Ok(());
    }

    let state = if item.paused { "paused" } else { "waiting" };
    let title = clipped(&item.plan.title, 180);
    let criteria = clipped(&item.plan.deliverable, 600);
    let cid = if let Some(cid) = live {
        sqlx::query(
            "UPDATE commitments SET title=?,criteria=?,notify_policy=?,state=?,
               rev=rev+1,change_seq=change_seq+1,due_at=?,
               summary=CASE WHEN ? THEN summary ELSE '' END,
               last_fingerprint=CASE WHEN ? THEN last_fingerprint ELSE '' END,
               cycle_key='once',updated_at=? WHERE id=?",
        )
        .bind(title)
        .bind(criteria)
        .bind(&item.local_delivery)
        .bind(state)
        .bind(item.next_at.unwrap_or(0))
        .bind(same_plan)
        .bind(same_plan)
        .bind(ts)
        .bind(&cid)
        .execute(&mut *db)
        .await?;
        cid
    } else {
        let cid = id();
        // Source 0 denotes an explicit desktop confirmation. No synthetic chat input.
        sqlx::query(
            "INSERT INTO commitments
            (id,kind,scope_id,origin_input_seq,origin_message_seq,part_key,title,criteria,
             state,notify_policy,responsibility_id,due_at,created_at,updated_at)
            VALUES(?,'recurring',?,0,0,?,?,?,?,?,?,?,?,?)",
        )
        .bind(&cid)
        .bind(&item.project_id)
        .bind(format!("responsibility:{cid}"))
        .bind(title)
        .bind(criteria)
        .bind(state)
        .bind(&item.local_delivery)
        .bind(&item.id)
        .bind(item.next_at.unwrap_or(0))
        .bind(ts)
        .bind(ts)
        .execute(&mut *db)
        .await?;
        cid
    };
    sqlx::query(
        "INSERT INTO commitment_links
        (cid,bound_rev,change_seq,role,request_id,evidence_kind,evidence_id,result,created_at)
        SELECT id,rev,change_seq,'subscription',?,'responsibility',?,
            json_object('due_at',due_at,'state',state,'muted',json(muted)),?
        FROM commitments WHERE id=?",
    )
    .bind(format!("subscription:{cid}:{}", item.revision))
    .bind(&item.id)
    .bind(ts)
    .bind(&cid)
    .execute(&mut *db)
    .await?;
    signal(db, &cid).await
}

pub(in crate::store) async fn retire_pending(
    db: &mut SqliteConnection,
    key: &str,
    ts: i64,
) -> Result<()> {
    // Rechecks from the previous authorization cannot run under the new plan.
    sqlx::query(
        "UPDATE responsibility_followups SET status='cancelled',updated_at=?
        WHERE responsibility_id=? AND status='pending' AND purpose='model_recheck'",
    )
    .bind(ts)
    .bind(key)
    .execute(&mut *db)
    .await?;
    let runs: Vec<Run> = sqlx::query_as(
        "SELECT r.* FROM runs r WHERE r.id IN (
             SELECT run_id FROM responsibility_runs WHERE responsibility_id=?1
             UNION SELECT fired_run_id FROM responsibility_followups WHERE responsibility_id=?1
               AND json_extract(r.wakeup_cause,'$.local_cid') IS NOT NULL)
           AND r.state NOT IN ('succeeded','cancelled','failed','needs_recovery')",
    )
    .bind(key)
    .fetch_all(&mut *db)
    .await?;
    for run in runs {
        recovery::request_cancel_in(db, &run).await?;
    }
    Ok(())
}

pub(in crate::store) async fn stop_tracking(
    db: &mut SqliteConnection,
    cid: &str,
    ts: i64,
) -> Result<()> {
    // Stopping the subscription never activates the old external notification
    // route and never pauses the user-owned schedule itself.
    let key: String = sqlx::query_scalar(
        "UPDATE responsibilities SET local_delivery='stopped',
        revision=revision+1,updated_at=? WHERE id=(SELECT responsibility_id
        FROM commitments WHERE id=? AND kind='recurring') AND local_delivery IN ('changes','each')
        RETURNING id",
    )
    .bind(ts)
    .bind(cid)
    .fetch_optional(&mut *db)
    .await?
    .ok_or_else(|| Fault::conflict("responsibility subscription changed"))?;
    protect_claim(db, &key).await?;
    emit(db, "responsibility.changed", json!({"id":key})).await
}

/// A route edit must not cause another process launch for an already claimed
/// command. Carry only the in-flight marker, never a previous approval grant.
pub(in crate::store) async fn protect_claim(db: &mut SqliteConnection, key: &str) -> Result<()> {
    sqlx::query(
        "UPDATE responsibility_probe_slots AS p SET revision=w.revision
         FROM responsibilities w WHERE p.responsibility_id=? AND w.id=p.responsibility_id
           AND p.state='running' AND p.due_at=w.next_at",
    )
    .bind(key)
    .execute(db)
    .await?;
    Ok(())
}

pub(in crate::store) async fn remove(db: &mut SqliteConnection, key: &str, ts: i64) -> Result<()> {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM commitments WHERE kind='recurring' AND responsibility_id=?",
    )
    .bind(key)
    .fetch_all(&mut *db)
    .await?;
    for cid in ids {
        sqlx::query(
            "UPDATE commitments SET state='closed',source_removed=1,
            title='来源已删除',criteria='',summary='',rev=rev+1,change_seq=change_seq+1,
            last_fingerprint='',updated_at=? WHERE id=?",
        )
        .bind(ts)
        .bind(&cid)
        .execute(&mut *db)
        .await?;
        sqlx::query("UPDATE commitment_links SET result='null',summary='',current=0 WHERE cid=?")
            .bind(&cid)
            .execute(&mut *db)
            .await?;
        sqlx::query(
            "UPDATE commitment_deliveries SET title='来源已删除',payload='{}',
                   superseded_at=COALESCE(superseded_at,?) WHERE cid=?",
        )
        .bind(ts)
        .bind(&cid)
        .execute(&mut *db)
        .await?;
        signal(db, &cid).await?;
    }
    Ok(())
}

// Number of elapsed planned checks for which we have no separate observation.
// The newest slot is the one actually checked. Bound calendar work to a week.
fn missed_slots(trigger: &WorkTrigger, due: i64, ts: i64) -> i64 {
    const MIN: i64 = 60_000;
    const DAY: i64 = 1440 * MIN;
    if due >= ts {
        return 0;
    }
    match trigger {
        WorkTrigger::Interval { minutes }
        | WorkTrigger::Github { minutes, .. }
        | WorkTrigger::CommandProbe { minutes, .. }
        | WorkTrigger::HttpProbe { minutes, .. } => {
            ts.saturating_sub(due) / (i64::from(*minutes).max(1) * MIN)
        }
        WorkTrigger::Calendar {
            days,
            offset_minutes,
            ..
        } => {
            let from = due
                .saturating_add(i64::from(*offset_minutes) * MIN)
                .div_euclid(DAY);
            let elapsed = ts.saturating_sub(due).div_euclid(DAY);
            (1..=7)
                .filter(|n| days.contains(&((from + n + 4).rem_euclid(7) as u8)))
                .map(|n| elapsed / 7 + i64::from(n <= elapsed % 7))
                .sum()
        }
        _ => 0,
    }
}

pub(in crate::store) fn missed(item: &Responsibility, ts: i64) -> i64 {
    item.next_at
        .map_or(0, |due| missed_slots(&item.plan.trigger, due, ts))
}

pub(in crate::store) fn missed_by_cause(item: &Responsibility, cause: &str, ts: i64) -> i64 {
    match cause {
        "schedule" | "github" | "http_probe" | "command_probe" | "probe" => missed(item, ts),
        "coalesced" => item
            .pending_events
            .as_deref()
            .and_then(|v| serde_json::from_str::<Vec<PendingCoalescedEvent>>(v).ok())
            .map_or(0, |events| {
                events
                    .iter()
                    .fold(0_i64, |n, ev| n.saturating_add(ev.missed).saturating_add(1))
                    .saturating_sub(1)
                    .max(0)
            }),
        _ => 0,
    }
}

pub(in crate::store) async fn may_start(db: &mut SqliteConnection, run: &Run) -> Result<bool> {
    let Some(cause) = run
        .wakeup_cause
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
    else {
        return Ok(false);
    };
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM responsibilities w
        JOIN commitments c ON c.responsibility_id=w.id AND c.kind='recurring'
        WHERE w.id=? AND c.id=? AND w.paused=0 AND c.source_removed=0 AND
        (w.local_delivery='stopped' OR (w.revision=? AND c.rev=? AND c.state<>'closed'
          AND w.local_delivery IN ('each','changes'))))",
    )
    .bind(cause["responsibility_id"].as_str())
    .bind(cause["local_cid"].as_str())
    .bind(cause["local_revision"].as_i64())
    .bind(cause["local_rev"].as_i64())
    .fetch_one(&mut *db)
    .await?;
    let (Some(cid), Some(rev)) = (cause["local_cid"].as_str(), cause["local_rev"].as_i64()) else {
        return Ok(false);
    };
    Ok(active && !super::guard::editing(db, cid, rev).await?)
}

#[derive(sqlx::FromRow)]
struct Subscription {
    id: String,
    rev: i64,
    change_seq: i64,
    state: String,
    due_at: i64,
    muted: bool,
}

async fn subscription(db: &mut SqliteConnection, item: &Responsibility) -> Result<Subscription> {
    sqlx::query_as(
        "SELECT id,rev,change_seq,state,due_at,muted FROM commitments
        WHERE kind='recurring' AND responsibility_id=? AND source_removed=0
        AND ((state='closed')=?) ORDER BY updated_at DESC,id LIMIT 1",
    )
    .bind(&item.id)
    .bind(item.local_delivery == "stopped")
    .fetch_optional(db)
    .await?
    .ok_or_else(|| Fault::conflict("missing local subscription for responsibility"))
}

pub(in crate::store) async fn editing(
    db: &mut SqliteConnection,
    item: &Responsibility,
) -> Result<bool> {
    if !matches!(item.local_delivery.as_str(), "each" | "changes") {
        return Ok(false);
    }
    let sub = subscription(db, item).await?;
    super::guard::editing(db, &sub.id, sub.rev).await
}

/// Prompt only once for this exact scheduled command slot. Approval itself
/// stays in the responsibility controls and is revalidated by authorize_probe.
pub(in crate::store) async fn awaiting_probe(
    db: &mut SqliteConnection,
    item: &Responsibility,
    due: i64,
    ts: i64,
) -> Result<()> {
    if !matches!(item.local_delivery.as_str(), "each" | "changes") {
        return Ok(());
    }
    let sub = subscription(db, item).await?;
    let summary = "本期命令探测等待确认。请在长期事项中查看命令和工作目录。";
    let cycle = format!("probe:{due}");
    sqlx::query(
        "UPDATE commitments SET state='needs_user',change_seq=change_seq+1,
        cycle_key=?,summary=?,updated_at=? WHERE id=?",
    )
    .bind(&cycle)
    .bind(summary)
    .bind(ts)
    .bind(&sub.id)
    .execute(&mut *db)
    .await?;
    let payload = json!({"summary":summary,"outcome":"needs_user","cycle_key":cycle,
        "responsibility_id":item.id,"probe_due_at":due,"probe_revision":item.revision});
    publish(
        db,
        &sub.id,
        &format!("probe-decision:{}:{due}", item.revision),
        payload,
        true,
        ts,
    )
    .await?;
    signal(db, &sub.id).await
}

/// Capture the result route before releasing the enqueue transaction. A later
/// plan edit cannot make a locally scoped run fall through to the legacy path.
#[allow(clippy::too_many_arguments)]
pub(in crate::store) async fn attach(
    db: &mut SqliteConnection,
    item: &Responsibility,
    cycle: &str,
    cause: &str,
    run_id: Option<&str>,
    error: Option<&str>,
    receipt_seq: Option<i64>,
    ts: i64,
) -> Result<()> {
    if item.local_delivery == "off" {
        return Ok(());
    }
    let sub = subscription(db, item).await?;
    if let Some(seq) = receipt_seq {
        sqlx::query("UPDATE responsibility_runs SET local_cid=? WHERE seq=?")
            .bind(&sub.id)
            .bind(seq)
            .execute(&mut *db)
            .await?;
    }
    let missed = missed_by_cause(item, cause, ts);
    if let Some(rid) = run_id {
        sqlx::query(
            "UPDATE runs SET wakeup_cause=json_set(wakeup_cause,
            '$.local_cid',?,'$.local_rev',?,'$.local_revision',?,'$.missed',?)
            WHERE id=?",
        )
        .bind(&sub.id)
        .bind(sub.rev)
        .bind(item.revision)
        .bind(missed)
        .bind(rid)
        .execute(&mut *db)
        .await?;
    }
    if cause == "trial" || item.local_delivery == "stopped" {
        return Ok(());
    }
    let evidence = if let Some(seq) = receipt_seq {
        seq.to_string()
    } else {
        cycle.to_owned()
    };
    let kind = if receipt_seq.is_some() {
        "responsibility_run"
    } else if cause == "probe" {
        "probe"
    } else {
        "followup"
    };
    let request_id = format!("period:{}:{}:{}", sub.id, sub.rev, digest(cycle.as_bytes()));
    let inserted = sqlx::query(
        "INSERT INTO commitment_links
         (cid,bound_rev,change_seq,role,cycle_key,request_id,target_run_id,
          target_chat_id,evidence_kind,evidence_id,result,created_at)
         VALUES(?,?,?,'cycle',?,?,?,?,?,?,?,?) ON CONFLICT(request_id) DO NOTHING",
    )
    .bind(&sub.id)
    .bind(sub.rev)
    .bind(sub.change_seq + 1)
    .bind(cycle)
    .bind(&request_id)
    .bind(run_id)
    .bind(&item.chat_id)
    .bind(kind)
    .bind(evidence)
    .bind(
        json!({"due_at":sub.due_at,"muted":sub.muted,"state":sub.state,
            "missed":missed})
        .to_string(),
    )
    .bind(ts)
    .execute(&mut *db)
    .await?
    .rows_affected();
    if inserted == 0 {
        return Ok(());
    }
    sqlx::query(
        "UPDATE commitments SET state='active',change_seq=change_seq+1,
            cycle_key=?,updated_at=? WHERE id=?",
    )
    .bind(cycle)
    .bind(ts)
    .bind(&sub.id)
    .execute(&mut *db)
    .await?;
    if let Some(error) = error {
        settle(db, &request_id, "failed", error, ts).await?;
    } else if cause == "probe" {
        settle(
            db,
            &request_id,
            "silent",
            "已记录本期探测基线或状态未变化。",
            ts,
        )
        .await?;
    } else {
        signal(db, &sub.id).await?;
    }
    Ok(())
}

pub(in crate::store) async fn advanced(
    db: &mut SqliteConnection,
    item: &Responsibility,
    ts: i64,
    probe_only: bool,
    error: Option<&str>,
) -> Result<()> {
    if item.local_delivery == "stopped" {
        return Ok(());
    }
    // A no-change probe has no model execution. In each-cycle mode its actual
    // observation still gets recorded, including an explicit missing count.
    if probe_only {
        let cycle = format!("probe:{}", item.next_at.unwrap_or(ts));
        attach(db, item, &cycle, "probe", None, error, None, ts).await?;
    }
    let next = item.plan.trigger.next_after(ts).unwrap_or(0);
    let cid: Option<String> = sqlx::query_scalar(
        "UPDATE commitments SET due_at=?,updated_at=? WHERE kind='recurring'
         AND responsibility_id=? AND state<>'closed' AND due_at<>? RETURNING id",
    )
    .bind(next)
    .bind(ts)
    .bind(&item.id)
    .bind(next)
    .fetch_optional(&mut *db)
    .await?;
    if let Some(cid) = cid {
        signal(db, &cid).await?;
    }
    Ok(())
}

#[derive(sqlx::FromRow)]
struct Period {
    cid: String,
    bound_rev: i64,
    cycle_key: String,
    target_run_id: Option<String>,
    evidence_id: String,
    missed: i64,
    notify_policy: String,
    last_fingerprint: String,
    verdict: Option<String>,
}

fn state_key(text: &str) -> (&str, &str) {
    // An optional stable observation key lets a check report the same business
    // fact using different wording. It is not evidence or a command.
    if let Some((key, body)) = text
        .trim()
        .strip_prefix("[STATE:")
        .and_then(|v| v.split_once(']'))
        && !key.trim().is_empty()
        && key.len() <= 120
        && !body.trim().is_empty()
        && !key.contains(['\n', '\r'])
    {
        (key.trim(), body.trim())
    } else {
        (text.trim(), text.trim())
    }
}

async fn settle(
    db: &mut SqliteConnection,
    request_id: &str,
    verdict: &str,
    text: &str,
    ts: i64,
) -> Result<()> {
    let Some(period): Option<Period> = sqlx::query_as(
        "SELECT l.cid,l.bound_rev,l.cycle_key,l.target_run_id,l.evidence_id,
                COALESCE(json_extract(l.result,'$.missed'),0) AS missed,
                c.notify_policy,c.last_fingerprint,l.verdict
         FROM commitment_links l
         JOIN commitments c ON c.id=l.cid AND c.rev=l.bound_rev AND c.cycle_key=l.cycle_key
         WHERE l.request_id=? AND l.role='cycle' AND c.state NOT IN ('closed','paused')
           AND c.source_removed=0 AND (l.verdict IS NULL OR
             l.verdict IN ('uncertain','needs_user'))",
    )
    .bind(request_id)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(());
    };
    // Two distinct decisions in a single period must both reach the user.
    // The approval row already exists when change_state enters this hook.
    let approval: Option<(String, Option<String>)> = if verdict == "needs_user" {
        sqlx::query_as(
            "SELECT id,COALESCE(json_extract(detail,'$.question'),json_extract(detail,'$.text'))
             FROM approvals WHERE run_id=? AND state='pending' ORDER BY rowid DESC LIMIT 1",
        )
        .bind(&period.target_run_id)
        .fetch_optional(&mut *db)
        .await?
    } else {
        None
    };
    let approval_id = approval.as_ref().map(|(id, _)| id.as_str());
    let (key, body) = if let Some((id, question)) = &approval {
        (id.as_str(), question.as_deref().unwrap_or(text))
    } else if verdict == "reported" {
        state_key(text)
    } else {
        (text, text)
    };
    let mut summary = clipped(body, 800);
    let missing = period.missed;
    if missing > 0 {
        summary = format!("已合并触发，另有 {missing} 期未单独核对。{summary}");
    }
    let normalized = if key == body {
        key.split_whitespace().collect::<Vec<_>>().join(" ")
    } else {
        key.to_owned()
    };
    // A model's no-change marker carries no new observation. Keep the prior
    // event key. An actual healthy probe, by contrast, ends a probe failure.
    let fingerprint = if verdict == "silent" && period.target_run_id.is_some() {
        period.last_fingerprint.clone()
    } else if verdict == "silent" {
        "silent".to_owned()
    } else {
        digest(format!("{verdict}\0{normalized}").as_bytes())
    };
    if period.verdict.as_deref() == Some(verdict) && period.last_fingerprint == fingerprint {
        return Ok(());
    }
    let needs_attention = matches!(verdict, "uncertain" | "needs_user" | "failed");
    let state = if needs_attention {
        "needs_user"
    } else {
        "waiting"
    };
    sqlx::query(
        "UPDATE commitments SET change_seq=change_seq+1,state=?,summary=?,
        last_fingerprint=?,updated_at=? WHERE id=?",
    )
    .bind(state)
    .bind(&summary)
    .bind(&fingerprint)
    .bind(ts)
    .bind(&period.cid)
    .execute(&mut *db)
    .await?;
    sqlx::query(
        "UPDATE commitment_links SET verdict=?,summary=?,observed_at=?
          WHERE request_id=?",
    )
    .bind(verdict)
    .bind(&summary)
    .bind(ts)
    .bind(request_id)
    .execute(&mut *db)
    .await?;
    if period.notify_policy == "each"
        || (verdict != "silent" && period.last_fingerprint != fingerprint)
    {
        let payload = json!({"summary":summary,"outcome":verdict,"cycle_key":period.cycle_key,
                "run_id":period.target_run_id,"observed_at":ts,"missed":missing,
                "source":period.evidence_id,"approval_id":approval_id});
        let milestone = format!(
            "period:{}:{}:{verdict}:{}",
            period.bound_rev,
            period.cycle_key,
            approval_id.unwrap_or("")
        );
        publish(db, &period.cid, &milestone, payload, true, ts).await?;
    }
    signal(db, &period.cid).await
}

pub(in crate::store) async fn on_state(
    db: &mut SqliteConnection,
    run: &Run,
    state: &str,
    error: Option<&str>,
) -> Result<()> {
    if !matches!(
        state,
        "failed"
            | "cancelled"
            | "needs_recovery"
            | "waiting_approval"
            | "waiting_user"
            | "succeeded"
    ) || !run
        .wakeup_cause
        .as_deref()
        .is_some_and(|s| s.contains("\"local_cid\""))
    {
        return Ok(());
    }
    let Some(key): Option<String> = sqlx::query_scalar(
        "SELECT request_id FROM commitment_links WHERE target_run_id=? AND role='cycle'",
    )
    .bind(&run.id)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(());
    };
    let (verdict, text) = match state {
        "failed" => ("failed", error.unwrap_or("本期执行失败。").to_owned()),
        "cancelled" => ("cancelled", "本期已取消。".to_owned()),
        "needs_recovery" => ("uncertain", "操作结果未确认，请核对后继续。".to_owned()),
        "waiting_approval" | "waiting_user" => ("needs_user", "本期等待你的决定。".to_owned()),
        _ if run.silent => {
            let note: Option<String> = sqlx::query_scalar(
                "SELECT payload_summary FROM responsibility_runs WHERE run_id=?",
            )
            .bind(&run.id)
            .fetch_optional(&mut *db)
            .await?
            .flatten();
            ("silent", note.unwrap_or_else(|| "本期无重要变化。".into()))
        }
        _ => {
            let body: Option<String> = sqlx::query_scalar(
                "SELECT json_extract(item,'$.text') FROM messages
                WHERE run_id=? AND json_extract(item,'$.type')='assistant'
                  AND trim(json_extract(item,'$.text'))<>'' ORDER BY seq DESC LIMIT 1",
            )
            .bind(&run.id)
            .fetch_optional(&mut *db)
            .await?;
            match body {
                Some(text) => ("reported", text),
                None => ("needs_user", "本期没有可核对的报告。".into()),
            }
        }
    };
    settle(db, &key, verdict, &text, now()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{
        regressions::{claim, fresh},
        responsibilities::ProbeObservation,
    };

    fn plan(trigger: Value, route: &str) -> crate::store::responsibilities::NewResponsibility {
        serde_json::from_value(json!({
            "request_id":"new-test","local_delivery":route,
            "plan":{"title":"Package","objective":"Watch","deliverable":"Report","trigger":trigger}
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn repeated_probe_errors_and_stale_observations_do_not_repost() -> anyhow::Result<()> {
        let (_temp, store) = fresh().await?;
        let job = store
            .create_responsibility(plan(
                json!({
                    "kind":"http_probe","url":"https://example.invalid","minutes":1
                }),
                "changes",
            ))
            .await?;
        let start = job.next_at.unwrap();
        let failure = || Some(ProbeObservation::ProbeError(Fault::upstream("unavailable")));
        store.complete_due(job.clone(), failure(), start).await?;
        store.complete_due(job, failure(), start).await?;
        let next = store.due_responsibilities(start + 60_000).await?.remove(0);
        store.complete_due(next, failure(), start + 60_000).await?;
        let posted = store.commitment_deliveries(0, 100).await?["deliveries"].clone();
        assert_eq!(posted.as_array().unwrap().len(), 1);
        assert_eq!(posted[0]["payload"]["outcome"], "failed");
        let next = store.due_responsibilities(start + 120_000).await?.remove(0);
        let baseline = ProbeObservation::Fingerprint {
            fingerprint: "initial".into(),
            source_url: None,
            raw_body: vec![],
            label: "fixture".into(),
        };
        store
            .complete_due(next, Some(baseline), start + 120_000)
            .await?;
        let next = store.due_responsibilities(start + 180_000).await?.remove(0);
        store.complete_due(next, failure(), start + 180_000).await?;
        let rows = store.commitment_deliveries(0, 100).await?;
        assert_eq!(rows["deliveries"].as_array().unwrap().len(), 2);
        assert!(store.responsibilities().await?[0].runs.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn probe_approval_and_claim_are_per_slot_even_when_delivery_changes() -> anyhow::Result<()>
    {
        use crate::store::probe_approval::{ProbeAuthorization, ProbeDecision};
        let (_temp, store) = fresh().await?;
        store
            .change_global_permissions(serde_json::from_value(json!({"shell":"ask"}))?)
            .await?;
        let root = tempfile::tempdir()?;
        let project = store
            .create_project("fixture".into(), root.path().display().to_string())
            .await?;
        let mut request = plan(
            json!({"kind":"command_probe","command":"echo fixture","minutes":5}),
            "changes",
        );
        request.project_id = Some(project.id);
        let item = store.create_responsibility(request).await?;
        let ts = item.next_at.unwrap();
        for t in [ts, ts + 100] {
            assert!(matches!(
                store.authorize_probe(&item, t).await?,
                ProbeAuthorization::Wait
            ));
        }
        let rows = store.commitment_deliveries(0, 100).await?;
        assert_eq!(rows["deliveries"].as_array().unwrap().len(), 1);
        assert_eq!(rows["deliveries"][0]["payload"]["probe_due_at"], ts);
        store
            .decide_probe_slot(
                &item.id,
                ProbeDecision {
                    revision: item.revision,
                    due_at: ts,
                    allow: true,
                },
            )
            .await?;
        assert!(matches!(
            store.authorize_probe(&item, ts + 200).await?,
            ProbeAuthorization::Run
        ));
        // The probe is claimed but no command is launched by this fixture.
        let edited = store
            .update_responsibility(
                &item.id,
                serde_json::from_value(json!({"revision":item.revision,"local_delivery":"each"}))?,
            )
            .await?;
        assert!(matches!(
            store.authorize_probe(&edited, ts + 300).await?,
            ProbeAuthorization::Wait
        ));
        assert!(matches!(
            store.authorize_probe(&edited, ts + 70_000).await?,
            ProbeAuthorization::Skip(_)
        ));
        Ok(())
    }

    #[tokio::test]
    async fn interrupted_cycle_requires_recovery_once_and_pause_blocks_its_tools()
    -> anyhow::Result<()> {
        let (_temp, store) = fresh().await?;
        let job = store
            .create_responsibility(plan(json!({"kind":"manual"}), "each"))
            .await?;
        store.run_responsibility(&job.id, "one").await?;
        let running = claim(&store).await?;
        assert!(may_start(&mut *store.pool.acquire().await?, &running).await?);
        sqlx::query("INSERT INTO calls(id,run_id,call,state) VALUES('fixture',?,?,'running')")
            .bind(&running.id)
            .bind(json!({"id":"fixture","name":"read_file","arguments":"{}"}).to_string())
            .execute(&store.pool)
            .await?;
        store.recover().await?;
        store.recover().await?;
        assert_eq!(store.run(&running.id).await?.state, "needs_recovery");
        let rows = store.commitment_deliveries(0, 100).await?;
        assert_eq!(rows["deliveries"].as_array().unwrap().len(), 1);
        assert_eq!(rows["deliveries"][0]["payload"]["outcome"], "uncertain");
        store
            .update_responsibility(
                &job.id,
                serde_json::from_value(json!({
                    "revision":job.revision,"paused":true
                }))?,
            )
            .await?;
        assert!(!may_start(&mut *store.pool.acquire().await?, &running).await?);
        assert_eq!(store.run(&running.id).await?.state, "needs_recovery");
        Ok(())
    }

    #[test]
    fn counts_only_slots_not_observed_individually() {
        let hour = 3_600_000;
        assert_eq!(
            missed_slots(&WorkTrigger::Interval { minutes: 60 }, 0, 125 * 60_000),
            2
        );
        let calendar = WorkTrigger::Calendar {
            days: vec![4, 5],
            hour: 8,
            minute: 0,
            offset_minutes: 480,
        };
        assert_eq!(missed_slots(&calendar, 0, 8 * 24 * hour - 1), 2);
        assert_eq!(missed_slots(&calendar, 0, 8 * 24 * hour), 3);
    }

    #[test]
    fn stable_observation_keys_do_not_require_identical_prose() {
        assert_eq!(
            state_key("[STATE:build-17] regression found").0,
            state_key("[STATE:build-17] 检查未通过").0
        );
        assert_eq!(
            state_key("[STATE:bad\nkey] report").0,
            "[STATE:bad\nkey] report"
        );
    }
}
