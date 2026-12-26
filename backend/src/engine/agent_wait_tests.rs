use super::Service;
use crate::codex_mode::config::{CodexApprovalPolicy, CodexSandboxMode};
use crate::codex_mode::tools::execute_codex_multi_agent;
use crate::store::{CallStart, ChatMode, NewChat, PendingCall, Store, ToolAccess};
use crate::types::{Call, Chat, Item, Run};
use anyhow::Result;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

async fn fixture(
    fork: bool,
) -> Result<(tempfile::TempDir, Service, Chat, Run, PendingCall, Value)> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dunce::canonicalize(dir.path())?).await?;
    let model = serde_json::from_value(json!({"spec":{
        "name":"Fixture","model":"fixture","url":"http://127.0.0.1:9/v1","wire":"responses"
    }}))?;
    store.save_model(None, model).await?;
    let service = Service::new(store, 1, CancellationToken::new(), "http://127.0.0.1:0")?;
    let chat = service
        .store
        .create_chat(NewChat {
            mode: ChatMode::Quick,
            ..Default::default()
        })
        .await?;
    let request = serde_json::from_value(json!({
        "request_id":"parent", "input":{"text":"parent", "files":[]}
    }))?;
    service.store.submit(&chat.id, request).await?;
    let (run, _, _) = service.claim_next(0).await?.unwrap();
    service.store.apply_inputs(&run).await?;
    let args = json!({"message":"inspect", "agent_type":"reader", "fork_context":fork});
    let call = Call {
        id: "provider-call".into(),
        name: "spawn_agent".into(),
        arguments: args.to_string(),
    };
    let reply = Item::Assistant {
        text: String::new(),
        calls: vec![call.clone()],
        provider_items: Vec::new(),
    };
    service
        .store
        .record_reply(&run, &reply, &[call], json!({}))
        .await?;
    let pending = service.store.next_call(&run).await?.unwrap();
    let started = service
        .store
        .start_codex_call(
            &run,
            &pending,
            ToolAccess::Ordinary,
            &args,
            &CodexSandboxMode::WorkspaceWrite,
            &CodexApprovalPolicy::OnRequest,
        )
        .await?;
    assert!(matches!(started, CallStart::Started));
    Ok((dir, service, chat, run, pending, args))
}

#[tokio::test]
async fn codex_spawn_recovers_one_child_and_one_parent_receipt() -> Result<()> {
    for fork in [false, true] {
        let (dir, service, chat, run, call, args) = fixture(fork).await?;
        let spawn =
            || execute_codex_multi_agent(&service, &chat, &run, &call.id, "spawn_agent", &args);
        let text = spawn().await?;
        assert_eq!(spawn().await?, text);
        let response: Value = serde_json::from_str(&text)?;
        assert_eq!(response["nickname"], "reader");
        // The process exits after dispatch and before finish_call.
        service.store.pool.close().await;
        drop(service);
        let store = Store::open(dunce::canonicalize(dir.path())?).await?;
        store.recover().await?;
        store.recover().await?;
        assert_eq!(store.run(&run.id).await?.state, "queued");
        assert!(store.next_call(&run).await?.is_none());
        let children: Vec<String> = sqlx::query_scalar(
            "SELECT r.chat_id FROM runs r JOIN chats c ON c.id=r.chat_id WHERE c.parent_id=?",
        )
        .bind(&chat.id)
        .fetch_all(&store.pool)
        .await?;
        assert_eq!(children, vec![response["agent_id"].as_str().unwrap()]);
        let results: Vec<_> = store
            .messages(&chat.id, None, 20)
            .await?
            .into_iter()
            .filter_map(|message| match message.item {
                Item::Tool {
                    call_id, output, ..
                } if call_id == call.call.id => Some(output),
                _ => None,
            })
            .collect();
        assert_eq!(
            results,
            vec![json!({
                "ok":true, "__codex_wire_type":"function_call_output", "output":text
            })]
        );
    }
    Ok(())
}

#[tokio::test]
async fn codex_spawn_receipt_failure_rolls_back_the_child() -> Result<()> {
    let (_dir, service, chat, run, call, args) = fixture(false).await?;
    let store = &service.store;
    sqlx::query(
        "CREATE TRIGGER reject_receipt BEFORE UPDATE OF output ON calls
         BEGIN SELECT RAISE(ABORT,'test receipt failure'); END",
    )
    .execute(&store.pool)
    .await?;
    assert!(
        execute_codex_multi_agent(&service, &chat, &run, &call.id, "spawn_agent", &args,)
            .await
            .is_err()
    );
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM chats WHERE parent_id=?")
        .bind(&chat.id)
        .fetch_one(&store.pool)
        .await?;
    assert_eq!(count, 0);
    store.recover().await?;
    assert_eq!(store.next_call(&run).await?.unwrap().id, call.id);
    Ok(())
}

async fn queued_child(
    service: &Service,
    chat: &Chat,
    run: &Run,
    call: &PendingCall,
    args: &Value,
) -> Result<Value> {
    let text = execute_codex_multi_agent(service, chat, run, &call.id, "spawn_agent", args).await?;
    service
        .store
        .finish_call(
            run,
            call,
            &json!({
                "ok":true, "__codex_wire_type":"function_call_output", "output":text
            }),
        )
        .await?;
    let response: Value = serde_json::from_str(&text)?;
    Ok(json!({"targets":[response["agent_id"]]}))
}

#[tokio::test]
async fn single_slot_wait_dispatches_child_and_reacquires_before_returning() -> Result<()> {
    let (_dir, service, chat, run, call, args) = fixture(false).await?;
    let targets = queued_child(&service, &chat, &run, &call, &args).await?;
    assert!(service.claim_next(1).await?.is_none());
    let released = service.store.changed.notified();
    let wait = execute_codex_multi_agent(&service, &chat, &run, "wait", "wait_agent", &targets);
    tokio::pin!(wait);
    tokio::select! {
        result = &mut wait => panic!("wait ended before dispatch: {result:?}"),
        ready = timeout(Duration::from_secs(5), released) => ready?,
    }
    assert!(service.active.lock().await[&run.id].permit.is_none());
    let (child, _, _) = service.claim_next(1).await?.unwrap();
    assert_eq!(targets["targets"][0], child.chat_id);
    service.store.fail_run(&child.id, "fixture result").await?;
    // A terminal DB commit wakes the parent before drive drops the child's permit.
    assert!(timeout(Duration::from_millis(30), &mut wait).await.is_err());
    service.active.lock().await.remove(&child.id);
    let result: Value = serde_json::from_str(&timeout(Duration::from_secs(5), wait).await??)?;
    assert_eq!(result["timed_out"], false);
    assert_eq!(
        result["status"][&child.chat_id]["errored"],
        "fixture result"
    );
    assert!(service.active.lock().await[&run.id].permit.is_some());
    Ok(())
}

#[tokio::test]
async fn parked_parent_remains_cancellable_with_child_occupying_its_slot() -> Result<()> {
    let (_dir, service, chat, run, call, args) = fixture(false).await?;
    let targets = queued_child(&service, &chat, &run, &call, &args).await?;
    let cancel = service.active.lock().await[&run.id].cancel.clone();
    let released = service.store.changed.notified();
    let wait = execute_codex_multi_agent(&service, &chat, &run, "wait", "wait_agent", &targets);
    tokio::pin!(wait);
    tokio::select! {
        result = &mut wait => panic!("wait ended before dispatch: {result:?}"),
        ready = timeout(Duration::from_secs(5), released) => ready?,
    }
    let (child, child_cancel, _) = service.claim_next(1).await?.unwrap();
    service.cancel(&run.id).await?;
    assert!(cancel.is_cancelled());
    assert!(!child_cancel.is_cancelled());
    assert!(service.active.lock().await[&child.id].permit.is_some());
    Ok(())
}
