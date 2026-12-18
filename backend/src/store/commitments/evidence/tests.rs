use crate::store::{
    CallStart, CommitmentRef, Store, ToolAccess,
    regressions::{claim, fresh, prompt},
};
use crate::types::{Call, Item, Run, now};
use anyhow::Result;
use serde_json::{Value, json};

struct Fixture {
    actor: Run,
    file: String,
    id: String,
    work: Value,
}

impl Fixture {
    async fn create(store: &Store, mode: &str, required: &[&str]) -> Result<Self> {
        let file = store
            .store_file(
                "top",
                None,
                "desktop.json".into(),
                None,
                br#"{"version":"build-654"}"#.to_vec(),
            )
            .await?;
        let mut input = prompt("origin", "核对桌面包与报告的版本");
        input.input.files.push(file.id.clone());
        store.submit("top", input).await?;
        let actor = claim(store).await?;
        store.apply_inputs(&actor).await?;
        let work = store
            .create_commitment(
                json!({
                    "kind":"work", "request_id":"track",
                    "title":"核对桌面包", "criteria":"确认版本",
                    "required":required, "criteria_mode":mode,
                    "valid_until":now()+60_000
                }),
                Some(&actor),
            )
            .await?;
        Ok(Self {
            actor,
            file: file.id,
            id: work["id"].as_str().unwrap().to_owned(),
            work,
        })
    }

    // Record a real read of a user-supplied attachment through the tool lifecycle.
    // The returned id is the store's internal id, distinct from the provider id.
    async fn read(&self, store: &Store, provider_id: &str, offset: usize) -> Result<String> {
        let args = json!({"file_id":self.file,"offset":offset});
        let call = Call {
            id: provider_id.into(),
            name: "read_attachment".into(),
            arguments: args.to_string(),
        };
        store
            .record_reply(
                &self.actor,
                &Item::Assistant {
                    text: String::new(),
                    calls: vec![call.clone()],
                    provider_items: vec![],
                },
                &[call],
                Value::Null,
            )
            .await?;
        let pending = store.next_call(&self.actor).await?.unwrap();
        let chat = store.chat("top").await?;
        assert!(matches!(
            store
                .start_call(
                    &self.actor,
                    &pending,
                    ToolAccess::Ordinary,
                    &chat.settings,
                    &args,
                    store.global_permissions().await?.full_access,
                )
                .await?,
            CallStart::Started
        ));
        let observed =
            crate::tools::attachments::read(store, &chat, "read_attachment", &args).await?;
        store.finish_call(&self.actor, &pending, &observed).await?;
        Ok(pending.id)
    }

    async fn verify(&self, store: &Store, item: &Value, slot: &str, call: &str) -> Result<Value> {
        Ok(store
            .verify_work(
                &self.actor,
                &self.id,
                item["rev"].as_i64().unwrap(),
                item["change_seq"].as_i64().unwrap(),
                slot,
                call,
            )
            .await?)
    }
}

#[tokio::test]
async fn two_reads_of_one_object_cannot_satisfy_two_requirements() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let f = Fixture::create(&store, "same_version", &["desktop", "desktop.json"]).await?;
    f.read(&store, "partial", 1).await?;
    for id in ["missing", "partial"] {
        assert!(f.verify(&store, &f.work, "desktop", id).await.is_err());
    }
    let internal = f.read(&store, "tampered", 0).await?;
    sqlx::query("UPDATE calls SET output=json_set(output,'$.text','changed') WHERE id=?")
        .bind(internal)
        .execute(&store.pool)
        .await?;
    assert!(
        f.verify(&store, &f.work, "desktop", "tampered")
            .await
            .is_err()
    );

    f.read(&store, "first", 0).await?;
    let first = f.verify(&store, &f.work, "desktop", "first").await?;
    assert_eq!(first["state"], "waiting");
    f.read(&store, "second", 0).await?;
    for id in ["first", "second"] {
        assert!(f.verify(&store, &first, "desktop.json", id).await.is_err());
    }
    assert_eq!(
        store.commitment(&f.id).await?["change_seq"],
        first["change_seq"]
    );
    assert_eq!(
        store.commitment_deliveries(0, 10).await?["deliveries"],
        json!([])
    );
    Ok(())
}

#[tokio::test]
async fn newer_input_invalidates_an_older_read_even_in_the_same_run() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let f = Fixture::create(&store, "verified", &["desktop"]).await?;
    f.read(&store, "old", 0).await?;
    store
        .steer(
            &f.actor.id,
            "clarify",
            prompt("extra", "重新读一遍再核验").input,
        )
        .await?;
    assert!(f.verify(&store, &f.work, "desktop", "old").await.is_err());
    store.apply_inputs(&f.actor).await?;
    assert!(f.verify(&store, &f.work, "desktop", "old").await.is_err());
    f.read(&store, "fresh", 0).await?;
    let verified = f.verify(&store, &f.work, "desktop", "fresh").await?;
    assert_eq!(verified["state"], "done");
    Ok(())
}

#[tokio::test]
async fn revising_a_plan_requires_new_reads_and_retired_evidence_cannot_cancel_the_new_plan()
-> Result<()> {
    let (_temp, store) = fresh().await?;
    let f = Fixture::create(&store, "user_accept", &["desktop"]).await?;
    let first_call = f.read(&store, "old-read", 0).await?;
    let previous = f.verify(&store, &f.work, "desktop", "old-read").await?;
    let revised = store
        .act_on_commitment(
            &f.id,
            json!({
                "request_id":"new-goal","action":"revise","title":"重新核验这一份包",
                "criteria":"确认新版","criteria_mode":"verified","required":["desktop"],
                "expected_rev":previous["rev"],"expected_change_seq":previous["change_seq"]
            }),
            None,
        )
        .await?;
    // Simulate two writes sharing a millisecond. IDs still isolate editions.
    sqlx::query(
        "UPDATE commitment_links SET created_at=0 WHERE cid=? AND role='dispatch' AND current=1",
    )
    .bind(&f.id)
    .execute(&store.pool)
    .await?;
    assert!(
        f.verify(&store, &revised, "desktop", "old-read")
            .await
            .is_err()
    );
    let mut tx = store.write().await?;
    sqlx::query("DELETE FROM calls WHERE id=?")
        .bind(first_call)
        .execute(&mut *tx)
        .await?;
    super::invalidate_missing(&mut tx).await?;
    store.commit(tx).await?;
    let current = store.commitment(&f.id).await?;
    assert_eq!(current["state"], "waiting");
    assert_eq!(current["rev"], revised["rev"]);
    assert!(
        store.commitment_deliveries(0, 10).await?["deliveries"][0]["payload"]["summary"].is_null()
    );
    f.read(&store, "new-read", 0).await?;
    let verified = f.verify(&store, &current, "desktop", "new-read").await?;
    assert_eq!(verified["state"], "done");
    Ok(())
}

#[tokio::test]
async fn missing_evidence_expires_once_at_the_deadline() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let f = Fixture::create(&store, "same_version", &["desktop", "report"]).await?;
    f.read(&store, "observed", 0).await?;
    let partial = f.verify(&store, &f.work, "desktop", "observed").await?;
    let deadline = partial["valid_until"].as_i64().unwrap();
    let mut tx = store.write().await?;
    super::expire(&mut tx, &f.id, deadline - 1).await?;
    assert_eq!(super::work(&mut tx, &f.id).await?.unwrap().state, "waiting");
    super::expire(&mut tx, &f.id, deadline).await?;
    super::expire(&mut tx, &f.id, deadline + 1).await?;
    store.commit(tx).await?;
    let expired = store.commitment(&f.id).await?;
    assert_eq!(expired["state"], "expired");
    assert!(expired["summary"].as_str().unwrap().contains("report"));
    let cards = store.commitment_deliveries(0, 10).await?;
    assert_eq!(cards["deliveries"].as_array().unwrap().len(), 1);
    assert_eq!(cards["deliveries"][0]["payload"]["outcome"], "expired");
    Ok(())
}

#[tokio::test]
async fn one_card_reply_can_confirm_two_versions_and_expiry_preserves_the_mismatch() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let mut f = Fixture::create(&store, "same_version", &["desktop", "report"]).await?;
    let report = store
        .store_file(
            "top",
            None,
            "report.json".into(),
            None,
            br#"{"version":"build-655"}"#.to_vec(),
        )
        .await?;
    let mut follow = prompt("extra", "用这份新报告核对版本").input;
    follow.files.push(report.id.clone());
    store
        .steer_with_reference(
            &f.actor.id,
            "extra",
            follow,
            Some(CommitmentRef {
                cid: f.id.clone(),
                bound_rev: 1,
                change_seq: 1,
            }),
        )
        .await?;
    store.apply_inputs(&f.actor).await?;
    f.read(&store, "verify-package", 0).await?;
    let first = f
        .verify(&store, &f.work, "desktop", "verify-package")
        .await?;
    f.file = report.id;
    f.read(&store, "verify-report", 0).await?;
    let mismatch = f.verify(&store, &first, "report", "verify-report").await?;
    assert_eq!(mismatch["state"], "needs_user");
    for version in ["build-654", "build-655"] {
        assert!(mismatch["summary"].as_str().unwrap().contains(version));
    }
    let before = store.commitment_deliveries(0, 10).await?;
    assert_eq!(before["deliveries"].as_array().unwrap().len(), 1);
    let mut tx = store.write().await?;
    super::expire(&mut tx, &f.id, mismatch["valid_until"].as_i64().unwrap()).await?;
    store.commit(tx).await?;
    let expired = store.commitment(&f.id).await?;
    assert_eq!(expired["state"], "expired");
    assert!(expired["summary"].as_str().unwrap().contains("build-655"));
    assert_eq!(store.commitment_deliveries(0, 10).await?, before);
    Ok(())
}

#[tokio::test]
async fn intervention_outside_a_card_reply_breaks_its_authority_even_after_reloading() -> Result<()>
{
    let (_temp, store) = fresh().await?;
    let mut f = Fixture::create(&store, "same_version", &["desktop", "report"]).await?;
    let report = store
        .store_file(
            "top",
            None,
            "report.json".into(),
            None,
            br#"{"version":"build-654"}"#.to_vec(),
        )
        .await?;
    let mut follow = prompt("extra", "继续核对版本").input;
    follow.files.push(report.id.clone());
    store
        .steer_with_reference(
            &f.actor.id,
            "extra",
            follow,
            Some(CommitmentRef {
                cid: f.id.clone(),
                bound_rev: 1,
                change_seq: 1,
            }),
        )
        .await?;
    store.apply_inputs(&f.actor).await?;
    f.read(&store, "verify-package", 0).await?;
    let first = f
        .verify(&store, &f.work, "desktop", "verify-package")
        .await?;
    let intervened = store
        .act_on_commitment(
            &f.id,
            json!({
                "request_id":"external","action":"mute",
                "expected_rev":first["rev"],"expected_change_seq":first["change_seq"]
            }),
            None,
        )
        .await?;
    f.file = report.id;
    f.read(&store, "verify-report", 0).await?;
    assert!(
        f.verify(&store, &intervened, "report", "verify-report")
            .await
            .is_err()
    );
    assert_eq!(store.commitment(&f.id).await?["state"], "waiting");
    Ok(())
}

#[tokio::test]
async fn ack_is_not_user_acceptance_and_lost_evidence_invalidates_the_result() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let f = Fixture::create(&store, "user_accept", &["desktop"]).await?;
    let mut tx = store.write().await?;
    assert!(super::accept(&mut tx, &f.id, now()).await.is_err());
    tx.rollback().await?;
    let internal = f.read(&store, "observed", 0).await?;
    let ready = f.verify(&store, &f.work, "desktop", "observed").await?;
    assert_eq!(ready["state"], "needs_user");
    // Neither a valid first result nor a user click may settle an incomplete set.
    let mut snapshot = store.pool.begin().await?;
    let mut work = super::work(&mut snapshot, &f.id).await?.unwrap();
    let slots = super::required(&mut snapshot, &work).await?;
    snapshot.commit().await?;
    assert!(super::complete(&work, &slots));
    work.sealed = false;
    assert!(!super::complete(&work, &slots));
    work.sealed = true;
    work.required_count = 2;
    assert!(!super::complete(&work, &slots));
    work.required_count = 0;
    assert!(!super::complete(&work, &[]));
    store
        .ack_commitment(&f.id, ready["change_seq"].as_i64().unwrap())
        .await?;
    let pending = store.commitment(&f.id).await?;
    assert_eq!(pending["state"], "needs_user");
    assert_eq!(pending["change_seq"], ready["change_seq"]);

    let accept = json!({
        "request_id":"accept-review", "action":"accept",
        "expected_rev":pending["rev"], "expected_change_seq":pending["change_seq"]
    });
    assert!(
        store
            .act_on_commitment(&f.id, accept.clone(), Some(&f.actor))
            .await
            .is_err()
    );
    let accepted = store.act_on_commitment(&f.id, accept.clone(), None).await?;
    assert_eq!(accepted["state"], "done");
    assert_eq!(
        store.act_on_commitment(&f.id, accept, None).await?,
        accepted
    );

    let mut tx = store.write().await?;
    sqlx::query("DELETE FROM calls WHERE id=?")
        .bind(internal)
        .execute(&mut *tx)
        .await?;
    super::invalidate_missing(&mut tx).await?;
    super::invalidate_missing(&mut tx).await?;
    store.commit(tx).await?;
    let removed = store.commitment(&f.id).await?;
    assert_eq!(removed["state"], "closed");
    assert!(!removed.to_string().contains("build-654"));
    assert!(
        !store
            .commitment_deliveries(0, 10)
            .await?
            .to_string()
            .contains("build-654")
    );
    Ok(())
}
