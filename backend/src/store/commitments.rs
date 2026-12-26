//! A coordinator commitment, its evidence and its local delivery are separate.
//! Timers, receipts, version checks and visible changes share a write transaction.
mod delivery;
pub(crate) mod dispatch;
pub(crate) mod evidence;
pub(crate) mod focus;
pub(crate) mod guard;
pub(crate) mod recheck;
pub(crate) mod recurring;
#[cfg(test)]
mod shadow;
#[cfg(test)]
mod tests;
mod work;

use super::{Store, emit, secret_history::scrub_inline_secrets};
use crate::error::{Fault, Result};
use crate::types::{Run, digest, id, nonempty, now};
pub(super) use delivery::{post_due, recover_reminders};
pub(crate) use delivery::publish;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

/// During rollback, keep existing obligations, receipts and user controls
/// available. The read-only replay suite is a separate, test-only process.
pub(crate) fn accepting_new() -> bool {
    !std::env::var("SUBWAKE_FOLLOWUPS")
        .is_ok_and(|value| matches!(value.to_ascii_lowercase().as_str(), "off" | "0" | "false"))
}

pub(crate) fn require_admission() -> Result<()> {
    if accepting_new() {
        Ok(())
    } else {
        Err(Fault::conflict(
            "new follow-ups are disabled; existing schedules and controls remain available",
        ))
    }
}

#[derive(sqlx::FromRow, Serialize)]
struct Commitment {
    id: String,
    title: String,
    kind: String,
    state: String,
    rev: i64,
    change_seq: i64,
    origin_input_seq: i64,
    origin_message_seq: i64,
    due_at: i64,
    offset_minutes: Option<i64>,
    muted: bool,
    source_removed: bool,
    created_at: i64,
    updated_at: i64,
    scope_id: Option<String>,
    criteria: String,
    criteria_mode: String,
    notify_policy: String,
    valid_until: Option<i64>,
    parent_id: Option<String>,
    sealed: bool,
    required_count: i64,
    responsibility_id: Option<String>,
    cycle_key: String,
    summary: String,
    revision_source: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Create {
    request_id: String,
    origin_input_seq: Option<i64>,
    part_key: Option<Value>,
    title: String,
    run_at_ms: Option<i64>,
    delay_minutes: Option<i64>,
    offset_minutes: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Action {
    request_id: String,
    expected_rev: i64,
    expected_change_seq: i64,
    action: String,
    run_at_ms: Option<i64>,
    delay_minutes: Option<i64>,
    offset_minutes: Option<i64>,
}

fn due_at(ts: i64, run_at: Option<i64>, delay: Option<i64>, offset: Option<i64>) -> Result<i64> {
    if offset.is_some_and(|v| !(-840..=840).contains(&v)) {
        return Err(Fault::invalid("invalid reminder offset_minutes"));
    }
    match (run_at, delay) {
        (Some(t), None) if t > ts && t <= ts + 30 * 86_400_000 => Ok(t),
        (None, Some(m)) if (1..=10080).contains(&m) => Ok(ts + m * 60_000),
        _ => Err(Fault::invalid(
            "provide delay_minutes (1..=10080) or a future run_at_ms within 30 days",
        )),
    }
}

async fn get(db: &mut SqliteConnection, cid: &str) -> Result<Commitment> {
    sqlx::query_as("SELECT * FROM commitments WHERE id=? AND owner_chat_id='top'")
        .bind(cid)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| Fault::missing("commitment"))
}

// Only the latest applied user input in the active coordinator run can
// authorize an agent mutation. A newer pending input or delegation wakeup
// supersedes it. The desktop explicitly names a live source when creating.
pub(super) async fn source(
    db: &mut SqliteConnection,
    actor: Option<&Run>,
    specified: Option<i64>,
) -> Result<(i64, i64)> {
    let input_id = if let Some(run) = actor {
        super::effects::assert_active(db, run).await?;
        if run.chat_id != "top" {
            return Err(Fault::invalid(
                "only the top coordinator can manage reminders",
            ));
        }
        let latest: Option<i64> = sqlx::query_scalar(
            "SELECT seq FROM inputs WHERE run_id=? AND rewound=0
             AND (user_authored=1 OR request_key GLOB 'delegation-report:*')
             ORDER BY seq DESC LIMIT 1",
        )
        .bind(&run.id)
        .fetch_optional(&mut *db)
        .await?;
        latest
            .filter(|seq| specified.is_none_or(|v| v == *seq))
            .ok_or_else(|| Fault::conflict("a current user request is required"))?
    } else {
        specified.ok_or_else(|| Fault::invalid("origin_input_seq is required"))?
    };
    sqlx::query_as(
        "SELECT i.seq, m.seq FROM inputs i
         JOIN messages m ON m.seq=i.message_seq AND m.run_id=i.run_id
         JOIN runs r ON r.id=m.run_id AND r.chat_id=m.chat_id
         WHERE i.seq=? AND i.user_authored=1 AND i.rewound=0 AND i.deleted_item_hash IS NULL
           AND m.chat_id='top' AND json_extract(m.item,'$.type')='user' AND r.silent=0",
    )
    .bind(input_id)
    .fetch_optional(db)
    .await?
    .ok_or_else(|| Fault::conflict("the user request is pending, missing or superseded"))
}

// Check replay before resolving a relative time or applying a version guard.
// The same receipt must survive an intervening edit or a restart.
#[derive(sqlx::FromRow)]
struct Receipt {
    request_hash: String,
    result: String,
}

impl Receipt {
    fn replay(self, hash: &str) -> Result<Value> {
        if self.request_hash != hash || self.result == "null" {
            return Err(Fault::conflict("reminder request was changed or removed"));
        }
        Ok(serde_json::from_str(&self.result)?)
    }
}

async fn previous(db: &mut SqliteConnection, key: &str, hash: &str) -> Result<Option<Value>> {
    nonempty(key, 240, "request_id")?;
    sqlx::query_as::<_, Receipt>(
        "SELECT request_hash,result FROM commitment_links WHERE request_id=?",
    )
    .bind(key)
    .fetch_optional(db)
    .await?
    .map(|row| row.replay(hash))
    .transpose()
}

async fn record(
    db: &mut SqliteConnection,
    item: &Commitment,
    role: &str,
    source_seq: Option<i64>,
    key: &str,
    hash: &str,
    timer: Option<String>,
) -> Result<Value> {
    let result = serde_json::to_value(item)?;
    sqlx::query(
        "INSERT INTO commitment_links
         (cid,bound_rev,change_seq,role,followup_id,source_input_seq,
          request_id,request_hash,result,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(&item.id)
    .bind(item.rev)
    .bind(item.change_seq)
    .bind(role)
    .bind(timer)
    .bind(source_seq)
    .bind(key)
    .bind(hash)
    .bind(result.to_string())
    .bind(item.updated_at)
    .execute(&mut *db)
    .await?;
    changed(db, item).await?;
    Ok(result)
}

async fn changed(db: &mut SqliteConnection, item: &Commitment) -> Result<()> {
    emit(
        db,
        "commitment.changed",
        json!({
            "id":item.id,"rev":item.rev,"change_seq":item.change_seq
        }),
    )
    .await
}

pub(crate) async fn signal(db: &mut SqliteConnection, cid: &str) -> Result<()> {
    let item = get(db, cid).await?;
    changed(db, &item).await
}

async fn book(db: &mut SqliteConnection, target: i64, ts: i64) -> Result<String> {
    let timer = id();
    // Keep reminder text out of the model recheck queue. Count both kinds.
    let added = sqlx::query(
        "INSERT INTO responsibility_followups
         (id,chat_id,due_at,reason,status,created_at,updated_at,purpose)
         SELECT ?,'top',?,'local reminder','pending',?,?,'local_reminder'
         WHERE (SELECT COUNT(*) FROM responsibility_followups WHERE status='pending')
             + (SELECT COUNT(*) FROM commitment_links WHERE role='recheck' AND current=1) < 32",
    )
    .bind(&timer)
    .bind(target)
    .bind(ts)
    .bind(ts)
    .execute(db)
    .await?;
    if added.rows_affected() != 1 {
        return Err(Fault::conflict(
            "too many pending scheduled followups (max 32)",
        ));
    }
    Ok(timer)
}

async fn retire(db: &mut SqliteConnection, cid: &str, ts: i64) -> Result<()> {
    sqlx::query(
        "UPDATE responsibility_followups SET status='cancelled', updated_at=?
         WHERE purpose='local_reminder' AND status='pending'
         AND id IN (SELECT followup_id FROM commitment_links WHERE cid=?)",
    )
    .bind(ts)
    .bind(cid)
    .execute(&mut *db)
    .await?;
    sqlx::query(
        "UPDATE commitment_deliveries SET superseded_at=?
         WHERE cid=? AND superseded_at IS NULL",
    )
    .bind(ts)
    .bind(cid)
    .execute(db)
    .await?;
    Ok(())
}

// A tombstone keeps retry identities, without keeping the removed text or
// reviving old timers when the user undoes a range deletion.
async fn invalidate(db: &mut SqliteConnection, cid: &str, ts: i64) -> Result<()> {
    retire(db, cid, ts).await?;
    let item: Commitment = sqlx::query_as(
        "UPDATE commitments SET state='closed', source_removed=1, title='来源已删除',
          criteria='',summary='',last_fingerprint='',valid_until=NULL,due_at=0,
          rev=rev+1, change_seq=change_seq+1, updated_at=? WHERE id=? RETURNING *",
    )
    .bind(ts)
    .bind(cid)
    .fetch_one(&mut *db)
    .await?;
    sqlx::query(
        "UPDATE commitment_links SET result='null',current=0,summary='',version=NULL,
                dispatch_id=NULL,evidence_id=NULL WHERE cid=?",
    )
    .bind(cid)
    .execute(&mut *db)
    .await?;
    // A range deletion may remove the original request but leave a later
    // reminder outside the selected interval. Do not keep its derived text.
    sqlx::query(
        "UPDATE messages SET item=json_set(item,'$.text','提醒来源已删除')
         WHERE chat_id='top' AND run_id IS NULL AND seq IN (
           SELECT json_extract(payload,'$.coordinator_message_seq')
           FROM commitment_deliveries WHERE cid=? AND kind='reminder')",
    )
    .bind(cid)
    .execute(&mut *db)
    .await?;
    sqlx::query("UPDATE commitment_deliveries SET title='来源已删除',payload='{}' WHERE cid=?")
        .bind(cid)
        .execute(&mut *db)
        .await?;
    changed(db, &item).await
}

pub(super) async fn invalidate_missing_sources(db: &mut SqliteConnection) -> Result<()> {
    let missing: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM commitments c WHERE source_removed=0 AND kind<>'recurring' AND (
         NOT EXISTS (SELECT 1 FROM inputs i WHERE i.seq=c.origin_input_seq
           AND i.rewound=0 AND i.deleted_item_hash IS NULL AND i.message_seq=c.origin_message_seq)
         OR (c.revision_source IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM inputs i WHERE i.seq=c.revision_source AND i.rewound=0
           AND i.deleted_item_hash IS NULL AND i.message_seq IS NOT NULL))
         OR EXISTS (SELECT 1 FROM commitment_links l JOIN inputs i ON i.seq=l.source_input_seq
           WHERE l.cid=c.id AND l.bound_rev=c.rev AND l.followup_id IS NOT NULL
             AND (i.rewound<>0 OR i.message_seq IS NULL)))",
    )
    .fetch_all(&mut *db)
    .await?;
    for cid in missing {
        invalidate(db, &cid, now()).await?;
    }
    recheck::invalidate_missing(db).await?;
    evidence::invalidate_missing(db).await
}

impl Store {
    pub(crate) async fn create_commitment(
        &self,
        mut args: Value,
        actor: Option<&Run>,
    ) -> Result<Value> {
        if args["kind"] == "work" {
            return self.create_work_commitment(args, actor).await;
        }
        if args["kind"] == "reminder" {
            args.as_object_mut().unwrap().remove("kind");
        }
        let req: Create =
            serde_json::from_value(args).map_err(|e| Fault::invalid(e.to_string()))?;
        nonempty(&req.title, 240, "title")?;
        let title = req.title.trim();
        if scrub_inline_secrets(title).is_some() {
            return Err(Fault::invalid("remove credentials from the reminder title"));
        }
        let part = match req.part_key {
            None => "1".to_owned(),
            Some(Value::String(s)) => s.trim().to_owned(),
            Some(Value::Number(n)) if n.as_u64().is_some_and(|n| n > 0) => n.to_string(),
            _ => return Err(Fault::invalid("invalid reminder part_key")),
        };
        nonempty(&part, 96, "part_key")?;
        let mut tx = self.write().await?;
        let (input, message) = source(&mut tx, actor, req.origin_input_seq).await?;
        super::project_goals::check_card_source(&mut tx, input, &part).await?;
        let hash = digest(&serde_json::to_vec(&(
            "create",
            input,
            &part,
            title,
            req.run_at_ms,
            req.delay_minutes,
            req.offset_minutes,
        ))?);
        if let Some(old) = previous(&mut tx, &req.request_id, &hash).await? {
            return Ok(old);
        }
        if let Some(run) = actor {
            super::requests::validate_commitment_reply(&mut tx, &run.id, "", 0, 0).await?;
        }
        // Different tool IDs may be assigned when a turn is regenerated.
        // Preserve the original appointment AND remember this retry ID.
        if let Some(old) = sqlx::query_as::<_, Receipt>(
            "SELECT l.request_hash,l.result FROM commitments c
             JOIN commitment_links l ON l.cid=c.id
             WHERE c.origin_input_seq=? AND c.part_key=? AND l.role='create'",
        )
        .bind(input)
        .bind(&part)
        .fetch_optional(&mut *tx)
        .await?
        {
            let result = old.replay(&hash)?;
            sqlx::query(
                "INSERT INTO commitment_links
                  (cid,bound_rev,change_seq,role,source_input_seq,
                   request_id,request_hash,result,created_at)
                 SELECT cid,bound_rev,change_seq,'replay',source_input_seq,?,request_hash,result,?
                 FROM commitment_links WHERE cid=? AND role='create'",
            )
            .bind(&req.request_id)
            .bind(now())
            .bind(result["id"].as_str())
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
            return Ok(result);
        }
        let ts = now();
        require_admission()?;
        let at = due_at(ts, req.run_at_ms, req.delay_minutes, req.offset_minutes)?;
        let timer = book(&mut tx, at, ts).await?;
        let item: Commitment = sqlx::query_as(
            "INSERT INTO commitments
               (id,origin_input_seq,origin_message_seq,part_key,title,state,due_at,
                offset_minutes,created_at,updated_at)
             VALUES(?,?,?,?,?,'waiting',?,?,?,?) RETURNING *",
        )
        .bind(id())
        .bind(input)
        .bind(message)
        .bind(part)
        .bind(title)
        .bind(at)
        .bind(req.offset_minutes)
        .bind(ts)
        .bind(ts)
        .fetch_one(&mut *tx)
        .await?;
        let result = record(
            &mut tx,
            &item,
            "create",
            Some(input),
            &req.request_id,
            &hash,
            Some(timer),
        )
        .await?;
        self.commit(tx).await?;
        Ok(result)
    }

    pub(crate) async fn act_on_commitment(
        &self,
        cid: &str,
        args: Value,
        actor: Option<&Run>,
    ) -> Result<Value> {
        // The kind never changes. Ownership, current version and all
        // authorization decisions are checked again under the writer lock.
        let kind: Option<String> = sqlx::query_scalar("SELECT kind FROM commitments WHERE id=?")
            .bind(cid)
            .fetch_optional(&self.pool)
            .await?;
        if kind.as_deref().is_some_and(|k| k != "reminder") {
            return self.act_on_followup(cid, args, actor).await;
        }
        let req: Action =
            serde_json::from_value(args).map_err(|e| Fault::invalid(e.to_string()))?;
        let mut tx = self.write().await?;
        let input = if actor.is_some() {
            Some(source(&mut tx, actor, None).await?.0)
        } else {
            None
        };
        let hash = digest(&serde_json::to_vec(&(
            cid,
            input,
            &req.action,
            req.expected_rev,
            req.expected_change_seq,
            req.run_at_ms,
            req.delay_minutes,
            req.offset_minutes,
        ))?);
        if let Some(old) = previous(&mut tx, &req.request_id, &hash).await? {
            return Ok(old);
        }
        if let Some(run) = actor {
            super::requests::validate_commitment_reply(
                &mut tx,
                &run.id,
                cid,
                req.expected_rev,
                req.expected_change_seq,
            )
            .await?;
        }
        let mut item = get(&mut tx, cid).await?;
        if item.rev != req.expected_rev || item.change_seq != req.expected_change_seq {
            return Err(Fault::conflict(format!(
                "reminder changed to revision {}, change {}; reload before editing",
                item.rev, item.change_seq
            )));
        }
        if item.state == "closed" || item.source_removed {
            return Err(Fault::conflict("the reminder is closed"));
        }
        let ts = now();
        let replace = matches!(req.action.as_str(), "reschedule" | "snooze");
        if !replace
            && (req.run_at_ms.is_some()
                || req.delay_minutes.is_some()
                || req.offset_minutes.is_some())
        {
            return Err(Fault::invalid(
                "a schedule is only valid for reschedule or snooze",
            ));
        }
        let mut timer = None;
        match req.action.as_str() {
            "reschedule" | "snooze" => {
                require_admission()?;
                item.due_at = due_at(ts, req.run_at_ms, req.delay_minutes, req.offset_minutes)?;
                item.offset_minutes = req.offset_minutes.or(item.offset_minutes);
                item.state = "waiting".into();
                item.rev += 1;
                retire(&mut tx, cid, ts).await?;
                timer = Some(book(&mut tx, item.due_at, ts).await?);
            }
            "stop" => {
                item.state = "closed".into();
                item.rev += 1;
                retire(&mut tx, cid, ts).await?;
            }
            "mute" | "unmute" => item.muted = req.action == "mute",
            _ => return Err(Fault::invalid("unknown reminder action")),
        }
        // The current version was read under the same BEGIN IMMEDIATE lock.
        item.change_seq += 1;
        item.updated_at = ts;
        sqlx::query(
            "UPDATE commitments SET state=?, rev=?, change_seq=?, muted=?,
               due_at=?, offset_minutes=?, updated_at=? WHERE id=?",
        )
        .bind(&item.state)
        .bind(item.rev)
        .bind(item.change_seq)
        .bind(item.muted)
        .bind(item.due_at)
        .bind(item.offset_minutes)
        .bind(ts)
        .bind(cid)
        .execute(&mut *tx)
        .await?;
        let result = record(
            &mut tx,
            &item,
            &req.action,
            input,
            &req.request_id,
            &hash,
            timer,
        )
        .await?;
        self.commit(tx).await?;
        Ok(result)
    }

    pub(crate) async fn commitment(&self, cid: &str) -> Result<Value> {
        let mut tx = self.pool.begin().await?;
        let result = detail(&mut tx, cid).await?;
        tx.commit().await?;
        Ok(result)
    }

    pub(crate) async fn commitments(&self, filter: &str, limit: i64, offset: i64) -> Result<Value> {
        self.search_commitments(filter, limit, offset, None, None, None)
            .await
    }

    pub(crate) async fn search_commitments(
        &self,
        filter: &str,
        limit: i64,
        offset: i64,
        kind: Option<&str>,
        scope_id: Option<&str>,
        query: Option<&str>,
    ) -> Result<Value> {
        if !matches!(filter, "all" | "active" | "history") {
            return Err(Fault::invalid("invalid commitment filter"));
        }
        if kind.is_some_and(|s| !matches!(s, "work" | "recurring" | "reminder"))
            || scope_id.is_some_and(|s| s.len() > 160)
            || query.is_some_and(|s| s.len() > 512)
        {
            return Err(Fault::invalid("invalid commitment search"));
        }
        let mut tx = self.pool.begin().await?;
        let rows: Vec<Commitment> = sqlx::query_as(
            "SELECT * FROM commitments WHERE owner_chat_id='top'
              AND source_removed=0
              AND (?1='all' OR (?1='active' AND state IN ('waiting','active','needs_user','paused'))
                OR (?1='history' AND state IN ('posted','done','expired','closed')))
              AND (?4 IS NULL OR kind=?4) AND (?5 IS NULL OR scope_id=?5)
              AND (?6 IS NULL OR instr(lower(title||char(10)||criteria||char(10)||summary),lower(?6))>0)
             ORDER BY updated_at DESC,id LIMIT ?2 OFFSET ?3",
        )
        .bind(filter)
        .bind(limit.clamp(1, 100))
        .bind(offset.max(0))
        .bind(kind)
        .bind(scope_id)
        .bind(query.map(str::trim))
        .fetch_all(&mut *tx)
        .await?;
        let entries = work::with_dispatches(&mut tx, rows).await?;
        tx.commit().await?;
        Ok(json!({"commitments":entries}))
    }
}

pub(crate) async fn detail(db: &mut SqliteConnection, cid: &str) -> Result<Value> {
    let item = get(db, cid).await?;
    let mut entries = work::with_dispatches(db, vec![item]).await?;
    Ok(entries.pop().expect("single commitment"))
}
