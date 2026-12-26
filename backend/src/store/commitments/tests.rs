use crate::store::{
    Store,
    history::{Action, change},
    regressions::{assistant, claim, fresh, prompt},
};
use crate::types::Run;
use anyhow::Result;
use serde_json::{Value, json};

async fn begin(store: &Store, key: &str) -> Result<Run> {
    store
        .submit("top", prompt(key, "两分钟后提醒我看报告"))
        .await?;
    let run = claim(store).await?;
    store.apply_inputs(&run).await?;
    Ok(run)
}

fn request(key: &str) -> Value {
    json!({"request_id":key,"title":"看报告","delay_minutes":2,"part_key":"1"})
}

fn action(item: &Value, verb: &str) -> Value {
    json!({"request_id":verb,"action":verb,"expected_rev":item["rev"],
           "expected_change_seq":item["change_seq"]})
}

#[tokio::test]
async fn only_current_direct_inputs_can_authorize_distinct_reminders() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "one").await?;
    let create = |body| store.create_commitment(body, Some(&run));
    let first = create(request("original")).await?;
    assert_eq!(create(request("retry")).await?["id"], first["id"]);
    let mut conflicting = request("another");
    conflicting["title"] = json!("另一件事");
    assert!(create(conflicting).await.is_err());
    assistant(&store, &run, None).await?;
    assert!(store.finish_answer(&run).await?);

    let next = begin(&store, "two").await?;
    let mut wrong = request("wrong-owner");
    wrong["origin_input_seq"] = first["origin_input_seq"].clone();
    assert!(store.create_commitment(wrong, Some(&next)).await.is_err());
    let second = store.create_commitment(request("new"), Some(&next)).await?;
    assert_ne!(second["id"], first["id"]);
    store
        .steer(&next.id, "edit", prompt("ignored", "先等等").input)
        .await?;
    let mut new_part = request("pending");
    new_part["part_key"] = json!("2");
    assert!(
        store
            .create_commitment(new_part, Some(&next))
            .await
            .is_err()
    );
    assert_eq!(store.due_followups(i64::MAX).await?.len(), 2);
    Ok(())
}

#[tokio::test]
async fn rescheduling_replays_once_and_old_ack_cannot_swallow_the_next_card() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "one").await?;
    let first = store
        .create_commitment(request("create"), Some(&run))
        .await?;
    let id = first["id"].as_str().unwrap();
    let old = store.due_followups(i64::MAX).await?.remove(0);
    let mut edit = action(&first, "reschedule");
    edit["delay_minutes"] = json!(5);
    let saved = store.act_on_commitment(id, edit.clone(), None).await?;
    assert_eq!(
        store.act_on_commitment(id, edit, None).await?["rev"],
        saved["rev"]
    );
    // A replay of the first command must never undo a later reschedule.
    let replay = store
        .create_commitment(request("create"), Some(&run))
        .await?;
    assert_eq!(replay["id"], first["id"]);
    assert_eq!(store.commitment(id).await?["due_at"], saved["due_at"]);
    store.fire_followup(old.clone(), old.due_at).await?;
    assert!(store.due_followups(old.due_at).await?.is_empty());
    assert_eq!(store.commitment(id).await?["state"], "waiting");
    let timer = store.due_followups(i64::MAX).await?.remove(0);
    store.fire_followup(timer.clone(), timer.due_at - 1).await?;
    assert_eq!(
        store.commitment_deliveries(0, 10).await?["deliveries"],
        json!([])
    );
    store.fire_followup(timer.clone(), timer.due_at).await?;
    store.fire_followup(timer.clone(), timer.due_at).await?;
    let posted = store.commitment(id).await?;
    let seq = posted["change_seq"].as_i64().unwrap();
    assert_eq!(posted["state"], "posted");
    assert_eq!(
        store.commitments("active", 10, 0).await?["commitments"],
        json!([])
    );
    let (a, b) = tokio::join!(
        store.claim_commitment_popup(id, seq),
        store.claim_commitment_popup(id, seq)
    );
    assert_ne!(
        a?["claimed"].as_bool().unwrap(),
        b?["claimed"].as_bool().unwrap()
    );
    let mut snooze = action(&posted, "snooze");
    snooze["delay_minutes"] = json!(10);
    store.act_on_commitment(id, snooze, None).await?;
    let next = store.due_followups(i64::MAX).await?.remove(0);
    store.fire_followup(next.clone(), next.due_at).await?;
    store.ack_commitment(id, seq).await?;
    store.ack_commitment(id, seq).await?;
    let cards = store.commitment_deliveries(0, 10).await?;
    let cards = cards["deliveries"].as_array().unwrap();
    assert_eq!(cards.len(), 2);
    assert!(cards[0]["acked_at"].is_number());
    assert!(cards[1]["acked_at"].is_null());
    let messages = store.messages("top", None, 10).await?;
    assert_eq!(messages.len(), 3);
    for (message, card) in messages[1..].iter().zip(cards) {
        assert_eq!(card["payload"]["coordinator_message_seq"], message.seq);
        assert!(message.run_id.is_none());
        assert!(matches!(&message.item, crate::types::Item::Assistant { text, .. }
            if text.contains("到点提醒") && text.contains("看报告")));
    }
    assert!(store.notices(false, 10).await?.is_empty());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM runs")
            .fetch_one(&store.pool)
            .await?,
        1
    );
    Ok(())
}

#[tokio::test]
async fn upgrade_mirrors_unread_even_after_popup_claim_but_never_replays() -> Result<()> {
    let (temp, store) = fresh().await?;
    let run = begin(&store, "upgrade").await?;
    for part in 1..=3 {
        let mut req = request(&format!("create-{part}"));
        req["part_key"] = json!(part.to_string());
        store.create_commitment(req, Some(&run)).await?;
    }
    for timer in store.due_followups(i64::MAX).await? {
        store.fire_followup(timer.clone(), timer.due_at).await?;
    }
    // Recreate the previous version's three card-only deliveries.
    let mut tx = store.write().await?;
    sqlx::query("DELETE FROM messages WHERE seq IN
        (SELECT json_extract(payload,'$.coordinator_message_seq') FROM commitment_deliveries)")
        .execute(&mut *tx).await?;
    sqlx::query("UPDATE commitment_deliveries SET payload='{}',popup_claimed_at=1,
        acked_at=CASE WHEN seq=2 THEN 1 END, muted=(seq=3)")
        .execute(&mut *tx).await?;
    store.commit(tx).await?;
    let root = store.root.clone();
    store.pool.close().await;
    for _ in 0..2 {
        let reopened = Store::open(root.clone()).await?;
        let messages = reopened.messages("top", None, 10).await?;
        assert_eq!(messages.len(), 2);
        assert!(matches!(&messages[1].item, crate::types::Item::Assistant { text, .. }
            if text.contains("补发提醒") && text.contains("看报告")));
        let cards = reopened.commitment_deliveries(0, 10).await?;
        assert_eq!(cards["deliveries"][0]["popup_claimed_at"], 1);
        assert_eq!(cards["deliveries"][0]["payload"]["coordinator_message_seq"], messages[1].seq);
        reopened.pool.close().await;
    }
    drop(temp);
    Ok(())
}

#[tokio::test]
async fn deleted_reminder_bubble_stays_deleted_after_recovery() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "delete").await?;
    store.create_commitment(request("due"), Some(&run)).await?;
    assistant(&store, &run, None).await?;
    assert!(store.finish_answer(&run).await?);
    let timer = store.due_followups(i64::MAX).await?.remove(0);
    store.fire_followup(timer.clone(), timer.due_at).await?;
    let cards = store.unread_commitment_deliveries(0, 10).await?;
    let seq = cards["deliveries"][0]["payload"]["coordinator_message_seq"].as_i64().unwrap();
    let point = json!({"message":seq});
    let mut tx = store.write().await?;
    let delete = |confirmation: Value| {
        Action::Delete(serde_json::from_value(json!({
            "range":{"between":{"start":point,"end":point}}, "history_revision":0,
            "confirmation":confirmation
        })).unwrap())
    };
    let preview = change(&mut tx, "top", delete(Value::Null)).await?;
    if preview["confirmation"].is_string() {
        change(&mut tx, "top", delete(preview["confirmation"].clone())).await?;
    }
    super::recover_reminders(&mut tx).await?;
    store.commit(tx).await?;
    assert!(store.message("top", seq).await.is_err());
    assert_eq!(store.messages("top", None, 10).await?.len(), 2);
    assert_eq!(store.unread_commitment_deliveries(0, 10).await?, cards);
    Ok(())
}

#[tokio::test]
async fn concurrent_stop_and_fire_have_one_winner() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "one").await?;
    let first = store
        .create_commitment(request("create"), Some(&run))
        .await?;
    let id = first["id"].as_str().unwrap();
    let timer = store.due_followups(i64::MAX).await?.remove(0);
    let (stop, fire) = tokio::join!(
        store.act_on_commitment(id, action(&first, "stop"), None),
        store.fire_followup(timer.clone(), timer.due_at),
    );
    fire?;
    store.fire_followup(timer.clone(), timer.due_at).await?;
    let cards = store.commitment_deliveries(0, 10).await?;
    let count = cards["deliveries"].as_array().unwrap().len();
    let state = store.commitment(id).await?["state"].clone();
    match stop {
        Ok(_) => assert_eq!((state, count), (json!("closed"), 0)),
        Err(e) => {
            assert_eq!(e.code, "conflict");
            assert_eq!((state, count), (json!("posted"), 1));
        }
    }
    assert!(store.due_followups(i64::MAX).await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn full_queue_reuses_own_slot_and_rolls_back_failed_replacement() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "one").await?;
    let first = store
        .create_commitment(request("created"), Some(&run))
        .await?;
    let id = first["id"].as_str().unwrap();
    let timer = store.due_followups(i64::MAX).await?.remove(0);
    for _ in 0..31 {
        store
            .schedule_followup(&run, json!({"reason":"existing","delay_minutes":60}))
            .await?;
    }
    let mut extra = request("over-limit");
    extra["part_key"] = json!("2");
    assert!(store.create_commitment(extra, Some(&run)).await.is_err());
    let mut edit = action(&first, "reschedule");
    edit["delay_minutes"] = json!(10);
    sqlx::query(
        "CREATE TRIGGER fail_booking BEFORE INSERT ON responsibility_followups
                 BEGIN SELECT RAISE(ABORT,'booking failure'); END",
    )
    .execute(&store.pool)
    .await?;
    assert!(
        store
            .act_on_commitment(id, edit.clone(), None)
            .await
            .is_err()
    );
    sqlx::query("DROP TRIGGER fail_booking")
        .execute(&store.pool)
        .await?;
    assert_eq!(store.due_followups(timer.due_at).await?[0].id, timer.id);
    store.act_on_commitment(id, edit, None).await?;
    assert!(store.due_followups(timer.due_at).await?.is_empty());
    assert_eq!(
        store.commitments("all", 10, 0).await?["commitments"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    Ok(())
}

#[tokio::test]
async fn deleting_and_restoring_the_source_does_not_restore_scheduled_actions() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "one").await?;
    let first = store
        .create_commitment(request("created"), Some(&run))
        .await?;
    let timer = store.due_followups(i64::MAX).await?.remove(0);
    assistant(&store, &run, None).await?;
    assert!(store.finish_answer(&run).await?);
    let point = json!({"message":first["origin_message_seq"]});
    let delete = |confirmation: Value| {
        Action::Delete(
            serde_json::from_value(json!({
                "range":{"between":{"start":point,"end":point}},
                "history_revision":0,"confirmation":confirmation,
            }))
            .unwrap(),
        )
    };
    let mut tx = store.write().await?;
    let preview = change(&mut tx, "top", delete(Value::Null)).await?;
    let edit = change(&mut tx, "top", delete(preview["confirmation"].clone())).await?;
    store.commit(tx).await?;
    assert!(store.due_followups(i64::MAX).await?.is_empty());
    let mut tx = store.write().await?;
    let undo = Action::Undo(serde_json::from_value(json!({
        "batch_id":edit["batch_id"], "history_revision":1
    }))?);
    change(&mut tx, "top", undo).await?;
    store.commit(tx).await?;
    store.fire_followup(timer.clone(), timer.due_at).await?;
    assert_eq!(
        store.commitment_deliveries(0, 10).await?["deliveries"],
        json!([])
    );
    Ok(())
}

#[tokio::test]
async fn orphaned_local_timer_never_falls_through_to_model_recheck() -> Result<()> {
    let (_temp, store) = fresh().await?;
    sqlx::query(
        "INSERT INTO responsibility_followups
         (id,chat_id,due_at,reason,status,created_at,updated_at,purpose)
         VALUES('orphan','top',1,'local only','pending',0,0,'local_reminder')",
    )
    .execute(&store.pool)
    .await?;
    let timer = store.due_followups(2).await?.remove(0);
    store.fire_followup(timer, 2).await?;
    assert!(store.due_followups(2).await?.is_empty());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM runs")
            .fetch_one(&store.pool)
            .await?,
        0
    );
    assert!(store.messages("top", None, 10).await?.is_empty());
    assert!(store.notices(false, 10).await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn mute_posts_locally_without_claim_and_rewind_clears_derived_content() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "one").await?;
    let item = store.create_commitment(request("book"), Some(&run)).await?;
    let id = item["id"].as_str().unwrap();
    let muted = store
        .act_on_commitment(id, action(&item, "mute"), None)
        .await?;
    assert_eq!(muted["muted"], true);
    let timer = store.due_followups(i64::MAX).await?.remove(0);
    store.fire_followup(timer.clone(), timer.due_at).await?;
    let unread = store.unread_commitment_deliveries(0, 10).await?;
    assert_eq!(store.messages("top", None, 10).await?.len(), 1);
    let seq = unread["deliveries"][0]["change_seq"].as_i64().unwrap();
    assert_eq!(
        store.claim_commitment_popup(id, seq).await?["claimed"],
        false
    );
    assistant(&store, &run, None).await?;
    assert!(store.finish_answer(&run).await?);
    store
        .rewind_chat(
            "top",
            serde_json::from_value(json!({
                "target_message_seq":0,"mode":"conversation"
            }))?,
        )
        .await?;
    let deleted = store.commitment(id).await?;
    assert_eq!(deleted["state"], "closed");
    assert_eq!(deleted["source_removed"], true);
    assert_eq!(
        store.commitment_deliveries(0, 10).await?["deliveries"],
        json!([])
    );
    assert_eq!(
        store.claim_commitment_popup(id, seq).await?["claimed"],
        false
    );
    assert_eq!(
        store.unread_commitment_deliveries(0, 10).await?["deliveries"],
        json!([])
    );
    Ok(())
}

#[tokio::test]
async fn current_card_reply_holds_timer_and_report_cannot_create_new_reminder() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "one").await?;
    let item = store.create_commitment(request("book"), Some(&run)).await?;
    let timer = store.due_followups(i64::MAX).await?.remove(0);
    store
        .steer(&run.id, "reply", prompt("ignored", "停掉这条提醒").input)
        .await?;
    sqlx::query("UPDATE inputs SET commitment_ref=? WHERE run_id=? AND request_key='reply'")
        .bind(json!({"cid":item["id"],"bound_rev":1,"change_seq":1}).to_string())
        .bind(&run.id)
        .execute(&store.pool)
        .await?;
    store.fire_followup(timer.clone(), timer.due_at).await?;
    assert_eq!(store.due_followups(timer.due_at).await?.len(), 1);
    store.apply_inputs(&run).await?;
    store
        .act_on_commitment(
            item["id"].as_str().unwrap(),
            action(&item, "stop"),
            Some(&run),
        )
        .await?;
    store.fire_followup(timer.clone(), timer.due_at).await?;
    assert_eq!(
        store.commitment_deliveries(0, 10).await?["deliveries"],
        json!([])
    );
    let mut tx = store.write().await?;
    crate::store::inputs::enqueue(
        &mut tx,
        &run,
        "delegation-report:1",
        &json!({"type":"notice","text":"done"}).to_string(),
        false,
    )
    .await?;
    store.commit(tx).await?;
    store.apply_inputs(&run).await?;
    assert!(
        store
            .create_commitment(request("retried"), Some(&run))
            .await
            .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn upgrade_keeps_existing_model_followups_distinct() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "one").await?;
    let mut tx = store.write().await?;
    // Inside this disposable transaction restore the previous schema's exact
    // timer and input shape before inserting a pre-migration appointment.
    sqlx::raw_sql(
        "DROP TABLE commitment_deliveries; DROP TABLE commitment_links; DROP TABLE commitments;
        DROP INDEX IF EXISTS pending_card_edits;
        ALTER TABLE inputs DROP COLUMN commitment_ref;
        ALTER TABLE responsibility_followups DROP COLUMN purpose;
        INSERT INTO responsibility_followups (id,chat_id,due_at,reason,status,created_at,updated_at)
        VALUES ('old','top',50,'check','pending',0,0);
        ",
    )
    .execute(&mut *tx)
    .await?;
    // Other v25 changes already exist in this isolated store. Recreate
    // only the reminder tables through both real migration scripts.
    sqlx::raw_sql(include_str!("../schema_v24.sql")).execute(&mut *tx).await?;
    sqlx::raw_sql(include_str!("../schema_v25.sql")).execute(&mut *tx).await?;
    sqlx::query("CREATE INDEX pending_card_edits ON inputs(json_extract(commitment_ref,'$.cid'))
        WHERE commitment_ref IS NOT NULL AND rewound=0 AND user_authored=1").execute(&mut *tx).await?;
    store.commit(tx).await?;
    let legacy = store.due_followups(50).await?.remove(0);
    assert_eq!(legacy.purpose, "model_recheck");
    assert_eq!(legacy.reason, "check");
    store
        .create_commitment(request("local"), Some(&run))
        .await?;
    let pending = store.due_followups(i64::MAX).await?;
    assert_eq!(pending.len(), 2);
    assert_eq!(pending[1].purpose, "local_reminder");
    Ok(())
}
