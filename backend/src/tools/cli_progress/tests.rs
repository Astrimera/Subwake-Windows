use super::*;
use crate::acp::AcpWorkerInput;
use crate::extensions::roles::RoleScope;
use crate::store::{ChatMode, NewChat, PendingCall};
use crate::tools::Tools;
use crate::types::Decision;
use std::collections::BTreeMap;

fn turn(chat: &Chat, worker: &str) -> CliActiveTurn {
    CliActiveTurn {
        task_id: format!("chat:{}", chat.id),
        worker_id: worker.to_owned(),
        worker_name: "test CLI".into(),
        worker_kind: "codex".into(),
        protocol: "cli".into(),
        run_id: None,
        chat_id: Some(chat.id.clone()),
        project_id: chat.project_id.clone(),
        external_session_id: Some("private-session".into()),
        started_at: 1000,
        last_activity_at: 5000,
        idle_timeout_secs: 20,
        max_timeout_secs: 100,
        activity: "working".into(),
        step_count: 1,
        output_chars: 0,
        recent_steps: vec!["working".into()],
        background_tasks: None,
        reply_tail: String::new(),
    }
}

#[tokio::test]
async fn scoped_query_reads_live_public_output_and_reopens_checkpoints() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    std::fs::create_dir(dir.path().join("data"))?;
    let store = Store::open(dir.path().join("data")).await?;
    let top = store.chat("top").await?;
    let worker = store
        .save_acp_worker(AcpWorkerInput {
            name: "test CLI".into(),
            kind: "codex".into(),
            command: Some("codex".into()),
            args: vec![],
            protocol: Some("cli".into()),
            model: None,
            env: BTreeMap::new(),
            enabled: true,
        })
        .await?;
    let mut chats = Vec::new();
    for title in ["one", "two"] {
        let path = dir.path().join(title);
        std::fs::create_dir(&path)?;
        let p = store
            .create_project(title.into(), path.display().to_string())
            .await?;
        let manager = store
            .create_chat(NewChat {
                project_id: Some(p.id.clone()),
                ..Default::default()
            })
            .await?;
        let chat = store
            .create_chat(NewChat {
                project_id: Some(p.id),
                mode: ChatMode::Quick,
                ..Default::default()
            })
            .await?;
        store.cli_runtime.start_turn(turn(&chat, &worker.id));
        chats.push((manager, chat));
    }
    let (manager, chat) = &chats[0];
    let other = &chats[1].1;
    let task = format!("chat:{}", chat.id);
    let load = |actor: &Chat| {
        let actor = actor.clone();
        let store = store.clone();
        async move {
            let roles = RoleScope {
                roles: vec![],
                full_access: false,
                read_only: true,
                review_shell: false,
            };
            Tools::load(
                &store,
                &reqwest::Client::new(),
                &actor,
                None,
                false,
                Decision::Deny,
                &roles,
            )
            .await
        }
    };
    let supervisor = load(manager).await?;
    let global = load(&top).await?;
    for tools in [&supervisor, &global] {
        assert!(tools.definitions.iter().any(|d| d.name == "cli_progress"));
    }
    assert!(Tools::is_parallel_safe_readonly("cli_progress"));
    let call: PendingCall=sqlx::query_as(
        r#"SELECT 'test' AS id,'{"id":"test","name":"cli_progress","arguments":"{}"}' AS call,0 AS approved,NULL AS protected_arguments"#
    ).fetch_one(&store.pool).await?;
    let read = |args| supervisor.execute_readonly(&store, manager, &call, args);
    let all = global
        .execute_readonly(&store, &top, &call, json!({}))
        .await?;
    assert_eq!(all["turns"].as_array().unwrap().len(), 2);
    let list = read(json!({})).await?;
    assert_eq!(list["turns"].as_array().unwrap().len(), 1);
    assert_eq!(list["turns"][0]["task_id"], task);
    assert_eq!(read(json!({"chat_id":other.id})).await?["turns"], json!([]));
    assert_eq!(
        read(json!({"task_id":task,"worker_id":"another"})).await?["turns"],
        json!([])
    );
    assert!(read(json!({"task_id":"  "})).await.is_err());
    assert!(read(json!({"wrong_id":"one"})).await.is_err());
    let mut current = store.cli_runtime.snapshot_turn(&task).unwrap();
    let quiet = live(&current, 21000, true);
    assert_eq!(quiet["state"], "approaching_idle_timeout");
    assert_eq!(quiet["idle_remaining_secs"], 4);
    current.background_tasks = Some(2);
    current.idle_timeout_secs = 0;
    store.cli_runtime.start_turn(current);
    store
        .cli_runtime
        .update_turn(&task, Some("checking"), None, &"文".repeat(900));
    let before = store
        .cli_runtime
        .update_turn(
            &task,
            Some("waiting"),
            None,
            "公开回复 sk-proj-1234567890abcdefghij",
        )
        .unwrap();
    assert!(before.reply_tail.len() <= 2048);
    assert_eq!(
        before.output_chars,
        900 + "公开回复 sk-proj-1234567890abcdefghij".chars().count()
    );
    assert!(!serde_json::to_string(&before)?.contains("公开回复"));
    let result = read(json!({"task_id":task})).await?;
    let row = &result["turns"][0];
    assert_eq!(row["state"], "waiting_background");
    assert_eq!(row["background_tasks"], 2);
    assert_eq!(row["idle_remaining_secs"], Value::Null);
    assert_eq!(
        row["recent_steps"],
        json!(["working", "checking", "waiting"])
    );
    assert!(
        row["partial_reply_tail"]
            .as_str()
            .unwrap()
            .ends_with("公开回复 [REDACTED]")
    );
    assert!(!result.to_string().contains("private-session"));
    assert!(!read(json!({})).await?.to_string().contains("公开回复"));
    assert_eq!(
        store
            .cli_runtime
            .finish_turn(&task)
            .unwrap()
            .last_activity_at,
        before.last_activity_at
    );

    sqlx::query("INSERT INTO acp_sessions(task_id,worker_id,project_id,external_session_id,pending_prompt_hash,updated_at,last_checkpoint) VALUES(?,?,?,'external','private-hash',?,'recorded result')")
        .bind(&task).bind(&worker.id).bind(&chat.project_id).bind(now()).execute(&store.pool).await?;
    let result = read(json!({"chat_id":chat.id})).await?;
    assert_eq!(result["turns"][0]["state"], "interrupted");
    assert!(!result.to_string().contains("private-hash"));
    sqlx::query("UPDATE acp_sessions SET pending_prompt_hash=NULL WHERE task_id=?")
        .bind(&task)
        .execute(&store.pool)
        .await?;
    let done = read(json!({"task_id":task})).await?;
    assert_eq!(done["turns"][0]["active"], false);
    assert_eq!(done["turns"][0]["last_checkpoint"], "recorded result");
    assert_eq!(
        query(
            &store,
            &chats[1].0,
            ChatAccess::ManagedProject,
            &json!({"task_id":task})
        )
        .await?["turns"],
        json!([])
    );
    Ok(())
}

#[tokio::test]
async fn native_index_only_includes_matching_root_and_its_direct_children() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let path = tmp.path().join("optional.db");
    assert!(agy_status(&path, "root").await.is_err());
    assert!(!path.exists());
    let opts = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true);
    let mut db = SqliteConnection::connect_with(&opts).await?;
    sqlx::query("CREATE TABLE conversation_summaries(conversation_id TEXT,parent_conversation_id TEXT,status TEXT,step_count INTEGER,last_modified_time TEXT,not_fully_idle INTEGER,killed INTEGER,preview TEXT)").execute(&mut db).await?;
    sqlx::query("INSERT INTO conversation_summaries VALUES('root',NULL,'IDLE',8,'one',1,0,'private'),('child','root','RUNNING',3,'two',0,0,'private'),('else',NULL,'OTHER',5,'three',0,0,'private')").execute(&mut db).await?;
    let rows = agy_status(&path, "root").await?;
    assert_eq!(rows.len(), 2);
    assert!(rows[0].is_root);
    assert_eq!(rows[0].not_fully_idle, Some(true));
    assert_eq!(rows[1].step_count, Some(3));
    assert!(!serde_json::to_string(&rows)?.contains("private"));
    Ok(())
}
