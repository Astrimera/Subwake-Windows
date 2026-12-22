//! User-scheduled, single-read work checks. A binding can only select a
//! stored upload or a published artifact of one exclusively bound assignment.
//! No workspace path, command, model turn, or external notification is involved.
use super::{due_at, evidence, get, guard, previous, publish, signal, source};
use crate::agents::Tier;
use crate::error::{Fault, Result};
use crate::files::File;
use crate::store::{
    Store, permissions::scoped_policy, requests::validate_commitment_reply,
    responsibilities::MAX_WAKEUP_HOPS, secret_history::scrub_inline_secrets,
};
use crate::types::{Run, digest, nonempty, now};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

#[cfg(test)]
mod tests;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Request {
    reason: String,
    delay_minutes: Option<i64>,
    run_at_ms: Option<i64>,
    commitment: Target,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Target {
    cid: String,
    bound_rev: i64,
    change_seq: i64,
    dispatch_id: String,
    file_id: Option<String>,
    file_name: Option<String>,
}

#[derive(sqlx::FromRow)]
struct Slot {
    request_id: String,
    target_run_id: Option<String>,
    target_input_seq: Option<i64>,
    origin_input_seq: i64,
    revision_source: Option<i64>,
}

async fn slot(db: &mut SqliteConnection, t: &Target, auth: i64) -> Result<Option<Slot>> {
    Ok(sqlx::query_as(
        "SELECT l.request_id,l.target_run_id,l.target_input_seq,c.origin_input_seq,c.revision_source
         FROM commitment_links l JOIN commitments c ON c.id=l.cid
         JOIN inputs i ON i.seq=?1 JOIN runs r ON r.id=i.run_id
         JOIN messages m ON m.seq=i.message_seq AND m.run_id=i.run_id
         WHERE l.cid=?2 AND l.bound_rev=?3 AND l.dispatch_id=?4
           AND l.role='dispatch' AND l.required=1 AND l.current=1 AND l.cycle_key=c.cycle_key
           AND coalesce(l.verdict,'') NOT IN ('verified','uncertain')
           AND c.kind='work' AND c.sealed=1 AND c.source_removed=0 AND c.owner_chat_id='top'
           AND c.rev=l.bound_rev AND c.state IN ('active','waiting','needs_user')
           AND m.chat_id='top' AND r.silent=0 AND r.cancel_requested=0 AND r.state<>'cancelled'
           AND i.user_authored=1 AND i.rewound=0 AND i.deleted_item_hash IS NULL
           AND (i.seq=c.origin_input_seq OR i.seq=c.revision_source
             OR (json_extract(i.commitment_ref,'$.cid')=c.id
               AND json_extract(i.commitment_ref,'$.bound_rev')=c.rev))
           AND EXISTS(SELECT 1 FROM inputs j WHERE j.seq=c.origin_input_seq
               AND j.message_seq=c.origin_message_seq AND j.rewound=0 AND j.deleted_item_hash IS NULL)
           AND (c.revision_source IS NULL OR EXISTS(
               SELECT 1 FROM inputs j WHERE j.seq=c.revision_source AND j.message_seq IS NOT NULL
                 AND j.rewound=0 AND j.deleted_item_hash IS NULL))",
    )
    .bind(auth)
    .bind(&t.cid)
    .bind(t.bound_rev)
    .bind(&t.dispatch_id)
    .fetch_optional(db)
    .await?)
}

async fn allowed(db: &mut SqliteConnection, task: bool) -> Result<bool> {
    let (_, scope) = scoped_policy(db, "top", None).await?;
    let read = if task {
        "read_task_artifact"
    } else {
        "read_attachment"
    };
    Ok(["schedule_followup", "manage_commitment", read]
        .iter()
        .all(|tool| scope.allows_tier(Tier::Coordinator, tool) && scope.allows(tool, None, None)))
}

fn matches_source(id: &str, name: &str, t: &Target) -> bool {
    t.dispatch_id == id
        || t.dispatch_id == name
        || std::path::Path::new(name)
            .file_stem()
            .and_then(|v| v.to_str())
            == Some(t.dispatch_id.as_str())
}

// Only an exact name in a uniquely bound run may refer to a future file.
// A name is never used as a path. Multiple matching files require a new choice.
async fn resolve(
    db: &mut SqliteConnection,
    slot: &Slot,
    t: &Target,
    auth: i64,
    booking: bool,
) -> Result<Option<File>> {
    if !allowed(db, slot.target_run_id.is_some()).await? {
        return Err(Fault::conflict(
            "current role does not allow this work check",
        ));
    }
    let file: File = if let Some(run) = &slot.target_run_id {
        let sole: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM runs r JOIN tasks t ON t.id=r.task_id
              JOIN inputs i ON i.run_id=r.id AND i.seq=?1
              WHERE r.id=?2 AND t.active_run_id=r.id AND t.state<>'cancelled'
                AND r.state<>'cancelled' AND r.cancel_requested=0
                AND i.rewound=0 AND i.deleted_item_hash IS NULL
                AND (?3 OR i.message_seq IS NOT NULL)
                AND NOT EXISTS(SELECT 1 FROM inputs j WHERE j.run_id=r.id AND j.seq<>i.seq
                  AND (j.user_authored=1 OR json_extract(j.item,'$.type')='user'))
                AND NOT EXISTS(SELECT 1 FROM commitment_links d WHERE d.role='dispatch'
                  AND d.target_run_id=r.id AND d.request_id<>?4))",
        )
        .bind(slot.target_input_seq)
        .bind(run)
        .bind(booking)
        .bind(&slot.request_id)
        .fetch_one(&mut *db)
        .await?;
        if !sole {
            return Err(Fault::conflict(
                "task output cannot be attributed to one dispatch",
            ));
        }
        let mut files: Vec<File> = sqlx::query_as(
            "SELECT f.* FROM files f JOIN runs r ON f.run_id=r.id AND f.chat_id=r.chat_id
             WHERE r.id=? AND (f.id=? OR f.name=?) LIMIT 2",
        )
        .bind(run)
        .bind(&t.file_id)
        .bind(&t.file_name)
        .fetch_all(&mut *db)
        .await?;
        if booking
            && files.is_empty()
            && let Some(name) = &t.file_name
            && matches_source("", name, t)
        {
            return Ok(None);
        }
        if files.len() != 1 {
            return Err(Fault::conflict(
                "need one matching artifact from the exact target run",
            ));
        }
        files.remove(0)
    } else {
        sqlx::query_as(
            "SELECT f.* FROM files f WHERE f.id=? AND f.chat_id='top' AND f.run_id IS NULL
             AND EXISTS (SELECT 1 FROM inputs i JOIN messages m ON m.seq=i.message_seq,
               json_each(m.item,'$.files') j WHERE i.seq IN (?,?,?) AND m.chat_id='top'
                 AND i.user_authored=1 AND i.rewound=0 AND i.deleted_item_hash IS NULL
                 AND j.value=f.id)",
        )
        .bind(&t.file_id)
        .bind(auth)
        .bind(slot.origin_input_seq)
        .bind(slot.revision_source)
        .fetch_optional(&mut *db)
        .await?
        .ok_or_else(|| Fault::missing("work request attachment"))?
    };
    if !matches_source(&file.id, &file.name, t)
        || file.media_type.starts_with("image/")
        || !(1..=32 * 1024).contains(&file.bytes)
    {
        return Err(Fault::invalid(
            "use the matching complete text source (1..32768 bytes)",
        ));
    }
    Ok(Some(file))
}

impl Store {
    pub(crate) async fn schedule_work_recheck(
        &self,
        run: &Run,
        call_id: &str,
        mut args: Value,
    ) -> Result<Value> {
        if run.chat_id != "top" || run.task_id.is_some() || run.silent || run.hop_count > 0 {
            return Err(Fault::invalid(
                "work checks need a direct coordinator request",
            ));
        }
        if args["responsibility_id"].is_null()
            && let Some(fields) = args.as_object_mut()
        {
            fields.remove("responsibility_id");
        }
        let req: Request =
            serde_json::from_value(args).map_err(|e| Fault::invalid(e.to_string()))?;
        nonempty(&req.reason, 2000, "reason")?;
        if scrub_inline_secrets(&req.reason).is_some() {
            return Err(Fault::invalid(
                "remove credentials from the work check reason",
            ));
        }
        let t = &req.commitment;
        match (&t.file_id, &t.file_name) {
            (Some(id), None) => nonempty(id, 160, "file_id")?,
            (None, Some(name))
                if !name.contains(['\\', '/', '*', '?']) && !name.chars().any(char::is_control) =>
            {
                nonempty(name, 240, "file_name")?;
            }
            _ => {
                return Err(Fault::invalid(
                    "select exactly one file_id or published file_name",
                ));
            }
        }
        let mut tx = self.write().await?;
        let (auth, _) = source(&mut tx, Some(run), None).await?;
        let key = format!("work-check:{call_id}");
        let hash = digest(&serde_json::to_vec(&(auth, &req))?);
        if let Some(receipt) = previous(&mut tx, &key, &hash).await? {
            return Ok(booking_receipt(&receipt));
        }
        super::require_admission()?;
        validate_commitment_reply(&mut tx, &run.id, &t.cid, t.bound_rev, t.change_seq).await?;
        let item = get(&mut tx, &t.cid).await?;
        let ts = now();
        let due = due_at(ts, req.run_at_ms, req.delay_minutes, None)?;
        if item.valid_until.is_none_or(|end| due >= end) {
            return Err(Fault::invalid(
                "schedule a check before the work's explicit valid_until",
            ));
        }
        if item.rev != t.bound_rev || item.change_seq != t.change_seq {
            return Err(Fault::conflict("work changed; reload before scheduling"));
        }
        let bound = slot(&mut tx, t, auth)
            .await?
            .ok_or_else(|| Fault::conflict("missing or unavailable work source"))?;
        resolve(&mut tx, &bound, t, auth, true).await?;
        let (attempts, pending, duplicate): (i64, i64, bool) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM commitment_links
                WHERE role='recheck' AND cid=?1 AND bound_rev=?2),
              (SELECT COUNT(*) FROM commitment_links WHERE role='recheck' AND current=1)
                + (SELECT COUNT(*) FROM responsibility_followups WHERE status='pending')
                + (SELECT COUNT(*) FROM project_goal_slots),
              EXISTS(SELECT 1 FROM commitment_links WHERE cid=?1 AND bound_rev=?2
                AND role='recheck' AND current=1 AND json_extract(result,'$.commitment.dispatch_id')=?3)",
        )
        .bind(&t.cid)
        .bind(t.bound_rev)
        .bind(&t.dispatch_id)
        .fetch_one(&mut *tx)
        .await?;
        if attempts >= MAX_WAKEUP_HOPS || pending >= 32 || duplicate {
            return Err(Fault::conflict(
                "work check already booked or scheduling limit reached",
            ));
        }
        let result = json!({
            "ok":true,"followup_id":key,"due_at":due,"valid_until":item.valid_until,
            "commitment":t,"change_seq":item.change_seq+1,"remaining_checks":MAX_WAKEUP_HOPS-attempts-1,
            "local_only":true,"slot":bound.request_id,"run":bound.target_run_id,
            "input":bound.target_input_seq,
        });
        sqlx::query(
            "INSERT INTO commitment_links
              (cid,bound_rev,change_seq,role,source_input_seq,request_id,request_hash,result,created_at,summary)
             VALUES(?,?,?,'recheck',?,?,?,?,?,?)",
        )
        .bind(&t.cid)
        .bind(t.bound_rev)
        .bind(item.change_seq + 1)
        .bind(auth)
        .bind(&key)
        .bind(hash)
        .bind(result.to_string())
        .bind(ts)
        .bind(req.reason)
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE commitments SET change_seq=change_seq+1,updated_at=? WHERE id=?")
            .bind(ts)
            .bind(&t.cid)
            .execute(&mut *tx)
            .await?;
        signal(&mut tx, &t.cid).await?;
        self.commit(tx).await?;
        Ok(booking_receipt(&result))
    }

    pub(crate) async fn poll_work_rechecks(&self, ts: i64) -> Result<()> {
        // The global timer cap is shared by reminders, agent wakeups and
        // these checks. Include obsolete bindings to free capacity promptly.
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT l.request_id FROM commitment_links l JOIN commitments c ON c.id=l.cid
             WHERE l.role='recheck' AND l.current=1 AND (
                c.rev<>l.bound_rev OR c.source_removed=1 OR c.state NOT IN ('active','waiting','needs_user')
                OR c.valid_until<=? OR json_extract(l.result,'$.due_at')<=?)
             ORDER BY l.created_at LIMIT 32",
        )
        .bind(ts)
        .bind(ts)
        .fetch_all(&self.pool)
        .await?;
        for key in ids {
            // A bad row or a transient error must not starve other deadlines.
            if let Err(error) = self.fire_work_recheck(&key, ts).await {
                tracing::warn!(%error, "could not process a scheduled work check");
            }
        }
        Ok(())
    }

    async fn fire_work_recheck(&self, key: &str, ts: i64) -> Result<()> {
        let mut read = self.pool.begin().await?;
        let Some(check) = pending(&mut read, key).await? else {
            return Ok(());
        };
        let initial = check.inspect(&mut read, ts.max(now())).await?;
        read.commit().await?;
        // Never hold a SQLite transaction while reading a file. file_bytes
        // resolves the stored object within its directory and checks SHA-256.
        let content = match initial {
            Stage::Hold => return Ok(()),
            Stage::Read(file) => self
                .file_bytes(&file)
                .await
                .ok()
                .and_then(|b| String::from_utf8(b).ok())
                .filter(|s| !s.contains('\0') && !s.trim().is_empty())
                .map(|s| (file, s)),
            _ => None,
        };
        let mut tx = self.write().await?;
        let Some(check) = pending(&mut tx, key).await? else {
            return Ok(());
        };
        let at = ts.max(now());
        let next = check.inspect(&mut tx, at).await?;
        if matches!(next, Stage::Hold) {
            return Ok(());
        }
        // Serialise final consumption with stops, revisions, other checks
        // and evidence arriving during I/O. Only one transaction can publish.
        let t = &check.receipt.commitment;
        let (cid, rev) = (&t.cid, t.bound_rev);
        match next {
            Stage::Obsolete => (),
            Stage::Expired => evidence::expire(&mut tx, cid, at).await?,
            Stage::Read(_) | Stage::Blocked => {
                let mut verified = false;
                if let (Stage::Read(file), Some((old, text))) = (next, content)
                    && old.id == file.id
                    && old.sha256 == file.sha256
                {
                    evidence::accept_recheck(
                        &mut tx,
                        cid,
                        rev,
                        &t.dispatch_id,
                        &file.id,
                        &file.name,
                        &text,
                        at,
                    )
                    .await?;
                    // This authorization can be a later reply with its own
                    // upload. The history invalidator follows that exact input.
                    verified = sqlx::query(
                        "UPDATE commitment_links SET result=json_set(result,'$.proof.input',?)
                           WHERE request_id=? AND current=1 AND verdict='verified'
                             AND evidence_kind='file' AND evidence_id=?",
                    )
                    .bind(check.source_input_seq)
                    .bind(&check.receipt.slot)
                    .bind(&file.id)
                    .execute(&mut *tx)
                    .await?
                    .rows_affected()
                        == 1;
                }
                if !verified {
                    blocked(&mut tx, t, at).await?;
                }
            }
            Stage::Hold => unreachable!(),
        }
        // Keep the link current until verification has checked for pending
        // edits. Otherwise the authorizing reply itself can look like a new
        // correction while its coordinator is still composing an answer.
        sqlx::query(
            "UPDATE commitment_links SET current=0,observed_at=?
               WHERE request_id=? AND role='recheck'",
        )
        .bind(at)
        .bind(key)
        .execute(&mut *tx)
        .await?;
        self.commit(tx).await
    }
}

// Do not expose private dispatch keys or echo the consumed change_seq as
// the current version. This is a booking, not a result or an acceptance.
fn booking_receipt(stored: &Value) -> Value {
    let target = &stored["commitment"];
    json!({
        "ok":true, "followup_id":stored["followup_id"],
        "cid":target["cid"], "bound_rev":target["bound_rev"], "dispatch_id":target["dispatch_id"],
        "change_seq":stored["change_seq"], "due_at":stored["due_at"],
        "valid_until":stored["valid_until"], "remaining_checks":stored["remaining_checks"],
        "local_only":true,
    })
}

// Persist the exact slot and input that existed when the user requested the
// check. A newer dispatch with the same label cannot inherit this job.
#[derive(Deserialize)]
struct Receipt {
    commitment: Target,
    due_at: i64,
    slot: String,
    run: Option<String>,
    input: Option<i64>,
}

#[derive(sqlx::FromRow)]
struct Check {
    #[sqlx(json)]
    receipt: Receipt,
    source_input_seq: i64,
}

async fn pending(db: &mut SqliteConnection, key: &str) -> Result<Option<Check>> {
    Ok(sqlx::query_as(
        "SELECT result AS receipt, source_input_seq FROM commitment_links
         WHERE request_id=? AND role='recheck' AND current=1",
    )
    .bind(key)
    .fetch_optional(db)
    .await?)
}

enum Stage {
    Hold,
    Expired,
    Obsolete,
    Blocked,
    Read(File),
}

impl Check {
    async fn inspect(&self, db: &mut SqliteConnection, ts: i64) -> Result<Stage> {
        let target = &self.receipt.commitment;
        let item = get(db, &target.cid).await?;
        if item.rev != target.bound_rev
            || item.source_removed
            || !matches!(item.state.as_str(), "active" | "waiting" | "needs_user")
        {
            return Ok(Stage::Obsolete);
        }
        if item.valid_until.is_none_or(|end| end <= ts) {
            return Ok(Stage::Expired);
        }
        if self.receipt.due_at > ts || guard::editing(db, &target.cid, item.rev).await? {
            return Ok(Stage::Hold);
        }
        let Some(bound) = slot(db, target, self.source_input_seq).await? else {
            return Ok(Stage::Obsolete);
        };
        if bound.request_id != self.receipt.slot
            || bound.target_run_id != self.receipt.run
            || bound.target_input_seq != self.receipt.input
        {
            return Ok(Stage::Obsolete);
        }
        match resolve(db, &bound, target, self.source_input_seq, false).await {
            Err(e) if e.code == "internal" => Err(e),
            Ok(Some(file)) => Ok(Stage::Read(file)),
            _ => Ok(Stage::Blocked),
        }
    }
}

async fn blocked(db: &mut SqliteConnection, t: &Target, ts: i64) -> Result<()> {
    let summary = format!(
        "未能按约核验 {}。请检查文件、绑定和读取权限，未自动重试。",
        t.dispatch_id
    );
    let milestone = format!("work-check:{}:{}", t.bound_rev, t.dispatch_id);
    sqlx::query(
        "UPDATE commitments SET state='needs_user',summary=?,change_seq=change_seq+1,updated_at=?
          WHERE id=? AND rev=?",
    )
    .bind(&summary)
    .bind(ts)
    .bind(&t.cid)
    .bind(t.bound_rev)
    .execute(&mut *db)
    .await?;
    signal(db, &t.cid).await?;
    publish(
        db,
        &t.cid,
        &milestone,
        json!({"summary":summary,"outcome":"blocked","dispatch_id":t.dispatch_id}),
        true,
        ts,
    )
    .await?;
    Ok(())
}

// If the booking was made in a separate reply, deleting that reply must
// retire the check even when its parent remains visible. Undo cannot re-arm it.
pub(super) async fn invalidate_missing(db: &mut SqliteConnection) -> Result<()> {
    let cids: Vec<String> = sqlx::query_scalar(
        "UPDATE commitment_links SET result='null',summary='',current=0
           WHERE role='recheck' AND result<>'null' AND NOT EXISTS (
             SELECT 1 FROM inputs i JOIN messages m ON m.seq=i.message_seq AND m.run_id=i.run_id
              WHERE i.seq=commitment_links.source_input_seq AND i.user_authored=1
                AND i.rewound=0 AND i.deleted_item_hash IS NULL AND m.chat_id='top')
           RETURNING cid",
    )
    .fetch_all(&mut *db)
    .await?;
    for cid in cids.into_iter().collect::<std::collections::BTreeSet<_>>() {
        sqlx::query("UPDATE commitments SET change_seq=change_seq+1,updated_at=? WHERE id=?")
            .bind(now())
            .bind(&cid)
            .execute(&mut *db)
            .await?;
        signal(db, &cid).await?;
    }
    Ok(())
}
