//! Bind at the point that owns both the real call and the recipient's
//! enqueue receipt. A task may outlive many turns and a run may contain
//! several independent dispatches. Neither is an identity for a work slot.
use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::{Call, Run, nonempty, now};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

#[cfg(test)]
mod tests;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Binding {
    pub(crate) cid: String,
    pub(crate) bound_rev: i64,
    pub(crate) change_seq: i64,
    pub(crate) dispatch_id: String,
}

pub(in crate::store) struct Recipient<'a> {
    pub run: &'a Run,
    pub task_id: &'a str,
    pub request_key: &'a str,
    pub forwarded_verbatim: bool,
}

#[derive(sqlx::FromRow)]
struct Slot {
    change_seq: i64,
    slot_seq: i64,
    task_id: Option<String>,
    verdict: Option<String>,
    target_run_id: Option<String>,
    call_id: Option<String>,
    source: i64,
}

/// Keep untracked and tracked supervisor delivery semantics distinct. In
/// particular, never attach the first bound input to an ordinary active run;
/// that would lose the original caller's expected wakeup.
pub(crate) async fn check_route(db: &mut SqliteConnection, run: &str, tracked: bool) -> Result<()> {
    let local: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM commitment_links
         WHERE role='dispatch' AND target_run_id=?)",
    )
    .bind(run)
    .fetch_one(db)
    .await?;
    if local != tracked {
        return Err(Fault::conflict(
            "this active run uses another delivery route; use an independent task or new chat",
        ));
    }
    Ok(())
}

/// Do this before completing the task. Returning success for task review
/// while silently dropping its binding would make the evidence irrecoverable.
pub(in crate::store) async fn review_authorized(
    db: &mut SqliteConnection,
    task: &str,
    target: &str,
    reviewer: Option<&Run>,
) -> Result<()> {
    let active: Vec<(String, i64, i64)> = sqlx::query_as(
        "SELECT c.id,c.rev,c.change_seq FROM commitment_links l
         JOIN commitments c ON c.id=l.cid AND c.rev=l.bound_rev
         WHERE l.target_run_id=? AND l.task_id=? AND l.role='dispatch' AND l.current=1
           AND c.kind='work' AND c.source_removed=0 AND c.state IN ('active','waiting','needs_user')",
    )
    .bind(target).bind(task).fetch_all(&mut *db).await?;
    for (cid, rev, change_seq) in active {
        if let Some(run) = reviewer {
            if run.chat_id != "top" || run.task_id.is_some() {
                return Err(Fault::invalid(
                    "only the top coordinator may review tracked work",
                ));
            }
            crate::store::effects::assert_active(db, run).await?;
            crate::store::requests::validate_commitment_reply(db, &run.id, &cid, rev, change_seq)
                .await?;
            let pending: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM inputs WHERE run_id=? AND user_authored=1
                 AND message_seq IS NULL AND rewound=0 AND deleted_item_hash IS NULL)",
            )
            .bind(&run.id)
            .fetch_one(&mut *db)
            .await?;
            if pending {
                return Err(Fault::conflict("review paused for a new user input"));
            }
        }
        if super::guard::editing_except(db, &cid, rev, reviewer.map(|r| r.id.as_str())).await? {
            return Err(Fault::conflict(
                "review paused for another reply to this work item",
            ));
        }
    }
    Ok(())
}

impl Binding {
    pub(crate) async fn receipt(&self, store: &Store, call_id: &str) -> Result<Value> {
        let receipt: Option<String> = sqlx::query_scalar(
            "SELECT json_extract(result,'$.dispatch_receipt') FROM commitment_links
             WHERE cid=? AND bound_rev=? AND dispatch_id=? AND role='dispatch' AND call_id=?",
        )
        .bind(&self.cid)
        .bind(self.bound_rev)
        .bind(&self.dispatch_id)
        .bind(call_id)
        .fetch_optional(&store.pool)
        .await?
        .flatten();
        let raw = receipt.ok_or_else(|| Fault::conflict("dispatch receipt no longer available"))?;
        Ok(serde_json::from_str(&raw)?)
    }

    /// Validate the internal (not provider) call. A generated ID or a key
    /// copied into an ordinary HTTP task request cannot claim a tracked slot.
    async fn validate_call(
        &self,
        db: &mut SqliteConnection,
        actor: &Run,
        call_id: &str,
        request_key: &str,
    ) -> Result<()> {
        nonempty(&self.cid, 160, "commitment.cid")?;
        nonempty(&self.dispatch_id, 240, "commitment.dispatch_id")?;
        if actor.chat_id != "top" || actor.task_id.is_some() || self.change_seq < 1 {
            return Err(Fault::invalid("invalid coordinator work binding"));
        }
        let raw: String = sqlx::query_scalar(
            "SELECT call FROM calls WHERE id=? AND run_id=? AND state='running'",
        )
        .bind(call_id)
        .bind(&actor.id)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| Fault::conflict("dispatch must be a running coordinator tool call"))?;
        let call: Call = serde_json::from_str(&raw)?;
        let correct_tool = match call.name.as_str() {
            "delegate_task" | "spawn_agent" | "start_manager" => request_key.starts_with("task:"),
            "follow_up_chat" => request_key == format!("chat-followup:{call_id}"),
            "follow_up_task" => request_key == format!("agent-followup:{call_id}"),
            _ => false,
        };
        let args: Value = serde_json::from_str(&call.arguments)
            .map_err(|_| Fault::invalid("invalid dispatch arguments"))?;
        if !correct_tool || args["commitment"] != serde_json::to_value(self)? {
            return Err(Fault::conflict(
                "the originating dispatch call does not match",
            ));
        }
        Ok(())
    }

    async fn slot(
        &self,
        db: &mut SqliteConnection,
        actor: &Run,
        target: &Run,
        ts: i64,
    ) -> Result<Slot> {
        let row: Slot = sqlx::query_as(
            "SELECT c.change_seq, l.change_seq AS slot_seq, l.task_id, l.verdict, l.target_run_id,
                    l.call_id, COALESCE(c.revision_source,c.origin_input_seq) AS source
             FROM commitments c
             JOIN commitment_links l ON l.cid=c.id AND l.bound_rev=c.rev AND l.cycle_key=c.cycle_key
             JOIN chats target ON target.id=?1
             WHERE c.id=?2 AND c.rev=?3 AND c.kind='work' AND c.owner_chat_id='top'
               AND c.source_removed=0 AND c.state IN ('active','waiting','needs_user')
               AND c.sealed=1 AND (c.valid_until IS NULL OR c.valid_until>?4)
               AND (c.scope_id IS NULL OR c.scope_id=target.project_id)
               AND json_extract(target.settings,'$.acp_worker_id') IS NULL
               AND l.role='dispatch' AND l.current=1 AND l.dispatch_id=?5",
        )
        .bind(&target.chat_id)
        .bind(&self.cid)
        .bind(self.bound_rev)
        .bind(ts)
        .bind(&self.dispatch_id)
        .fetch_optional(&mut *db)
        .await?
        .ok_or_else(|| Fault::conflict(
            "work slot unavailable, changed, expired or outside this local project; reload before dispatch",
        ))?;
        if super::guard::editing_except(db, &self.cid, self.bound_rev, Some(&actor.id)).await? {
            return Err(Fault::conflict(
                "dispatch paused for another reply to this work item",
            ));
        }
        // All unassigned slots created together can be sent by one batch.
        // Earlier siblings, or a fast acknowledgement, may already have
        // advanced the global change sequence. A revision never carries over.
        if self.change_seq < row.slot_seq || self.change_seq > row.change_seq {
            return Err(Fault::conflict(
                "reload the current work version before dispatch",
            ));
        }
        Ok(row)
    }

    pub(in crate::store) async fn bind(
        &self,
        db: &mut SqliteConnection,
        actor: &Run,
        call_id: &str,
        recipient: Recipient<'_>,
    ) -> Result<()> {
        let Recipient {
            run: target,
            task_id,
            request_key,
            forwarded_verbatim,
        } = recipient;
        self.validate_call(db, actor, call_id, request_key).await?;
        let (source, _) = super::source(db, Some(actor), None).await?;
        let ts = now();
        let slot = self.slot(db, actor, target, ts).await?;
        if slot.source != source {
            // A card can be the source of a *new* revision in this turn. If so,
            // source above already tracks the user turn which approved it.
            crate::store::requests::validate_commitment_reply(
                db,
                &actor.id,
                &self.cid,
                self.bound_rev,
                self.change_seq,
            )
            .await?;
            if self.change_seq != slot.change_seq {
                return Err(Fault::conflict(
                    "stale follow-up; inspect the current work item first",
                ));
            }
        }
        let seq: i64 = sqlx::query_scalar(
            "SELECT i.seq FROM inputs i
             JOIN runs r ON r.id=i.run_id
             JOIN tasks t ON t.id=r.task_id AND t.active_run_id=r.id AND t.target_chat_id=r.chat_id
             WHERE i.run_id=? AND i.request_key=? AND r.chat_id=? AND t.id=?
               AND t.source_chat_id='top' AND t.supervisor_run_id=?
               AND i.user_authored=0 AND i.rewound=0 AND i.deleted_item_hash IS NULL
               AND json_extract(t.spec,'$.acp_worker_id') IS NULL",
        )
        .bind(&target.id)
        .bind(request_key)
        .bind(&target.chat_id)
        .bind(task_id)
        .bind(&actor.id)
        .fetch_optional(&mut *db)
        .await?
        .ok_or_else(|| Fault::conflict("missing matching local work dispatch receipt"))?;
        if slot.call_id.is_some() || slot.verdict.is_some() {
            // Only a fresh, explicit continuation of a previously reported
            // task may replace it. Keep the old dispatch to isolate late data.
            if !request_key.starts_with("agent-followup:")
                || slot.task_id.as_deref() != Some(task_id)
                || slot.target_run_id.as_deref() == Some(&target.id)
                || !matches!(slot.verdict.as_deref(), Some("reported" | "failed"))
                || self.change_seq != slot.change_seq
            {
                return Err(Fault::conflict(
                    "this work slot is already occupied or verified",
                ));
            }
            sqlx::query(
                "UPDATE commitment_links SET current=0
                 WHERE cid=? AND bound_rev=? AND role='dispatch' AND dispatch_id=? AND current=1",
            )
            .bind(&self.cid)
            .bind(self.bound_rev)
            .bind(&self.dispatch_id)
            .execute(&mut *db)
            .await?;
            sqlx::query(
                "INSERT INTO commitment_links
                 (cid,bound_rev,change_seq,role,source_input_seq,request_id,created_at,dispatch_id,required)
                 VALUES(?,?,?,'dispatch',?,?,?,?,1)",
            )
            .bind(&self.cid).bind(self.bound_rev).bind(self.change_seq)
            .bind(source).bind(format!("retry:{call_id}")).bind(ts).bind(&self.dispatch_id)
            .execute(&mut *db).await?;
        }

        let receipt = json!({
            "cid":self.cid, "bound_rev":self.bound_rev, "change_seq":slot.change_seq + 1,
            "dispatch_id":self.dispatch_id, "target_input_seq":seq, "task_id":task_id,
            "target_chat_id":target.chat_id, "target_run_id":target.id,
            "forwarded_verbatim":forwarded_verbatim
        });
        let updated = sqlx::query(
            "UPDATE commitment_links SET call_id=?, target_input_seq=?, target_chat_id=?,
                 target_run_id=?,task_id=?,source_input_seq=?,change_seq=?,
                 result=json_set(result,'$.dispatch_receipt',json(?))
             WHERE cid=? AND bound_rev=? AND role='dispatch' AND current=1
               AND dispatch_id=? AND call_id IS NULL AND verdict IS NULL",
        )
        .bind(call_id)
        .bind(seq)
        .bind(&target.chat_id)
        .bind(&target.id)
        .bind(task_id)
        .bind(source)
        .bind(slot.change_seq + 1)
        .bind(receipt.to_string())
        .bind(&self.cid)
        .bind(self.bound_rev)
        .bind(&self.dispatch_id)
        .execute(&mut *db)
        .await?;
        if updated.rows_affected() != 1 {
            return Err(Fault::conflict("work dispatch has changed"));
        }
        super::evidence::dispatched(db, &self.cid, ts).await
    }
}

/// A process may exit after committing the recipient's input but before
/// appending the coordinator's tool result. Recover only that receipt; never
/// steer a second time or try to reconstruct a missing external effect.
pub(in crate::store) async fn recover_chat_dispatches(
    db: &mut SqliteConnection,
    actor: &Run,
) -> Result<()> {
    if actor.chat_id != "top" {
        return Ok(());
    }
    let rows: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT a.id,a.call,json_extract(l.result,'$.dispatch_receipt'),r.state
         FROM calls a
         JOIN commitment_links l ON l.call_id=a.id AND l.role='dispatch'
         JOIN inputs i ON i.seq=l.target_input_seq AND i.run_id=l.target_run_id
         JOIN runs r ON r.id=l.target_run_id AND r.chat_id=l.target_chat_id AND r.task_id=l.task_id
         WHERE a.run_id=? AND a.state='running' AND json_extract(a.call,'$.name')='follow_up_chat'
           AND i.request_key='chat-followup:'||a.id AND i.rewound=0 AND i.deleted_item_hash IS NULL
           AND json_type(l.result,'$.dispatch_receipt')='object' ORDER BY a.seq",
    )
    .bind(&actor.id)
    .fetch_all(&mut *db)
    .await?;
    for (id, raw, receipt, state) in rows {
        let call: Call = serde_json::from_str(&raw)?;
        let link: Value = serde_json::from_str(&receipt)?;
        let output = json!({
            "ok":true, "recovered":true, "run_state":state,
            "forwarded_verbatim":link["forwarded_verbatim"],
            "task_id":link["task_id"],"chat_id":link["target_chat_id"],
            "run_id":link["target_run_id"],"commitment":link
        });
        crate::store::effects::record_output(db, actor, &id, &call, &output).await?;
    }
    Ok(())
}

/// Route the recorded report before both immediate delivery and crash
/// recovery. Only a sole applied receipt can own an undifferentiated report.
/// A report on a reused run stays inspectable but never verifies any slot.
pub(crate) async fn route_report(db: &mut SqliteConnection, seq: i64) -> Result<bool> {
    let local: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM delegation_reports r
         JOIN commitment_links l ON l.target_run_id=r.child_run_id
         WHERE r.seq=? AND l.role='dispatch')",
    )
    .bind(seq)
    .fetch_one(&mut *db)
    .await?;
    if !local {
        return Ok(false);
    }
    let recorded = sqlx::query(
        "UPDATE delegation_reports SET delivered_at=? WHERE seq=? AND delivered_at IS NULL",
    )
    .bind(now())
    .bind(seq)
    .execute(&mut *db)
    .await?;
    if recorded.rows_affected() == 0 {
        return Ok(true);
    }
    let binding: Option<(String, i64, String, String)> = sqlx::query_as(
        "SELECT l.cid, l.bound_rev, l.dispatch_id, r.kind
         FROM delegation_reports r
         JOIN commitment_links l ON l.target_run_id=r.child_run_id AND l.task_id=r.task_id
         JOIN commitments c ON c.id=l.cid AND c.rev=l.bound_rev
         JOIN inputs i ON i.seq=l.target_input_seq AND i.run_id=r.child_run_id
         WHERE r.seq=? AND l.role='dispatch' AND l.current=1 AND c.source_removed=0
           AND i.rewound=0 AND i.deleted_item_hash IS NULL
           AND (i.message_seq IS NOT NULL OR r.kind IN ('failed','cancelled','blocked'))
           AND NOT EXISTS(SELECT 1 FROM inputs other WHERE other.run_id=r.child_run_id
                 AND other.seq<>i.seq AND other.request_key NOT GLOB 'delegation-report:*')",
    )
    .bind(seq)
    .fetch_optional(&mut *db)
    .await?;
    if let Some((cid, rev, dispatch, kind)) = binding {
        super::evidence::report(db, &cid, rev, &dispatch, seq, &kind).await?;
    }
    Ok(true)
}
