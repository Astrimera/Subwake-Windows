use super::{Store, memory_profile_invalidated, write_dream_preference};
use crate::store::{
    history::{Action, change},
    regressions::{assistant, claim, fresh, prompt},
};
use crate::types::Run;
use anyhow::Result;
use serde_json::{Value, json};

async fn begin(store: &Store, key: &str) -> Result<Run> {
    store.submit("top", prompt(key, "以后用中文回答")).await?;
    let run = claim(store).await?;
    store.apply_inputs(&run).await?;
    Ok(run)
}

fn set(text: &str) -> Value {
    json!({"action":"set","key":"language","text":text})
}

#[tokio::test]
async fn app_tools_cannot_turn_automatic_edits_into_manual_preferences() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "set").await?;
    let create = |from_agent| -> Result<super::NewMemory> {
        let mut input: super::NewMemory = serde_json::from_value(json!({
            "request_id":"desktop",
            "memory":{"kind":"preference","text":"桌面默认","source":"User","agent_key":"language"}
        }))?;
        input.from_agent = from_agent;
        Ok(input)
    };
    assert!(store.remember(create(true)?).await.is_err());
    let saved = store.remember(create(false)?).await?;
    assert!(store.manage_preference(&run, set("stale")).await.is_err());
    let mut edit: super::MemoryEdit = serde_json::from_value(json!({
        "kind":"preference","text":"agent edit","source":"User","expected_revision":1
    }))?;
    edit.from_agent = true;
    assert!(store.edit_work_memory(&saved.id, edit).await.is_err());
    assert!(
        store
            .forget_work_memory(&saved.id, Some(1), true)
            .await
            .is_err()
    );
    let all = store.work_memories().await?;
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].authority, "manual");
    assert_eq!(all[0].revision, 1);
    assert_eq!(all[0].text, "桌面默认");
    Ok(())
}

#[tokio::test]
async fn forgetting_one_key_keeps_other_defaults_from_the_same_input() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "set").await?;
    let saved = store.manage_preference(&run, set("language-only")).await?;
    let scoped=store.agent_memory(&run,json!({
        "action":"remember","scope":"chat","kind":"preference","key":"style","text":"style-only"
    })).await?;
    assert_eq!(
        scoped["memory"]["source_message_seq"],
        saved["source_message_seq"]
    );
    store
        .forget_work_memory(saved["id"].as_str().unwrap(), Some(1), false)
        .await?;
    let profile = store
        .active_work_memory(&store.chat("top").await?, Some(&run))
        .await?;
    assert!(!profile.contains("language-only"));
    assert!(profile.contains("style-only"));
    Ok(())
}

#[tokio::test]
async fn newer_input_blocks_stale_tool_and_manual_versions_survive_late_dream() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "first").await?;
    let created = store.manage_preference(&run, set("第一版")).await?;
    let replay = store.manage_preference(&run, set("第一版")).await?;
    assert_eq!(created, replay);
    let id = created["id"].as_str().unwrap();
    let seq = created["source_message_seq"].as_i64().unwrap();
    let edit = serde_json::from_value(json!({
        "kind":"preference","text":"手动修订","source":"User","expected_revision":1
    }))?;
    let amended = store.edit_work_memory(id, edit).await?;
    assert_eq!(amended.revision, 2);
    assert_eq!(amended.authority, "manual");
    assert_eq!(amended.source_message_seq, None);
    assert!(
        store
            .manage_preference(&run, set("旧请求迟到"))
            .await
            .is_err()
    );
    let mut tx = store.write().await?;
    assert!(!write_dream_preference(&mut tx, "pref-language", "旧版本", seq).await?);
    tx.commit().await?;
    store
        .steer(&run.id, "edit", prompt("ignored", "稍等，改用英文").input)
        .await?;
    assert!(
        store
            .manage_preference(&run, set("过期的请求"))
            .await
            .is_err()
    );
    store.apply_inputs(&run).await?;
    let next = store.manage_preference(&run, set("默认使用英文")).await?;
    assert_eq!(next["id"], id);
    assert_eq!(next["revision"], 3);
    assert!(next["source_message_seq"].as_i64().unwrap() > seq);
    Ok(())
}

#[tokio::test]
async fn forgotten_source_cannot_return_through_replay_but_a_new_user_can_reset_it() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "first").await?;
    let first = store
        .manage_preference(&run, set("remember-original"))
        .await?;
    let seq = first["source_message_seq"].as_i64().unwrap();
    let chat = store.chat("top").await?;
    let stored = store.memory_context_version(&chat).await?;
    let profile = store.active_work_memory(&chat, Some(&run)).await?;
    assert!(profile.contains("remember-original"));
    let id = first["id"].as_str().unwrap();
    store.forget_work_memory(id, Some(1), false).await?;
    assert_ne!(stored, store.memory_context_version(&chat).await?);
    let updated = store.active_work_memory(&chat, Some(&run)).await?;
    assert!(memory_profile_invalidated(&profile, &updated));
    let mut tx = store.write().await?;
    for key in ["pref-language", "pref-renamed"] {
        assert!(!write_dream_preference(&mut tx, key, "remember-original", seq).await?);
    }
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM work_memories_fts WHERE memory_id=?")
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    assert_eq!(count, 0);
    tx.commit().await?;
    assert!(
        store
            .manage_preference(&run, set("stale-retry"))
            .await
            .is_err()
    );
    assistant(&store, &run, None).await?;
    assert!(store.finish_answer(&run).await?);
    let newer = begin(&store, "second").await?;
    let replaced = store.manage_preference(&newer, set("remember-new")).await?;
    assert_ne!(first["id"], replaced["id"]);
    Ok(())
}

#[tokio::test]
async fn history_undo_restores_messages_without_reactivating_preferences() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "origin").await?;
    let created = store
        .manage_preference(&run, set("automatic-projection"))
        .await?;
    let seq = created["source_message_seq"].as_i64().unwrap();
    assistant(&store, &run, None).await?;
    assert!(store.finish_answer(&run).await?);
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
    let applied = change(&mut tx, "top", delete(preview["confirmation"].clone())).await?;
    store.commit(tx).await?;
    assert!(store.work_memories().await?.is_empty());
    let mut tx = store.write().await?;
    let undo = Action::Undo(serde_json::from_value(json!({
        "batch_id":applied["batch_id"],"history_revision":1
    }))?);
    change(&mut tx, "top", undo).await?;
    assert!(!write_dream_preference(&mut tx, "pref-language", "automatic-projection", seq).await?);
    store.commit(tx).await?;
    assert!(store.work_memories().await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn narrower_scope_wins_and_profile_revision_controls_invalidation() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let chat = store.chat("top").await?;
    let add = |text: &str, scope: Option<&str>| {
        serde_json::from_value(json!({
            "request_id":text,"memory":{"kind":"preference","text":text,"agent_key":"language",
                "source":"User","scope_chat_id":scope}
        }))
    };
    store.remember(add("language-global", None)?).await?;
    let old = store.active_work_memory(&chat, None).await?;
    assert!(old.contains("language-global"));
    let local = store
        .remember(add("language-private", Some("top"))?)
        .await?;
    let current = store.active_work_memory(&chat, None).await?;
    assert!(current.contains("language-private") && !current.contains("language-global"));
    assert!(memory_profile_invalidated(&old, &current));
    assert!(!memory_profile_invalidated(
        &format!("[work_memory]\n{current}"),
        &current
    ));
    store
        .forget_work_memory(&local.id, Some(local.revision), false)
        .await?;
    assert_eq!(store.active_work_memory(&chat, None).await?, old);
    Ok(())
}
