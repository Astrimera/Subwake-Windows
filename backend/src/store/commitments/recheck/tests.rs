use crate::files::{File, Upload};
use crate::store::{
    CallStart, CommitmentRef, NewChat, Store, ToolAccess,
    history::{Action, change},
    regressions::{assistant, claim, fresh, prompt},
};
use crate::types::{Call, Item, Run, now};
use anyhow::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

const NAME: &str = "report.json";

async fn upload(store: &Store, version: &str) -> Result<File> {
    let data = json!({"version":version}).to_string();
    Ok(store
        .upload(
            "top",
            Upload {
                name: NAME.into(),
                data_base64: STANDARD.encode(data),
            },
        )
        .await?)
}

async fn begin(store: &Store) -> Result<(Run, File, Value)> {
    let file = upload(store, "v1").await?;
    let mut request = prompt("origin", "一分钟后核对这份报告，十五分钟后停止跟进。");
    request.input.files.push(file.id.clone());
    store.submit("top", request).await?;
    let run = claim(store).await?;
    store.apply_inputs(&run).await?;
    let item = store
        .create_commitment(
            json!({
                "request_id":"work", "kind":"work", "title":"核对报告",
                "criteria":"读取原始报告", "required":[NAME], "criteria_mode":"verified",
                "notify_policy":"completion", "valid_until":now()+900_000
            }),
            Some(&run),
        )
        .await?;
    Ok((run, file, item))
}

fn request(item: &Value, file_id: &str) -> Value {
    json!({
        "delay_minutes":1, "reason":"核对用户提供的原始报告",
        "commitment":{
            "cid":item["id"], "bound_rev":item["rev"], "change_seq":item["change_seq"],
            "dispatch_id":NAME, "file_id":file_id
        }
    })
}

fn reference(item: &Value) -> Result<CommitmentRef> {
    Ok(serde_json::from_value(json!({
        "cid":item["id"], "bound_rev":item["rev"], "change_seq":item["change_seq"]
    }))?)
}

async fn finish(store: &Store, run: &Run) -> Result<()> {
    assistant(store, run, None).await?;
    assert!(store.finish_answer(run).await?);
    Ok(())
}

async fn booked(store: &Store) -> Result<(File, Value, i64)> {
    let (run, file, item) = begin(store).await?;
    let receipt = store
        .schedule_work_recheck(&run, "book", request(&item, &file.id))
        .await?;
    finish(store, &run).await?;
    let current = store.commitment(item["id"].as_str().unwrap()).await?;
    Ok((file, current, receipt["due_at"].as_i64().unwrap()))
}

async fn pending(store: &Store) -> Result<i64> {
    Ok(sqlx::query_scalar(
        "SELECT COUNT(*) FROM commitment_links WHERE role='recheck' AND current=1",
    )
    .fetch_one(&store.pool)
    .await?)
}

async fn expect_blocked(store: &Store, item: &Value, at: i64) -> Result<()> {
    let cid = item["id"].as_str().unwrap();
    store.poll_work_rechecks(at).await?;
    let after = store.commitment(cid).await?;
    assert_eq!(after["state"], "needs_user");
    assert_ne!(after["dispatches"][0]["verdict"], "verified");
    assert_eq!(pending(store).await?, 0);
    store.poll_work_rechecks(at + 1).await?;
    let cards = store.commitment_deliveries(0, 10).await?;
    assert_eq!(cards["deliveries"].as_array().unwrap().len(), 1);
    assert_eq!(cards["deliveries"][0]["payload"]["outcome"], "blocked");
    Ok(())
}

#[tokio::test]
async fn read_recheck_is_durable_and_single_use_without_a_model_or_notice() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let (run, file, item) = begin(&store).await?;
    let cid = item["id"].as_str().unwrap();
    let args = request(&item, &file.id);
    let receipt = store
        .schedule_work_recheck(&run, "book", args.clone())
        .await?;
    assert_eq!(
        store.schedule_work_recheck(&run, "book", args).await?,
        receipt
    );
    assert_eq!(pending(&store).await?, 1);
    let at = receipt["due_at"].as_i64().unwrap();
    assert_eq!(store.commitment(cid).await?["next_check_at"], at);
    finish(&store, &run).await?;

    // Re-open the temporary database with a fresh scheduler.
    let path = store.root.clone();
    store.pool.close().await;
    let store = Store::open(path).await?;
    store.poll_work_rechecks(at - 1).await?;
    assert_eq!(pending(&store).await?, 1);
    assert_ne!(store.commitment(cid).await?["state"], "done");
    let (a, b) = tokio::join!(store.poll_work_rechecks(at), store.poll_work_rechecks(at));
    a?;
    b?;
    let done = store.commitment(cid).await?;
    assert_eq!(done["state"], "done");
    assert!(done["next_check_at"].is_null());
    let proof = &done["dispatches"][0];
    assert_eq!(proof["verdict"], "verified");
    assert_eq!(proof["evidence_kind"], "file");
    assert_eq!(proof["evidence_id"], file.id);
    assert_eq!(proof["version"], "v1");
    store.poll_work_rechecks(at + 1).await?;
    assert_eq!(store.commitment(cid).await?, done);
    assert_eq!(pending(&store).await?, 0);
    let cards = store.commitment_deliveries(0, 10).await?;
    assert_eq!(cards["deliveries"].as_array().unwrap().len(), 1);
    assert_eq!(cards["deliveries"][0]["cid"], cid);
    assert!(store.notices(false, 10).await?.is_empty());
    assert_eq!(store.messages("top", None, 10).await?.len(), 2);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM runs")
            .fetch_one(&store.pool)
            .await?,
        1
    );
    Ok(())
}

#[tokio::test]
async fn same_name_or_a_stale_slot_cannot_authorize_a_recheck() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let (run, file, item) = begin(&store).await?;
    let unrelated = upload(&store, "v2").await?;
    let valid = request(&item, &file.id);
    let mut wrong_slot = valid.clone();
    wrong_slot["commitment"]["dispatch_id"] = json!("other.json");
    let mut stale = valid.clone();
    stale["commitment"]["bound_rev"] = json!(99);
    let mut late = valid;
    late["delay_minutes"] = json!(16);
    for (index, args) in [request(&item, &unrelated.id), wrong_slot, stale, late]
        .into_iter()
        .enumerate()
    {
        assert!(
            store
                .schedule_work_recheck(&run, &format!("bad-{index}"), args)
                .await
                .is_err(),
            "unexpected recheck for case {index}"
        );
    }
    assert_eq!(pending(&store).await?, 0);
    finish(&store, &run).await?;
    store.submit("top", prompt("other", "聊点别的")).await?;
    let other = claim(&store).await?;
    store.apply_inputs(&other).await?;
    assert!(
        store
            .schedule_work_recheck(&other, "unrelated", request(&item, &file.id))
            .await
            .is_err()
    );
    assert_eq!(pending(&store).await?, 0);
    Ok(())
}

#[tokio::test]
async fn future_artifact_name_must_resolve_once_in_the_bound_run() -> Result<()> {
    for copies in 0..=2 {
        let (_temp, store) = fresh().await?;
        // The coordinator already owns a file with the same name.
        let (top, original, item) = begin(&store).await?;
        let cid = item["id"].as_str().unwrap();
        let target = store.create_chat(NewChat::default()).await?;
        let binding = json!({
            "cid":cid, "bound_rev":item["rev"], "change_seq":item["change_seq"],
            "dispatch_id":NAME
        });
        let body = json!({"chat_id":target.id, "text":"发布报告", "forward_user_message":false});
        let mut args = body.clone();
        args["commitment"] = binding.clone();
        let calls = [Call {
            id: "send".into(),
            name: "follow_up_chat".into(),
            arguments: args.to_string(),
        }];
        let reply = Item::Assistant {
            text: String::new(),
            calls: calls.to_vec(),
            provider_items: vec![],
        };
        store
            .record_reply(&top, &reply, &calls, Value::Null)
            .await?;
        let call = store.next_call(&top).await?.unwrap();
        let settings = store.chat("top").await?.settings;
        assert!(matches!(
            store
                .start_call(&top, &call, ToolAccess::Ordinary, &settings, &args, false)
                .await?,
            CallStart::Started
        ));
        let binding = serde_json::from_value(binding)?;
        let sent = store
            .follow_up_chat_bound(
                &top,
                &call.id,
                serde_json::from_value(body)?,
                Some(&binding),
            )
            .await?;
        store.finish_call(&top, &call, &sent).await?;
        let mut check = request(&store.commitment(cid).await?, &original.id);
        assert!(
            store
                .schedule_work_recheck(&top, "wrong-origin", check.clone())
                .await
                .is_err()
        );
        check["commitment"]
            .as_object_mut()
            .unwrap()
            .remove("file_id");
        check["commitment"]["file_name"] = json!(NAME);
        let receipt = store.schedule_work_recheck(&top, "future", check).await?;
        finish(&store, &top).await?;
        let child = claim(&store).await?;
        assert_eq!(sent["run_id"], child.id);
        store.apply_inputs(&child).await?;
        let mut file_id = None;
        for i in 0..copies {
            let contents = json!({"version":format!("build-{i}")})
                .to_string()
                .into_bytes();
            file_id = Some(
                store
                    .store_file(
                        &target.id,
                        Some(&child.id),
                        NAME.into(),
                        Some(NAME.into()),
                        contents,
                    )
                    .await?
                    .id,
            );
        }
        store
            .poll_work_rechecks(receipt["due_at"].as_i64().unwrap())
            .await?;
        let result = store.commitment(cid).await?;
        let slot = &result["dispatches"][0];
        if copies == 1 {
            assert_eq!(result["state"], "done");
            assert_eq!(slot["evidence_id"], file_id.unwrap());
            assert_eq!(slot["version"], "build-0");
        } else {
            assert_eq!(result["state"], "needs_user");
            assert_ne!(slot["verdict"], "verified");
        }
        assert_eq!(pending(&store).await?, 0);
    }
    Ok(())
}

#[tokio::test]
async fn pending_card_reply_takes_priority_over_a_due_read() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let (_, current, at) = booked(&store).await?;
    let cid = current["id"].as_str().unwrap();
    store
        .submit_with_reference(
            "top",
            prompt("stop-reply", "取消核对。"),
            Some(reference(&current)?),
        )
        .await?;
    store.poll_work_rechecks(at).await?;
    assert_eq!(store.commitment(cid).await?, current);
    let change = claim(&store).await?;
    store.apply_inputs(&change).await?;
    store
        .act_on_commitment(
            cid,
            json!({
                "request_id":"cancel","action":"stop","expected_rev":current["rev"],
                "expected_change_seq":current["change_seq"]
            }),
            Some(&change),
        )
        .await?;
    finish(&store, &change).await?;
    store.poll_work_rechecks(at + 1).await?;
    let stopped = store.commitment(cid).await?;
    assert_eq!(stopped["state"], "closed");
    assert_ne!(stopped["dispatches"][0]["verdict"], "verified");
    assert_eq!(pending(&store).await?, 0);
    Ok(())
}

#[tokio::test]
async fn work_checks_share_the_limit_with_ordinary_followups() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let (run, file, item) = begin(&store).await?;
    for _ in 0..31 {
        store
            .schedule_followup(&run, json!({"reason":"existing","delay_minutes":30}))
            .await?;
    }
    let args = request(&item, &file.id);
    let receipt = store
        .schedule_work_recheck(&run, "last", args.clone())
        .await?;
    assert_eq!(
        store.schedule_work_recheck(&run, "last", args).await?,
        receipt
    );
    assert!(
        store
            .schedule_followup(&run, json!({"reason":"overflow","delay_minutes":30}))
            .await
            .is_err()
    );
    assert_eq!(pending(&store).await?, 1);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM responsibility_followups WHERE status='pending'"
        )
        .fetch_one(&store.pool)
        .await?,
        31
    );
    Ok(())
}

#[tokio::test]
async fn modified_attachment_bytes_cannot_satisfy_an_existing_binding() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let (file, item, at) = booked(&store).await?;
    // Preserve the name, ID, byte count and valid JSON shape. Only the digest differs.
    let replacement = json!({"version":"v2"}).to_string();
    assert_eq!(replacement.len() as i64, file.bytes);
    std::fs::write(store.attachment_path(&file), replacement)?;
    expect_blocked(&store, &item, at).await
}

#[tokio::test]
async fn current_role_is_consulted_after_scheduling() -> Result<()> {
    let (temp, store) = fresh().await?;
    let (_, item, at) = booked(&store).await?;
    let path = temp.path().join("no-attachments.toml");
    std::fs::write(&path, "disallowed_tools = ['read_attachment']\n")?;
    let role = store
        .import_role(serde_json::from_value(json!({"file":path}))?)
        .await?;
    store
        .change_chat(
            "top",
            serde_json::from_value(json!({
                "settings":{"role_id":role.id}
            }))?,
        )
        .await?;
    expect_blocked(&store, &item, at).await
}

#[tokio::test]
async fn superseded_and_expired_rechecks_cannot_supply_new_evidence() -> Result<()> {
    for action in ["stop", "revise", "expire"] {
        let (_temp, store) = fresh().await?;
        let (_, item, mut at) = booked(&store).await?;
        let cid = item["id"].as_str().unwrap();
        if action == "expire" {
            at = item["valid_until"].as_i64().unwrap();
        } else {
            let mut args = json!({
                "request_id":action,"action":action,"expected_rev":item["rev"],
                "expected_change_seq":item["change_seq"],
            });
            if action == "revise" {
                args["title"] = json!("重新核对报告");
                args["criteria"] = json!("仅核对新版报告");
                args["required"] = json!([NAME]);
                args["valid_until"] = item["valid_until"].clone();
            }
            store.act_on_commitment(cid, args, None).await?;
        }
        store.poll_work_rechecks(at).await?;
        let after = store.commitment(cid).await?;
        match action {
            "stop" => assert_eq!(after["state"], "closed"),
            "expire" => assert_eq!(after["state"], "expired"),
            _ => {
                assert_ne!(after["rev"], item["rev"]);
                assert_ne!(after["state"], "done");
            }
        }
        assert_ne!(after["dispatches"][0]["verdict"], "verified");
        assert_eq!(pending(&store).await?, 0);
    }
    Ok(())
}

async fn remove_booking_source(already_checked: bool) -> Result<()> {
    let (_temp, store) = fresh().await?;
    let (run, _, item) = begin(&store).await?;
    let cid = item["id"].as_str().unwrap();
    finish(&store, &run).await?;
    // The later message owns the only reference to this exact attachment.
    let file = upload(&store, "later-version-734").await?;
    let mut message = prompt("next", "现在预约一分钟后读这份报告。");
    message.input.files.push(file.id.clone());
    store
        .submit_with_reference("top", message, Some(reference(&item)?))
        .await?;
    let run = claim(&store).await?;
    store.apply_inputs(&run).await?;
    let receipt = store
        .schedule_work_recheck(&run, "book", request(&item, &file.id))
        .await?;
    let at = receipt["due_at"].as_i64().unwrap();
    if already_checked {
        // The reply that booked this read is still in progress. It must not
        // count as a later request to edit the same commitment.
        store.poll_work_rechecks(at).await?;
        let checked = store.commitment(cid).await?;
        assert_eq!(checked["state"], "done");
        assert_eq!(checked["dispatches"][0]["version"], "later-version-734");
    }
    finish(&store, &run).await?;
    let seq: i64 =
        sqlx::query_scalar("SELECT message_seq FROM inputs WHERE run_id=? AND user_authored=1")
            .bind(&run.id)
            .fetch_one(&store.pool)
            .await?;
    let point = json!({"message":seq});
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
    assert_eq!(pending(&store).await?, 0);
    let mut tx = store.write().await?;
    let undo = Action::Undo(serde_json::from_value(json!({
        "batch_id":edit["batch_id"], "history_revision":1
    }))?);
    change(&mut tx, "top", undo).await?;
    store.commit(tx).await?;
    store.poll_work_rechecks(at + 1).await?;
    assert_eq!(pending(&store).await?, 0);
    let after = store.commitment(cid).await?;
    // A pending appointment can be retired independently. Once published,
    // the work's only evidence also depends on the deleted message.
    assert_eq!(after["source_removed"], already_checked);
    assert_ne!(after["state"], "done");
    assert_ne!(after["dispatches"][0]["verdict"], "verified");
    assert!(!after.to_string().contains("later-version-734"));
    assert_eq!(
        store.commitment_deliveries(0, 10).await?["deliveries"],
        json!([])
    );
    Ok(())
}

#[tokio::test]
async fn undoing_deletion_does_not_restore_a_separate_recheck_authorization() -> Result<()> {
    remove_booking_source(false).await
}

#[tokio::test]
async fn removing_the_quoted_upload_also_invalidates_the_result_and_card() -> Result<()> {
    remove_booking_source(true).await
}
