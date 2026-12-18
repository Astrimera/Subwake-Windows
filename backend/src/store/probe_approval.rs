use super::{
    Store, emit,
    permissions::scoped_policy,
    responsibilities::{Responsibility, WorkTrigger, require},
};
use crate::error::{Fault, Result};
use crate::types::Decision;
use serde::Deserialize;
use serde_json::json;

pub(crate) enum ProbeAuthorization {
    Run,
    Wait,
    Skip(&'static str),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ProbeDecision {
    pub revision: i64,
    pub due_at: i64,
    pub allow: bool,
}

impl Store {
    /// Claim this exact plan revision and due time before starting a process. A crash after
    /// the claim skips the slot on recovery instead of replaying an uncertain shell effect.
    pub(crate) async fn authorize_probe(
        &self,
        snapshot: &Responsibility,
        ts: i64,
    ) -> Result<ProbeAuthorization> {
        let Some(due) = snapshot.next_at else {
            return Ok(ProbeAuthorization::Wait);
        };
        let mut tx = self.write().await?;
        let item = require(&mut tx, &snapshot.id).await?;
        if item.paused
            || item.revision != snapshot.revision
            || item.next_at != Some(due)
            || due > ts
            || item.limited_until.is_some_and(|until| until > ts)
            || !matches!(item.plan.trigger, WorkTrigger::CommandProbe { .. })
            || super::commitments::recurring::editing(&mut tx, &item).await?
        {
            return Ok(ProbeAuthorization::Wait);
        }
        let prior: Option<(String, i64)> = sqlx::query_as(
            "SELECT state,checked_at FROM responsibility_probe_slots
             WHERE responsibility_id=? AND revision=? AND due_at=?",
        )
        .bind(&item.id)
        .bind(item.revision)
        .bind(due)
        .fetch_optional(&mut *tx)
        .await?;
        let state = prior.as_ref().map(|row| row.0.as_str());
        match prior.as_ref() {
            Some((state, claimed)) if state == "running" => {
                // The managed process timeout is 15 seconds.
                return Ok(if ts.saturating_sub(*claimed) > 60_000 {
                    ProbeAuthorization::Skip("previous command probe was interrupted")
                } else {
                    ProbeAuthorization::Wait
                });
            }
            Some((state, _)) if state == "skipped" => {
                return Ok(ProbeAuthorization::Skip("command probe skipped by user"));
            }
            _ => (),
        }
        let (policy, roles) = scoped_policy(&mut tx, &item.chat_id, None).await?;
        if policy.shell == Decision::Deny || !roles.allows("run_command", None, None) {
            return Ok(ProbeAuthorization::Skip(
                "command probe blocked by shell policy",
            ));
        }
        let waiting = policy.shell == Decision::Ask && state != Some("approved");
        let next_state = if waiting { "pending" } else { "running" };
        sqlx::query(
            "INSERT INTO responsibility_probe_slots(responsibility_id,revision,due_at,state,checked_at)
             VALUES(?,?,?,?,?) ON CONFLICT(responsibility_id) DO UPDATE SET revision=excluded.revision,
             due_at=excluded.due_at,state=excluded.state,checked_at=excluded.checked_at"
        ).bind(&item.id).bind(item.revision).bind(due).bind(next_state).bind(ts)
            .execute(&mut *tx).await?;
        if waiting && state != Some("pending") {
            super::commitments::recurring::awaiting_probe(&mut tx, &item, due, ts).await?;
            emit(&mut tx, "responsibility.changed", json!({"id":item.id})).await?;
        }
        tx.commit().await?;
        if waiting && state != Some("pending") {
            self.changed.notify_waiters();
        }
        Ok(if waiting {
            ProbeAuthorization::Wait
        } else {
            ProbeAuthorization::Run
        })
    }

    pub(crate) async fn decide_probe_slot(&self, id: &str, decision: ProbeDecision) -> Result<()> {
        let mut tx = self.write().await?;
        let item = require(&mut tx, id).await?;
        let state = if decision.allow {
            "approved"
        } else {
            "skipped"
        };
        if item.paused
            || item.revision != decision.revision
            || item.next_at != Some(decision.due_at)
            || !matches!(item.plan.trigger, WorkTrigger::CommandProbe { .. })
        {
            return Err(Fault::conflict(
                "command probe changed; reload before deciding",
            ));
        }
        let count = sqlx::query(
            "UPDATE responsibility_probe_slots SET state=? WHERE responsibility_id=?
             AND revision=? AND due_at=? AND state='pending'",
        )
        .bind(state)
        .bind(id)
        .bind(decision.revision)
        .bind(decision.due_at)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if count != 1 {
            return Err(Fault::conflict("this command probe is no longer pending"));
        }
        emit(&mut tx, "responsibility.changed", json!({"id": id})).await?;
        self.commit(tx).await
    }
}
