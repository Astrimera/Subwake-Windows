mod support;

use anyhow::Result;
use serde_json::json;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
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
        .create_if_missing(true);
    let pool = SqlitePoolOptions::new()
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
    pool.close().await;

    let backend = Backend::start(&root, &temp.path().join("codex-excluded")).await?;
    let capabilities = backend.get("/capabilities").await?;
    assert_eq!(capabilities["schema_version"], 9);
    assert_eq!(capabilities["api_version"], 1);
    assert_eq!(
        backend.get("/permissions").await?,
        json!({
            "permissions":{"write":"ask","shell":"allow","mcp":"ask"},"revision":0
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
    assert_eq!(version, 9);
    let integrity: String = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_one(&pool)
        .await?;
    assert_eq!(integrity, "ok");
    pool.close().await;
    Ok(())
}
