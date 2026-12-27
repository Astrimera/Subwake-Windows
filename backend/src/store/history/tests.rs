use super::{Action, DeleteMessages, Undo, change, status};
use crate::store::{
    Store, Summary,
    regressions::{assistant, claim, fresh, prompt},
};
use crate::types::{Call, Item, Run};
use anyhow::Result;
use serde_json::{Value, json};

async fn apply(store: &Store, chat: &str, action: Action) -> Result<Value> {
    let mut tx = store.write().await?;
    let result = change(&mut tx, chat, action).await?;
    store.commit(tx).await?;
    Ok(result)
}

async fn delete(
    store: &Store,
    chat: &str,
    revision: i64,
    range: Value,
    confirmation: Option<&Value>,
) -> Result<Value> {
    let request: DeleteMessages = serde_json::from_value(json!({
        "range":range, "history_revision":revision, "confirmation":confirmation,
    }))?;
    apply(store, chat, Action::Delete(request)).await
}

async fn undo(store: &Store, chat: &str, history_revision: i64, batch: &Value) -> Result<Value> {
    let batch_id = batch["batch_id"].as_i64().unwrap();
    apply(
        store,
        chat,
        Action::Undo(Undo {
            batch_id,
            history_revision,
        }),
    )
    .await
}

fn span(start: i64, end: i64) -> Value {
    json!({"between":{"start":{"message":start},"end":{"message":end}}})
}

async fn start(store: &Store, chat: &str, text: &str) -> Result<Run> {
    let accepted = store.submit(chat, prompt(text, text)).await?;
    let run = claim(store).await?;
    assert_eq!(accepted.id, run.id);
    store.apply_inputs(&run).await?;
    Ok(run)
}

async fn finish(store: &Store, run: &Run) -> Result<()> {
    assistant(store, run, None).await?;
    assert!(store.finish_answer(run).await?);
    Ok(())
}

async fn rows(store: &Store, chat: &str) -> Result<Vec<Value>> {
    Ok(store
        .messages(chat, None, 1000)
        .await?
        .into_iter()
        .map(|message| json!(message))
        .collect())
}

#[tokio::test]
async fn task_reports_page_beyond_recent_history_and_follow_delete_and_undo() -> Result<()> {
    let (_dir, s) = fresh().await?;
    let top = start(&s, "top", "Delegate").await?;
    let mut spec = crate::store::regressions::task_spec("worker", "");
    spec.target_chat_id = None;
    let task = s.delegate("top", Some(&top), spec).await?;
    let worker = claim(&s).await?;
    s.apply_inputs(&worker).await?;
    s.report_to_parent(&worker, "first", "progress", "Progress")
        .await?;
    finish(&s, &worker).await?;
    let (page, cursor) = s.task_reports(&task.id, None, 1).await?;
    assert_eq!(page.len(), 1);
    assert!(page[0].pending && page[0].detail.contains("已回报"));
    assert_eq!(cursor, Some(page[0].seq));
    let (older, end) = s.task_reports(&task.id, cursor, 1).await?;
    assert!(older[0].seq < page[0].seq && older[0].detail.contains("Progress"));
    assert!(end.is_none());

    let mut tx = s.write().await?;
    for index in 0..210 {
        crate::store::inputs::enqueue(
            &mut tx,
            &top,
            &format!("other-{index}"),
            r#"{"type":"notice","text":"unrelated"}"#,
            false,
        )
        .await?;
    }
    s.commit(tx).await?;
    s.apply_inputs(&top).await?;
    finish(&s, &top).await?;
    for receipt in s.inputs("top", None, 200).await? {
        assert!(!receipt.request_id.starts_with("delegation-report:"));
    }
    let visible = s.task_reports(&task.id, None, 50).await?.0;
    assert_eq!(visible.len(), 2);
    assert!(visible.iter().all(|report| !report.pending));
    let preview = delete(&s, "top", 0, json!("all"), None).await?;
    let batch = delete(&s, "top", 0, json!("all"), Some(&preview["confirmation"])).await?;
    assert!(s.task_reports(&task.id, None, 50).await?.0.is_empty());
    undo(&s, "top", 1, &batch).await?;
    assert_eq!(s.task_reports(&task.id, None, 50).await?.0.len(), 2);
    Ok(())
}

#[tokio::test]
async fn cli_reset_keeps_recent_text_bounded_and_scoped_to_the_worker() -> Result<()> {
    let (_dir, s) = fresh().await?;
    let chat = s.create_chat(Default::default()).await?.id;
    let long = format!("begin{}end", "资料🚲\"".repeat(2400));
    for (key, worker, answer) in [
        ("other", "B", "not for A"),
        ("kept", "A", long.as_str()),
        ("cut", "A", "deleted"),
    ] {
        let run = start(&s, &chat, key).await?;
        s.record_reply(
            &run,
            &Item::Assistant {
                text: answer.to_owned(),
                calls: vec![],
                provider_items: vec![],
            },
            &[],
            json!({"acp_worker_id":worker}),
        )
        .await?;
        assert!(s.finish_answer(&run).await?);
    }
    let old = rows(&s, &chat).await?;
    let range = span(
        old[4]["seq"].as_i64().unwrap(),
        old[5]["seq"].as_i64().unwrap(),
    );
    let preview = delete(&s, &chat, 0, range.clone(), None).await?;
    delete(&s, &chat, 0, range, Some(&preview["confirmation"])).await?;
    let run = start(&s, &chat, "current").await?;
    let prompt = s.rebuild_cli_prompt(&run, "A", "current".into()).await?;
    assert!(prompt.contains("kept") && prompt.contains("begin") && prompt.contains("end"));
    assert!(prompt.ends_with("current") && prompt.len() < 13 * 1024);
    assert!(!prompt.contains("not for A") && !prompt.contains("deleted"));
    assert_eq!(
        s.rebuild_cli_prompt(&run, "C", "current".into()).await?,
        "current"
    );
    Ok(())
}

#[tokio::test]
async fn full_range_requires_a_fresh_preview_if_another_turn_finished() -> Result<()> {
    let (_dir, s) = fresh().await?;
    let chat = s.create_chat(Default::default()).await?.id;
    finish(&s, &start(&s, &chat, "earlier").await?).await?;
    let preview = delete(&s, &chat, 0, json!("all"), None).await?;
    finish(&s, &start(&s, &chat, "later").await?).await?;
    assert!(
        delete(&s, &chat, 0, json!("all"), Some(&preview["confirmation"]))
            .await
            .is_err()
    );
    assert_eq!(rows(&s, &chat).await?.len(), 4);
    let mut db = s.pool.acquire().await?;
    assert!(status(&mut db, &chat).await?["undo"].is_null());
    Ok(())
}

#[tokio::test]
async fn inclusive_reverse_range_invalidates_summaries_and_restores_in_order_after_restart()
-> Result<()> {
    let (dir, s) = fresh().await?;
    let chat = s.create_chat(Default::default()).await?.id;
    let other = s.create_chat(Default::default()).await?.id;
    for (cid, msg) in [
        (&chat, "before"),
        (&chat, "middle"),
        (&other, "isolated"),
        (&chat, "after"),
    ] {
        finish(&s, &start(&s, cid, msg).await?).await?;
    }
    let old = rows(&s, &chat).await?;
    let other_old = rows(&s, &other).await?;
    let at = |i: usize| old[i]["seq"].as_i64().unwrap();
    let mut summary = Summary::empty(&chat, "conversation");
    summary.text = "middle".into();
    summary.through_seq = at(5);
    assert!(s.write_summary(summary.clone(), None, 0).await?.is_some());
    let range = span(at(4), at(2));
    let preview = delete(&s, &chat, 0, range.clone(), None).await?;
    assert_eq!(preview["message_count"], 3);
    assert_eq!(old, rows(&s, &chat).await?);
    assert!(
        delete(
            &s,
            &chat,
            0,
            span(at(0), other_old[0]["seq"].as_i64().unwrap()),
            None
        )
        .await
        .is_err()
    );
    assert!(
        delete(&s, &chat, 0, json!("all"), Some(&preview["confirmation"]))
            .await
            .is_err()
    );
    let first = delete(&s, &chat, 0, range.clone(), Some(&preview["confirmation"])).await?;
    assert!(
        delete(&s, &chat, 0, range, Some(&preview["confirmation"]))
            .await
            .is_err()
    );
    assert_eq!(first["history_revision"], 1);
    assert_eq!(s.inputs(&chat, None, 50).await?.len(), 1);
    assert_eq!(
        rows(&s, &chat).await?,
        [old[0].clone(), old[1].clone(), old[5].clone()]
    );
    assert_eq!(rows(&s, &other).await?, other_old);
    assert!(s.write_summary(summary, None, 0).await?.is_none());
    let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM summaries WHERE chat_id=?")
        .bind(&chat)
        .fetch_one(&s.pool)
        .await?;
    assert_eq!(remaining, 0);
    let all = delete(&s, &chat, 1, json!("all"), None).await?;
    let second = delete(&s, &chat, 1, json!("all"), Some(&all["confirmation"])).await?;
    assert_eq!(second["tokens_after"], 0);
    assert!(rows(&s, &chat).await?.is_empty());
    assert!(undo(&s, &chat, 2, &first).await.is_err());
    assert!(undo(&s, &other, 0, &second).await.is_err());
    finish(&s, &start(&s, &chat, "later").await?).await?;
    let later = rows(&s, &chat).await?;
    s.pool.close().await;
    let s = Store::open(dunce::canonicalize(dir.path())?).await?;
    let mut db = s.pool.acquire().await?;
    assert_eq!(
        status(&mut db, &chat).await?["undo"]["id"],
        second["batch_id"]
    );
    drop(db);
    let restored = undo(&s, &chat, 2, &second).await?;
    assert_eq!(restored["undo"]["id"], first["batch_id"]);
    assert!(undo(&s, &chat, 2, &first).await.is_err());
    let restored = undo(&s, &chat, 3, &first).await?;
    assert!(restored["undo"].is_null());
    assert_eq!(rows(&s, &chat).await?, [old, later].concat());
    assert_eq!(rows(&s, &other).await?, other_old);
    assert_eq!(s.inputs(&chat, None, 50).await?.len(), 4);
    assert!(
        sqlx::query("PRAGMA foreign_key_check")
            .fetch_all(&s.pool)
            .await?
            .is_empty()
    );
    Ok(())
}

#[tokio::test]
async fn output_boundary_preserves_prose_and_sibling_and_removes_derived_plan() -> Result<()> {
    let (_dir, s) = fresh().await?;
    let chat = s.create_chat(Default::default()).await?.id;
    let run = start(&s, &chat, "start").await?;
    let calls = ["update_plan", "other"].map(|name| Call {
        id: name.into(),
        name: name.into(),
        arguments: "{}".into(),
    });
    s.record_reply(
        &run,
        &Item::Assistant {
            text: "keep this".into(),
            calls: calls.to_vec(),
            provider_items: vec![json!({"opaque":"old plan"})],
        },
        &calls,
        Value::Null,
    )
    .await?;
    for name in ["update_plan", "other"] {
        let c = s.next_call(&run).await?.unwrap();
        assert_eq!(c.call.name, name);
        s.finish_call(&run, &c, &json!({"ok":true,"text":name}))
            .await?;
    }
    s.append_system_notice(&run,
        "<reference_context_update authority=\"advisory_only\">\n[active_plan]\nold plan\n</reference_context_update>".into()).await?;
    s.record_reply(
        &run,
        &Item::Assistant {
            text: "independent reply".into(),
            calls: vec![],
            provider_items: vec![json!({"opaque":"old plan"})],
        },
        &[],
        Value::Null,
    )
    .await?;
    assert!(s.finish_answer(&run).await?);
    let original = rows(&s, &chat).await?;
    assert_eq!(original.len(), 6);
    assert_eq!(
        original[5]["item"]["provider_items"],
        json!([{"opaque":"old plan"}])
    );
    let at = original[2]["seq"].as_i64().unwrap();
    let preview = delete(&s, &chat, 0, span(at, at), None).await?;
    assert_eq!(preview["message_count"], 0);
    assert_eq!(preview["tool_count"], 1);
    assert_eq!(preview["paired"], 1);
    let edit = delete(&s, &chat, 0, span(at, at), Some(&preview["confirmation"])).await?;
    let remaining = rows(&s, &chat).await?;
    assert_eq!(remaining.len(), 4);
    assert_eq!(remaining[1]["item"]["text"], "keep this");
    assert_eq!(remaining[1]["item"]["calls"], json!([calls[1]]));
    assert_eq!(remaining[1]["item"]["provider_items"], json!([]));
    assert_eq!(remaining[2], original[3]);
    assert!(!json!(remaining).to_string().contains("old plan"));
    let names: Vec<String> = sqlx::query_scalar("SELECT json_extract(call,'$.name') FROM calls")
        .fetch_all(&s.pool)
        .await?;
    assert_eq!(names, ["other"]);
    undo(&s, &chat, 1, &edit).await?;
    assert_eq!(rows(&s, &chat).await?, original);
    // Deleting just the invocation must also take both outputs and the plan delta.
    let at = original[1]["seq"].as_i64().unwrap();
    let preview = delete(&s, &chat, 2, span(at, at), None).await?;
    assert_eq!(preview["tool_count"], 2);
    assert_eq!(preview["paired"], 2);
    let edit = delete(&s, &chat, 2, span(at, at), Some(&preview["confirmation"])).await?;
    let mut retained_reply = original[5].clone();
    retained_reply["item"]["provider_items"] = json!([]);
    assert_eq!(
        rows(&s, &chat).await?,
        [original[0].clone(), retained_reply]
    );
    undo(&s, &chat, 3, &edit).await?;
    assert_eq!(rows(&s, &chat).await?, original);
    assert!(s.next_call(&run).await?.is_none());
    Ok(())
}

#[tokio::test]
async fn approval_history_is_removed_and_restored_without_redelivery() -> Result<()> {
    let (_dir, s) = fresh().await?;
    let chat = s.create_chat(Default::default()).await?.id;
    let run = start(&s, &chat, "one").await?;
    assistant(&s, &run, Some("ask_user")).await?;
    let pending = s.next_call(&run).await?.unwrap();
    s.ask(&run, &pending, json!({"kind":"permission"})).await?;
    assert!(delete(&s, &chat, 0, json!("all"), None).await.is_err());
    let id = s.approvals(true).await?[0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    s.decide(&id, true).await?;
    let resumed = claim(&s).await?;
    s.finish_call(&resumed, &pending, &json!({"ok":true}))
        .await?;
    finish(&s, &resumed).await?;
    let messages = rows(&s, &chat).await?;
    let preview = delete(&s, &chat, 0, json!("all"), None).await?;
    let edit = delete(&s, &chat, 0, json!("all"), Some(&preview["confirmation"])).await?;
    assert!(s.approvals(false).await?.is_empty());
    assert!(s.inputs(&chat, None, 10).await?.is_empty());
    assert_eq!(edit["activity"]["hidden"], true);
    assert!(!edit["activity"]["seqs"].as_array().unwrap().is_empty());
    let activity = s.events(0, 500).await?;
    assert!(!activity.iter().any(|e| e.kind.starts_with("approval.")
        || e.kind.starts_with("tool.")
        || e.kind == "history.omitted"));
    let before = s.events(0, 500).await?.last().unwrap().seq;
    let undo = undo(&s, &chat, 1, &edit).await?;
    assert_eq!(undo["activity"]["hidden"], false);
    assert_eq!(edit["activity"]["seqs"], undo["activity"]["seqs"]);
    let activity = s.events(0, 500).await?;
    assert!(activity.iter().any(|e| e.kind == "approval.requested"));
    assert!(activity.iter().any(|e| e.kind == "tool.completed"));
    assert_eq!(rows(&s, &chat).await?, messages);
    assert!(s.approvals(true).await?.is_empty());
    assert_eq!(s.approvals(false).await?[0]["id"], id);
    assert_eq!(
        s.events(before, 100)
            .await?
            .iter()
            .map(|e| e.kind.as_str())
            .collect::<Vec<_>>(),
        ["chat.messages_restored"]
    );
    Ok(())
}

#[tokio::test]
async fn closed_receipts_can_be_endpoints_and_retries_never_reinsert_deleted_input() -> Result<()> {
    let (_dir, s) = fresh().await?;
    let chat = s.create_chat(Default::default()).await?.id;
    let run = start(&s, &chat, "first").await?;
    let extra = prompt("extra", "steered").input;
    s.steer(&run.id, "extra", extra.clone()).await?;
    s.apply_inputs(&run).await?;
    let queued = s.submit(&chat, prompt("later", "unsent")).await?;
    s.request_cancel(&queued.id).await?;
    finish(&s, &run).await?;
    let receipts = s.inputs(&chat, None, 20).await?;
    assert_eq!(receipts[2].state, "closed");
    let after = receipts[2].accepted_after.unwrap();
    let last = rows(&s, &chat).await?.last().unwrap()["seq"]
        .as_i64()
        .unwrap();
    // A queued send was cancelled between a steer and the final reply.
    assert_eq!(receipts[1].message_seq, Some(after));
    assert_eq!(
        delete(&s, &chat, 0, span(after, last), None).await?["message_count"],
        3
    );
    let mut range = json!({"between":{"start":{"input":{"seq":receipts[2].seq,"after":after+1}},"end":{"message":after}}});
    assert!(delete(&s, &chat, 0, range.clone(), None).await.is_err());
    range["between"]["start"]["input"]["after"] = json!(after);
    let preview = delete(&s, &chat, 0, range.clone(), None).await?;
    assert_eq!(preview["message_count"], 2);
    let edit = delete(&s, &chat, 0, range, Some(&preview["confirmation"])).await?;
    assert_eq!(
        s.submit(&chat, prompt("later", "unsent")).await?.id,
        queued.id
    );
    assert_eq!(s.steer(&run.id, "extra", extra).await?.id, run.id);
    assert!(
        s.steer(&run.id, "extra", prompt("wrong", "different").input)
            .await
            .is_err()
    );
    assert_eq!(s.inputs(&chat, None, 20).await?.len(), 1);
    assert_eq!(rows(&s, &chat).await?.len(), 2);
    assert_eq!(rows(&s, &chat).await?[1]["seq"], last);
    undo(&s, &chat, 1, &edit).await?;
    let after = s.inputs(&chat, None, 20).await?;
    assert_eq!(json!(receipts), json!(after));
    Ok(())
}

#[tokio::test]
async fn rewind_hides_cancelled_inputs_and_drops_only_undo_batches_past_the_cut() -> Result<()> {
    let (_dir, s) = fresh().await?;
    let chat = s.create_chat(Default::default()).await?.id;
    let other = s.create_chat(Default::default()).await?.id;
    let run = start(&s, &chat, "original").await?;
    let early = s.submit(&chat, prompt("early", "early")).await?;
    s.request_cancel(&early.id).await?;
    finish(&s, &run).await?;
    let cut = s.messages(&chat, None, 1).await?[0].seq;
    for (id, key) in [(&chat, "journalled"), (&chat, "live-cancelled"), (&other, "other")] {
        let queued = s.submit(id, prompt(key, key)).await?;
        s.request_cancel(&queued.id).await?;
    }
    let receipts = s.inputs(&chat, None, 20).await?;
    assert!(receipts[1].accepted_after.unwrap() < cut);
    assert_eq!(receipts[2].accepted_after, Some(cut));
    assert_eq!(receipts[3].accepted_after, Some(cut));
    let mut batches = Vec::new();
    for (revision, receipt) in receipts[1..3].iter().enumerate() {
        let point = json!({"input":{"seq":receipt.seq, "after":receipt.accepted_after}});
        let range = json!({"between":{"start":point, "end":point}});
        let revision = revision as i64;
        let preview = delete(&s, &chat, revision, range.clone(), None).await?;
        batches.push(delete(&s, &chat, revision, range, Some(&preview["confirmation"])).await?);
    }
    let search = || crate::store::ChatFilter { search: "live-cancelled", ..Default::default() };
    assert_eq!(s.find_chats(search()).await?.rows.len(), 1);
    s.rewind_chat(&chat, serde_json::from_value(json!({
        "target_message_seq":cut, "mode":"conversation"
    }))?).await?;
    assert!(s.find_chats(search()).await?.rows.is_empty());
    assert_eq!(s.inputs(&other, None, 10).await?.len(), 1);
    assert!(undo(&s, &chat, 3, &batches[1]).await.is_err());
    undo(&s, &chat, 3, &batches[0]).await?;
    let retried = s.submit(&chat, prompt("live-cancelled", "live-cancelled")).await?;
    assert_eq!(retried.id, receipts[3].run_id);
    assert_eq!(json!(s.inputs(&chat, None, 20).await?), json!(&receipts[..2]));
    Ok(())
}

#[tokio::test]
async fn codex_handoff_keeps_failed_progress_and_unsent_notes_but_not_other_workers() -> Result<()> {
    let (_dir, s) = fresh().await?;
    let worker = s.save_acp_worker(serde_json::from_value(json!({
        "kind":"codex","protocol":"cli","name":"Mock Codex","command":"codex",
        "enabled":true,"env":{},"args":[]
    }))?).await?;
    let chat = s.create_chat(Default::default()).await?.id;
    let other = start(&s, &chat, "unrelated").await?;
    finish(&s, &other).await?;
    sqlx::query("UPDATE chats SET settings=json_set(settings,'$.acp_worker_id',?) WHERE id=?")
        .bind(&worker.id).bind(&chat).execute(&s.pool).await?;
    let task = format!("chat:{chat}");
    let r = start(&s, &chat, "original goal").await?;
    s.begin_model_for_worker(&r, Some(&worker.id)).await?;
    s.append_cli_progress(&r, format!("started{}done", "测试🚲".repeat(20000)), r.created_at).await?;
    s.steer(&r.id, "more", prompt("more","extra requirement").input).await?;
    sqlx::query("INSERT INTO acp_sessions(task_id,worker_id,project_id,external_session_id,updated_at)
                 VALUES(?,?,'__global__','old',?)")
        .bind(&task).bind(&worker.id).bind(r.created_at).execute(&s.pool).await?;
    assert!(s.reconnect_codex(&task, Some(&r.id), "continue").await.is_err());
    assert!(s.reset_acp_session(&task).await.is_err());
    assert_eq!(s.acp_session(&task).await?.unwrap().external_session_id, "old");
    s.fail_run(&r.id, "session limit").await?;
    // A rejected submission rolls back the reset too.
    assert!(s.reconnect_codex(&task, Some(&r.id), "").await.is_err());
    assert_eq!(s.acp_session(&task).await?.unwrap().external_session_id, "old");
    let queued = s.reconnect_codex(&task, Some(&r.id), "continue").await?;
    assert!(s.reconnect_codex(&task, Some(&r.id), "continue").await.is_err());
    assert!(s.acp_session(&task).await?.unwrap().external_session_id.is_empty());
    let next = claim(&s).await?;
    assert_eq!(next.id, queued);
    s.apply_inputs(&next).await?;
    assert_eq!(s.cli_prompt(&next, String::new(), false).await?, "continue");
    assert!(s.codex_handoff(&task, "other", Some(&next), "continue").await?.is_none());
    let text = s.codex_handoff(&task, &worker.id, Some(&next), "continue").await?.unwrap();
    assert!(text.contains("original goal") && text.contains("started") && text.contains("done"));
    assert!(text.contains("unsent_note") && text.contains("extra requirement"));
    assert!(text.ends_with("\ncontinue") && !text.contains("unrelated") && text.len() < 100_000);
    s.fail_run(&next.id, "test").await?;
    assert!(s.reconnect_codex(&task, Some(&r.id), "continue").await.is_err());
    let again = s.reconnect_codex(&task, Some(&next.id), "continue").await?;
    let retry = claim(&s).await?;
    assert_eq!(again, retry.id);
    let text = s.codex_handoff(&task, &worker.id, Some(&retry), "continue").await?.unwrap();
    assert_eq!(text.matches("extra requirement").count(), 1);
    s.fail_run(&retry.id, "test").await?;
    assert!(s.reset_acp_session(&task).await?);
    assert!(s.codex_handoff(&task, &worker.id, Some(&next), "again").await?.is_none());
    Ok(())
}

#[tokio::test]
async fn cli_profiles_switch_sessions_models_and_handoffs_without_mixing_services() -> Result<()> {
    let (_dir, s) = fresh().await?;
    let worker = s.save_acp_worker(serde_json::from_value(json!({
        "kind":"codex","protocol":"cli","name":"Demo","command":"codex",
        "enabled":true,"env":{},"args":["-p","original"]
    }))?).await?;
    let chat = s.create_chat(Default::default()).await?.id;
    let task = format!("chat:{chat}");
    sqlx::query("UPDATE chats SET settings=json_set(settings,'$.acp_worker_id',?,'$.acp_model','original-model') WHERE id=?")
        .bind(&worker.id).bind(&chat).execute(&s.pool).await?;
    let mut ids=vec![];
    for service in ["A","B"] {
        ids.push(s.save_model_service(None,serde_json::from_value(json!({
            "name":service,"url":format!("https://{}.example.com",service)
        }))?,false).await?.id);
    }
    let cfg=|rev,idx:usize|serde_json::from_value::<crate::acp::profiles::ConfigRequest>(json!({
        "action":"apply","expected_updated_at":rev,"profile":{"service_id":ids[idx],"model":"fixture"}
    })).unwrap();
    let a=s.configure_cli(&worker.id,&cfg(worker.updated_at,0)).await?;
    let r=start(&s,&chat,"first service goal").await?;
    assert_eq!(r.model_id,"cli:codex");
    s.begin_model_for_worker(&r,Some(&worker.id)).await?;
    sqlx::query("INSERT INTO acp_sessions(task_id,worker_id,project_id,external_session_id,updated_at)
                VALUES(?,?,'__global__','first-id',?)")
        .bind(&task).bind(&worker.id).bind(r.created_at).execute(&s.pool).await?;
    s.append_cli_progress(&r,"first progress".into(),r.created_at).await?;
    assert!(s.configure_cli(&worker.id,&cfg(a["updated_at"].as_i64().unwrap(),1)).await.is_err());
    s.fail_run(&r.id,"test").await?;
    let b=s.configure_cli(&worker.id,&cfg(a["updated_at"].as_i64().unwrap(),1)).await?;
    assert!(s.acp_session(&task).await?.unwrap().external_session_id.is_empty());
    let b_run=start(&s,&chat,"second private goal").await?;
    s.begin_model_for_worker(&b_run,Some(&worker.id)).await?;
    s.append_cli_progress(&b_run,"second private progress".into(),b_run.created_at).await?;
    s.fail_run(&b_run.id,"test").await?;
    let a=s.configure_cli(&worker.id,&cfg(b["updated_at"].as_i64().unwrap(),0)).await?;
    assert_eq!(s.acp_session(&task).await?.unwrap().external_session_id,"first-id");
    s.reconnect_codex(&task,Some(&b_run.id),"continue").await?;
    let retry=claim(&s).await?;
    let text=s.codex_handoff(&task,&worker.id,Some(&retry),"continue").await?.unwrap();
    assert!(text.contains("first progress") && text.contains("first service goal"));
    assert!(!text.contains("second private"));
    s.fail_run(&retry.id,"test").await?;
    let reset=serde_json::from_value(json!({"action":"restore","expected_updated_at":a["updated_at"]}))?;
    assert!(s.configure_cli(&worker.id,&reset).await?["active"].is_null());
    let original=s.acp_worker(&worker.id).await?;
    assert_eq!(original.parsed_args(),["-p","original"]);
    assert_eq!(s.chat(&chat).await?.settings.acp_model.as_deref(),Some("original-model"));
    assert!(s.codex_handoff(&task,&worker.id,Some(&retry),"continue").await?.is_none());
    Ok(())
}
