use super::*;
use serde_json::json;
use sqlx::sqlite::SqliteConnectOptions;

const MARKER: &str = "v13-synthetic-credential-marker";

#[tokio::test]
async fn upgrades_old_calls_and_history_and_reclaims_plaintext_pages() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let file = dir.path().join("fixture.sqlite");
    let pool = SqlitePool::connect_with(
        SqliteConnectOptions::new()
            .filename(&file)
            .create_if_missing(true)
            .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal),
    )
    .await?;
    sqlx::raw_sql(include_str!("../schema.sql"))
        .execute(&pool)
        .await?;
    sqlx::raw_sql(
        "INSERT INTO chats(id,kind,title,settings,created_at,updated_at) VALUES('top','top','Test','{}',1,1);
         INSERT INTO runs(id,chat_id,request_key,request_hash,state,model_id,max_steps,created_at,updated_at)
         VALUES('run','top','test','hash','waiting_approval','fixture',10,1,1);"
    ).execute(&pool).await?;
    let save = Call {
        id: "provider-save".into(),
        name: "agent_credentials".into(),
        arguments: json!({"action":"save","key":"test","secret":MARKER}).to_string(),
    };
    let admin = Call {
        id: "provider-model".into(),
        name: "subwake_app".into(),
        arguments: json!({"action":"model.create","body":{"api_key":MARKER}}).to_string(),
    };
    let output = json!({"credential":{"secret":MARKER}});
    for (call, state) in [(&save, "approval"), (&admin, "done")] {
        sqlx::query("INSERT INTO calls(id,run_id,call,state,output) VALUES(?,'run',?,?,?)")
            .bind(&call.id)
            .bind(serde_json::to_string(call)?)
            .bind(state)
            .bind(output.to_string())
            .execute(&pool)
            .await?;
    }
    let raw = json!({"wire":"responses","binding":"test","items":[{
        "type":"function_call","call_id":admin.id,"name":admin.name,"arguments":admin.arguments
    }]});
    for item in [
        Item::Assistant {
            text: "keep prior answer".into(),
            calls: vec![admin],
            provider_items: vec![raw],
        },
        Item::Tool {
            name: save.name.clone(),
            call_id: save.id.clone(),
            output: output.clone(),
        },
    ] {
        sqlx::query("INSERT INTO messages(chat_id,run_id,item,created_at) VALUES('top','run',?,1)")
            .bind(serde_json::to_string(&item)?)
            .execute(&pool)
            .await?;
    }
    let detail = json!({"tool":save.name,"kind":"permission","arguments":{"secret":MARKER}});
    sqlx::query("INSERT INTO approvals(id,call_id,run_id,detail,state,created_at) VALUES('approval',?,'run',?,'pending',1)")
        .bind(&save.id).bind(detail.to_string()).execute(&pool).await?;
    sqlx::query("INSERT INTO events(kind,data,created_at) VALUES('approval.requested',?,1)")
        .bind(json!({"detail":detail}).to_string())
        .execute(&pool)
        .await?;
    let mut tx = pool.begin().await?;
    upgrade(&mut tx).await?;
    tx.commit().await?;
    let (public, blob, state): (String, Option<Vec<u8>>, String) =
        sqlx::query_as("SELECT call,protected_arguments,state FROM calls WHERE id=?")
            .bind(&save.id)
            .fetch_one(&pool)
            .await?;
    assert_eq!(state, "approval");
    if crate::provider::secret::supported() {
        assert_eq!(
            crate::provider::secret::unprotect(&blob.unwrap())?,
            save.arguments
        );
    } else {
        assert!(blob.is_none());
        assert_eq!(serde_json::from_str::<Call>(&public)?.arguments, "{}");
    }
    let public_records: Vec<String> = sqlx::query_scalar(
        "SELECT call FROM calls UNION ALL SELECT output FROM calls UNION ALL SELECT item FROM messages
         UNION ALL SELECT detail FROM approvals UNION ALL SELECT data FROM events"
    ).fetch_all(&pool).await?;
    assert!(public_records.iter().all(|record| !record.contains(MARKER)));
    assert!(
        public_records
            .iter()
            .any(|record| record.contains("keep prior answer"))
    );
    reclaim_pages(&pool).await?;
    for file in std::fs::read_dir(dir.path())? {
        let bytes = std::fs::read(file?.path())?;
        assert!(
            !bytes
                .windows(MARKER.len())
                .any(|chunk| chunk == MARKER.as_bytes())
        );
    }
    pool.close().await;
    Ok(())
}
