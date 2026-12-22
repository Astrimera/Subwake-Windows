mod support;

use anyhow::Result;
use serde_json::json;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use support::{Backend, array};

#[tokio::test]
async fn upgrades_delivered_schema_v2_in_place_and_preserves_ids_messages_and_pending_approvals()
-> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("data");
    std::fs::create_dir_all(&root)?;
    let path = root.join("codey.sqlite3");
    let options = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .pragma("wal_autocheckpoint", "0");
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options.clone())
        .await?;
    sqlx::raw_sql(include_str!("../src/store/schema.sql"))
        .execute(&pool)
        .await?;
    sqlx::raw_sql("
        PRAGMA user_version=2;
        INSERT INTO preferences(key,value) VALUES('automatic_summaries','0');
        INSERT INTO chats(id,kind,title,settings,created_at,updated_at) VALUES('top','top','Original coordinator',
          '{\"permissions\":{\"shell\":\"allow\"}}',10,10);
        INSERT INTO chats(id,kind,title,settings,created_at,updated_at) VALUES('existing','standalone','Existing v2 chat','{}',10,10);
        INSERT INTO models(id,spec,key_epoch,created_at) VALUES('old-model',
          '{\"name\":\"Old model\",\"model\":\"m\",\"url\":\"http://127.0.0.1:7/v1\",\"wire\":\"responses\"}','old-key',10);
        INSERT INTO runs(id,chat_id,request_key,request_hash,state,model_id,max_steps,started_at,created_at,updated_at)
            VALUES('run-old','existing','user-request','fixture','waiting_approval','old-model',32,11,10,11);
        INSERT INTO messages(chat_id,run_id,item,created_at) VALUES('existing','run-old',
            '{\"type\":\"user\",\"text\":\"existing durable message\",\"files\":[]}',10);
        INSERT INTO inputs(run_id,request_key,item,user_authored,message_seq,created_at)
            VALUES('run-old','user-request','{\"type\":\"user\",\"text\":\"existing durable message\",\"files\":[]}',1,1,10);
        INSERT INTO calls(id,run_id,call,state) VALUES('call-old','run-old',
            '{\"id\":\"tool-1\",\"name\":\"run_command\",\"arguments\":\"{}\"}','approval');
        INSERT INTO approvals(id,call_id,run_id,detail,state,created_at)
            VALUES('approval-old','call-old','run-old','{\"kind\":\"permission\"}','pending',11);
    ").execute(&pool).await?;
    // Keep a connection open so the committed v2 records are still in the legacy WAL.
    assert!(std::fs::metadata(root.join("codey.sqlite3-wal"))?.len() > 32);
    let backend = Backend::start(&root, &temp.path().join("codex-excluded")).await?;
    pool.close().await;
    assert!(!root.join("subwake.sqlite3").exists());
    let capabilities = backend.get("/capabilities").await?;
    assert_eq!(capabilities["schema_version"], 26);
    assert_eq!(capabilities["api_version"], 1);
    assert_eq!(
        backend.get("/permissions").await?,
        json!({
            "permissions":{"write":"ask","shell":"allow","mcp":"ask"},"revision":0,
            "full_access":false,"supervisor_model_id":null
        })
    );
    assert!(
        array(&capabilities["features"])
            .iter()
            .any(|item| item == "plugin_import")
    );
    assert_eq!(
        backend.get("/chats/existing/messages").await?["messages"][0]["item"]["text"],
        "existing durable message"
    );
    assert_eq!(backend.get("/chats/existing").await?["mode"], "workspace");
    assert_eq!(
        backend.get("/chats/existing/inputs").await?["inputs"][0]["state"],
        "applied"
    );
    assert_eq!(
        backend.get("/runs/run-old").await?["state"],
        "waiting_approval"
    );
    assert_eq!(
        backend.get("/approvals").await?["approvals"][0]["id"],
        "approval-old"
    );
    assert_eq!(
        backend.get("/models").await?["models"][0]["id"],
        "old-model"
    );
    assert_eq!(
        backend.get("/models/old-model/capabilities").await?,
        json!({"overrides":{},"checks":{}})
    );
    backend.stop().await?;

    let pool = SqlitePoolOptions::new().connect_with(options).await?;
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&pool)
        .await?;
    assert_eq!(version, 26);
    let integrity: String = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_one(&pool)
        .await?;
    assert_eq!(integrity, "ok");
    pool.close().await;
    Ok(())
}

#[tokio::test]
async fn upgrades_v9_without_losing_bound_responsibilities_notes_or_runs() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("data");
    tokio::fs::create_dir(&root).await?;
    let options = SqliteConnectOptions::new()
        .filename(root.join("codey.sqlite3"))
        .create_if_missing(true)
        .foreign_keys(true);
    let pool = SqlitePoolOptions::new()
        .connect_with(options.clone())
        .await?;
    for schema in [
        include_str!("../src/store/schema.sql"),
        include_str!("../src/store/schema_v3.sql"),
        include_str!("../src/store/schema_v4.sql"),
        include_str!("../src/store/schema_v5.sql"),
        include_str!("../src/store/schema_v6.sql"),
        include_str!("../src/store/schema_v7.sql"),
        include_str!("../src/store/schema_v8.sql"),
        include_str!("../src/store/schema_v9.sql"),
    ] {
        sqlx::raw_sql(schema).execute(&pool).await?;
    }
    sqlx::raw_sql(
        r#"
        PRAGMA user_version=9;
        INSERT INTO projects(id,title,root) VALUES('p','Existing project','fixture-project');
        INSERT INTO chats(id,kind,title,project_id,settings,created_at,updated_at)
            VALUES('c','project','Existing responsibility','p','{}',10,10);
        INSERT INTO responsibilities(id,project_id,chat_id,create_key,create_hash,plan,created_at,updated_at)
            VALUES('w','p','c','work-request','hash',
            '{"title":"Existing responsibility","objective":"Review the work","deliverable":"Report","trigger":{"kind":"manual"}}',10,10);
        INSERT INTO responsibility_runs(seq,responsibility_id,trigger_key,cause,error,created_at)
            VALUES(12,'w','manual:old','manual','saved historical result',11);
        UPDATE sqlite_sequence SET seq=45 WHERE name='responsibility_runs';
        INSERT INTO work_memories(id,request_key,create_hash,kind,text,project_id,responsibility_id,source,source_chat_id,created_at,updated_at)
            VALUES('m','note-request','hash','adjustment','Saved instructions','p','w','user','c',11,11);
        "#,
    )
    .execute(&pool)
    .await?;
    pool.close().await;

    let backend = Backend::start(&root, &temp.path().join("excluded")).await?;
    assert_eq!(backend.get("/projects").await?["projects"][0]["id"], "p");
    let list = backend.get("/responsibilities").await?;
    let work = &list["items"][0];
    assert_eq!(work["id"], "w");
    assert_eq!(work["project_id"], "p");
    assert_eq!(work["chat_id"], "c");
    assert_eq!(work["runs"][0]["seq"], 12);
    let notes = backend.get("/work-memories").await?;
    assert_eq!(notes["items"][0]["responsibility_id"], "w");
    assert_eq!(notes["items"][0]["text"], "Saved instructions");
    backend.stop().await?;

    let pool = SqlitePoolOptions::new().connect_with(options).await?;
    assert!(
        sqlx::query("PRAGMA foreign_key_check")
            .fetch_all(&pool)
            .await?
            .is_empty()
    );
    let seq: i64 =
        sqlx::query_scalar("SELECT seq FROM sqlite_sequence WHERE name='responsibility_runs'")
            .fetch_one(&pool)
            .await?;
    assert_eq!(seq, 45);
    pool.close().await;
    Ok(())
}
