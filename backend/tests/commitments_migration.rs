mod support;

use anyhow::Result;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use support::{Backend, array};

// Build the actual pre-upgrade schema without opening the current Store, which
// would migrate it before we could insert historical rows. The pre-v14 tables
// are empty, so the two data backfills here need only their schema changes.
const V24: &[&str] = &[
    include_str!("../src/store/schema.sql"),
    include_str!("../src/store/schema_v3.sql"),
    include_str!("../src/store/schema_v4.sql"),
    include_str!("../src/store/schema_v5.sql"),
    include_str!("../src/store/schema_v6.sql"),
    include_str!("../src/store/schema_v7.sql"),
    include_str!("../src/store/schema_v8.sql"),
    include_str!("../src/store/schema_v9.sql"),
    include_str!("../src/store/schema_v10.sql"),
    include_str!("../src/store/schema_v11.sql"),
    include_str!("../src/store/schema_v12.sql"),
    include_str!("../src/store/schema_v13.sql"),
    include_str!("../src/store/schema_project_authority.sql"),
    include_str!("../src/store/schema_acp_turns.sql"),
    include_str!("../src/store/schema_model_probes.sql"),
    include_str!("../src/store/schema_probe_approvals.sql"),
    include_str!("../src/store/schema_webhook_receipts.sql"),
    include_str!("../src/store/schema_replay_input.sql"),
    include_str!("../src/store/legacy_model_credentials.sql"),
    include_str!("../src/store/schema_extension_owners.sql"),
    include_str!("../src/store/schema_credential_bindings.sql"),
    "CREATE INDEX calls_provider_id ON calls(run_id,json_extract(call,'$.id'),seq);
     ALTER TABLE calls ADD COLUMN protected_arguments BLOB;
     ALTER TABLE im_channels ADD COLUMN endpoint_blob BLOB;",
    include_str!("../src/store/schema_v15.sql"),
    "CREATE TABLE project_mcp_consents(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
       server TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(project_id,server))",
    include_str!("../src/store/schema_v17.sql"),
    include_str!("../src/store/schema_v18.sql"),
    include_str!("../src/store/schema_v19.sql"),
    include_str!("../src/store/schema_v20.sql"),
    include_str!("../src/store/schema_v21.sql"),
    include_str!("../src/store/schema_v22.sql"),
    include_str!("../src/store/schema_v23.sql"),
    include_str!("../src/store/schema_v24.sql"),
    "PRAGMA user_version=24",
];

#[tokio::test]
async fn v24_keeps_timer_receipts_delivery_cursor_memory_and_original_job_route() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let data = temp.path().join("data");
    let home = temp.path().join("home");
    std::fs::create_dir(&data)?;
    let options = SqliteConnectOptions::new()
        .filename(data.join("subwake.sqlite3"))
        .foreign_keys(true)
        .create_if_missing(true);
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options.clone())
        .await?;
    let mut tx = pool.begin().await?;
    for &sql in V24 {
        sqlx::raw_sql(sql).execute(&mut *tx).await?;
    }
    sqlx::raw_sql(
        r#"
        INSERT INTO chats(id,kind,title,settings,created_at,updated_at)
            VALUES('top','top','Coordinator','{}',10,10);
        INSERT INTO runs(id,chat_id,request_key,request_hash,state,model_id,max_steps,created_at,updated_at)
            VALUES('run','top','first','h','succeeded','fixture',16,10,20);
        INSERT INTO messages(seq,chat_id,run_id,item,created_at)
            VALUES(52,'top','run','{"type":"user","text":"Three local reminders","files":[]}',10);
        INSERT INTO inputs(seq,run_id,request_key,item,user_authored,message_seq,created_at)
            SELECT 37,run_id,'first',item,1,seq,created_at FROM messages WHERE seq=52;
        INSERT INTO responsibilities(id,chat_id,create_key,create_hash,plan,created_at,updated_at)
            VALUES('job','top','job-key','h',
            '{"title":"Existing job","objective":"Check","deliverable":"Report","trigger":{"kind":"manual"}}',10,10);
        INSERT INTO responsibility_runs(seq,responsibility_id,trigger_key,cause,created_at)
            VALUES(17,'job','manual:old','manual',11);
        INSERT INTO work_memories(id,request_key,create_hash,kind,text,responsibility_id,source,source_chat_id,created_at,updated_at)
            VALUES('memo','memo-key','h','adjustment','Keep this note','job','user','top',13,13);
        INSERT INTO work_memories_fts(memory_id,kind,text,source) SELECT id,kind,text,source FROM work_memories;
        INSERT INTO responsibility_followups(id,chat_id,due_at,reason,status,created_at,updated_at,purpose)
            VALUES('original','top',100,'local reminder','cancelled',10,12,'local_reminder'),
                  ('replacement','top',unixepoch()*1000+3600000,'local reminder','pending',12,12,'local_reminder'),
                  ('previous','top',120,'local reminder','fired',10,122,'local_reminder'),
                  ('late','top',130,'local reminder','pending',10,10,'local_reminder');
        INSERT INTO commitments(id,origin_input_seq,origin_message_seq,part_key,title,state,rev,change_seq,due_at,created_at,updated_at)
            VALUES('future',37,52,'1','Future','waiting',2,2,(SELECT due_at FROM responsibility_followups WHERE id='replacement'),10,12),
                  ('read',37,52,'2','Already read','posted',1,2,120,10,122),
                  ('missed',37,52,'3','Missed','waiting',1,1,130,10,10);
        INSERT INTO commitment_links(cid,bound_rev,change_seq,role,followup_id,source_input_seq,request_id,request_hash,result,created_at)
            VALUES('future',1,1,'create','original',37,'one','h','{}',10),
                  ('read',1,1,'create','previous',37,'two','h','{}',10),
                  ('missed',1,1,'create','late',37,'three','h','{}',10);
        INSERT INTO commitment_deliveries(seq,cid,bound_rev,change_seq,milestone_key,title,muted,due_at,visible_at,acked_at,popup_claimed_at)
            VALUES(14,'read',1,2,'previous','Already read',0,120,122,126,124);
        -- A desktop may retain a cursor past the last remaining delivery.
        UPDATE sqlite_sequence SET seq=40 WHERE name='commitment_deliveries';
        "#,
    ).execute(&mut *tx).await?;
    let due: i64 = sqlx::query_scalar("SELECT due_at FROM commitments WHERE id='future'")
        .fetch_one(&mut *tx)
        .await?;
    let hash = Sha256::digest(serde_json::to_vec(&json!([
        "future",
        null,
        "reschedule",
        1,
        1,
        due,
        null,
        null
    ]))?);
    let receipt = json!({"id":"future","rev":2,"change_seq":2,"title":"Future","kind":"reminder",
        "state":"waiting","origin_input_seq":37,"origin_message_seq":52,"due_at":due,
        "offset_minutes":null,"muted":false,"source_removed":false,"created_at":10,"updated_at":12});
    sqlx::query("INSERT INTO commitment_links(cid,bound_rev,change_seq,role,followup_id,request_id,request_hash,result,created_at)
                 VALUES('future',2,2,'reschedule','replacement','edit',?,?,12)")
        .bind(format!("{hash:x}")).bind(receipt.to_string()).execute(&mut *tx).await?;
    tx.commit().await?;
    pool.close().await;

    let backend = Backend::start(&data, &home).await?;
    assert_eq!(backend.get("/capabilities").await?["schema_version"], 25);
    let job = &backend.get("/responsibilities").await?["items"][0];
    assert_eq!(job["id"], "job");
    assert_eq!(job["local_delivery"], "off");
    assert_eq!(job["runs"][0]["seq"], 17);
    let memory = &backend.get("/work-memories").await?["items"][0];
    assert_eq!(memory["text"], "Keep this note");
    assert_eq!(memory["responsibility_id"], "job");
    assert_eq!(memory["authority"], "legacy");
    assert_eq!(memory["revision"], 1);
    assert_eq!(memory["source_message_seq"], Value::Null);

    let moves = json!({"action":"reschedule","request_id":"edit","expected_rev":1,
                      "expected_change_seq":1,"run_at_ms":due});
    assert_eq!(
        backend.post("/commitments/future/actions", moves).await?,
        receipt
    );
    assert_eq!(backend.get("/commitments/future").await?["due_at"], due);
    let cards = backend
        .poll("/commitment-deliveries", |v| {
            array(&v["deliveries"]).len() >= 2
        })
        .await?;
    let deliveries = array(&cards["deliveries"]);
    assert_eq!(deliveries.len(), 2);
    assert_eq!(deliveries[0]["seq"], 14);
    assert_eq!(deliveries[0]["cid"], "read");
    assert_eq!(deliveries[0]["popup_claimed_at"], 124);
    assert_eq!(deliveries[0]["acked_at"], 126);
    assert_eq!(deliveries[0]["kind"], "reminder");
    assert_eq!(deliveries[0]["payload"], json!({}));
    assert_eq!(deliveries[1]["cid"], "missed");
    assert_eq!(deliveries[1]["seq"], 41);
    assert_eq!(
        backend
            .get("/commitment-deliveries?after=40&unread_only=true")
            .await?["deliveries"],
        json!([deliveries[1]])
    );
    assert_eq!(
        backend
            .post("/commitment-deliveries/read/2/claim-popup", json!({}))
            .await?["claimed"],
        false
    );
    backend.stop().await?;

    let backend = Backend::start(&data, &home).await?;
    assert_eq!(backend.get("/commitment-deliveries").await?, cards);
    let active = backend.get("/commitments?filter=active").await?;
    assert_eq!(array(&active["commitments"]).len(), 1);
    assert_eq!(active["commitments"][0]["id"], "future");
    backend.stop().await?;
    let pool = SqlitePoolOptions::new().connect_with(options).await?;
    let timers: Vec<(String, String)> =
        sqlx::query_as("SELECT id,status FROM responsibility_followups ORDER BY id")
            .fetch_all(&pool)
            .await?;
    assert_eq!(
        timers,
        vec![
            ("late".into(), "fired".into()),
            ("original".into(), "cancelled".into()),
            ("previous".into(), "fired".into()),
            ("replacement".into(), "pending".into())
        ]
    );
    assert!(
        sqlx::query("PRAGMA foreign_key_check")
            .fetch_all(&pool)
            .await?
            .is_empty()
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>("PRAGMA integrity_check")
            .fetch_one(&pool)
            .await?,
        "ok"
    );
    pool.close().await;
    Ok(())
}
