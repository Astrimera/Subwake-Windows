use crate::store::{
    ChatMode, NewChat, Store,
    regressions::{assistant, claim, fresh, prompt},
};
use crate::types::{id, now};
use anyhow::Result;
use serde_json::json;

#[test]
fn short_labels_require_context_and_ascii_names_have_boundaries() {
    assert!(super::names("看看项目 a 的计划", "A"));
    assert!(super::names("a项目", "A"));
    assert!(super::names("检查canvas作业", "Canvas"));
    assert!(!super::names("is there a project here", "A"));
    assert!(!super::names("app-store", "app"));
}

async fn note(
    store: &Store,
    text: &str,
    project: Option<&str>,
    chat: Option<&str>,
) -> Result<String> {
    let request = serde_json::from_value(json!({
        "request_id": id(),
        "memory": {
            "kind": "decision", "text": text, "source": "fixture",
            "project_id": project, "scope_chat_id": chat
        }
    }))?;
    Ok(store.remember(request).await?.id)
}

#[tokio::test]
async fn top_resolves_explicit_projects_but_does_not_guess_between_namesakes() -> Result<()> {
    let (_data, store) = fresh().await?;
    let top = store.chat("top").await?;
    let a = tempfile::tempdir()?;
    let b = tempfile::tempdir()?;
    let first = store
        .create_project("Solstice".into(), a.path().display().to_string())
        .await?;
    note(&store, "reportcode east-marker", Some(&first.id), None).await?;
    let recall = |query: String| {
        let store = &store;
        let top = &top;
        async move { store.hybrid_recall_for_turn(top, &query, 4096).await }
    };
    let generic = recall("reportcode".into()).await?;
    assert!(!generic.contains("east-marker"));
    let named = recall("Solstice reportcode".into()).await?;
    assert!(named.contains("east-marker"), "{named}");

    let second = store
        .create_project("Solstice".into(), b.path().display().to_string())
        .await?;
    note(&store, "reportcode west-marker", Some(&second.id), None).await?;
    let ambiguous = recall("Solstice reportcode".into()).await?;
    assert!(
        ambiguous.contains(&first.id) && ambiguous.contains(&second.id),
        "{ambiguous}"
    );
    assert!(!ambiguous.contains("east-marker") && !ambiguous.contains("west-marker"));
    let selected = recall(format!("{} reportcode", second.id)).await?;
    assert!(
        selected.contains("west-marker") && !selected.contains("east-marker"),
        "{selected}"
    );
    Ok(())
}

#[tokio::test]
async fn bound_project_defaults_apply_without_a_lexical_match() -> Result<()> {
    let (_data, store) = fresh().await?;
    let mut top = store.chat("top").await?;
    let a = tempfile::tempdir()?;
    let b = tempfile::tempdir()?;
    let first = store
        .create_project("Solstice".into(), a.path().display().to_string())
        .await?;
    let second = store
        .create_project("Meridian".into(), b.path().display().to_string())
        .await?;
    for (project, text) in [(&first.id, "east-default"), (&second.id, "west-default")] {
        let request = serde_json::from_value(json!({
            "request_id": id(),
            "memory": {"kind":"preference", "source":"fixture", "project_id":project, "text":text}
        }))?;
        store.remember(request).await?;
    }
    let generic = store.hybrid_recall_for_turn(&top, "status", 4096).await?;
    assert!(generic.is_empty(), "{generic}");
    top.project_id = Some(first.id.clone());
    // A verified dispatch scope takes priority over a title mentioned in its text.
    let selected = store
        .hybrid_recall_for_turn(&top, "Meridian status", 4096)
        .await?;
    assert!(
        selected.contains("east-default") && selected.contains(&first.id),
        "{selected}"
    );
    assert!(!selected.contains("west-default"));
    Ok(())
}

#[tokio::test]
async fn project_chat_can_only_recall_its_own_chat_and_shared_project_notes() -> Result<()> {
    let (_data, store) = fresh().await?;
    let a = tempfile::tempdir()?;
    let b = tempfile::tempdir()?;
    let first = store
        .create_project("Solstice".into(), a.path().display().to_string())
        .await?;
    let second = store
        .create_project("Meridian".into(), b.path().display().to_string())
        .await?;
    let draft = || NewChat {
        project_id: Some(first.id.clone()),
        mode: ChatMode::Quick,
        ..Default::default()
    };
    let current = store.create_chat(draft()).await?;
    let other = store.create_chat(draft()).await?;
    note(&store, "reportcode mine", None, Some(&current.id)).await?;
    note(&store, "reportcode sibling", None, Some(&other.id)).await?;
    note(&store, "reportcode shared", Some(&first.id), None).await?;
    note(&store, "reportcode foreign", Some(&second.id), None).await?;
    let expired = note(&store, "reportcode expired", Some(&first.id), None).await?;
    sqlx::query("UPDATE work_memories SET expires_at=? WHERE id=?")
        .bind(now() - 1)
        .bind(expired)
        .execute(&store.pool)
        .await?;
    let query = format!("reportcode Meridian {}", second.id);
    let result = store.hybrid_recall_for_turn(&current, &query, 4096).await?;
    assert!(
        result.contains("reportcode mine") && result.contains("reportcode shared"),
        "{result}"
    );
    for denied in ["sibling", "foreign", "expired"] {
        assert!(
            !result.contains(&format!("reportcode {denied}")),
            "{result}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn chinese_recall_filters_before_the_recent_and_keyword_limits() -> Result<()> {
    let (_data, store) = fresh().await?;
    let top = store.chat("top").await?;
    let other = store.create_chat(Default::default()).await?;
    note(&store, "雾港校验 original-marker", None, None).await?;
    // Hide the original below both candidate windows. No ASCII query terms
    // are present, so the index of English words cannot mask a broken CJK lane.
    sqlx::query(
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<120)
         INSERT INTO work_memories
           (id,request_key,create_hash,kind,text,scope_chat_id,source,created_at,updated_at)
         SELECT 'row-'||i,'req-'||i,'','decision',
                CASE WHEN i<=90 THEN '无关记录' ELSE '雾港校验 hidden-marker' END,
                CASE WHEN i>90 THEN ?1 END, 'fixture', ?2+i, ?2+i FROM n",
    )
    .bind(&other.id)
    .bind(now())
    .execute(&store.pool)
    .await?;
    let result = store.hybrid_recall_for_turn(&top, "雾港校验", 1024).await?;
    assert!(
        result.contains("original-marker") && !result.contains("hidden-marker"),
        "{result}"
    );
    assert!(result.len() <= 1024);
    Ok(())
}

#[tokio::test]
async fn excluded_source_cannot_reappear_through_either_derived_projection() -> Result<()> {
    let (_data, store) = fresh().await?;
    store
        .submit("top", prompt("source", "record glacialnote"))
        .await?;
    let run = claim(&store).await?;
    store.apply_inputs(&run).await?;
    assistant(&store, &run, None).await?;
    assert!(store.finish_answer(&run).await?);
    let top = store.chat("top").await?;
    let seq: i64 =
        sqlx::query_scalar("SELECT message_seq FROM inputs WHERE run_id=? AND user_authored=1")
            .bind(&run.id)
            .fetch_one(&store.pool)
            .await?;
    let mid = note(&store, "glacialnote process-marker", None, None).await?;
    sqlx::query(
        "UPDATE work_memories SET source_chat_id='top',source_run_id=?,
         source_message_seq=?,authority='direct' WHERE id=?",
    )
    .bind(&run.id)
    .bind(seq)
    .bind(mid)
    .execute(&store.pool)
    .await?;
    sqlx::query(
        "INSERT INTO personal_episodes
         (id,chat_id,topic,summary,status,seq_start,seq_end,source_seqs,created_at,updated_at)
         VALUES('digest','top','glacialnote','episode-marker','resolved',?1,?1,json_array(?1),?2,?2)",
    )
    .bind(seq)
    .bind(now())
    .execute(&store.pool)
    .await?;
    // A summary may cite just the assistant's answer to the forgotten input.
    sqlx::query(
        "INSERT INTO personal_episodes
         (id,chat_id,topic,summary,status,seq_start,seq_end,source_seqs,created_at,updated_at)
         SELECT 'echo','top','glacialnote','echo-marker','active',seq,seq,json_array(seq),?1,?1
           FROM messages WHERE run_id=?2 AND json_extract(item,'$.type')='assistant'",
    )
    .bind(now())
    .bind(&run.id)
    .execute(&store.pool)
    .await?;
    let before = store
        .hybrid_recall_for_turn(&top, "glacialnote", 4096)
        .await?;
    assert!(
        before.contains("process-marker")
            && before.contains("episode-marker")
            && before.contains("echo-marker"),
        "{before}"
    );
    sqlx::query("INSERT INTO work_memory_exclusions(source_message_seq) VALUES(?)")
        .bind(seq)
        .execute(&store.pool)
        .await?;
    let after = store
        .hybrid_recall_for_turn(&top, "glacialnote", 4096)
        .await?;
    assert!(store.personal_episodes("top", 10).await?.is_empty());
    assert!(store.active_personal_episodes("top", 10).await?.is_empty());
    assert!(
        !after.contains("process-marker")
            && !after.contains("episode-marker")
            && !after.contains("echo-marker"),
        "{after}"
    );
    Ok(())
}

#[tokio::test]
async fn rules_need_an_active_named_duty_and_an_explicit_rules_query() -> Result<()> {
    let (_data, store) = fresh().await?;
    let top = store.chat("top").await?;
    let duty = store
        .create_responsibility(serde_json::from_value(json!({
            "request_id": "duty",
            "plan": {
                "title": "LunarWatch", "objective": "Check the fixture.",
                "deliverable": "Record changes.", "trigger": {"kind":"manual"}
            }
        }))?)
        .await?;
    store
        .adjust_responsibility(
            duty.id.clone(),
            serde_json::from_value(json!({
                "request_id": "adjustment", "text": "LunarWatch drift-marker"
            }))?,
        )
        .await?;
    for query in ["LunarWatch", "LunarWatchdog 规则", "drift-marker 规则"] {
        let unrelated = store.hybrid_recall_for_turn(&top, query, 4096).await?;
        assert!(!unrelated.contains("drift-marker"), "{unrelated}");
    }
    let named = store
        .hybrid_recall_for_turn(&top, "LunarWatch 规则", 4096)
        .await?;
    assert!(named.contains("drift-marker"), "{named}");
    let owner = store.chat(&duty.chat_id).await?;
    let own = store
        .hybrid_recall_for_turn(&owner, "drift-marker", 4096)
        .await?;
    assert!(own.contains("drift-marker"), "{own}");

    store
        .update_responsibility(
            &duty.id,
            serde_json::from_value(json!({"revision":duty.revision, "paused":true}))?,
        )
        .await?;
    let paused = store
        .hybrid_recall_for_turn(&top, "LunarWatch 规则", 4096)
        .await?;
    assert!(!paused.contains("drift-marker"), "{paused}");
    Ok(())
}

#[tokio::test]
async fn tied_candidates_keep_the_same_selection_and_order_under_the_byte_limit() -> Result<()> {
    let (_data, store) = fresh().await?;
    let top = store.chat("top").await?;
    for i in 0..8 {
        note(&store, &format!("equalrank-{i} 确认归档"), None, None).await?;
    }
    sqlx::query("UPDATE work_memories SET updated_at=?")
        .bind(now())
        .execute(&store.pool)
        .await?;
    let first = store.hybrid_recall_for_turn(&top, "equalrank", 900).await?;
    assert!(
        (2..8).contains(&first.matches("equalrank-").count()),
        "{first}"
    );
    assert!(first.len() <= 900);
    for _ in 0..3 {
        assert_eq!(
            store.hybrid_recall_for_turn(&top, "equalrank", 900).await?,
            first
        );
    }
    assert!(
        store
            .hybrid_recall_for_turn(&top, "equalrank", 32)
            .await?
            .is_empty()
    );
    Ok(())
}
