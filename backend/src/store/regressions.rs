use super::{CallStart, NewChat, RunLane, Store, Submission, TaskSpec, ToolAccess};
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

pub(super) fn prompt(key: &str, text: &str) -> Submission {
    Submission {
        request_id: key.into(),
        input: Input {
            text: text.into(),
            files: vec![],
            injected_prefix: None,
        },
        model_id: None,
        effort: None,
        max_steps: None,
        step_budget: None,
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
        target_tier: None,
        role_id: None,
        model_intensity: None,
        task_precision: None,
        task_kind: None,
        read_only: false,
        review_round: None,
        high_risk_paths: vec![],
        allow_extra_review_round: false,
        required_capabilities: vec![],
        criteria: vec![],
        checks: vec![],
        artifacts: vec![],
        depends_on: vec![],
        isolation: None,
        cli: None,
        acp_worker_id: None,
        lightweight: false,
    }
}

pub(super) async fn claim(store: &Store) -> Result<Run> {
    Ok(store
        .claim(std::iter::empty(), &ALL_LANES)
        .await?
        .expect("available run")
        .run)
}

const ALL_LANES: [RunLane; 3] = [RunLane::Coordinator, RunLane::Manager, RunLane::Execution];

#[tokio::test]
async fn project_removal_persists_without_deleting_files_chats_or_the_manager() -> Result<()> {
    let (data, store) = fresh().await?;
    let dir = tempfile::tempdir()?;
    let sentinel = dir.path().join("keep.txt");
    std::fs::write(&sentinel, "preserve")?;
    let root = dir.path().display().to_string();
    let project = store.create_project("temporary".into(), root.clone()).await?;
    let create = |mode: &str| serde_json::from_value::<NewChat>(
        json!({"project_id":project.id,"mode":mode}),
    );
    let manager = store.create_chat(create("workspace")?).await?;
    let quick = store.create_chat(create("quick")?).await?;
    let visible = || super::ChatFilter { project: Some(project.id.as_str()), ..Default::default() };
    assert!(store.remove_project(&project.id, Some("stale")).await.is_err());
    assert_eq!(store.find_chats(visible()).await?.rows.len(), 2);
    store.remove_project(&project.id, Some(&project.root)).await?;
    assert_eq!(std::fs::read_to_string(&sentinel)?, "preserve");
    store.pool.close().await;
    let store = Store::open(dunce::canonicalize(data.path())?).await?;
    assert!(store.projects().await?.is_empty());
    assert!(store.search_projects("temporary", None).await?.is_empty());
    assert!(store.find_chats(visible()).await?.rows.is_empty());
    assert_eq!(store.chat(&quick.id).await?.project_id.as_ref(), Some(&project.id));
    assert!(store.workspace(&quick).await.is_err());
    assert!(store.create_chat(create("workspace")?).await.is_err());
    assert!(store.create_chat(create("quick")?).await.is_err());
    assert!(store.submit(&quick.id, prompt("removed", "blocked")).await.is_err());
    assert!(store.relocate_project(&project.id, &project.root, root.clone()).await.is_err());
    let other = tempfile::tempdir()?;
    assert!(store.open_project_folder(root.clone(), Some("wrong-id")).await.is_err());
    assert!(store.open_project_folder(other.path().display().to_string(), Some(&project.id)).await.is_err());
    assert!(store.projects().await?.is_empty());
    let restored = store.open_project_folder(root.clone(), Some(&project.id)).await?;
    assert_eq!(restored.id, project.id);
    assert_eq!(restored.title, project.title);
    assert!(store.open_project_folder(root.clone(), Some(&project.id)).await.is_err());
    assert_eq!(store.open_project_folder(root.clone(), None).await?.title, project.title);
    let renamed = store.create_project("restored".into(), root).await?;
    assert_eq!(renamed.title, "restored");
    assert_eq!(renamed.id, project.id);
    assert_eq!(restored.manager_chat_id.as_ref(), Some(&manager.id));
    assert_eq!(store.find_chats(visible()).await?.rows.len(), 2);
    assert_eq!(store.workspace(&quick).await?, dunce::canonicalize(dir.path())?);
    store.submit(&quick.id, prompt("busy", "test")).await?;
    assert!(store.remove_project(&project.id, Some(&project.root)).await.is_err());
    assert!(store.remove_project(&project.id, None).await.is_err());
    assert_eq!(store.projects().await?.len(), 1);
    Ok(())
}

#[tokio::test]
async fn project_removal_works_when_the_directory_is_already_missing() -> Result<()> {
    let (_data, store) = fresh().await?;
    let dir = tempfile::tempdir()?;
    let project = store.create_project("old".into(), dir.path().display().to_string()).await?;
    dir.close()?;
    store.remove_project(&project.id, Some(&project.root)).await?;
    assert!(store.projects().await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn moving_a_project_retains_manager_and_chats_and_rejects_stale_or_busy_changes() -> Result<()> {
    let (_data, store) = fresh().await?;
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("old");
    let next = dir.path().join("new");
    let occupied = dir.path().join("other");
    std::fs::create_dir(&root)?;
    std::fs::create_dir(&occupied)?;
    let project = store.create_project("sample".into(), root.display().to_string()).await?;
    let other = store.create_project("other".into(), occupied.display().to_string()).await?;
    let create = |mode: &str| serde_json::from_value::<NewChat>(
        json!({"title":"same","project_id":project.id,"mode":mode}),
    );
    let quick = store.create_chat(create("quick")?).await?;
    let manager = store.create_chat(create("workspace")?).await?;
    assert_ne!(manager.id, quick.id);
    assert!(store.relocate_project(&project.id, &project.root, other.root).await.is_err());
    std::fs::rename(&root, &next)?;
    let path = next.display().to_string();
    assert!(store.relocate_project(&project.id, "stale", path.clone()).await.is_err());
    let saved = store.relocate_project(&project.id, &project.root, path).await?;
    assert_eq!(saved.id, project.id);
    assert_eq!(saved.manager_chat_id.as_deref(), Some(manager.id.as_str()));
    assert_eq!(store.create_chat(create("workspace")?).await?.id, manager.id);
    assert_eq!(store.workspace(&quick).await?, dunce::canonicalize(&next)?);
    let alternative = dir.path().join("alt");
    std::fs::create_dir(&alternative)?;
    store.submit(&quick.id, prompt("first", "busy")).await?;
    assert!(store.relocate_project(&saved.id, &saved.root, alternative.display().to_string()).await.is_err());
    assert_eq!(store.workspace(&quick).await?, dunce::canonicalize(&next)?);
    Ok(())
}

#[tokio::test]
async fn unassigned_chats_are_filtered_in_sql_before_the_page_limit() -> Result<()> {
    use super::{ChatFilter, ChatMode};
    let (_data, store) = fresh().await?;
    let workspace = tempfile::tempdir()?;
    let project = store.create_project("new".into(), workspace.path().display().to_string()).await?;
    let loose = store.create_chat(NewChat { mode: ChatMode::Quick, ..Default::default() }).await?;
    for _ in 0..3 {
        store.create_chat(NewChat {
            mode: ChatMode::Quick, project_id: Some(project.id.clone()), ..Default::default()
        }).await?;
    }
    let page = store.find_chats(ChatFilter {
        unassigned:true, mode:Some(ChatMode::Quick), limit:Some(1), ..Default::default()
    }).await?;
    assert_eq!(page.rows.len(), 1);
    assert_eq!(page.rows[0].chat.id, loose.id);
    assert!(page.next_cursor.is_none());
    Ok(())
}

#[tokio::test]
async fn external_prompt_groups_every_steer_once_and_includes_readable_attachment_metadata() -> Result<()> {
    let (_data, store) = fresh().await?;
    let chat = store.create_chat(Default::default()).await?;
    store.submit(&chat.id, prompt("start", "initial")).await?;
    let run = claim(&store).await?;
    store.apply_inputs(&run).await?;
    assert_eq!(store.cli_prompt(&run, String::new(), false).await?, "initial");
    assistant(&store, &run, None).await?;
    let file = store.store_file(&chat.id, None, "notes.txt".into(), None, b"file-only-token".to_vec()).await?;
    let first = Input { text:"additional one".into(), files:vec![file.id.clone()], injected_prefix: None };
    store.steer(&run.id, "first", first.clone()).await?;
    store.steer(&run.id, "second", prompt("ignored", "additional two").input).await?;
    store.steer(&run.id, "first", first).await?;
    store.apply_inputs(&run).await?;
    assert!(store.cli_prompt(&run, "fallback".into(), true).await.is_err());
    let payload = store.cli_prompt(&run, "fallback".into(), false).await?;
    assert!(payload.starts_with("additional one"));
    assert!(payload.ends_with("\n\nadditional two"));
    assert_eq!(payload.matches("additional one").count(), 1);
    assert_eq!(payload.matches("file-only-token").count(), 1);
    assert!(payload.contains("notes.txt"));
    assert!(!payload.contains("initial"));
    let receipts = store.inputs(&chat.id, None, 10).await?;
    let tail = store.input_range(&chat.id, Some(receipts[0].seq), None, 1).await?;
    assert_eq!(tail[0].request_id, "first");
    Ok(())
}

#[tokio::test]
async fn chat_creation_receipt_is_atomic_and_survives_restart() -> Result<()> {
    let (data, store) = fresh().await?;
    let chat = || super::NewChat {
        mode: super::ChatMode::Quick,
        title: Some("Receipt test".into()),
        ..Default::default()
    };
    let key = Some("new-chat-probe");
    let (a, b) = tokio::try_join!(
        store.create_chat_once(chat(), key),
        store.create_chat_once(chat(), key)
    )?;
    assert_eq!(a.id, b.id);
    drop(store);
    let reopened = Store::open(dunce::canonicalize(data.path())?).await?;
    assert_eq!(reopened.create_chat_once(chat(), key).await?.id, a.id);
    assert!(reopened.create_chat_once(Default::default(), key).await.is_err());
    assert_ne!(reopened.create_chat(chat()).await?.id, a.id);
    Ok(())
}

#[tokio::test]
async fn visible_text_indexes_preserve_search_and_unread_counts() -> Result<()> {
    let (_data, store) = fresh().await?;
    let chat = store.create_chat(Default::default()).await?;
    store.submit(&chat.id, prompt("start", "测试 MixedCase")).await?;
    let run = claim(&store).await?;
    store.apply_inputs(&run).await?;
    let notice = store.append_system_notice(&run, "可见通知".into()).await?;
    store.append_system_notice(&run, String::new()).await?;
    assistant(&store, &run, None).await?;
    assert!(store.finish_answer(&run).await?);
    for search in ["测试 mixedcase", "可见通知", "FiXtUrE"] {
        let page = store.find_chats(super::ChatFilter { search, ..Default::default() }).await?;
        assert_eq!(page.rows.len(), 1);
        assert_eq!(page.rows[0].chat.id, chat.id);
        assert_eq!(page.rows[0].unread, 2);
        assert!(page.rows[0].search_match.is_none());
        let mut rows = page.rows;
        store.add_chat_search_matches(&mut rows, search).await?;
        let hit = rows[0].search_match.as_ref().unwrap();
        assert!(hit.matched.eq_ignore_ascii_case(search));
        if search == "可见通知" {
            assert_eq!(hit.seq, notice);
        }
    }
    store.change_chat(&chat.id, serde_json::from_value(json!({"read_through":notice}))?).await?;
    let filter = || super::ChatFilter { search: "可见通知", ..Default::default() };
    assert_eq!(store.find_chats(filter()).await?.rows[0].unread, 1);
    sqlx::query("UPDATE runs SET silent=1 WHERE id=?")
        .bind(&run.id).execute(&store.pool).await?;
    assert_eq!(store.find_chats(filter()).await?.rows[0].unread, 0);
    Ok(())
}

#[tokio::test]
async fn rewind_excludes_receipts_and_search_hits_but_preserves_idempotent_replay() -> Result<()> {
    let (_data, store) = fresh().await?;
    let chat = store.create_chat(Default::default()).await?;
    for key in ["retain", "remove-from-search"] {
        store.submit(&chat.id, prompt(key, key)).await?;
        let run = claim(&store).await?;
        store.apply_inputs(&run).await?;
        assistant(&store, &run, None).await?;
        assert!(store.finish_answer(&run).await?);
    }
    let messages = store.messages(&chat.id, None, 20).await?;
    let target = messages[1].seq;
    store.rewind_chat(&chat.id, serde_json::from_value(json!({
        "target_message_seq":target, "mode":"conversation"
    }))?).await?;
    let key = "remove-from-search";
    store.submit(&chat.id, prompt(key, key)).await?;
    assert!(store.claim(std::iter::empty(), &ALL_LANES).await?.is_none());
    assert_eq!(store.messages(&chat.id, None, 20).await?.len(), 2);
    assert_eq!(store.inputs(&chat.id, None, 20).await?.len(), 1);
    assert!(store.find_chats(super::ChatFilter { search:key, ..Default::default() }).await?.rows.is_empty());
    Ok(())
}

#[tokio::test]
async fn project_manager_steers_or_queues_an_independent_chat_and_retries_once() -> Result<()> {
    let (_data, store) = fresh().await?;
    let workspace = tempfile::tempdir()?;
    let project = store
        .create_project("fixture".into(), workspace.path().display().to_string())
        .await?;
    let create = |mode: &str| {
        serde_json::from_value::<NewChat>(
            json!({"title":"same title","project_id":project.id,"mode":mode}),
        )
    };
    let manager = store.create_chat(create("workspace")?).await?;
    let peer = store.create_chat(create("quick")?).await?;
    let idle = store.create_chat(create("quick")?).await?;
    let outside = store.create_chat(Default::default()).await?;
    assert!(peer.parent_id.is_none());
    store
        .submit(&manager.id, prompt("manager", "manage"))
        .await?;
    let actor = claim(&store).await?;
    store.submit(&peer.id, prompt("active", "work")).await?;
    let active = claim(&store).await?;
    let listing = crate::tools::chat::ChatAccess::ManagedProject
        .search(&store, &manager, &json!({"active_only":true}))
        .await?;
    let chats = listing["chats"].as_array().unwrap();
    assert_eq!(chats.len(), 2);
    assert!(
        chats
            .iter()
            .any(|c| c["id"] == peer.id && c["run_state"] == "running")
    );
    let message = |id: &str, delivery: &str| {
        serde_json::from_value(
            json!({"chat_id":id,"text":"fixture instruction","delivery":delivery}),
        )
    };
    for (sender, target) in [
        (&actor, &outside.id),
        (&actor, &manager.id),
        (&active, &idle.id),
    ] {
        assert!(
            store
                .message_project_chat(sender, "denied", message(target, "now")?)
                .await
                .is_err()
        );
    }
    let sent = store
        .message_project_chat(&actor, "first", message(&peer.id, "now")?)
        .await?;
    assert_eq!(sent["run_id"], active.id);
    assert_eq!(sent["delivery"], "steered");
    let queued = store
        .message_project_chat(&actor, "later", message(&peer.id, "next_turn")?)
        .await?;
    assert_ne!(queued["run_id"], active.id);
    assert_eq!(queued["delivery"], "queued");
    assert!(store.claim(std::iter::empty(), &ALL_LANES).await?.is_none());
    store.apply_inputs(&active).await?;
    assistant(&store, &active, None).await?;
    assert!(store.finish_answer(&active).await?);
    let next = claim(&store).await?;
    assert_eq!(next.id, queued["run_id"]);
    let replay = store
        .message_project_chat(&actor, "first", message(&peer.id, "now")?)
        .await?;
    assert_eq!(replay["run_id"], active.id);
    let inputs = store.inputs(&peer.id, None, 10).await?;
    assert_eq!(inputs.len(), 3);
    assert!(
        inputs
            .iter()
            .filter(|i| i.request_id.starts_with("project-message:"))
            .all(|i| !i.user_authored)
    );
    let started = store
        .message_project_chat(&actor, "idle", message(&idle.id, "now")?)
        .await?;
    assert_eq!(started["delivery"], "queued");
    assert_eq!(claim(&store).await?.chat_id, idle.id);
    Ok(())
}

#[tokio::test]
async fn revoking_full_access_invalidates_an_advertised_tool_and_pending_settings_edits()
-> Result<()> {
    let (_temp, store) = fresh().await?;
    let patch = |enabled| serde_json::from_value(json!({"full_access":enabled}));
    assert!(
        store
            .apply_permission_change(patch(true)?, false)
            .await
            .is_err()
    );
    store.change_global_permissions(patch(true)?).await?;
    store
        .submit("top", prompt("full", "Use an execution tool"))
        .await?;
    let run = claim(&store).await?;
    store.apply_inputs(&run).await?;
    assistant(&store, &run, Some("run_command")).await?;
    let call = store.next_call(&run).await?.unwrap();
    let chat = store.chat("top").await?;
    store.change_global_permissions(patch(false)?).await?;
    assert!(matches!(
        store
            .start_call(
                &run,
                &call,
                ToolAccess::Shell,
                &chat.settings,
                &json!({}),
                true
            )
            .await?,
        CallStart::Reload
    ));
    assert!(matches!(
        store
            .start_call(
                &run,
                &call,
                ToolAccess::Shell,
                &chat.settings,
                &json!({}),
                false
            )
            .await?,
        CallStart::Denied
    ));
    assert!(
        store
            .apply_permission_change(patch(true)?, false)
            .await
            .is_err()
    );
    assert!(!store.global_permissions().await?.full_access);
    Ok(())
}

pub(super) async fn assistant(store: &Store, run: &Run, tool: Option<&str>) -> Result<()> {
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
    assistant(&store, &later, Some("ask_user")).await?;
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
            .claim([later.id.as_str()].into_iter(), &ALL_LANES)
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
async fn hook_rewrite_freezes_arguments_and_changed_scope_requires_fresh_approval() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let chat = store
        .create_chat(NewChat {
            mode: super::ChatMode::Quick,
            ..Default::default()
        })
        .await?;
    store
        .submit(&chat.id, prompt("hook-freeze", "fixture"))
        .await?;
    let run = claim(&store).await?;
    store.apply_inputs(&run).await?;
    assistant(&store, &run, Some("run_command")).await?;
    let pending = store.next_call(&run).await?.unwrap();
    let effective = json!({"command":"fixture","workdir":"initial"});
    let ask = store
        .start_call(
            &run,
            &pending,
            ToolAccess::Shell,
            &chat.settings,
            &effective,
            false,
        )
        .await?;
    assert!(matches!(ask, CallStart::NeedsApproval));
    let card = store.approvals(true).await?.remove(0);
    assert_eq!(card["detail"]["arguments"], effective);
    store.decide(card["id"].as_str().unwrap(), true).await?;
    let resumed = claim(&store).await?;
    let saved = store.next_call(&resumed).await?.unwrap();
    assert!(saved.approved);
    assert_eq!(
        serde_json::from_str::<Value>(&saved.call.arguments)?,
        effective
    );
    store
        .change_global_permissions(serde_json::from_value(json!({"mcp":"allow"}))?)
        .await?;
    let retry = store
        .start_call(
            &resumed,
            &saved,
            ToolAccess::Shell,
            &chat.settings,
            &effective,
            false,
        )
        .await?;
    assert!(matches!(retry, CallStart::NeedsApproval));
    let next = store.approvals(true).await?.remove(0);
    assert_ne!(card["id"], next["id"]);
    store.decide(next["id"].as_str().unwrap(), true).await?;
    let resumed = claim(&store).await?;
    let saved = store.next_call(&resumed).await?.unwrap();
    let changed = json!({"command":"fixture","workdir":"different"});
    let retry = store
        .start_call(
            &resumed,
            &saved,
            ToolAccess::Shell,
            &chat.settings,
            &changed,
            false,
        )
        .await?;
    assert!(matches!(retry, CallStart::NeedsApproval));
    assert_eq!(
        store.approvals(true).await?[0]["detail"]["arguments"],
        changed
    );
    Ok(())
}

#[tokio::test]
async fn codex_approval_replays_the_frozen_hook_rewrite() -> Result<()> {
    use crate::codex_mode::config::{CodexApprovalPolicy, CodexSandboxMode};
    let (_temp, store) = fresh().await?;
    let chat = store
        .create_chat(NewChat {
            mode: super::ChatMode::Quick,
            ..Default::default()
        })
        .await?;
    store
        .submit(&chat.id, prompt("codex-frozen", "fixture"))
        .await?;
    let run = claim(&store).await?;
    store.apply_inputs(&run).await?;
    assistant(&store, &run, Some("exec_command")).await?;
    let pending = store.next_call(&run).await?.unwrap();
    let effective =
        json!({"cmd":"echo fixture","workdir":"initial","prefix_rule":["git","status"]});
    let sandbox = CodexSandboxMode::WorkspaceWrite;
    let approval = CodexApprovalPolicy::Untrusted;
    let ask = store
        .start_codex_call(
            &run,
            &pending,
            ToolAccess::Shell,
            &effective,
            &sandbox,
            &approval,
        )
        .await?;
    assert!(matches!(ask, CallStart::NeedsApproval));
    let card = store.approvals(true).await?.remove(0);
    store
        .decide_with_options(card["id"].as_str().unwrap(), true, true)
        .await?;
    let remembered = store.execpolicy().await?;
    assert_eq!(remembered.rules.len(), 1);
    assert_eq!(remembered.rules[0].prefix, ["echo"]);
    let run = claim(&store).await?;
    let saved = store.next_call(&run).await?.unwrap();
    assert!(saved.approved);
    let args: Value = serde_json::from_str(&saved.call.arguments)?;
    assert_eq!(args, effective);
    let start = store
        .start_codex_call(&run, &saved, ToolAccess::Shell, &args, &sandbox, &approval)
        .await?;
    assert!(matches!(start, CallStart::Started));
    Ok(())
}

#[tokio::test]
async fn interrupted_tool_retries_with_new_approval_and_current_permissions() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let chat = store
        .create_chat(NewChat {
            mode: super::ChatMode::Quick,
            ..NewChat::default()
        })
        .await?;
    store
        .submit(&chat.id, prompt("ask", "Use approved tool"))
        .await?;
    let run = claim(&store).await?;
    store.apply_inputs(&run).await?;
    assistant(&store, &run, Some("run_command")).await?;
    let call = store.next_call(&run).await?.unwrap();
    assert!(matches!(
        store
            .start_call(&run, &call, ToolAccess::Shell, &chat.settings, &json!({}), false)
            .await?,
        CallStart::NeedsApproval
    ));
    let old = store.approvals(true).await?[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    store.decide(&old, true).await?;
    let run = claim(&store).await?;
    let call = store.next_call(&run).await?.unwrap();
    assert!(matches!(
        store
            .start_call(&run, &call, ToolAccess::Shell, &chat.settings, &json!({}), false)
            .await?,
        CallStart::Started
    ));
    store.recover().await?;
    store.resolve_recovery(&run.id, &call.id, "retry").await?;
    let run = claim(&store).await?;
    let call = store.next_call(&run).await?.unwrap();
    assert!(matches!(
        store
            .start_call(&run, &call, ToolAccess::Shell, &chat.settings, &json!({}), false)
            .await?,
        CallStart::NeedsApproval
    ));
    let new = store.approvals(true).await?[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(old, new);
    assert_eq!(store.decide(&old, true).await?.state, "waiting_approval");
    assert_eq!(store.approvals(true).await?[0]["id"], new);
    store
        .change_global_permissions(serde_json::from_value(json!({"shell":"allow"}))?)
        .await?;
    assert!(store.approvals(true).await?.is_empty());
    assert_eq!(store.run(&run.id).await?.state, "queued");
    store
        .change_global_permissions(serde_json::from_value(json!({"shell":"ask"}))?)
        .await?;
    let run = claim(&store).await?;
    let call = store.next_call(&run).await?.unwrap();
    assert!(!call.approved);
    assert!(matches!(
        store
            .start_call(&run, &call, ToolAccess::Shell, &chat.settings, &json!({}), false)
            .await?,
        CallStart::NeedsApproval
    ));
    let approval = store.approvals(true).await?.remove(0);
    assert_ne!(approval["id"], new);
    store.decide(approval["id"].as_str().unwrap(), true).await?;
    let run = claim(&store).await?;
    let call = store.next_call(&run).await?.unwrap();
    store
        .change_global_permissions(serde_json::from_value(json!({"shell":"deny"}))?)
        .await?;
    assert!(matches!(
        store
            .start_call(&run, &call, ToolAccess::Shell, &chat.settings, &json!({}), false)
            .await?,
        CallStart::Denied
    ));
    Ok(())
}

#[tokio::test]
async fn global_denial_clears_pending_calls_and_read_only_ceiling_still_applies() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let chat = store
        .create_chat(NewChat {
            mode: super::ChatMode::Quick,
            ..NewChat::default()
        })
        .await?;
    store
        .submit(&chat.id, prompt("shell", "Try a fixture command"))
        .await?;
    let run = claim(&store).await?;
    store.apply_inputs(&run).await?;
    assistant(&store, &run, Some("run_command")).await?;
    let call = store.next_call(&run).await?.unwrap();
    assert!(matches!(
        store
            .start_call(&run, &call, ToolAccess::Shell, &chat.settings, &json!({}), false)
            .await?,
        CallStart::NeedsApproval
    ));
    store
        .change_global_permissions(serde_json::from_value(json!({"write":"allow"}))?)
        .await?;
    assert_eq!(store.approvals(true).await?.len(), 1);
    store
        .change_global_permissions(serde_json::from_value(json!({"shell":"deny"}))?)
        .await?;
    assert_eq!(store.run(&run.id).await?.state, "queued");
    assert!(store.approvals(true).await?.is_empty());
    assert!(store.next_call(&run).await?.is_none());

    let scheduled = store
        .create_chat(NewChat {
            settings: serde_json::from_value(
                json!({"permission_ceiling":{"shell":"deny","write":"deny","mcp":"deny"}}),
            )?,
            ..NewChat::default()
        })
        .await?;
    let mut spec = task_spec("scheduled-worker", "");
    spec.target_chat_id = None;
    let task = store.delegate(&scheduled.id, None, spec).await?;
    store
        .change_global_permissions(serde_json::from_value(json!({"shell":"allow"}))?)
        .await?;
    let child = store.run(task.active_run_id.as_deref().unwrap()).await?;
    assert_eq!(
        store.execution_policy(&child).await?.0.shell,
        crate::types::Decision::Deny
    );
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
            .start_call(
                &actor,
                &call,
                ToolAccess::Ordinary,
                &top.settings,
                &json!({}),
                false,
            )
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

    let mut sibling = task_spec("sibling", "");
    sibling.target_chat_id = None;
    let old = store.delegate("top", None, sibling).await?;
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
async fn delegated_images_bind_to_the_task_that_published_them() -> Result<()> {
    let (_temp, store) = fresh().await?;
    store.submit("top", prompt("start", "Inspect a delegated artifact")).await?;
    let parent = claim(&store).await?;
    store.apply_inputs(&parent).await?;
    let mut spec = task_spec("child fixture", "");
    spec.target_chat_id = None;
    let task = store.delegate("top", Some(&parent), spec).await?;
    let child = claim(&store).await?;
    store.apply_inputs(&child).await?;
    let png = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\0\x01\0\0\0\x01\x08\x02\0\0\0\x90\x77\x53\xde";
    let file = store.store_file(
        &child.chat_id, Some(&child.id), "image.png".into(), None, png.to_vec(),
    ).await?;
    let artifact = |id: &str| Item::Tool {
        name: "read_task_artifact".into(),
        call_id: id.into(),
        output: json!({"task_id":id, "artifact_files":[file.id, "missing"]}),
    };
    let mut history = vec![artifact("unrelated")];
    assert!(store.context_files("top", &history, true).await?.is_empty());
    history.insert(0, artifact(&task.id));
    assert!(store.context_files("outsider", &history, true).await?.is_empty());
    let files = store.context_files("top", &history, true).await?;
    assert_eq!(files.len(), 1);
    assert_eq!(files[&file.id].source_task.as_ref(), Some(&task.id));
    assert!(files[&file.id].image.is_some());
    assert!(store.shared_task_artifact("top", &history[0], &file).await?);
    assert!(!store.shared_task_artifact("top", &history[1], &file).await?);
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
