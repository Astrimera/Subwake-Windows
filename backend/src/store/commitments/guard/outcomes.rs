//! A late receipt describes a previous attempt. It never completes, reopens
//! or silently schedules work in a newer revision.
use super::{Fault, Result, Run, SqliteConnection, ToolAccess, Value, block_reason, json, now};
use crate::store::{
    commitments::{publish, signal},
    permissions::PermissionKind,
};
use crate::types::Call;

#[derive(sqlx::FromRow)]
struct Attempt {
    cid: String,
    bound_rev: i64,
    request_id: String,
    dispatch_id: String,
    current: bool,
    name: String,
    work_started_at: i64,
    work_attempt: i64,
    was_unknown: bool,
}

async fn attempt(db: &mut SqliteConnection, id: &str) -> Result<Option<Attempt>> {
    Ok(sqlx::query_as(
        "SELECT l.cid, l.bound_rev, l.request_id, l.dispatch_id,
           (l.current AND c.rev=l.bound_rev AND c.state IN ('active','waiting','needs_user')
              AND (c.valid_until IS NULL OR c.valid_until>?)) AS current,
           json_extract(a.call,'$.name') AS name, a.work_started_at, a.work_attempt,
           (a.state='uncertain' OR COALESCE(json_extract(a.output,'$.outcome_unknown'),0)
             OR EXISTS(SELECT 1 FROM commitment_deliveries d WHERE d.cid=l.cid
                AND d.milestone_key='effect:'||a.id||':'||a.work_attempt||':uncertain')) AS was_unknown
         FROM calls a JOIN commitment_links l ON l.request_id=a.work_link
         JOIN commitments c ON c.id=l.cid
         WHERE a.id=? AND c.source_removed=0 AND l.role='dispatch' AND l.target_run_id=a.run_id
           AND l.dispatch_id IS NOT NULL AND a.work_started_at IS NOT NULL",
    ).bind(now()).bind(id).fetch_optional(db).await?)
}

async fn fact(
    db: &mut SqliteConnection,
    id: &str,
    claim: &Attempt,
    outcome: &str,
    summary: &str,
) -> Result<()> {
    let milestone = format!("effect:{id}:{}:{outcome}", claim.work_attempt);
    let at = now();
    let pending = claim.current && outcome == "uncertain";
    let changed=sqlx::query(
        "UPDATE commitments SET change_seq=change_seq+1,updated_at=?,
            state=CASE WHEN ? THEN 'needs_user' ELSE state END,
            summary=CASE WHEN ? THEN ? ELSE summary END
          WHERE id=? AND source_removed=0 AND NOT EXISTS(
             SELECT 1 FROM commitment_deliveries d WHERE d.cid=commitments.id AND d.milestone_key=?)",
    ).bind(at).bind(pending).bind(pending).bind(summary).bind(&claim.cid).bind(&milestone)
        .execute(&mut *db).await?;
    if changed.rows_affected() != 1 {
        return Ok(());
    }
    if claim.current && outcome == "late_success" {
        // A receipt resolves the transport uncertainty, not the user's
        // acceptance criterion. Wait for separately verified evidence.
        let resolved = sqlx::query(
            "UPDATE commitment_links SET verdict='reported',summary=?,observed_at=?
             WHERE request_id=? AND current=1 AND verdict='uncertain' AND evidence_id=?",
        )
        .bind(summary)
        .bind(at)
        .bind(&claim.request_id)
        .bind(id)
        .execute(&mut *db)
        .await?;
        if resolved.rows_affected() == 1 {
            sqlx::query(
                "UPDATE commitments SET state='waiting',summary='已收到执行回执，仍待核验。'
                 WHERE id=? AND rev=? AND state='needs_user' AND NOT EXISTS(
                   SELECT 1 FROM commitment_links l WHERE l.cid=commitments.id AND l.current=1
                     AND l.verdict IN ('uncertain','failed'))",
            )
            .bind(&claim.cid)
            .bind(claim.bound_rev)
            .execute(&mut *db)
            .await?;
        }
    } else if pending {
        sqlx::query(
            "UPDATE commitment_links SET verdict='uncertain', evidence_kind='call', evidence_id=?,
               observed_at=?, summary=?, change_seq=(SELECT change_seq FROM commitments WHERE id=cid)
             WHERE request_id=? AND current=1 AND COALESCE(verdict,'') NOT IN ('verified','uncertain')",
        ).bind(id).bind(at).bind(summary).bind(&claim.request_id)
            .execute(&mut *db).await?;
    }
    signal(db, &claim.cid).await?;
    publish(
        db,
        &claim.cid,
        &milestone,
        json!({
            "summary":summary, "outcome":outcome,"cycle_key":"once",
            "source_rev":claim.bound_rev,"dispatch_id":claim.dispatch_id,
            "call_id":id,"tool":claim.name,"started_at":claim.work_started_at,"observed_at":at,
        }),
        true,
        at,
    )
    .await?;
    Ok(())
}

pub(in crate::store) async fn interrupted(db: &mut SqliteConnection, run: &Run) -> Result<()> {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM calls WHERE run_id=? AND state='uncertain' AND work_link IS NOT NULL",
    )
    .bind(&run.id)
    .fetch_all(&mut *db)
    .await?;
    for id in ids {
        if let Some(claim) = attempt(db, &id).await? {
            unknown(db, &id, &claim).await?;
        }
    }
    Ok(())
}

async fn unknown(db: &mut SqliteConnection, id: &str, claim: &Attempt) -> Result<()> {
    let summary = format!(
        "{} 的 {} 已启动，结果未确认。请先核对实际状态，未自动重试。",
        claim.dispatch_id, claim.name
    );
    fact(db, id, claim, "uncertain", &summary).await
}

pub(in crate::store) async fn completed(
    db: &mut SqliteConnection,
    id: &str,
    output: &Value,
    first: bool,
) -> Result<()> {
    if output["outcome_unknown"] != true && output["ok"] != true {
        return Ok(());
    }
    let Some(claim) = attempt(db, id).await? else {
        return Ok(());
    };
    if output["outcome_unknown"] == true {
        if first {
            unknown(db, id, &claim).await?;
        }
        return Ok(());
    }
    // A duplicated result for a call completed before the edit is not a
    // newly discovered effect. Only an unknown attempt can be corrected.
    if !claim.was_unknown && (claim.current || !first) {
        return Ok(());
    }
    let summary = format!(
        "收到第 {} 版的迟到回执，{} 的 {} 返回成功。未重复执行。",
        claim.bound_rev, claim.dispatch_id, claim.name
    );
    fact(db, id, &claim, "late_success", &summary).await
}

/// A definitive result can race a startup/failure recovery transaction. Do
/// not leave an empty recovery screen, nor requeue an obsolete sole worker.
pub(in crate::store) async fn settle_recovery(
    db: &mut SqliteConnection,
    run: &Run,
    id: &str,
) -> Result<()> {
    let resolved: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM runs r JOIN calls a ON r.id=a.run_id
           WHERE a.id=? AND r.id=? AND r.state='needs_recovery'
           AND a.work_link IS NOT NULL AND a.state='done'
           AND NOT EXISTS(SELECT 1 FROM calls c WHERE c.run_id=r.id AND c.state='uncertain'))",
    )
    .bind(id)
    .bind(&run.id)
    .fetch_one(&mut *db)
    .await?;
    if resolved {
        let current = super::require_run(db, &run.id).await?;
        if let Some(claim) = attempt(db, id).await?
            && !claim.current
            && super::exclusive(db, &run.id, &claim.cid, claim.bound_rev).await?
        {
            super::request_cancel_in(db, &current).await?;
        } else {
            crate::store::runs::change_state(db, &current, "queued", None).await?;
        }
    }
    Ok(())
}

/// A deliberate recovery decision must still match the original assignment.
/// Starting it again goes through current policy and a fresh approval.
pub(in crate::store) async fn retry(
    db: &mut SqliteConnection,
    run: &Run,
    id: &str,
    call: &Call,
) -> Result<()> {
    let args: Value = serde_json::from_str(&call.arguments).unwrap_or(Value::Null);
    let Some(claim) = attempt(db, id).await? else {
        if block_reason(db, run, &call.name, &args).await?.is_some() {
            return Err(Fault::conflict("assignment no longer permits retry"));
        }
        return Ok(());
    };
    if !claim.current {
        return Err(Fault::conflict("cannot retry an obsolete assignment"));
    }
    let changed=sqlx::query(
        "UPDATE commitment_links SET verdict=NULL,evidence_kind=NULL,evidence_id=NULL,observed_at=NULL,summary=''
         WHERE request_id=? AND current=1 AND verdict='uncertain' AND evidence_id=?",
    ).bind(&claim.request_id).bind(id).execute(&mut *db).await?;
    // The operator permits this attempt only. Clear its uncertainty before
    // checking the rest of the assignment in the same writer transaction.
    // Any other unresolved operation or pending edit rolls this back.
    if block_reason(db, run, &call.name, &args).await?.is_some() {
        return Err(Fault::conflict("assignment no longer permits retry"));
    }
    if changed.rows_affected() == 1 {
        sqlx::query(
            "UPDATE commitments SET change_seq=change_seq+1,updated_at=?,state='active',
                  summary='已请求重试，执行前仍需核对权限。'
              WHERE id=? AND rev=? AND state='needs_user' AND NOT EXISTS(
                SELECT 1 FROM commitment_links l WHERE l.cid=commitments.id AND l.current=1
                  AND l.verdict='uncertain')",
        )
        .bind(now())
        .bind(&claim.cid)
        .bind(claim.bound_rev)
        .execute(&mut *db)
        .await?;
        signal(db, &claim.cid).await?;
    }
    sqlx::query("UPDATE calls SET work_link=NULL,work_started_at=NULL WHERE id=?")
        .bind(id)
        .execute(db)
        .await?;
    Ok(())
}

/// Invalidate only assignments with actual operations under the revoked
/// capability. An unrelated policy edit must not cancel an independent job.
pub(in crate::store) async fn tighten(
    db: &mut SqliteConnection,
    write: bool,
    shell: bool,
    mcp: bool,
) -> Result<()> {
    if !(write || shell || mcp) {
        return Ok(());
    }
    let candidates: Vec<(String, i64, String)> = sqlx::query_as(
        "SELECT DISTINCT c.id,c.rev,a.call FROM commitments c
           JOIN commitment_links l ON l.cid=c.id AND l.bound_rev=c.rev AND l.current=1
           JOIN calls a ON a.run_id=l.target_run_id
           JOIN inputs i ON i.seq=l.target_input_seq AND i.run_id=a.run_id
         WHERE l.role='dispatch' AND c.kind='work' AND c.state IN ('waiting','active','needs_user')
           AND c.source_removed=0 AND i.message_seq IS NOT NULL AND i.rewound=0
           AND a.state IN ('pending','approval','running','uncertain')
           AND (a.work_link=l.request_id OR (a.work_link IS NULL AND NOT EXISTS(
               SELECT 1 FROM inputs j WHERE j.run_id=a.run_id AND j.rewound=0
                   AND j.seq<>i.seq AND json_extract(j.item,'$.type')='user')))",
    )
    .fetch_all(&mut *db)
    .await?;
    for (cid, rev, raw) in candidates {
        let call: Call = serde_json::from_str(&raw)?;
        let args = serde_json::from_str(&call.arguments).unwrap_or(Value::Null);
        let access = ToolAccess::classify(&call.name, &args, Value::Null);
        let revoked = match access.permission() {
            Some(PermissionKind::Write) => write,
            Some(PermissionKind::Shell) => shell,
            Some(PermissionKind::Mcp) => mcp,
            Some(PermissionKind::ScheduledShell) => write || shell,
            None => matches!(access, ToolAccess::ConfirmWrite) && write,
        };
        if !revoked {
            continue;
        }
        let ts = now();
        let summary = "权限已收紧，旧版派发已失效。请核对要求与权限后再继续。";
        let changed = sqlx::query(
            "UPDATE commitments SET rev=rev+1,change_seq=change_seq+1,state='needs_user',
               summary=?,updated_at=?,sealed=0 WHERE id=? AND rev=?",
        )
        .bind(summary)
        .bind(ts)
        .bind(&cid)
        .bind(rev)
        .execute(&mut *db)
        .await?;
        if changed.rows_affected() != 1 {
            continue;
        }
        sqlx::query("UPDATE commitment_links SET current=0 WHERE cid=? AND bound_rev=? AND role IN ('dispatch','recheck')")
            .bind(&cid).bind(rev).execute(&mut *db).await?;
        signal(db, &cid).await?;
        publish(
            db,
            &cid,
            &format!("permissions:{rev}"),
            json!({
                "summary":summary,"outcome":"permission_changed","source_rev":rev,
            }),
            true,
            ts,
        )
        .await?;
    }
    Ok(())
}
