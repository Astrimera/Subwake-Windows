use crate::agents::DelegationTarget;
use crate::store::regressions::{assistant, claim, fresh, prompt, task_spec};
use crate::store::{CallStart, ToolAccess};
use crate::types::Item;
use anyhow::Result;
use serde_json::json;

#[tokio::test]
async fn idle_and_healthy_supervisors_do_not_compete_for_the_writer() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let check = || async {
        let writer = store.write().await?;
        // A second BEGIN IMMEDIATE would wait for five seconds here.
        let work = tokio::time::timeout(std::time::Duration::from_secs(1), store.prepare_dispatch())
            .await??;
        writer.rollback().await?;
        assert!(!work);
        Ok::<(), anyhow::Error>(())
    };
    check().await?;
    store.submit("top", prompt("start", "Process a fixture")).await?;
    assert!(store.prepare_dispatch().await?);
    let top = claim(&store).await?;
    store.apply_inputs(&top).await?;
    let mut spec = task_spec("child fixture", "");
    spec.target_chat_id = None;
    store.delegate("top", Some(&top), spec).await?;
    assert!(store.prepare_dispatch().await?);
    let worker = claim(&store).await?;
    store.apply_inputs(&worker).await?;
    assistant(&store, &top, None).await?;
    assert!(store.finish_answer(&top).await?);
    assert_eq!(store.run(&top.id).await?.state, "waiting_workers");
    check().await?;
    store.fail_run(&worker.id, "fixture failed").await?;
    assert!(store.prepare_dispatch().await?);
    assert_eq!(claim(&store).await?.id, top.id);
    Ok(())
}

#[tokio::test]
async fn visible_reply_summaries_keep_the_final_reply_after_more_than_32_updates() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = store
        .submit("top", prompt("long-run", "Summarize a long run"))
        .await?;
    let claimed = claim(&store).await?;
    assert_eq!(claimed.id, run.id);
    store.apply_inputs(&claimed).await?;
    for index in 0..40 {
        store
            .record_reply(
                &claimed,
                &Item::Assistant {
                    text: format!("Visible milestone number {index}"),
                    calls: Vec::new(),
                    provider_items: Vec::new(),
                },
                &[],
                json!({}),
            )
            .await?;
    }
    let final_text = "Actual final delivery after all forty progress updates";
    store
        .record_reply(
            &claimed,
            &Item::Assistant {
                text: final_text.into(),
                calls: Vec::new(),
                provider_items: Vec::new(),
            },
            &[],
            json!({}),
        )
        .await?;
    let mut connection = store.pool.acquire().await?;
    let final_reply = super::last_reply(&mut connection, &claimed).await?.unwrap();
    let summary = super::run_visible_replies(&mut connection, &claimed)
        .await?
        .unwrap();
    assert_eq!(summary.0, final_reply.0);
    assert!(summary.1.ends_with(final_text));
    drop(connection);
    let visible = store.run_visible_replies_text(&claimed.id).await?;
    assert_eq!(visible.len(), 32);
    assert_eq!(visible.last().map(String::as_str), Some(final_text));
    assert_eq!(
        visible.first().map(String::as_str),
        Some("Visible milestone number 9")
    );
    Ok(())
}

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
async fn monitor_keeps_active_assignments_outside_the_recent_page() -> Result<()> {
    let (_temp, store) = fresh().await?;
    for name in ["first", "second", "third"] {
        let mut spec = task_spec(name, "");
        spec.target_chat_id = None;
        store.delegate("top", None, spec).await?;
    }
    let page = store.tasks(None, None, None, 1).await?;
    assert_eq!(page.rows.len(), 1);
    let visible = store.monitor_tasks(1).await?;
    assert_eq!(visible.next_cursor, page.next_cursor);
    assert_eq!(visible.rows.len(), 3);
    let recent = store.runs(None, None, 1).await?;
    assert_eq!(recent.len(), 1);
    let live = store.snapshot_runs(1).await?;
    assert_eq!(live.len(), 3);
    assert_eq!(recent[0].id, live[0].id);
    store.request_cancel(&live[2].id).await?;
    let next = store.snapshot_runs(1).await?;
    assert_eq!(next.len(), 2);
    assert!(next.iter().all(|r| r.id != live[2].id));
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

async fn automatic(
    store: &crate::store::Store,
    worker: &crate::types::Run,
    seq: i64,
) -> Result<()> {
    let mut tx = store.write().await?;
    super::report(
        &mut tx,
        worker,
        super::Report {
            key: &format!("auto-progress:{seq}"),
            kind: super::ReportKind::Progress,
            text: &format!("milestone {seq}"),
            message_seq: Some(seq),
            approval_id: None,
        },
    )
    .await?;
    store.commit(tx).await?;
    Ok(())
}

#[tokio::test]
async fn automatic_wake_budget_is_shared_by_siblings_and_expires() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let top = store.submit("top", prompt("start", "Coordinate")).await?;
    assert_eq!(claim(&store).await?.id, top.id);
    store.apply_inputs(&top).await?;
    let mut workers = vec![];
    for title in ["first worker", "second worker", "third worker"] {
        let mut spec = task_spec(title, "");
        spec.target_chat_id = None;
        store.delegate("top", Some(&top), spec).await?;
        let worker = claim(&store).await?;
        store.apply_inputs(&worker).await?;
        workers.push(worker);
    }
    let mut current = top.clone();
    for (index, worker) in workers.iter().enumerate() {
        assistant(&store, &current, None).await?;
        assert!(store.finish_answer(&current).await?);
        automatic(&store, worker, 10 + index as i64).await?;
        if index < 2 {
            current = claim(&store).await?;
            assert_eq!(current.id, top.id);
            store.apply_inputs(&current).await?;
        }
    }
    let worker = &workers[2];
    automatic(&store, worker, 12).await?;
    store.deliver_pending_reports().await?;
    assert_eq!(store.run(&top.id).await?.state, "waiting_workers");
    let task = worker.task_id.as_deref().unwrap();
    let (visible, _) = store.task_reports(task, None, 10).await?;
    assert_eq!(visible.len(), 1);
    assert!(!visible[0].pending && visible[0].detail.contains("milestone 12"));
    sqlx::query("UPDATE delegation_reports SET delivered_at=delivered_at-901000")
        .execute(&store.pool)
        .await?;
    automatic(&store, worker, 13).await?;
    assert_eq!(store.run(&top.id).await?.state, "queued");
    Ok(())
}

#[tokio::test]
async fn record_only_does_not_silence_blockers_or_final_results() -> Result<()> {
    use crate::orchestration::{OrchestrationSettingsUpdate, ProgressWakeups};
    let (_temp, store) = fresh().await?;
    store
        .update_orchestration_settings(OrchestrationSettingsUpdate {
            progress_wakeups: Some(ProgressWakeups::ManualOnly),
            ..Default::default()
        })
        .await?;
    let mut spec = task_spec("independent assignment", "");
    spec.target_chat_id = None;
    let task = store.delegate("top", None, spec).await?;
    let worker = claim(&store).await?;
    store.apply_inputs(&worker).await?;
    automatic(&store, &worker, 2).await?;
    store.deliver_pending_reports().await?;
    assert!(store.runs(Some("top"), None, 10).await?.is_empty());
    store
        .report_to_parent(&worker, "need", "blocked", "Need review")
        .await?;
    store.deliver_pending_reports().await?;
    let parent = claim(&store).await?;
    assert_eq!(parent.chat_id, "top");
    store.apply_inputs(&parent).await?;
    assistant(&store, &parent, None).await?;
    store.finish_answer(&parent).await?;
    assistant(&store, &worker, None).await?;
    store.finish_answer(&worker).await?;
    store.deliver_pending_reports().await?;
    assert_eq!(claim(&store).await?.chat_id, "top");
    assert_eq!(store.task_reports(&task.id, None, 10).await?.0.len(), 3);
    Ok(())
}

#[tokio::test]
async fn auto_midrun_progress_wakes_supervisor_with_cooldown_and_buffers_skipped_milestones()
-> Result<()> {
    use crate::types::{Call, now};

    let (_temp, store) = fresh().await?;
    let top = store
        .submit("top", prompt("start", "Follow up long project run"))
        .await?;
    assert_eq!(claim(&store).await?.id, top.id);
    store.apply_inputs(&top).await?;
    let mut spec = task_spec("zzz-rev", "");
    spec.target_chat_id = None;
    let _task = store.delegate("top", Some(&top), spec).await?;
    let worker = claim(&store).await?;
    store.apply_inputs(&worker).await?;

    // Coordinator dispatches and enters waiting_workers
    assistant(&store, &top, None).await?;
    assert!(store.finish_answer(&top).await?);
    assert_eq!(store.run(&top.id).await?.state, "waiting_workers");

    let make_call = |id: &str| Call {
        id: id.into(),
        name: "exec_command".into(),
        arguments: json!({"cmd":"echo ok"}).to_string(),
    };

    // Backdate worker run start past AUTO_PROGRESS_MIN_RUN_AGE_MS
    let old_start = now() - super::AUTO_PROGRESS_MIN_RUN_AGE_MS - 30_000;
    sqlx::query("UPDATE runs SET started_at=?, created_at=? WHERE id=?")
        .bind(old_start)
        .bind(old_start)
        .bind(&worker.id)
        .execute(&store.pool)
        .await?;

    // Step 0: opening preamble must NOT trigger a progress wakeup
    let call0 = make_call("c0");
    store
        .record_reply(
            &worker,
            &Item::Assistant {
                text: "我会先核对项目约定和文件指纹，随后再定位具体问题。".into(),
                calls: vec![call0.clone()],
                provider_items: Vec::new(),
            },
            &[call0],
            json!({}),
        )
        .await?;
    assert_eq!(store.run(&top.id).await?.state, "waiting_workers");

    // A full page of short updates must not starve the next real milestone.
    for _ in 0..16 {
        crate::store::insert_message(
            &mut *store.pool.acquire().await?,
            &worker.chat_id,
            Some(&worker.id),
            &Item::Assistant {
                text: "仍在处理".into(),
                calls: vec![],
                provider_items: vec![],
            },
            now(),
        ).await?;
    }
    // Step 1: real milestone commentary wakes top Coordinator automatically
    let worker = store.run(&worker.id).await?;
    let call1 = make_call("c1");
    store
        .record_reply(
            &worker,
            &Item::Assistant {
                text: "已定位错误 70 对应 RET_VERSION_NO_REGION_DESC_01，正在修复查询分支。".into(),
                calls: vec![call1.clone()],
                provider_items: Vec::new(),
            },
            &[call1],
            json!({}),
        )
        .await?;
    let resumed = claim(&store).await?;
    assert_eq!(resumed.id, top.id);
    store.apply_inputs(&resumed).await?;
    let top_inputs = store.inputs("top", None, 20).await?;
    assert!(top_inputs.iter().any(|inp| matches!(
        &inp.item,
        Item::Notice { text }
            if text.contains("下属回报 · zzz-rev · 进展")
                && text.contains("RET_VERSION_NO_REGION_DESC_01")
                && !text.contains("我会先核对项目约定")
    )));
    // Coordinator gives a brief update and returns cleanly to waiting_workers
    assistant(&store, &resumed, None).await?;
    assert!(store.finish_answer(&resumed).await?);
    assert_eq!(store.run(&top.id).await?.state, "waiting_workers");

    // Step 2: milestone emitted INSIDE 3-min cooldown is buffered (no spam)
    let worker = store.run(&worker.id).await?;
    let call2 = make_call("c2");
    store
        .record_reply(
            &worker,
            &Item::Assistant {
                text: "有实服进展：公开网关已验签通过并返回 0，加密响应已保存。".into(),
                calls: vec![call2.clone()],
                provider_items: Vec::new(),
            },
            &[call2],
            json!({}),
        )
        .await?;
    assert_eq!(store.run(&top.id).await?.state, "waiting_workers");

    // Simulate cooldown expiring, then an empty-text tool step flushes the buffered milestone!
    let expired_at = now() - super::AUTO_PROGRESS_COOLDOWN_MS - 5_000;
    sqlx::query("UPDATE delegation_reports SET created_at=? WHERE child_run_id=?")
        .bind(expired_at)
        .bind(&worker.id)
        .execute(&store.pool)
        .await?;
    let worker = store.run(&worker.id).await?;
    let call3 = make_call("c3");
    store
        .record_reply(
            &worker,
            &Item::Assistant {
                text: String::new(),
                calls: vec![call3.clone()],
                provider_items: Vec::new(),
            },
            &[call3],
            json!({}),
        )
        .await?;
    let resumed2 = claim(&store).await?;
    assert_eq!(resumed2.id, top.id);
    store.apply_inputs(&resumed2).await?;
    let top_inputs2 = store.inputs("top", None, 20).await?;
    assert!(top_inputs2.iter().any(|inp| matches!(
        &inp.item,
        Item::Notice { text }
            if text.contains("公开网关已验签通过并返回 0")
                && !text.contains("RET_VERSION_NO_REGION_DESC_01")
    )));
    Ok(())
}

#[tokio::test]
async fn quick_chat_listing_excludes_spawned_agent_subchats_but_preserves_them_in_state()
-> Result<()> {
    use crate::store::{ChatFilter, ChatMode, ForkRequest, NewChat};

    let (_temp, store) = fresh().await?;
    let parent = store
        .create_chat(NewChat {
            title: Some("zzz-rev".into()),
            mode: ChatMode::Quick,
            ..Default::default()
        })
        .await?;
    let subagent = store
        .fork_with_settings(
            &parent.id,
            ForkRequest {
                title: Some("Codex sub-agent".into()),
                ..Default::default()
            },
            Some((
                parent.settings.clone(),
                prompt("sub-1", "Investigate helper"),
            )),
            false,
        )
        .await?;
    assert_eq!(subagent.kind, "agent");
    assert_eq!(subagent.mode, "quick");

    // Quick Chat sidebar query (`mode=quick`, unscoped) must hide spawned sub-agents
    let quick_page = store
        .find_chats(ChatFilter {
            mode: Some(ChatMode::Quick),
            ..Default::default()
        })
        .await?;
    assert!(quick_page.rows.iter().any(|r| r.chat.id == parent.id));
    assert!(quick_page.rows.iter().all(|r| r.chat.id != subagent.id));

    // Unfiltered state listing and scoped parent lookup still expose sub-agents for RightInspector
    let all_page = store.find_chats(ChatFilter::default()).await?;
    assert!(all_page.rows.iter().any(|r| r.chat.id == subagent.id));
    let scoped_page = store
        .find_chats(ChatFilter {
            mode: Some(ChatMode::Quick),
            scope: Some(&parent.id),
            ..Default::default()
        })
        .await?;
    assert!(scoped_page.rows.iter().any(|r| r.chat.id == subagent.id));
    Ok(())
}
