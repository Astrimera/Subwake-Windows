use super::Binding;
use crate::store::{
    CallStart, NewChat, PendingCall, Store, ToolAccess,
    regressions::{assistant, claim, fresh, prompt},
};
use crate::types::{Call, Item, Run, id};
use anyhow::Result;
use serde_json::{Value, json};

async fn work(store: &Store, slots: &[&str], project: Option<&str>) -> Result<(Run, Value)> {
    store
        .submit("top", prompt("start", "核对项目交付物"))
        .await?;
    let top = claim(store).await?;
    store.apply_inputs(&top).await?;
    let item = store
        .create_commitment(
            json!({
                "request_id":"register", "kind":"work", "title":"交付物核对",
                "criteria":"每项都取得实际产物", "required":slots, "scope_id":project
            }),
            Some(&top),
        )
        .await?;
    Ok((top, item))
}

fn binding(item: &Value, slot: &str) -> Value {
    json!({
        "cid":item["id"], "bound_rev":item["rev"], "change_seq":item["change_seq"],
        "dispatch_id":slot
    })
}

async fn batch(store: &Store, run: &Run, name: &str, args: &[Value]) -> Result<()> {
    let calls: Vec<_> = args
        .iter()
        .map(|body| Call {
            id: id(),
            name: name.into(),
            arguments: body.to_string(),
        })
        .collect();
    let reply = Item::Assistant {
        text: String::new(),
        calls: calls.clone(),
        provider_items: vec![],
    };
    store.record_reply(run, &reply, &calls, Value::Null).await?;
    Ok(())
}

async fn start(store: &Store, top: &Run) -> Result<(PendingCall, Value, Binding)> {
    let call = store.next_call(top).await?.expect("queued dispatch");
    let mut args: Value = serde_json::from_str(&call.call.arguments)?;
    let settings = store.chat("top").await?.settings;
    assert!(matches!(
        store
            .start_call(top, &call, ToolAccess::Ordinary, &settings, &args, false)
            .await?,
        CallStart::Started
    ));
    let link = serde_json::from_value(args.as_object_mut().unwrap().remove("commitment").unwrap())?;
    Ok((call, args, link))
}

#[tokio::test]
async fn two_slots_on_one_active_run_have_distinct_inputs_and_no_shared_proof() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let target = store.create_chat(NewChat::default()).await?;
    let (top, item) = work(&store, &["desktop", "report"], None).await?;
    let cid = item["id"].as_str().unwrap();
    let args = ["desktop", "report"].map(|slot| {
        json!({
            "chat_id":target.id, "text":slot, "forward_user_message":false,
            "commitment":binding(&item, slot)
        })
    });
    batch(&store, &top, "follow_up_chat", &args).await?;
    let mut outcomes = Vec::new();
    for (i, slot) in ["desktop", "report"].into_iter().enumerate() {
        let (call, body, link) = start(&store, &top).await?;
        let output = store
            .follow_up_chat_bound(&top, &call.id, serde_json::from_value(body)?, Some(&link))
            .await?;
        store.finish_call(&top, &call, &output).await?;
        assert_eq!(output["steered"], i == 1);
        let inputs = store.inputs(&target.id, None, 10).await?;
        assert_eq!(inputs.len(), i + 1);
        let bound: (String, i64, String, String) = sqlx::query_as(
            "SELECT call_id,target_input_seq,target_run_id,task_id FROM commitment_links
             WHERE cid=? AND dispatch_id=? AND role='dispatch' AND current=1",
        )
        .bind(cid)
        .bind(slot)
        .fetch_one(&store.pool)
        .await?;
        assert_eq!(bound.0, call.id);
        assert_eq!(bound.1, inputs[i].seq);
        assert_eq!(bound.2, output["run_id"]);
        assert_eq!(bound.3, output["task_id"]);
        outcomes.push(output);
    }
    assert_eq!(outcomes[0]["run_id"], outcomes[1]["run_id"]);
    assert_eq!(outcomes[0]["task_id"], outcomes[1]["task_id"]);

    // This turn has no ordinary child reports to wait for. A local delivery
    // must not strand the coordinator in waiting_workers.
    assistant(&store, &top, None).await?;
    assert!(store.finish_answer(&top).await?);
    assert_eq!(store.run(&top.id).await?.state, "succeeded");
    let child = claim(&store).await?;
    store.apply_inputs(&child).await?;
    assistant(&store, &child, None).await?;
    assert!(store.finish_answer(&child).await?);
    assert_eq!(
        store.task(child.task_id.as_deref().unwrap()).await?.state,
        "completed"
    );
    // Reproduce an outstanding report at recovery. The recovery path has
    // only the durable report and its binding, not the live dispatch call.
    let recovered = sqlx::query(
        "UPDATE delegation_reports SET delivered_at=NULL
         WHERE child_run_id=? AND report_key='final'",
    )
    .bind(&child.id)
    .execute(&store.pool)
    .await?;
    assert_eq!(recovered.rows_affected(), 1);
    store.deliver_pending_reports().await?;
    store.deliver_pending_reports().await?;
    assert_eq!(store.inputs("top", None, 10).await?.len(), 1);
    assert_eq!(store.runs(Some("top"), None, 10).await?.len(), 1);
    let after = store.commitment(cid).await?;
    assert_ne!(after["state"], "done");
    let slots = after["dispatches"].as_array().unwrap();
    assert_eq!(slots.len(), 2);
    assert!(slots.iter().all(|slot| slot["verdict"] != "verified"));
    Ok(())
}

#[tokio::test]
async fn rejected_binding_rolls_back_receiver_input_task_and_run() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let root = tempfile::tempdir()?;
    let project = store
        .create_project("fixture".into(), root.path().display().to_string())
        .await?;
    let target = store
        .create_chat(NewChat {
            project_id: Some(project.id.clone()),
            ..Default::default()
        })
        .await?;
    let other = store.create_chat(NewChat::default()).await?;
    let (top, item) = work(&store, &["desktop"], Some(&project.id)).await?;
    let mut wrong_rev = binding(&item, "desktop");
    wrong_rev["bound_rev"] = json!(item["rev"].as_i64().unwrap() + 1);
    for (chat, link) in [
        (&target.id, wrong_rev),
        (&target.id, binding(&item, "missing")),
        (&other.id, binding(&item, "desktop")),
    ] {
        let args = json!({"chat_id":chat, "commitment":link});
        batch(&store, &top, "follow_up_chat", &[args]).await?;
        let (call, body, binding) = start(&store, &top).await?;
        let result = store
            .follow_up_chat_bound(
                &top,
                &call.id,
                serde_json::from_value(body)?,
                Some(&binding),
            )
            .await;
        assert!(result.is_err());
        store.finish_call(&top, &call, &json!({"ok":false})).await?;
        assert!(store.inputs(chat, None, 10).await?.is_empty());
        assert!(store.runs(Some(chat), None, 10).await?.is_empty());
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM tasks")
                .fetch_one(&store.pool)
                .await?,
            0
        );
    }
    Ok(())
}

#[tokio::test]
async fn restart_after_enqueue_recovers_the_exact_chat_dispatch_without_resending() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let target = store.create_chat(NewChat::default()).await?;
    let (top, item) = work(&store, &["report"], None).await?;
    let args = json!({"chat_id":target.id,"commitment":binding(&item,"report")});
    batch(&store, &top, "follow_up_chat", &[args]).await?;
    let (call, body, link) = start(&store, &top).await?;
    let out = store
        .follow_up_chat_bound(&top, &call.id, serde_json::from_value(body)?, Some(&link))
        .await?;
    let receipt = link.receipt(&store, &call.id).await?;
    // Omit finish_call to exercise the crash between the two transactions.
    store.recover().await?;
    store.recover().await?;
    let recovered: String =
        sqlx::query_scalar("SELECT output FROM calls WHERE id=? AND state='done'")
            .bind(&call.id)
            .fetch_one(&store.pool)
            .await?;
    let recovered: Value = serde_json::from_str(&recovered)?;
    assert_eq!(recovered["recovered"], true);
    assert_eq!(recovered["forwarded_verbatim"], true);
    assert_eq!(recovered["run_id"], out["run_id"]);
    assert_eq!(recovered["commitment"], receipt);
    assert_eq!(store.inputs(&target.id, None, 10).await?.len(), 1);
    assert_eq!(store.run(&top.id).await?.state, "queued");
    Ok(())
}

#[tokio::test]
async fn bound_and_ordinary_work_do_not_steal_each_others_delivery_route() -> Result<()> {
    let (_tmp, store) = fresh().await?;
    let ordinary = store.create_chat(NewChat::default()).await?;
    let local = store.create_chat(NewChat::default()).await?;
    let (top, item) = work(&store, &["report"], None).await?;
    let unbound = |chat: &str| {
        serde_json::from_value(
            json!({"chat_id":chat,"text":"regular","forward_user_message":false}),
        )
    };
    let original = store
        .follow_up_chat(&top, &id(), unbound(&ordinary.id)?)
        .await?;
    for (chat, expected) in [(&ordinary, false), (&local, true)] {
        let args = json!({"chat_id":chat.id,"commitment":binding(&item,"report")});
        batch(&store, &top, "follow_up_chat", &[args]).await?;
        let (call, body, link) = start(&store, &top).await?;
        let outcome = store
            .follow_up_chat_bound(&top, &call.id, serde_json::from_value(body)?, Some(&link))
            .await;
        assert_eq!(outcome.is_ok(), expected);
        store
            .finish_call(&top, &call, &outcome.unwrap_or(json!({"ok":false})))
            .await?;
    }
    assert!(
        store
            .follow_up_chat(&top, &id(), unbound(&local.id)?)
            .await
            .is_err()
    );
    assert_eq!(store.inputs(&ordinary.id, None, 10).await?.len(), 1);
    assert_eq!(store.inputs(&local.id, None, 10).await?.len(), 1);
    assistant(&store, &top, None).await?;
    assert!(store.finish_answer(&top).await?);
    assert_eq!(store.run(&top.id).await?.state, "waiting_workers");
    let worker = claim(&store).await?;
    assert_eq!(worker.id, original["run_id"]);
    store.apply_inputs(&worker).await?;
    assistant(&store, &worker, None).await?;
    assert!(store.finish_answer(&worker).await?);
    assert_eq!(store.run(&top.id).await?.state, "queued");
    Ok(())
}

#[tokio::test]
async fn explicit_continuation_replaces_one_report_without_claiming_its_late_replay() -> Result<()>
{
    let (_tmp, store) = fresh().await?;
    let target = store.create_chat(NewChat::default()).await?;
    let (top, item) = work(&store, &["report"], None).await?;
    let cid = item["id"].as_str().unwrap();
    let args = json!({"chat_id":target.id,"commitment":binding(&item,"report")});
    batch(&store, &top, "follow_up_chat", &[args]).await?;
    let (call, body, link) = start(&store, &top).await?;
    let out = store
        .follow_up_chat_bound(&top, &call.id, serde_json::from_value(body)?, Some(&link))
        .await?;
    store.finish_call(&top, &call, &out).await?;
    let task = out["task_id"].as_str().unwrap();
    let child = claim(&store).await?;
    store.apply_inputs(&child).await?;
    assistant(&store, &child, None).await?;
    assert!(store.finish_answer(&child).await?);
    let reported = store.commitment(cid).await?;
    assert_eq!(reported["dispatches"][0]["verdict"], "reported");

    let args = json!({"task_id":task,"text":"重新核验","commitment":binding(&reported,"report")});
    batch(&store, &top, "follow_up_task", &[args]).await?;
    let (retry, _, link) = start(&store, &top).await?;
    let request = prompt(&format!("agent-followup:{}", retry.id), "重新核验");
    let new = store
        .follow_up_task_bound(Some(&top), task, request, false, Some(&link))
        .await?;
    assert_ne!(child.id, new.id);
    store
        .finish_call(&top, &retry, &json!({"ok":true,"run":new}))
        .await?;
    let refreshed = store.commitment(cid).await?;
    assert_eq!(refreshed["dispatches"].as_array().unwrap().len(), 1);
    assert_eq!(refreshed["dispatches"][0]["target_run_id"], new.id);
    assert!(refreshed["dispatches"][0]["verdict"].is_null());
    sqlx::query("UPDATE delegation_reports SET delivered_at=NULL WHERE child_run_id=?")
        .bind(&child.id)
        .execute(&store.pool)
        .await?;
    store.deliver_pending_reports().await?;
    assert_eq!(store.commitment(cid).await?, refreshed);
    assert_eq!(store.inputs("top", None, 10).await?.len(), 1);
    Ok(())
}

#[tokio::test]
async fn reviewed_artifact_is_bound_to_its_expected_run_once() -> Result<()> {
    review_artifact(false).await
}

#[tokio::test]
async fn card_reply_can_review_its_artifact_while_an_unrelated_approval_cannot_race_it()
-> Result<()> {
    review_artifact(true).await
}

async fn review_artifact(quoted: bool) -> Result<()> {
    let (_temp, store) = fresh().await?;
    let root = tempfile::tempdir()?;
    let project = store
        .create_project("fixture".into(), root.path().display().to_string())
        .await?;
    let (top, item) = work(&store, &["report"], Some(&project.id)).await?;
    let cid = item["id"].as_str().unwrap();
    let args = json!({
        "title":"Report", "brief":"Publish report.txt", "read_only":true,
        "project_id":project.id, "artifacts":["report.txt"], "commitment":binding(&item, "report")
    });
    batch(&store, &top, "delegate_task", &[args]).await?;
    let (call, mut body, link) = start(&store, &top).await?;
    body["request_id"] = json!(format!("tool:{}", call.id));
    let task = store
        .delegate_bound(
            "top",
            Some(&top),
            serde_json::from_value(body)?,
            Some(&link),
        )
        .await?;
    store
        .finish_call(&top, &call, &json!({"ok":true,"task":task}))
        .await?;
    let child = claim(&store).await?;
    store.apply_inputs(&child).await?;
    store
        .store_file(
            &child.chat_id,
            Some(&child.id),
            "report.txt".into(),
            Some("report.txt".into()),
            b"fixture".to_vec(),
        )
        .await?;
    assistant(&store, &child, None).await?;
    assert!(store.finish_answer(&child).await?);
    assert!(
        store
            .review_task(&task.id, &top.id, None, "wrong run")
            .await
            .is_err()
    );
    let before = store.commitment(cid).await?;
    assert_ne!(before["state"], "done");
    if quoted {
        assistant(&store, &top, None).await?;
        assert!(store.finish_answer(&top).await?);
        let card = serde_json::from_value(json!({
            "cid":cid, "bound_rev":before["rev"], "change_seq":before["change_seq"]
        }))?;
        store
            .submit_with_reference("top", prompt("review", "请核对这份报告"), Some(card))
            .await?;
        assert!(
            store
                .review_task(&task.id, &child.id, None, "concurrent review")
                .await
                .is_err()
        );
        assert_eq!(store.task(&task.id).await?.state, "review");
        let next = claim(&store).await?;
        store.apply_inputs(&next).await?;
        store
            .review_task_in_context(
                &task.id,
                &child.id,
                Some("top"),
                "checked report",
                Some(&next),
            )
            .await?;
    } else {
        store
            .review_task(&task.id, &child.id, None, "checked report")
            .await?;
    }
    let accepted = store.commitment(cid).await?;
    assert_eq!(accepted["state"], "done");
    assert_eq!(accepted["dispatches"][0]["verdict"], "verified");
    assert_eq!(accepted["dispatches"][0]["target_run_id"], child.id);
    store
        .review_task(&task.id, &child.id, None, "checked report")
        .await?;
    store.deliver_pending_reports().await?;
    assert_eq!(store.commitment(cid).await?, accepted);
    assert_eq!(
        store.inputs("top", None, 10).await?.len(),
        if quoted { 2 } else { 1 }
    );
    Ok(())
}
