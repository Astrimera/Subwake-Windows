use crate::store::{
    CallStart, ChatMode, NewChat, PendingCall, Store, ToolAccess,
    regressions::{assistant, claim, fresh, prompt},
};
use crate::types::{Item, Run};
use anyhow::Result;
use serde_json::json;

async fn active_restart(store: &Store) -> Result<(Run, PendingCall)> {
    let chat = store
        .create_chat(NewChat {
            mode: ChatMode::Quick,
            ..Default::default()
        })
        .await?;
    store
        .submit(&chat.id, prompt("restart", "Update the application"))
        .await?;
    let run = claim(store).await?;
    store.apply_inputs(&run).await?;
    assistant(store, &run, Some("restart_subwake")).await?;
    let call = store.next_call(&run).await?.unwrap();
    assert!(matches!(
        store
            .start_call(
                &run,
                &call,
                ToolAccess::Ordinary,
                &chat.settings,
                &json!({}),
                false
            )
            .await?,
        CallStart::Started
    ));
    Ok((run, call))
}

#[tokio::test]
async fn restart_wakes_original_run_once_with_verified_receipt() -> Result<()> {
    let (dir, old) = fresh().await?;
    let (run, call) = active_restart(&old).await?;
    let hash = super::running_backend_hash()?;
    old.prepare_app_restart(&run, &call, "Check the installed build", Some(&hash))
        .await?;
    assert!(
        old.prepare_app_restart(&run, &call, "duplicate", None)
            .await
            .is_err()
    );
    tokio::fs::write(
        old.root.join(format!("agent-restart-{}.json", call.id)),
        serde_json::to_vec(
            &json!({"request_id":call.id,"result":"restarted","desktop_ready":true}),
        )?,
    )
    .await?;
    drop(old);

    let new = Store::open(dir.path().to_owned()).await?;
    new.recover().await?;
    new.recover().await?;
    let ready = claim(&new).await?;
    assert_eq!(ready.id, run.id);
    assert!(new.next_call(&ready).await?.is_none());
    let outputs = new
        .messages(&run.chat_id, None, 50)
        .await?
        .into_iter()
        .filter_map(|m| match m.item {
            Item::Tool {
                call_id, output, ..
            } if call_id == call.call.id => Some(output),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(outputs.len(), 1);
    assert_eq!(outputs[0]["ok"], true);
    assert_eq!(outputs[0]["backend_sha256_matches"], true);
    assert_eq!(outputs[0]["continuation"], "Check the installed build");
    Ok(())
}

#[tokio::test]
async fn candidate_waits_for_health_and_rollback_receipt_before_claiming_caller() -> Result<()> {
    let (dir, old) = fresh().await?;
    let (run, call) = active_restart(&old).await?;
    old.prepare_app_restart(&run, &call, "Check rollback", None)
        .await?;
    let path = old.root.join(format!("agent-restart-{}.json", call.id));
    std::fs::write(
        &path,
        serde_json::to_vec(&json!({"request_id":call.id,"result":"starting"}))?,
    )?;
    drop(old);

    let candidate = Store::open(dir.path().to_owned()).await?;
    assert_eq!(
        candidate.recover_startup(Some(&call.id)).await?,
        Some((run.id.clone(), call.id.clone()))
    );
    assert!(
        tokio::time::timeout(
            std::time::Duration::from_millis(100),
            candidate.resume_after_restart(&run.id, &call.id)
        )
        .await
        .is_err()
    );
    assert_eq!(candidate.run(&run.id).await?.state, "running");
    drop(candidate);

    let restored = Store::open(dir.path().to_owned()).await?;
    restored.recover_startup(Some(&call.id)).await?;
    let result = json!({"request_id":call.id,"result":"rolled_back","desktop_ready":true});
    std::fs::write(&path, serde_json::to_vec(&result)?)?;
    restored.resume_after_restart(&run.id, &call.id).await?;
    assert_eq!(claim(&restored).await?.id, run.id);
    restored.resume_after_restart(&run.id, &call.id).await?;
    assert_eq!(restored.run(&run.id).await?.state, "running");
    let last = restored
        .messages(&run.chat_id, None, 10)
        .await?
        .pop()
        .unwrap();
    assert!(
        matches!(last.item, Item::Tool { output, .. } if output["helper_result"]=="rolled_back" && output["ok"]==false && output["desktop_ready"]==true)
    );
    Ok(())
}

#[tokio::test]
async fn missing_or_rollback_receipt_wakes_agent_with_partial_failure() -> Result<()> {
    for receipt in [None, Some("rolled_back")] {
        let (_dir, store) = fresh().await?;
        let (run, call) = active_restart(&store).await?;
        store
            .prepare_app_restart(&run, &call, "Verify update", Some(&"f".repeat(64)))
            .await?;
        if let Some(result) = receipt {
            std::fs::write(
                store.root.join(format!("agent-restart-{}.json", call.id)),
                serde_json::to_vec(&json!({"request_id":call.id,"result":result}))?,
            )?;
        }
        store.recover().await?;
        assert_eq!(claim(&store).await?.id, run.id);
        let output: String =
            sqlx::query_scalar("SELECT output FROM calls WHERE id=? AND state='done'")
                .bind(call.id)
                .fetch_one(&store.pool)
                .await?;
        let output: serde_json::Value = serde_json::from_str(&output)?;
        assert_eq!(output["backend_restarted"], true);
        assert_eq!(output["ok"], false);
        assert_eq!(output["backend_sha256_matches"], false);
        assert_eq!(output["helper_result"], receipt.unwrap_or("unconfirmed"));
    }
    Ok(())
}

#[tokio::test]
async fn helper_failure_releases_slot_and_user_quit_wins_over_pending_restart() -> Result<()> {
    let (_dir, store) = fresh().await?;
    let (first, call1) = active_restart(&store).await?;
    let (other, call2) = active_restart(&store).await?;
    store
        .prepare_app_restart(&first, &call1, "First restart", None)
        .await?;
    assert!(
        store
            .prepare_app_restart(&other, &call2, "Second restart", None)
            .await
            .is_err()
    );
    store
        .finish_call(
            &first,
            &call1,
            &json!({"ok":false,"error":"helper unavailable"}),
        )
        .await?;
    store
        .prepare_app_restart(&other, &call2, "Second restart", None)
        .await?;
    store.request_agent_quit().await?;
    store.finish_agent_quit().await?;
    store.recover().await?;
    assert_eq!(store.run(&other.id).await?.state, "cancelled");
    assert!(!store.messages(&other.chat_id, None, 20).await?.into_iter()
        .any(|m| matches!(m.item, Item::Tool { output, .. } if output["backend_restarted"] == true)));
    Ok(())
}
