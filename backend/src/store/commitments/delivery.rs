use super::{Commitment, changed, invalidate};
use crate::error::{Fault, Result};
use crate::store::{Store, emit, responsibilities::ResponsibilityFollowup};
use crate::types::{Item, now};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::SqliteConnection;

#[derive(sqlx::FromRow, Serialize)]
struct Delivery {
    seq: i64,
    cid: String,
    change_seq: i64,
    bound_rev: i64,
    title: String,
    muted: bool,
    due_at: i64,
    visible_at: i64,
    acked_at: Option<i64>,
    popup_claimed_at: Option<i64>,
    superseded_at: Option<i64>,
    kind: String,
    payload: sqlx::types::Json<Value>,
}

/// Caller has already applied the fact and advanced change_seq in this
/// transaction. A retried source must never refresh an old delivery or ACK.
pub(crate) async fn publish(
    db: &mut SqliteConnection,
    cid: &str,
    milestone: &str,
    payload: Value,
    popup: bool,
    ts: i64,
) -> Result<bool> {
    let delivery: Option<(i64, i64)> = sqlx::query_as(
        "INSERT INTO commitment_deliveries
         (cid,bound_rev,change_seq,milestone_key,title,muted,due_at,visible_at,kind,payload)
         SELECT id,rev,change_seq,?2,title,(muted OR NOT ?3),
                CASE WHEN kind='reminder' AND due_at>0 THEN due_at ELSE ?4 END,?4,kind,?5
         FROM commitments WHERE id=?1 AND source_removed=0
         ON CONFLICT DO NOTHING RETURNING seq,change_seq",
    )
    .bind(cid)
    .bind(milestone)
    .bind(popup)
    .bind(ts)
    .bind(payload.to_string())
    .fetch_optional(&mut *db)
    .await?;
    if let Some((seq, change)) = delivery {
        notify(db, cid, change, seq).await?;
        return Ok(true);
    }
    Ok(false)
}

async fn notify(db: &mut SqliteConnection, cid: &str, change_seq: i64, seq: i64) -> Result<()> {
    emit(
        db,
        "commitment.delivery",
        json!({"cid":cid,"change_seq":change_seq,"seq":seq}),
    )
    .await
}

// Use the same transaction as the card. The receipt deliberately outlives
// deletion of the message, so deleting a chat range cannot replay a reminder.
async fn post_to_coordinator(
    db: &mut SqliteConnection,
    seq: i64,
    catch_up: bool,
) -> Result<()> {
    let row: Option<(String, String)> = sqlx::query_as(
        "SELECT d.title, strftime('%Y-%m-%d %H:%M',d.due_at/1000,'unixepoch','localtime')
         FROM commitment_deliveries d JOIN commitments c ON c.id=d.cid
         WHERE d.seq=? AND d.kind='reminder' AND c.kind='reminder' AND c.owner_chat_id='top'
           AND c.state='posted' AND c.rev=d.bound_rev AND c.source_removed=0
           AND d.acked_at IS NULL AND d.superseded_at IS NULL AND d.muted=0 AND c.muted=0
           AND json_extract(d.payload,'$.coordinator_message_seq') IS NULL",
    )
    .bind(seq)
    .fetch_optional(&mut *db)
    .await?;
    let Some((title, due)) = row else {
        return Ok(());
    };
    let label = if catch_up { "补发提醒" } else { "到点提醒" };
    let message = Item::Assistant {
        text: format!("**{label} · {due}**\n\n{title}"),
        calls: Vec::new(),
        provider_items: Vec::new(),
    };
    let message_seq = crate::store::events::append(db, "top", None, &message).await?;
    sqlx::query(
        "UPDATE commitment_deliveries
         SET payload=json_set(payload,'$.coordinator_message_seq',?) WHERE seq=?",
    )
    .bind(message_seq)
    .bind(seq)
    .execute(&mut *db)
    .await?;
    Ok(())
}

// Older desktops could claim a system popup without ever writing to chat.
// A popup claim is not an acknowledgement. Do not reset it on upgrade.
pub(in crate::store) async fn recover_reminders(db: &mut SqliteConnection) -> Result<()> {
    let missing: Vec<i64> = sqlx::query_scalar(
        "SELECT seq FROM commitment_deliveries
         WHERE kind='reminder' AND acked_at IS NULL AND superseded_at IS NULL AND muted=0
           AND json_extract(payload,'$.coordinator_message_seq') IS NULL ORDER BY seq",
    )
    .fetch_all(&mut *db)
    .await?;
    for seq in missing {
        post_to_coordinator(db, seq, true).await?;
    }
    Ok(())
}

/// Called only under the scheduler's writer lock after checking status and time.
/// A reminder is "posted" when its durable local card exists, irrespective of
/// system notifications, desktop restarts, model availability or acknowledgement.
pub(in crate::store) async fn post_due(
    db: &mut SqliteConnection,
    timer: &ResponsibilityFollowup,
    ts: i64,
) -> Result<bool> {
    let bound: Option<(String, bool)> = sqlx::query_as(
        "SELECT c.id,
            EXISTS(SELECT 1 FROM inputs i
              JOIN messages m ON m.seq=i.message_seq AND m.run_id=i.run_id
              WHERE i.seq=c.origin_input_seq AND i.message_seq=c.origin_message_seq
                AND i.user_authored=1 AND i.rewound=0 AND m.chat_id='top')
            AND (l.source_input_seq IS NULL OR EXISTS(
              SELECT 1 FROM inputs i
              JOIN messages m ON m.seq=i.message_seq AND m.run_id=i.run_id
              WHERE i.seq=l.source_input_seq AND i.user_authored=1
                AND i.rewound=0 AND m.chat_id='top'))
         FROM commitment_links l JOIN commitments c ON c.id=l.cid
         WHERE l.followup_id=? AND c.rev=l.bound_rev AND c.state='waiting'
           AND c.source_removed=0 AND c.due_at=?",
    )
    .bind(&timer.id)
    .bind(timer.due_at)
    .fetch_optional(&mut *db)
    .await?;
    let Some((cid, valid)) = bound else {
        sqlx::query(
            "UPDATE responsibility_followups SET status='blocked',
             error='missing or obsolete reminder binding', updated_at=? WHERE id=?",
        )
        .bind(ts)
        .bind(&timer.id)
        .execute(db)
        .await?;
        return Ok(true);
    };
    if !valid {
        invalidate(db, &cid, ts).await?;
        return Ok(true);
    }
    // Let an explicit card reply that is currently being handled resolve
    // first. The same timer stays pending, so a failed run cannot lose it.
    let editing: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM inputs i JOIN runs r ON r.id=i.run_id
           JOIN commitments c ON c.id=? WHERE r.chat_id='top'
             AND r.state IN ('queued','running') AND i.user_authored=1 AND i.rewound=0
             AND i.commitment_ref IS NOT NULL
             AND json_extract(i.commitment_ref,'$.cid')=c.id
             AND json_extract(i.commitment_ref,'$.bound_rev')=c.rev
             AND json_extract(i.commitment_ref,'$.change_seq')=c.change_seq)",
    )
    .bind(&cid)
    .fetch_one(&mut *db)
    .await?;
    if editing {
        return Ok(false);
    }
    let item: Commitment = sqlx::query_as(
        "UPDATE commitments SET state='posted',change_seq=change_seq+1,updated_at=?
            WHERE id=? AND state='waiting' RETURNING *",
    )
    .bind(ts)
    .bind(&cid)
    .fetch_one(&mut *db)
    .await?;
    sqlx::query("UPDATE responsibility_followups SET status='fired', updated_at=? WHERE id=?")
        .bind(ts)
        .bind(&timer.id)
        .execute(&mut *db)
        .await?;
    let seq = sqlx::query(
        "INSERT INTO commitment_deliveries
         (cid,bound_rev,change_seq,milestone_key,title,muted,due_at,visible_at)
         VALUES(?,?,?,?,?,?,?,?)",
    )
    .bind(&cid)
    .bind(item.rev)
    .bind(item.change_seq)
    .bind(&timer.id)
    .bind(&item.title)
    .bind(item.muted)
    .bind(item.due_at)
    .bind(ts)
    .execute(&mut *db)
    .await?
    .last_insert_rowid();
    post_to_coordinator(db, seq, false).await?;
    changed(db, &item).await?;
    notify(db, &cid, item.change_seq, seq).await?;
    Ok(true)
}

impl Store {
    async fn delivery_page(&self, after: i64, limit: i64, unread: bool) -> Result<Value> {
        let rows: Vec<Delivery> = sqlx::query_as(
            "SELECT d.seq,d.cid,d.change_seq,d.bound_rev,d.title,(d.muted OR c.muted) AS muted,
                    d.due_at,d.visible_at,d.acked_at,d.popup_claimed_at,d.superseded_at,d.kind,d.payload
               FROM commitment_deliveries d JOIN commitments c ON c.id=d.cid
              WHERE c.source_removed=0 AND d.seq>?
                AND (NOT ? OR (d.acked_at IS NULL AND d.superseded_at IS NULL))
              ORDER BY d.seq LIMIT ?",
        )
        .bind(after.max(0))
        .bind(unread)
        .bind(limit.clamp(1, 100))
        .fetch_all(&self.pool)
        .await?;
        Ok(json!({"deliveries":rows}))
    }

    pub(crate) async fn commitment_deliveries(&self, after: i64, limit: i64) -> Result<Value> {
        self.delivery_page(after, limit, false).await
    }

    pub(crate) async fn unread_commitment_deliveries(
        &self,
        after: i64,
        limit: i64,
    ) -> Result<Value> {
        self.delivery_page(after, limit, true).await
    }

    pub(crate) async fn ack_commitment(&self, cid: &str, change_seq: i64) -> Result<Value> {
        let mut tx = self.write().await?;
        let (seq, acked): (i64, Option<i64>) = sqlx::query_as(
            "SELECT seq,acked_at FROM commitment_deliveries WHERE cid=? AND change_seq=?",
        )
        .bind(cid)
        .bind(change_seq)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Fault::missing("commitment delivery"))?;
        if acked.is_none() {
            sqlx::query("UPDATE commitment_deliveries SET acked_at=? WHERE seq=?")
                .bind(now())
                .bind(seq)
                .execute(&mut *tx)
                .await?;
            notify(&mut tx, cid, change_seq, seq).await?;
            self.commit(tx).await?;
        }
        Ok(json!({"ok":true}))
    }

    pub(crate) async fn claim_commitment_popup(&self, cid: &str, change_seq: i64) -> Result<Value> {
        // Claim once across windows, before invoking the platform. Failure to
        // display never implies ACK, and the card remains available locally.
        let mut tx = self.write().await?;
        let claimed = sqlx::query(
            "UPDATE commitment_deliveries SET popup_claimed_at=?
             WHERE cid=? AND change_seq=? AND popup_claimed_at IS NULL
               AND acked_at IS NULL AND superseded_at IS NULL AND muted=0
               AND EXISTS (SELECT 1 FROM commitments c
                 WHERE c.id=commitment_deliveries.cid AND c.rev=commitment_deliveries.bound_rev
                   AND (c.kind<>'reminder' OR c.state='posted')
                   AND c.source_removed=0 AND c.muted=0)",
        )
        .bind(now())
        .bind(cid)
        .bind(change_seq)
        .execute(&mut *tx)
        .await?
        .rows_affected()
            == 1;
        tx.commit().await?;
        Ok(json!({"claimed":claimed}))
    }
}
