use super::stop_execution;
use crate::codex_mode::config::{CodexApprovalPolicy, CodexSandboxMode};
use crate::store::{
    CallStart, ChatMode, NewChat, PendingCall, Store, ToolAccess, insert_submission,
    regressions::{assistant, claim, fresh, prompt},
};
use crate::types::{Item, Run, now};
use anyhow::Result;
use serde_json::json;
use sqlx::SqliteConnection;

// Exercise the real call, approval, transcript and recovery paths without
// executing a tool. Only the association to the worker is a fixture.
async fn queue(store: &Store) -> Result<Run> {
    store
        .submit("top", prompt("origin", "Update the report"))
        .await?;
    let top = claim(store).await?;
    store.apply_inputs(&top).await?;
    assistant(store, &top, None).await?;
    assert!(store.finish_answer(&top).await?);
    let origin = store.inputs("top", None, 1).await?.remove(0);
    let chat = store
        .create_chat(NewChat {
            mode: ChatMode::Quick,
            ..Default::default()
        })
        .await?;
    let mut tx = store.write().await?;
    let run = insert_submission(
        &mut tx,
        &chat,
        None,
        false,
        prompt("dispatch", "Update the report"),
    )
    .await?;
    sqlx::query(
        "INSERT INTO commitments(id, kind, origin_input_seq, origin_message_seq, part_key,
         title, state, sealed, required_count, created_at, updated_at)
         VALUES('work-1','work',?,?,'1','Report','active',1,1,?,?)",
    )
    .bind(origin.seq)
    .bind(origin.message_seq.unwrap())
    .bind(now())
    .bind(now())
    .execute(&mut *tx)
    .await?;
    let links = sqlx::query(
        "INSERT INTO commitment_links(cid,bound_rev,change_seq,role,source_input_seq,request_id,
         created_at,dispatch_id,required,call_id,target_input_seq,target_chat_id,target_run_id)
         SELECT 'work-1',1,1,'dispatch',?,'slot-1',?,'report',1,'dispatch-call',seq,?,run_id
           FROM inputs WHERE run_id=? AND user_authored=0",
    )
    .bind(origin.seq)
    .bind(now())
    .bind(&chat.id)
    .bind(&run.id)
    .execute(&mut *tx)
    .await?;
    assert_eq!(links.rows_affected(), 1);
    store.commit(tx).await?;
    Ok(run)
}

async fn pending(store: &Store) -> Result<(Run, PendingCall)> {
    let queued = queue(store).await?;
    let run = claim(store).await?;
    assert_eq!(run.id, queued.id);
    store.apply_inputs(&run).await?;
    assistant(store, &run, Some("write_file")).await?;
    let call = store.next_call(&run).await?.unwrap();
    Ok((run, call))
}

async fn start(store: &Store, run: &Run, call: &PendingCall) -> Result<CallStart> {
    let settings = store.chat(&run.chat_id).await?.settings;
    Ok(store
        .start_call(run, call, ToolAccess::Write, &settings, &json!({}), false)
        .await?)
}

async fn retire(db: &mut SqliteConnection) -> Result<()> {
    sqlx::query("UPDATE commitments SET rev=2,change_seq=2,state='closed' WHERE id='work-1'")
        .execute(&mut *db)
        .await?;
    sqlx::query("UPDATE commitment_links SET current=0 WHERE request_id='slot-1'")
        .execute(db)
        .await?;
    Ok(())
}

async fn assert_skipped(store: &Store, run: &Run, call: &PendingCall) -> Result<()> {
    let started: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM events WHERE run_id=? AND kind='tool.started'")
            .bind(&run.id)
            .fetch_one(&store.pool)
            .await?;
    assert_eq!(started, 0);
    assert!(store.next_call(run).await?.is_none());
    assert!(store.approvals(true).await?.is_empty());
    let messages = store.messages(&run.chat_id, None, 10).await?;
    let paired: Vec<_> = messages
        .iter()
        .filter_map(|m| match &m.item {
            Item::Tool {
                call_id, output, ..
            } if call_id == &call.call.id => Some(output),
            _ => None,
        })
        .collect();
    assert_eq!(paired.len(), 1);
    assert_eq!(paired[0]["ok"], false);
    assert_eq!(paired[0]["skipped"], true);
    Ok(())
}

#[tokio::test]
async fn revised_assignment_skips_the_pending_write_and_pairs_its_output() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let (run, call) = pending(&store).await?;
    assert_eq!(
        store
            .guard_tool_hook(&run.id, &call.call.name, &json!({}))
            .await?,
        None
    );
    // Isolate the rev check. A still-current link cannot authorize the old plan.
    sqlx::query("UPDATE commitments SET rev=2 WHERE id='work-1'")
        .execute(&store.pool)
        .await?;
    assert!(matches!(
        start(&store, &run, &call).await?,
        CallStart::Reload
    ));
    assert_skipped(&store, &run, &call).await
}

#[tokio::test]
async fn queued_card_edit_blocks_a_codex_worker_before_the_edit_is_applied() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let (run, call) = pending(&store).await?;
    let card = serde_json::from_value(json!({"cid":"work-1","bound_rev":1,"change_seq":1}))?;
    let edit = store
        .submit_with_reference(
            "top",
            prompt("change", "Don't publish this report"),
            Some(card),
        )
        .await?;
    assert_eq!(edit.state, "queued");
    assert!(
        store
            .guard_tool_hook(&run.id, &call.call.name, &json!({}))
            .await?
            .is_some()
    );
    let result = store
        .start_codex_call(
            &run,
            &call,
            ToolAccess::Write,
            &json!({}),
            &CodexSandboxMode::WorkspaceWrite,
            &CodexApprovalPolicy::OnRequest,
        )
        .await?;
    assert!(matches!(result, CallStart::Reload));
    assert_skipped(&store, &run, &call).await
}

#[tokio::test]
async fn stale_approval_cannot_grant_a_stopped_assignment() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let (run, call) = pending(&store).await?;
    assert!(matches!(
        start(&store, &run, &call).await?,
        CallStart::NeedsApproval
    ));
    let card = store.approvals(true).await?.remove(0);
    let mut tx = store.write().await?;
    retire(&mut tx).await?;
    store.commit(tx).await?;
    let resumed = store.decide(card["id"].as_str().unwrap(), true).await?;
    assert_eq!(resumed.state, "queued");
    assert_skipped(&store, &resumed, &call).await
}

#[tokio::test]
async fn revoking_the_affected_permission_retires_only_the_original_dispatch() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let (run, call) = pending(&store).await?;
    store
        .change_global_permissions(serde_json::from_value(json!({"mcp":"deny"}))?)
        .await?;
    assert_eq!(
        store
            .guard_tool_hook(&run.id, &call.call.name, &json!({}))
            .await?,
        None
    );
    store
        .change_global_permissions(serde_json::from_value(json!({"write":"deny"}))?)
        .await?;
    let (state, rev, current): (String, i64, bool) = sqlx::query_as(
        "SELECT c.state,c.rev,l.current FROM commitments c JOIN commitment_links l ON l.cid=c.id
         WHERE l.request_id='slot-1'",
    )
    .fetch_one(&store.pool)
    .await?;
    assert_eq!((state.as_str(), rev, current), ("needs_user", 2, false));
    // Restoring write access does not re-authorize this old dispatch.
    store
        .change_global_permissions(serde_json::from_value(json!({"write":"allow"}))?)
        .await?;
    assert!(matches!(
        start(&store, &run, &call).await?,
        CallStart::Reload
    ));
    assert_skipped(&store, &run, &call).await
}

#[tokio::test]
async fn uncertain_write_then_duplicate_late_success_does_not_reopen_or_retry() -> Result<()> {
    for restart in [true, false] {
        let (_temp, store) = fresh().await?;
        store
            .change_global_permissions(serde_json::from_value(json!({"write":"allow"}))?)
            .await?;
        let (run, call) = pending(&store).await?;
        assert!(matches!(
            start(&store, &run, &call).await?,
            CallStart::Started
        ));
        let mut tx = store.write().await?;
        retire(&mut tx).await?;
        store.commit(tx).await?;
        if restart {
            store.recover().await?;
        } else {
            store.fail_run(&run.id, "lost tool receipt").await?;
        }
        assert_eq!(store.run(&run.id).await?.state, "needs_recovery");
        assert_eq!(store.uncertain_calls(&run.id).await?.len(), 1);
        assert!(store.next_call(&run).await?.is_none());
        let mut tx = store.write().await?;
        let stop = stop_execution(&mut tx, "work-1", 1).await?;
        store.commit(tx).await?;
        assert_eq!(stop["uncertain"], json!([run.id]));
        assert!(
            store
                .resolve_recovery(&run.id, &call.id, "retry")
                .await
                .is_err()
        );
        for _ in 0..2 {
            store.finish_call(&run, &call, &json!({"ok":true})).await?;
        }
        let outcomes: Vec<String> = sqlx::query_scalar(
            "SELECT json_extract(payload,'$.outcome') FROM commitment_deliveries
             WHERE cid='work-1' ORDER BY seq",
        )
        .fetch_all(&store.pool)
        .await?;
        assert_eq!(outcomes, ["uncertain", "late_success"]);
        let (state, rev): (String, i64) =
            sqlx::query_as("SELECT state,rev FROM commitments WHERE id='work-1'")
                .fetch_one(&store.pool)
                .await?;
        assert_eq!((state.as_str(), rev), ("closed", 2));
        let (link, attempts): (String, i64) =
            sqlx::query_as("SELECT work_link,work_attempt FROM calls WHERE id=?")
                .bind(&call.id)
                .fetch_one(&store.pool)
                .await?;
        assert_eq!(link, "slot-1");
        assert_eq!(attempts, 1);
        assert_eq!(store.run(&run.id).await?.state, "cancelled");
        assert!(store.next_call(&run).await?.is_none());
    }
    Ok(())
}

#[tokio::test]
async fn replaying_a_known_success_after_stop_is_not_a_late_effect() -> Result<()> {
    let (_temp, store) = fresh().await?;
    store
        .change_global_permissions(serde_json::from_value(json!({"write":"allow"}))?)
        .await?;
    let (run, call) = pending(&store).await?;
    assert!(matches!(
        start(&store, &run, &call).await?,
        CallStart::Started
    ));
    let receipt = json!({"ok":true});
    store.finish_call(&run, &call, &receipt).await?;
    let mut tx = store.write().await?;
    retire(&mut tx).await?;
    store.commit(tx).await?;
    store.finish_call(&run, &call, &receipt).await?;
    let corrections: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM commitment_deliveries WHERE cid='work-1'
           AND json_extract(payload,'$.outcome')='late_success'",
    )
    .fetch_one(&store.pool)
    .await?;
    assert_eq!(corrections, 0);
    Ok(())
}

#[tokio::test]
async fn stopping_execution_only_cancels_the_exclusively_owned_run() -> Result<()> {
    for status in ["stopped", "requested", "shared"] {
        let (_temp, store) = fresh().await?;
        let run = queue(&store).await?;
        if status != "stopped" {
            let active = claim(&store).await?;
            store.apply_inputs(&active).await?;
        }
        if status == "shared" {
            // The new input has been accepted but not applied yet.
            store
                .steer(&run.id, "other", prompt("other", "An unrelated task").input)
                .await?;
        }
        let mut tx = store.write().await?;
        retire(&mut tx).await?;
        let result = stop_execution(&mut tx, "work-1", 1).await?;
        store.commit(tx).await?;
        assert_eq!(result[status], json!([run.id]));
        let worker = store.run(&run.id).await?;
        assert_eq!(worker.cancel_requested, status != "shared");
        assert_eq!(
            worker.state,
            if status == "stopped" {
                "cancelled"
            } else {
                "running"
            }
        );
    }
    Ok(())
}

#[tokio::test]
async fn recheck_does_not_block_its_own_authorizing_reply() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let (run, call) = pending(&store).await?;
    let card = serde_json::from_value(json!({"cid":"work-1","bound_rev":1,"change_seq":1}))?;
    let reply = store
        .submit_with_reference(
            "top",
            prompt("follow", "Proceed with the report"),
            Some(card),
        )
        .await?;
    let active = claim(&store).await?;
    assert_eq!(active.id, reply.id);
    store.apply_inputs(&active).await?;
    let mut tx = store.write().await?;
    assert!(super::editing(&mut tx, "work-1", 1).await?);
    sqlx::query(
        "UPDATE commitment_links SET source_input_seq=(SELECT seq FROM inputs
        WHERE run_id=? AND request_key='follow') WHERE request_id='slot-1'",
    )
    .bind(&reply.id)
    .execute(&mut *tx)
    .await?;
    assert!(!super::editing(&mut tx, "work-1", 1).await?);
    store.commit(tx).await?;
    assert_eq!(
        store
            .guard_tool_hook(&run.id, &call.call.name, &json!({}))
            .await?,
        None
    );
    Ok(())
}

#[tokio::test]
async fn stale_card_cannot_be_bypassed_by_a_direct_coordinator_write() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let (_child, _call) = pending(&store).await?;
    let card = serde_json::from_value(json!({"cid":"work-1","bound_rev":1,"change_seq":1}))?;
    store
        .submit_with_reference("top", prompt("follow", "Update the report"), Some(card))
        .await?;
    let active = claim(&store).await?;
    store.apply_inputs(&active).await?;
    assistant(&store, &active, Some("write_file")).await?;
    let call = store.next_call(&active).await?.unwrap();
    assert_eq!(
        store
            .guard_tool_hook(&active.id, "write_file", &json!({}))
            .await?,
        None
    );
    let mut tx = store.write().await?;
    retire(&mut tx).await?;
    store.commit(tx).await?;
    assert_eq!(
        store
            .guard_tool_hook(&active.id, "read_file", &json!({}))
            .await?,
        None
    );
    assert!(matches!(
        start(&store, &active, &call).await?,
        CallStart::Reload
    ));
    assert_skipped(&store, &active, &call).await
}

#[tokio::test]
async fn explicit_retry_requires_a_new_claim_and_never_uses_an_old_approval() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let (run, call) = pending(&store).await?;
    assert!(matches!(
        start(&store, &run, &call).await?,
        CallStart::NeedsApproval
    ));
    let card = store.approvals(true).await?.remove(0);
    store.decide(card["id"].as_str().unwrap(), true).await?;
    let active = claim(&store).await?;
    let granted = store.next_call(&active).await?.unwrap();
    assert!(granted.approved);
    assert!(matches!(
        start(&store, &active, &granted).await?,
        CallStart::Started
    ));
    store.recover().await?;
    assert_eq!(store.run(&run.id).await?.state, "needs_recovery");
    let unknown: String =
        sqlx::query_scalar("SELECT verdict FROM commitment_links WHERE request_id='slot-1'")
            .fetch_one(&store.pool)
            .await?;
    assert_eq!(unknown, "uncertain");
    store.resolve_recovery(&run.id, &call.id, "retry").await?;
    let resumed = claim(&store).await?;
    let retry = store.next_call(&resumed).await?.unwrap();
    assert!(!retry.approved);
    assert!(matches!(
        start(&store, &resumed, &retry).await?,
        CallStart::NeedsApproval
    ));
    let current = store.approvals(true).await?.remove(0);
    assert_ne!(card["id"], current["id"]);
    Ok(())
}

#[tokio::test]
async fn mixed_inputs_block_a_write_without_cancelling_a_read_or_redelegating() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let (run, call) = pending(&store).await?;
    assert_eq!(
        store
            .guard_tool_hook(&run.id, "spawn_agent", &json!({}))
            .await?,
        Some("local_assignment_only")
    );
    store
        .steer(
            &run.id,
            "other",
            prompt("other", "Check the other file").input,
        )
        .await?;
    assert_eq!(
        store
            .guard_tool_hook(&run.id, "read_file", &json!({}))
            .await?,
        None
    );
    assert_eq!(
        store
            .guard_tool_hook(&run.id, "write_file", &json!({}))
            .await?,
        Some("ambiguous_assignment")
    );
    assert!(matches!(
        start(&store, &run, &call).await?,
        CallStart::Reload
    ));
    assert_skipped(&store, &run, &call).await?;
    assert!(!store.run(&run.id).await?.cancel_requested);
    Ok(())
}

#[tokio::test]
async fn skipping_an_uncertain_write_does_not_authorize_an_automatic_replay() -> Result<()> {
    let (_temp, store) = fresh().await?;
    store
        .change_global_permissions(serde_json::from_value(json!({"write":"allow"}))?)
        .await?;
    let (run, call) = pending(&store).await?;
    assert!(matches!(
        start(&store, &run, &call).await?,
        CallStart::Started
    ));
    store.recover().await?;
    store.resolve_recovery(&run.id, &call.id, "skip").await?;
    let resumed = claim(&store).await?;
    assert_eq!(
        store
            .guard_tool_hook(&resumed.id, "read_file", &json!({}))
            .await?,
        None
    );
    assistant(&store, &resumed, Some("write_file")).await?;
    let replay = store.next_call(&resumed).await?.unwrap();
    assert!(matches!(
        start(&store, &resumed, &replay).await?,
        CallStart::Reload
    ));
    let message = store
        .messages(&resumed.chat_id, None, 10)
        .await?
        .pop()
        .unwrap();
    assert!(
        matches!(message.item,Item::Tool{output,..} if output["reason"]=="unconfirmed_prior_effect")
    );
    Ok(())
}
