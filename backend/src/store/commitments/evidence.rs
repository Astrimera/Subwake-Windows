//! Derive a work outcome only from the sealed, current set of dispatches.
//! All entry points operate under the existing SQLite writer transaction.
mod artifact;
mod sources;
#[cfg(test)]
mod tests;

use super::{publish, signal};
use crate::error::{Fault, Result};
use crate::types::digest;
use serde_json::{Value, json};
use sqlx::SqliteConnection;

pub(crate) use sources::{accept_recheck, accept_review, invalidate_missing, observe_call, report};

#[derive(sqlx::FromRow)]
struct Work {
    id: String,
    rev: i64,
    change_seq: i64,
    state: String,
    valid_until: Option<i64>,
    required_count: i64,
    sealed: bool,
    criteria_mode: String,
    notify_policy: String,
    last_fingerprint: String,
    summary: String,
}

impl Work {
    fn open(&self) -> bool {
        matches!(self.state.as_str(), "active" | "waiting" | "needs_user")
    }

    fn overdue(&self, ts: i64) -> bool {
        self.valid_until.is_some_and(|t| t <= ts)
    }
}

async fn work(db: &mut SqliteConnection, cid: &str) -> Result<Option<Work>> {
    Ok(sqlx::query_as(
        "SELECT c.* FROM commitments c
         JOIN inputs i ON i.seq=c.origin_input_seq AND i.message_seq=c.origin_message_seq
         JOIN messages m ON m.seq=i.message_seq AND m.run_id=i.run_id
         WHERE c.id=? AND c.kind='work' AND c.owner_chat_id='top' AND c.source_removed=0
           AND m.chat_id='top' AND i.user_authored=1 AND i.rewound=0 AND i.deleted_item_hash IS NULL
           AND (c.revision_source IS NULL OR EXISTS(
             SELECT 1 FROM inputs j JOIN messages n ON n.seq=j.message_seq AND n.run_id=j.run_id
             WHERE j.seq=c.revision_source AND j.user_authored=1 AND j.rewound=0
               AND j.deleted_item_hash IS NULL AND n.chat_id='top'))",
    )
    .bind(cid)
    .fetch_optional(db)
    .await?)
}

#[derive(sqlx::FromRow)]
struct Slot {
    request_id: String,
    cid: String,
    bound_rev: i64,
    dispatch_id: String,
    target_run_id: Option<String>,
    task_id: Option<String>,
    created_at: i64,
    verdict: Option<String>,
    evidence_id: Option<String>,
    evidence_kind: Option<String>,
    version: Option<String>,
}

impl Slot {
    fn fixed(&self) -> bool {
        matches!(self.verdict.as_deref(), Some("verified" | "uncertain"))
    }

    fn attested(&self, mode: &str) -> bool {
        self.verdict.as_deref() == Some("verified")
            && self.evidence_id.is_some()
            && matches!(
                self.evidence_kind.as_deref(),
                Some("tool" | "review" | "file")
            )
            && (mode != "same_version" || self.version.is_some())
    }
}

async fn required(db: &mut SqliteConnection, w: &Work) -> Result<Vec<Slot>> {
    Ok(sqlx::query_as(
        "SELECT * FROM commitment_links WHERE cid=? AND bound_rev=? AND current=1
           AND cycle_key='once' AND required=1 AND role='dispatch' AND dispatch_id IS NOT NULL
         ORDER BY rowid",
    )
    .bind(&w.id)
    .bind(w.rev)
    .fetch_all(db)
    .await?)
}

fn complete(w: &Work, slots: &[Slot]) -> bool {
    w.sealed
        && !slots.is_empty()
        && w.required_count == slots.len() as i64
        && (w.criteria_mode != "same_version" || slots.len() >= 2)
        && slots.iter().all(|slot| slot.attested(&w.criteria_mode))
}

fn missing(w: &Work, slots: &[Slot]) -> String {
    let absent = slots
        .iter()
        .filter(|s| !s.attested(&w.criteria_mode))
        .map(|s| s.dispatch_id.as_str())
        .take(5)
        .collect::<Vec<_>>();
    if absent.is_empty() {
        "必要来源集合尚未完整确认".into()
    } else {
        format!("还缺 {} 的有效依据", absent.join("、"))
    }
}

struct Resolution {
    state: &'static str,
    outcome: &'static str,
    summary: String,
}

fn resolve(w: &Work, slots: &[Slot], accepted: bool) -> Resolution {
    if complete(w, slots) {
        if w.criteria_mode == "same_version" {
            let first = &slots[0];
            if let Some(other) = slots.iter().skip(1).find(|s| s.version != first.version) {
                return Resolution {
                    state: "needs_user",
                    outcome: "mismatch",
                    summary: format!(
                        "版本不一致。{} 为 {}，{} 为 {}。请核对交付版本。",
                        first.dispatch_id,
                        first.version.as_deref().unwrap_or_default(),
                        other.dispatch_id,
                        other.version.as_deref().unwrap_or_default()
                    ),
                };
            }
            return Resolution {
                state: "done",
                outcome: "verified",
                summary: format!(
                    "已核对 {} 份来源，版本一致，均为 {}。",
                    slots.len(),
                    first.version.as_deref().unwrap_or_default()
                ),
            };
        }
        if w.criteria_mode == "user_accept" && !accepted {
            return Resolution {
                state: "needs_user",
                outcome: "review",
                summary: "所需依据已齐，请核对验收条件和产物后决定是否接受。".into(),
            };
        }
        return Resolution {
            state: "done",
            outcome: if accepted { "accepted" } else { "verified" },
            summary: if accepted {
                "已按你的确认完成验收。".into()
            } else {
                format!("已核对全部 {} 项指定依据。", slots.len())
            },
        };
    }
    if let Some(slot) = slots
        .iter()
        .find(|s| matches!(s.verdict.as_deref(), Some("failed" | "uncertain")))
    {
        let detail = if slot.verdict.as_deref() == Some("uncertain") {
            "操作结果不明，请先核对实际状态，未自动重试。"
        } else {
            "没有交付可核验的结果，请检查任务状态。"
        };
        return Resolution {
            state: "needs_user",
            outcome: if slot.verdict.as_deref() == Some("uncertain") {
                // The execution guard has already issued a receipt for this attempt.
                "uncertain"
            } else {
                "blocked"
            },
            summary: format!("{} {}", slot.dispatch_id, detail),
        };
    }
    Resolution {
        state: "waiting",
        outcome: "pending",
        summary: missing(w, slots),
    }
}

// A status transition and its visible receipt commit together. The edition,
// outcome and stable underlying facts determine the milestone, never time.
async fn transition(
    db: &mut SqliteConnection,
    w: &Work,
    resolution: Resolution,
    ts: i64,
) -> Result<()> {
    let Resolution {
        state,
        outcome,
        summary,
    } = resolution;
    // A replacement assignment can independently hit the same blocker.
    // Replayed progress from the original assignment should stay quiet.
    let attempt: Option<String> = if outcome == "blocked" {
        sqlx::query_scalar(
            "SELECT request_id FROM commitment_links WHERE cid=? AND bound_rev=? AND current=1
               AND role='dispatch' AND verdict='failed' ORDER BY rowid LIMIT 1",
        )
        .bind(&w.id)
        .bind(w.rev)
        .fetch_optional(&mut *db)
        .await?
    } else {
        None
    };
    let fingerprint = digest(&serde_json::to_vec(&(w.rev, outcome, &summary, attempt))?);
    let next = sqlx::query(
        "UPDATE commitments SET state=?,summary=?,change_seq=change_seq+1,
            last_fingerprint=?,updated_at=?
          WHERE id=? AND rev=? AND change_seq=? AND state IN ('active','waiting','needs_user')",
    )
    .bind(state)
    .bind(&summary)
    .bind(&fingerprint)
    .bind(ts)
    .bind(&w.id)
    .bind(w.rev)
    .bind(w.change_seq)
    .execute(&mut *db)
    .await?;
    if next.rows_affected() != 1 {
        return Err(Fault::conflict("work changed during evidence verification"));
    }
    // A reply may beat a booked read. Release its capacity in the same
    // transaction, including any read which was already performing I/O.
    sqlx::query(
        "UPDATE commitment_links SET current=0
         WHERE cid=? AND bound_rev=? AND role='recheck' AND current=1
           AND (? OR json_extract(result,'$.slot') IN (
                SELECT request_id FROM commitment_links d WHERE d.cid=? AND d.bound_rev=?
                  AND d.role='dispatch' AND d.current=1 AND d.verdict IN ('verified','uncertain')))",
    ).bind(&w.id).bind(w.rev).bind(matches!(state,"done"|"expired"))
        .bind(&w.id).bind(w.rev).execute(&mut *db).await?;
    if w.state == "needs_user" && matches!(state, "done" | "waiting") {
        sqlx::query(
            "UPDATE commitment_deliveries SET superseded_at=? WHERE cid=? AND bound_rev=?
              AND json_extract(payload,'$.outcome') IN ('review','blocked') AND superseded_at IS NULL"
        ).bind(ts).bind(&w.id).bind(w.rev).execute(&mut *db).await?;
    }
    signal(db, &w.id).await?;
    let visible = match outcome {
        "pending" | "accepted" | "uncertain" => false,
        "expired" if w.state == "needs_user" => false,
        "verified" => w.notify_policy != "exceptions",
        _ => true,
    };
    if visible && w.last_fingerprint != fingerprint {
        let popup = state != "done" || matches!(w.notify_policy.as_str(), "each" | "completion");
        publish(
            db,
            &w.id,
            &format!("work:{}:{outcome}:{fingerprint}", w.rev),
            json!({"summary":summary,"outcome":outcome,"cycle_key":"once"}),
            popup,
            ts,
        )
        .await?;
    }
    Ok(())
}

pub(crate) async fn dispatched(db: &mut SqliteConnection, cid: &str, ts: i64) -> Result<()> {
    let w = work(db, cid)
        .await?
        .filter(|w| w.open() && !w.overdue(ts))
        .ok_or_else(|| Fault::conflict("work is no longer available for dispatch"))?;
    let slots = required(db, &w).await?;
    transition(db, &w, resolve(&w, &slots, false), ts).await
}

pub(crate) async fn expire(db: &mut SqliteConnection, cid: &str, ts: i64) -> Result<()> {
    let Some(w) = work(db, cid).await? else {
        return Ok(());
    };
    if !w.open() || !w.overdue(ts) {
        return Ok(());
    }
    let slots = required(db, &w).await?;
    let reason = if w.state == "needs_user" && !w.summary.is_empty() {
        w.summary.trim_end_matches('。').to_owned()
    } else if complete(&w, &slots) {
        "截止前未完成确认".into()
    } else {
        missing(&w, &slots)
    };
    transition(
        db,
        &w,
        Resolution {
            state: "expired",
            outcome: "expired",
            summary: format!("已到截止时间，{reason}。未继续执行。"),
        },
        ts,
    )
    .await
}

// Only the explicit desktop acceptance action reaches this function. ACK,
// a model reply and an internal task status can never stand in for consent.
pub(crate) async fn accept(db: &mut SqliteConnection, cid: &str, ts: i64) -> Result<()> {
    let w = work(db, cid).await?.ok_or_else(|| Fault::missing("work"))?;
    let slots = required(db, &w).await?;
    if w.criteria_mode != "user_accept"
        || w.state != "needs_user"
        || w.overdue(ts)
        || !complete(&w, &slots)
    {
        return Err(Fault::conflict(
            "the current work is not ready for user acceptance",
        ));
    }
    transition(db, &w, resolve(&w, &slots, true), ts).await
}

struct Proof<'a> {
    kind: &'static str,
    id: &'a str,
    verdict: &'static str,
    version: Option<&'a str>,
    summary: String,
    refs: Value,
    observed_at: i64,
}

async fn record(db: &mut SqliteConnection, slot: &Slot, proof: Proof<'_>, ts: i64) -> Result<bool> {
    if slot.fixed()
        || slot.evidence_kind.as_deref() == Some(proof.kind)
            && slot.evidence_id.as_deref() == Some(proof.id)
    {
        return Ok(false);
    }
    let Some(w) = work(db, &slot.cid).await? else {
        return Ok(false);
    };
    if !w.open() || w.rev != slot.bound_rev || proof.observed_at < slot.created_at {
        return Ok(false);
    }
    if w.overdue(ts) {
        expire(db, &slot.cid, ts).await?;
        return Ok(false);
    }
    if w.criteria_mode == "same_version" && proof.verdict == "verified" && proof.version.is_none() {
        return Ok(false);
    }
    // A caller cannot fill two requirements with one receipt or two reads
    // of the very same object. Revision changes require fresh observation.
    let duplicate: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM commitment_links l WHERE l.cid=?1
           AND l.role='dispatch' AND l.request_id<>?3 AND (
             (l.evidence_kind='tool' AND ?4='tool' AND l.evidence_id=?5)
             OR (l.bound_rev=?2 AND l.current=1 AND (
               (l.evidence_kind=?4 AND l.evidence_id=?5)
               OR json_extract(l.result,'$.proof.object')=?6))))",
    )
    .bind(&slot.cid)
    .bind(slot.bound_rev)
    .bind(&slot.request_id)
    .bind(proof.kind)
    .bind(proof.id)
    .bind(proof.refs["object"].as_str())
    .fetch_one(&mut *db)
    .await?;
    if duplicate {
        return Ok(false);
    }
    let update = sqlx::query(
        "UPDATE commitment_links SET evidence_kind=?,evidence_id=?,verdict=?,version=?,summary=?,
          observed_at=?,change_seq=?,result=json_set(result,'$.proof',json(?))
          WHERE request_id=? AND cid=? AND bound_rev=? AND current=1 AND role='dispatch'
            AND COALESCE(verdict,'') NOT IN ('verified','uncertain')",
    )
    .bind(proof.kind)
    .bind(proof.id)
    .bind(proof.verdict)
    .bind(proof.version)
    .bind(proof.summary)
    .bind(proof.observed_at)
    .bind(w.change_seq + 1)
    .bind(proof.refs.to_string())
    .bind(&slot.request_id)
    .bind(&slot.cid)
    .bind(slot.bound_rev)
    .execute(&mut *db)
    .await?;
    if update.rows_affected() != 1 {
        return Ok(false);
    }
    let slots = required(db, &w).await?;
    transition(db, &w, resolve(&w, &slots, false), ts).await?;
    Ok(true)
}
