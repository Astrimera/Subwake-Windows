use super::{CallStart, NewChat, Store, Submission, TaskSpec, ToolAccess};
use crate::provider::registry::ModelInput;
use crate::types::{Call, Input, Item, Run};
use anyhow::Result;
use serde_json::{Value, json};

pub(super) async fn fresh() -> Result<(tempfile::TempDir, Store)> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(dunce::canonicalize(directory.path())?).await?;
    let model: ModelInput = serde_json::from_value(json!({"spec":{
        "name":"Local fixture","model":"fixture","url":"http://127.0.0.1:9/v1","wire":"responses",
        "efforts":["low","high"]
    }}))?;
    store.save_model(None, model).await?;
    Ok((directory, store))
}

fn prompt(key: &str, text: &str) -> Submission {
    Submission {
        request_id: key.into(),
        input: Input {
            text: text.into(),
            files: vec![],
        },
        model_id: None,
        effort: None,
        max_steps: None,
    }
}

pub(super) fn task_spec(key: &str, target: &str) -> TaskSpec {
    TaskSpec {
        request_id: key.into(),
        title: key.into(),
        brief: format!("Work on {key}"),
        target_chat_id: Some(target.into()),
        project_id: None,
        model_id: None,
        effort: None,
        role_id: None,
        required_capabilities: vec![],
        checks: vec![],
        artifacts: vec![],
        depends_on: vec![],
    }
}

async fn claim(store: &Store) -> Result<Run> {
    Ok(store
        .claim(std::iter::empty())
        .await?
        .expect("available run"))
}

async fn assistant(store: &Store, run: &Run, tool: Option<&str>) -> Result<()> {
    let calls: Vec<_> = tool
        .map(|tool| Call {
            id: "fixture-call".into(),
            name: tool.into(),
            arguments: "{}".into(),
        })
        .into_iter()
        .collect();
    store
        .record_reply(
            run,
            &Item::Assistant {
                text: "fixture".into(),
                calls: calls.clone(),
                provider_items: vec![],
            },
            &calls,
            Value::Null,
        )
        .await?;
    Ok(())
}

#[tokio::test]
async fn ready_dependency_cannot_displace_suspended_chat_owner() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let first_chat = store.create_chat(NewChat::default()).await?;
    let worker = store.create_chat(NewChat::default()).await?;
    let prerequisite = store
        .delegate("top", None, task_spec("prerequisite", &first_chat.id))
        .await?;
    let run = claim(&store).await?;
    assert_eq!(Some(&run.id), prerequisite.active_run_id.as_ref());
    store.apply_inputs(&run).await?;
    assistant(&store, &run, None).await?;
    assert!(store.finish_answer(&run).await?);

    let mut blocked_spec = task_spec("older-blocked", &worker.id);
    blocked_spec.depends_on.push(prerequisite.id.clone());
    let older = store.delegate("top", None, blocked_spec).await?;
    let later = store
        .submit(&worker.id, prompt("ordinary", "later ordinary turn"))
        .await?;
    assert_eq!(claim(&store).await?.id, later.id);
    store.apply_inputs(&later).await?;
    assistant(&store, &later, Some("run_command")).await?;
    let pending = store.next_call(&later).await?.unwrap();
    store
        .ask(&later, &pending, json!({"kind":"permission"}))
        .await?;

    let queued = store
        .submit(&worker.id, prompt("queued", "accepted but cancelled"))
        .await?;
    store.request_cancel(&queued.id).await?;
    let receipt = store
        .inputs(&worker.id, None, 20)
        .await?
        .into_iter()
        .find(|item| item.request_id == "queued")
        .unwrap();
    assert_eq!(receipt.state, "closed");
    assert!(matches!(receipt.item,Item::User{text,..} if text=="accepted but cancelled"));
    assert!(receipt.message_seq.is_none());
    let listing = store
        .find_chats(super::ChatFilter {
            search: "accepted but cancelled",
            limit: Some(10),
            ..Default::default()
        })
        .await?;
    assert_eq!(
        listing.rows[0].run_state.as_deref(),
        Some("waiting_approval")
    );

    store
        .review_task(&prerequisite.id, &run.id, None, "Reviewed prerequisite")
        .await?;
    let id = store.approvals(true).await?[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    store.decide(&id, true).await?;
    assert!(
        store
            .claim([later.id.as_str()].into_iter())
            .await?
            .is_none()
    );
    let resumed = claim(&store).await?;
    assert_eq!(resumed.id, later.id);
    store
        .finish_call(&resumed, &pending, &json!({"ok":true}))
        .await?;
    assistant(&store, &resumed, None).await?;
    assert!(store.finish_answer(&resumed).await?);
    let earlier = claim(&store).await?;
    assert_eq!(Some(&earlier.id), older.active_run_id.as_ref());
    store.apply_inputs(&earlier).await?;
    let inputs = store.inputs(&worker.id, None, 20).await?;
    assert!(
        inputs
            .iter()
            .any(|item| item.run_id == earlier.id && item.state == "applied")
    );
    Ok(())
}

#[tokio::test]
async fn interrupted_tool_retries_with_new_approval_and_current_permissions() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let chat = store.create_chat(NewChat::default()).await?;
    store
        .submit(&chat.id, prompt("ask", "Use approved tool"))
        .await?;
    let run = claim(&store).await?;
    store.apply_inputs(&run).await?;
    assistant(&store, &run, Some("run_command")).await?;
    let call = store.next_call(&run).await?.unwrap();
    assert!(matches!(
        store
            .start_call(&run, &call, ToolAccess::Shell, &chat.settings)
            .await?,
        CallStart::NeedsApproval
    ));
    store.ask(&run, &call, json!({"kind":"permission"})).await?;
    let old = store.approvals(true).await?[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    store.decide(&old, true).await?;
    let run = claim(&store).await?;
    let call = store.next_call(&run).await?.unwrap();
    assert!(matches!(
        store
            .start_call(&run, &call, ToolAccess::Shell, &chat.settings)
            .await?,
        CallStart::Started
    ));
    store.recover().await?;
    store.resolve_recovery(&run.id, &call.id, "retry").await?;
    let run = claim(&store).await?;
    let call = store.next_call(&run).await?.unwrap();
    assert!(matches!(
        store
            .start_call(&run, &call, ToolAccess::Shell, &chat.settings)
            .await?,
        CallStart::NeedsApproval
    ));
    store.ask(&run, &call, json!({"kind":"permission"})).await?;
    let new = store.approvals(true).await?[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(old, new);
    assert_eq!(store.decide(&old, true).await?.state, "waiting_approval");
    assert_eq!(store.approvals(true).await?[0]["id"], new);
    store.decide(&new, true).await?;
    let run = claim(&store).await?;
    let call = store.next_call(&run).await?.unwrap();
    let mut deny = chat.settings.clone();
    deny.permissions.shell = crate::types::Decision::Deny;
    store
        .change_chat(
            &chat.id,
            super::ChatChange {
                title: None,
                settings: Some(deny),
                pinned: None,
                archived: None,
                read_through: None,
            },
        )
        .await?;
    assert!(matches!(
        store
            .start_call(&run, &call, ToolAccess::Shell, &chat.settings)
            .await?,
        CallStart::Denied
    ));
    Ok(())
}

#[tokio::test]
async fn followup_receipt_remains_idempotent_after_worker_finishes() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let worker = store.create_chat(NewChat::default()).await?;
    store
        .submit("top", prompt("supervise", "Send a follow-up"))
        .await?;
    let actor = claim(&store).await?;
    assistant(&store, &actor, Some("follow_up_task")).await?;
    let call = store.next_call(&actor).await?.unwrap();
    let top = store.chat("top").await?;
    assert!(matches!(
        store
            .start_call(&actor, &call, ToolAccess::Ordinary, &top.settings)
            .await?,
        CallStart::Started
    ));
    let task = store
        .delegate("top", Some(&actor), task_spec("work", &worker.id))
        .await?;
    let target = claim(&store).await?;
    let receipt = store
        .follow_up_task(Some(&actor), &task.id, prompt(&call.id, "Continue"))
        .await?;
    assert_eq!(receipt.id, target.id);
    store.apply_inputs(&target).await?;
    assistant(&store, &target, None).await?;
    assert!(store.finish_answer(&target).await?);
    let replay = store
        .follow_up_task(Some(&actor), &task.id, prompt(&call.id, "Continue"))
        .await?;
    assert_eq!(replay.id, target.id);
    assert_eq!(store.task_runs(&task.id, None, 20).await?.len(), 1);
    assert_eq!(store.inputs(&worker.id, None, 20).await?.len(), 2);

    let existing = store.create_chat(NewChat::default()).await?;
    let old = store
        .delegate(&worker.id, None, task_spec("old", &existing.id))
        .await?;
    assert!(
        store
            .follow_up_task(
                Some(&target),
                &old.id,
                prompt("out-of-scope", "Widen privileges")
            )
            .await
            .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn unshipped_schema_version_fails_before_readiness() -> Result<()> {
    let (temp, store) = fresh().await?;
    sqlx::query("PRAGMA user_version=1")
        .execute(&store.pool)
        .await?;
    store.pool.close().await;
    let root = dunce::canonicalize(temp.path())?;
    assert!(Store::open(root).await.is_err());
    assert!(!temp.path().join("connection-v1.json").exists());
    Ok(())
}
