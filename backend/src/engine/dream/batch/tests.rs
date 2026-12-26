use super::*;
use crate::engine::dream::{ReconcilePayload, parse_dream_payload};
use crate::store::episodes::PersonalEpisodePatch;
use anyhow::Result;
use serde_json::json;

async fn fixture() -> Result<(tempfile::TempDir, Store)> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dunce::canonicalize(dir.path())?).await?;
    sqlx::raw_sql(
        r#"INSERT INTO runs
            (id,chat_id,request_key,request_hash,state,model_id,max_steps,created_at,updated_at)
            VALUES('u1','top','fixture','fixture','succeeded','fixture',10,1,1);
        INSERT INTO messages(seq,chat_id,run_id,item,created_at) VALUES
          (1,'top','u1','{"type":"user","text":"以后默认使用 GPT-6.1-Sol。","files":[]}',1),
          (2,'top','u1','{"type":"assistant","text":"OK","calls":[],"provider_items":[]}',2),
          (3,'top','u1','{"type":"user","text":"这次用英文回复","files":[]}',3);
        INSERT INTO inputs(run_id,request_key,item,user_authored,message_seq,created_at)
          SELECT run_id,'request-'||seq,item,1,seq,created_at FROM messages WHERE seq IN (1,3);"#,
    )
    .execute(&store.pool)
    .await?;
    Ok((dir, store))
}

async fn snapshot(store: &Store) -> Result<DreamEpoch> {
    Ok(DreamEpoch::read(&mut *store.pool.acquire().await?).await?)
}

#[tokio::test]
async fn repeated_failed_dreams_back_off_across_reopens_until_success() -> Result<()> {
    let (dir, store) = fixture().await?;
    assert!(!store.dream_retry_delayed(0, 1).await?);
    for minutes in [5, 15, 60, 240, 720, 720] {
        store.record_dream_failure("provider_error").await?;
        let failure = store.memory_health_counts("top").await?.last_failure.unwrap();
        let at = failure["at"].as_i64().unwrap();
        assert!(store.dream_retry_delayed(0, at + minutes * 60_000 - 1).await?);
        assert!(!store.dream_retry_delayed(0, at + minutes * 60_000).await?);
        assert!(!store.dream_retry_delayed(0, at - 1).await?);
        assert!(!store.dream_retry_delayed(1, at).await?);
    }
    store.pool.close().await;
    drop(store);
    let store = Store::open(dunce::canonicalize(dir.path())?).await?;
    let ts = crate::types::now();
    assert!(store.dream_retry_delayed(0, ts).await?);
    let epoch = snapshot(&store).await?;
    DreamBatch::load(&store, 0)
        .await?
        .publish(&store, &epoch, &[], candidate())
        .await?;
    assert!(!store.dream_retry_delayed(0, ts).await?);
    assert!(store.memory_health_counts("top").await?.last_failure.is_none());
    Ok(())
}

fn candidate() -> DreamPayload {
    parse_dream_payload(&json!({
        "episodes":[{"topic":"Solstice","summary":"Automatic summary","scope":"top","source_seqs":[2]}],
        "preferences":[
            {"key":"preferred-model","text":"用户明确要求继续使用GPT-6.1-Sol。","scope":"global","source_message_seq":1},
            {"key":"project-model","text":"希望项目执行助手使用 GPT-6.1-Sol。","source_message_seq":1},
            {"key":"language","text":"Always use English.","source_message_seq":3},
            {"key":"style","text":"Always use English.","source_message_seq":2}
        ]
    }).to_string()).unwrap()
}

#[tokio::test]
async fn failed_final_write_rolls_back_digests_preferences_fts_generation_and_cursor() -> Result<()>
{
    let (_dir, store) = fixture().await?;
    let epoch = snapshot(&store).await?;
    sqlx::raw_sql(
        "CREATE TRIGGER fail_cursor BEFORE INSERT ON preferences WHEN NEW.key='dream_settings'
         BEGIN SELECT RAISE(ABORT,'cursor fixture failure'); END;",
    )
    .execute(&store.pool)
    .await?;
    let result = DreamBatch::load(&store, 0)
        .await?
        .publish(&store, &epoch, &[], candidate())
        .await;
    assert!(result.is_err());
    assert_eq!(store.dream_settings().await?.last_processed_seq, 0);
    assert_eq!(snapshot(&store).await?, epoch);
    let partial: i64=sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM personal_episodes)+(SELECT count(*) FROM personal_episodes_fts)
          +(SELECT count(*) FROM work_memories)+(SELECT count(*) FROM work_memories_fts)"
    ).fetch_one(&store.pool).await?;
    assert_eq!(partial, 0);
    for _ in 0..2 {
        store.record_dream_failure("internal").await?;
    }
    let failure = store
        .memory_health_counts("top")
        .await?
        .last_failure
        .unwrap();
    assert_eq!(failure["count"], 2);
    assert_eq!(failure["after_seq"], 0);
    assert_eq!(failure["code"], "internal");
    sqlx::query("DROP TRIGGER fail_cursor")
        .execute(&store.pool)
        .await?;
    let result = DreamBatch::load(&store, 0)
        .await?
        .publish(&store, &epoch, &[], candidate())
        .await?;
    assert_eq!(result.preferences_saved, 1);
    assert_eq!(result.candidates_rejected, 3);
    assert_eq!(result.episodes_saved, 1);
    assert_eq!(result.processed_through_seq, 3);
    assert!(
        store
            .memory_health_counts("top")
            .await?
            .last_failure
            .is_none()
    );
    let preferences = store.global_preferences().await?;
    assert_eq!(preferences.len(), 1);
    assert_eq!(
        preferences[0].agent_key.as_deref(),
        Some("pref-preferred-model")
    );
    assert_eq!(preferences[0].source_message_seq, Some(1));
    let episodes = store.personal_episodes("top", 10).await?;
    assert_eq!(
        episodes[0].source_seqs,
        vec![1, 2],
        "an assistant echo tracks its user source"
    );
    Ok(())
}

#[tokio::test]
async fn malformed_or_ambiguous_source_preserves_the_whole_batch() -> Result<()> {
    let (_dir, store) = fixture().await?;
    let epoch = snapshot(&store).await?;
    for wrong_source in [None, Some(vec![]), Some(vec![0, 4]), Some(vec![i64::MAX])] {
        let mut payload = candidate();
        payload.episodes[0].source_seqs = wrong_source;
        assert!(
            DreamBatch::load(&store, 0)
                .await?
                .publish(&store, &epoch, &[], payload)
                .await
                .is_err()
        );
        assert_eq!(snapshot(&store).await?, epoch);
    }
    assert_eq!(store.dream_settings().await?.last_processed_seq, 0);
    assert_eq!(store.memory_health_counts("top").await?.active_episodes, 0);
    Ok(())
}

#[tokio::test]
async fn revision_checks_cover_late_reconcile_and_competing_manual_edits() -> Result<()> {
    let (_dir, store) = fixture().await?;
    let epoch = snapshot(&store).await?;
    DreamBatch::load(&store, 0)
        .await?
        .publish(&store, &epoch, &[], candidate())
        .await?;
    let episode = store.personal_episodes("top", 10).await?.remove(0);
    let next = snapshot(&store).await?;
    let edit = || PersonalEpisodePatch {
        expected_updated_at: Some(episode.updated_at),
        summary: Some("Manual correction".into()),
        ..Default::default()
    };
    let changed = store.update_personal_episode(&episode.id, edit()).await?;
    assert!(changed.manual && changed.updated_at > episode.updated_at);
    assert!(
        store
            .update_personal_episode(&episode.id, edit())
            .await
            .is_err()
    );
    assert!(
        store
            .delete_personal_episode(&episode.id, Some(episode.updated_at))
            .await
            .is_err()
    );
    let payload: ReconcilePayload = serde_json::from_value(json!({"resolve_ids":[episode.id]}))?;
    assert!(payload.publish(&store, &next, &[episode]).await.is_err());
    assert!(store.active_personal_episodes("top", 30).await?.is_empty());
    let current = store.personal_episodes("top", 10).await?;
    assert_eq!(current[0].summary, "Manual correction");
    assert_eq!(current[0].status, "active");
    Ok(())
}

#[tokio::test]
async fn resolving_a_topic_adds_the_exact_completion_message() -> Result<()> {
    let (_dir, store) = fixture().await?;
    let mut tx = store.write().await?;
    let episode = Store::write_episode(
        &mut tx,
        NewPersonalEpisode {
            episode_id: None,
            chat_id: "top".into(),
            topic: "Solstice".into(),
            entities: vec![],
            summary: "Waiting".into(),
            status: "active".into(),
            seq_start: 1,
            seq_end: 1,
        },
        vec![1],
    )
    .await?;
    store.commit(tx).await?;
    let epoch = snapshot(&store).await?;
    let payload: DreamPayload = serde_json::from_value(
        json!({"resolutions":[{"episode_id":episode.id,"source_seqs":[3]}]}),
    )?;
    let result = DreamBatch::load(&store, 2)
        .await?
        .publish(&store, &epoch, &[episode], payload)
        .await?;
    assert_eq!(result.episodes_resolved, 1);
    let current = store.personal_episodes("top", 10).await?;
    assert_eq!(current[0].source_seqs, vec![1, 3]);
    assert_eq!(current[0].seq_end, 3);
    Ok(())
}
