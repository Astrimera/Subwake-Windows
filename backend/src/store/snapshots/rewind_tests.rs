use super::{FileEditRecord, RewindMode, RewindRequest};
use crate::store::{
    ChatMode, NewChat, Store,
    regressions::{assistant, claim, fresh, prompt},
};
use crate::types::Run;
use anyhow::Result;
use serde_json::json;
use std::path::Path;

fn rewind(mode: RewindMode, target_message_seq: i64) -> RewindRequest {
    RewindRequest {
        target_message_seq,
        mode,
        expected_snapshot_seqs: None,
    }
}

async fn start(store: &Store, chat: &str, key: &str) -> Result<Run> {
    store.submit(chat, prompt(key, key)).await?;
    let run = claim(store).await?;
    assert_eq!(run.chat_id, chat);
    store.apply_inputs(&run).await?;
    Ok(run)
}

async fn finish(store: &Store, run: &Run) -> Result<()> {
    assistant(store, run, None).await?;
    assert!(store.finish_answer(run).await?);
    Ok(())
}

fn edit(before: Option<&str>, after: Option<&str>) -> FileEditRecord {
    FileEditRecord {
        rel_path: "same.txt".into(),
        action: match (before, after) {
            (None, _) => "added",
            (_, None) => "deleted",
            _ => "modified",
        }
        .into(),
        before: before.map(|s| s.as_bytes().to_vec()),
        after: after.map(|s| s.as_bytes().to_vec()),
    }
}

#[tokio::test]
async fn rewind_rejects_foreign_and_stale_targets_before_writes_but_keeps_file_recovery() -> Result<()> {
    let (_data, store) = fresh().await?;
    let temp = tempfile::tempdir()?;
    let root = dunce::canonicalize(temp.path())?;
    let path = root.join("same.txt");
    let project = store.create_project("test".into(), root.display().to_string()).await?;
    let chat = store.create_chat(NewChat {
        project_id: Some(project.id),
        mode: ChatMode::Quick,
        ..Default::default()
    }).await?;
    let other = start(&store, "top", "foreign").await?;
    finish(&store, &other).await?;
    let foreign = store.messages("top", None, 1).await?[0].seq;
    let run = start(&store, &chat.id, "edit").await?;
    std::fs::write(&path, "new")?;
    store.record_file_edits(&run, "file", &root, &[edit(Some("old"), Some("new"))]).await?;
    finish(&store, &run).await?;
    let rows = store.chat_checkpoints(&chat.id).await?;
    let cut = rows[0].after_message_seq;
    assert!(cut > foreign);
    assert!(serde_json::from_value::<RewindRequest>(json!({"mode":"both"})).is_err());
    for target in [-1, foreign, i64::MAX] {
        for mode in [RewindMode::Both, RewindMode::Conversation, RewindMode::Files] {
            let err = store.rewind_chat(&chat.id, rewind(mode, target)).await.unwrap_err();
            assert_eq!(err.code, "invalid_request");
        }
    }
    assert_eq!(std::fs::read_to_string(&path)?, "new");
    assert_eq!(store.messages(&chat.id, None, 10).await?.len(), 2);
    assert_eq!(store.messages("top", None, 10).await?.len(), 2);
    assert_eq!(store.inputs(&chat.id, None, 10).await?.len(), 1);
    assert_eq!(store.chat(&chat.id).await?.history_revision, chat.history_revision);
    assert_eq!(json!(store.chat_checkpoints(&chat.id).await?), json!(rows));
    assert!(!store.events(0, 100).await?.iter().any(|e| e.kind == "chat.rewound"));

    store.rewind_chat(&chat.id, rewind(RewindMode::Conversation, 0)).await?;
    assert!(store.messages(&chat.id, None, 10).await?.is_empty());
    assert!(store.rewind_chat(&chat.id, rewind(RewindMode::Both, cut)).await.is_err());
    assert_eq!(std::fs::read_to_string(&path)?, "new");
    let mut request = rewind(RewindMode::Files, cut);
    request.expected_snapshot_seqs = Some(vec![rows[0].seq]);
    store.rewind_chat(&chat.id, request).await?;
    assert_eq!(std::fs::read_to_string(&path)?, "old");
    assert!(store.chat_checkpoints(&chat.id).await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn ordinary_rewind_keeps_only_a_plan_with_a_surviving_tool_result() -> Result<()> {
    let (_dir, store) = fresh().await?;
    let chat = store.create_chat(Default::default()).await?.id;
    let run = start(&store, &chat, "task").await?;
    let first = store.messages(&chat, None, 1).await?[0].seq;
    assistant(&store, &run, Some("update_plan")).await?;
    let call = store.next_call(&run).await?.unwrap();
    let output = store.execute_update_plan(&run, &json!({
        "plan": [{"step":"pending-action","status":"pending"}]
    })).await?;
    store.finish_call(&run, &call, &output).await?;
    let tool = store.messages(&chat, None, 1).await?[0].seq;
    finish(&store, &run).await?;
    store.rewind_chat(&chat, rewind(RewindMode::Conversation, tool)).await?;
    assert!(store.active_plan_prompt(&chat).await?.contains("pending-action"));
    store.rewind_chat(&chat, rewind(RewindMode::Both, first)).await?;
    assert!(store.chat_plan(&chat).await?.is_none());
    assert!(store.active_plan_prompt(&chat).await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn turn_diff_keeps_same_paths_in_different_workspaces_separate() -> Result<()> {
    let (_dir, store) = fresh().await?;
    let run = start(&store, "top", "diff").await?;
    store.record_file_edits(&run, "create", Path::new("A"), &[edit(None, Some("first"))]).await?;
    store.record_file_edits(&run, "adjust", Path::new("A"), &[edit(Some("first"), Some("final"))]).await?;
    let mut stream = store.live_events.subscribe();
    store.record_file_edits(&run, "remove", Path::new("B"), &[edit(Some("old"), None)]).await?;
    let diff = store.run_diff(&run.id).await?;
    assert_eq!(diff.files.len(), 2);
    assert_eq!((diff.total_added, diff.total_removed), (1, 1));
    assert!(diff.unified_diff.contains("+final") && diff.unified_diff.contains("-old"));
    assert!(!diff.unified_diff.contains("first"));
    let event = stream.try_recv()?;
    assert_eq!(event.kind, "turn.diff");
    assert_eq!(event.data["files_changed"], 2);
    for (index, (root, status)) in [("A", "added"), ("B", "deleted")].into_iter().enumerate() {
        let file = &diff.files[index];
        assert_eq!(file.path, "same.txt");
        assert_eq!(file.workspace_root.as_deref(), Some(root));
        assert_eq!(file.status, status);
        assert_eq!(event.data["files"][index]["workspace_root"], root);
    }
    Ok(())
}
