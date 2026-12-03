use crate::agents::DelegationTarget;
use crate::store::regressions::{assistant, claim, fresh, prompt, task_spec};
use crate::store::{CallStart, ToolAccess};
use crate::types::Item;
use anyhow::Result;
use serde_json::json;

#[tokio::test]
async fn full_access_worker_can_delegate_and_receive_an_already_dispatched_reply_after_revocation()
-> Result<()> {
    let (_temp, store) = fresh().await?;
    let mut spec = task_spec("worker", "");
    spec.target_chat_id = None;
    let first = store.delegate("top", None, spec.clone()).await?;
    let worker = claim(&store).await?;
    store.apply_inputs(&worker).await?;
    spec.request_id = "nested".into();
    assert!(
        store
            .delegate(&worker.chat_id, Some(&worker), spec.clone())
            .await
            .is_err()
    );
    store
        .change_global_permissions(serde_json::from_value(json!({"full_access":true}))?)
        .await?;
    let nested = store
        .delegate(&worker.chat_id, Some(&worker), spec.clone())
        .await?;
    assert_eq!(nested.parent_task_id.as_deref(), Some(first.id.as_str()));
    assert_eq!(
        nested.supervisor_run_id.as_deref(),
        Some(worker.id.as_str())
    );
    let child = claim(&store).await?;
    store.apply_inputs(&child).await?;
    store
        .change_global_permissions(serde_json::from_value(json!({"full_access":false}))?)
        .await?;
    spec.request_id = "after-revoke".into();
    assert!(
        store
            .delegate(&worker.chat_id, Some(&worker), spec)
            .await
            .is_err()
    );
    assistant(&store, &child, None).await?;
    store.finish_answer(&child).await?;
    store.deliver_pending_reports().await?;
    let inputs = store.inputs(&worker.chat_id, None, 20).await?;
    assert!(inputs.iter().any(|input| input.run_id == worker.id
        && matches!(&input.item, Item::Notice { text } if text.contains(&nested.id))));
    Ok(())
}

#[tokio::test]
async fn coordinator_dispatches_both_tiers_and_wakes_on_each_reply() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let top = store
        .submit("top", prompt("start", "Delegate two independent tasks"))
        .await?;
    assert_eq!(claim(&store).await?.id, top.id);
    store.apply_inputs(&top).await?;
    let mut manager_spec = task_spec("manager", "");
    manager_spec.target_chat_id = None;
    manager_spec.target_tier = Some(DelegationTarget::Manager);
    let task = store.delegate("top", Some(&top), manager_spec).await?;
    let chat = store.chat(&task.target_chat_id).await?;
    assert_eq!(chat.kind, "standalone");
    assert_eq!(chat.parent_id.as_deref(), Some("top"));

    let mut worker_spec = task_spec("direct worker", "");
    worker_spec.target_chat_id = None;
    let direct = store
        .delegate("top", Some(&top), worker_spec.clone())
        .await?;
    let worker_chat = store.chat(&direct.target_chat_id).await?;
    assert_eq!(worker_chat.kind, "agent");
    assert_eq!(worker_chat.parent_id.as_deref(), Some("top"));

    let manager = claim(&store).await?;
    let worker = claim(&store).await?;
    assert_eq!(manager.chat_id, chat.id);
    assert_eq!(worker.chat_id, worker_chat.id);
    assert!(
        store
            .delegate(&worker.chat_id, Some(&worker), worker_spec)
            .await
            .is_err()
    );
    assert!(
        store
            .delegate(
                &manager.chat_id,
                Some(&manager),
                task_spec("unrelated", &worker.chat_id)
            )
            .await
            .is_err()
    );
    assistant(&store, &top, None).await?;
    assert!(store.finish_answer(&top).await?);
    assert!(store.run(&top.id).await?.awaiting_reports);

    for _ in 0..2 {
        store
            .report_to_parent(&worker, "progress-call", "progress", "Work started")
            .await?;
    }
    let resumed = claim(&store).await?;
    assert_eq!(resumed.id, top.id);
    assert_eq!(resumed.turn_start_step, resumed.steps);
    store.apply_inputs(&resumed).await?;
    assistant(&store, &resumed, None).await?;
    assert!(store.finish_answer(&resumed).await?);
    assert_eq!(store.run(&top.id).await?.state, "waiting_workers");

    store.apply_inputs(&manager).await?;
    assistant(&store, &manager, None).await?;
    assert!(store.finish_answer(&manager).await?);
    store
        .fail_run(&worker.id, "Fixture provider failed")
        .await?;
    let resumed = claim(&store).await?;
    assert_eq!(resumed.id, top.id);
    store.apply_inputs(&resumed).await?;
    let notices: Vec<_> = store
        .inputs("top", None, 20)
        .await?
        .into_iter()
        .filter_map(|receipt| match receipt.item {
            Item::Notice { text } => {
                assert!(!receipt.user_authored);
                assert_eq!(receipt.state, "applied");
                Some(text)
            }
            _ => None,
        })
        .collect();
    assert_eq!(notices.len(), 3);
    assert!(notices[0].contains("Work started"));
    assert!(notices[1].contains("manager"));
    assert!(notices[2].contains("Fixture provider failed"));
    assistant(&store, &resumed, None).await?;
    assert!(store.finish_answer(&resumed).await?);
    assert_eq!(store.run(&top.id).await?.state, "succeeded");
    Ok(())
}

#[tokio::test]
async fn unanchored_report_wakes_idle_coordinator_and_survives_cancellation() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let mut spec = task_spec("direct worker", "");
    spec.target_chat_id = None;
    let task = store.delegate("top", None, spec).await?;
    let worker = claim(&store).await?;
    assert_eq!(worker.task_id.as_deref(), Some(task.id.as_str()));
    store.apply_inputs(&worker).await?;
    assistant(&store, &worker, None).await?;
    assert!(store.finish_answer(&worker).await?);
    store.deliver_pending_reports().await?;
    store.deliver_pending_reports().await?;

    let runs = store.runs(Some("top"), None, 10).await?;
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].state, "queued");
    let receipt = &store.inputs("top", None, 20).await?[0];
    assert_eq!(receipt.run_id, runs[0].id);
    assert_eq!(receipt.state, "pending");

    store.request_cancel(&runs[0].id).await?;
    let inputs = store.inputs("top", None, 20).await?;
    assert_eq!(inputs.len(), 1);
    assert_eq!(inputs[0].state, "applied");
    assert!(matches!(&inputs[0].item, Item::Notice { text } if text.contains("direct worker")));
    Ok(())
}

#[tokio::test]
async fn recovers_a_committed_worker_report_without_repeating_delivery() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let mut spec = task_spec("direct worker", "");
    spec.target_chat_id = None;
    let task = store.delegate("top", None, spec).await?;
    let worker = claim(&store).await?;
    let chat = store.chat(&task.target_chat_id).await?;
    store.apply_inputs(&worker).await?;
    assistant(&store, &worker, Some("report_to_parent")).await?;
    let call = store.next_call(&worker).await?.unwrap();
    assert!(matches!(
        store
            .start_call(
                &worker,
                &call,
                ToolAccess::Ordinary,
                &chat.settings,
                &json!({}),
                false,
            )
            .await?,
        CallStart::Started
    ));
    let result = store
        .report_to_parent(&worker, &call.id, "progress", "Committed update")
        .await?;
    store.deliver_pending_reports().await?;
    store.recover().await?;
    let recovered = claim(&store).await?;
    assert_eq!(recovered.id, worker.id);
    let call = store.next_call(&recovered).await?.unwrap();
    assert_eq!(
        store
            .report_to_parent(&recovered, &call.id, "progress", "Committed update")
            .await?,
        result
    );
    store.deliver_pending_reports().await?;
    assert_eq!(store.inputs("top", None, 20).await?.len(), 1);
    Ok(())
}
