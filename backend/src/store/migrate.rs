use crate::error::{Fault, Result};
use sqlx::SqliteConnection;

pub const VERSION: i64 = 26;

// Two Windows releases assigned v21 to different changes on top of v20.
// Normalize them inside the store's migration transaction before v22 reads
// inputs.rewound. Keep the project IDs and their chats, including removed ones.
async fn reconcile_v21(db: &mut SqliteConnection) -> Result<()> {
    let (removed, rewound, catalog): (bool, bool, bool) = sqlx::query_as(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('projects') WHERE name='removed'),
                EXISTS(SELECT 1 FROM pragma_table_info('inputs') WHERE name='rewound'),
                EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table'
                       AND name='unavailable_subscription_models')",
    )
    .fetch_one(&mut *db)
    .await?;
    if rewound != catalog || (!removed && !rewound) {
        return Err(Fault::conflict("unrecognized Subwake v21 database schema"));
    }
    if !rewound {
        sqlx::raw_sql(include_str!("schema_v21.sql"))
            .execute(&mut *db)
            .await?;
    }
    if removed {
        // Consume the old marker exactly once. Reopening a restored project
        // must never hide it again on a subsequent startup.
        sqlx::raw_sql(
            "INSERT INTO preferences(key,value)
                 SELECT 'project_removed:' || id, '1' FROM projects WHERE removed=1
                 ON CONFLICT(key) DO NOTHING;
             UPDATE projects SET workspace_trusted=0 WHERE removed=1;
             ALTER TABLE projects DROP COLUMN removed;",
        )
        .execute(db)
        .await?;
    }
    Ok(())
}

pub(super) async fn upgrade(db: &mut SqliteConnection, root: &std::path::Path) -> Result<()> {
    let mut version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&mut *db)
        .await?;
    if version == 0 {
        // schema.sql is the baseline shipped with 0.1.0.
        sqlx::raw_sql(include_str!("schema.sql"))
            .execute(&mut *db)
            .await?;
        version = 2;
    }
    if version == 2 {
        sqlx::raw_sql(include_str!("schema_v3.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=3")
            .execute(&mut *db)
            .await?;
        version = 3;
    }
    if version == 3 {
        sqlx::raw_sql(include_str!("schema_v4.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=4")
            .execute(&mut *db)
            .await?;
        version = 4;
    }
    if version == 4 {
        sqlx::raw_sql(include_str!("schema_v5.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=5")
            .execute(&mut *db)
            .await?;
        version = 5;
    }
    if version == 5 {
        sqlx::raw_sql(include_str!("schema_v6.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=6")
            .execute(&mut *db)
            .await?;
        version = 6;
    }
    if version == 6 {
        sqlx::raw_sql(include_str!("schema_v7.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=7")
            .execute(&mut *db)
            .await?;
        version = 7;
    }
    if version == 7 {
        sqlx::raw_sql(include_str!("schema_v8.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=8")
            .execute(&mut *db)
            .await?;
        version = 8;
    }
    if version == 8 {
        sqlx::raw_sql(include_str!("schema_v9.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=9")
            .execute(&mut *db)
            .await?;
        version = 9;
    }
    if version == 9 {
        sqlx::raw_sql(include_str!("schema_v10.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=10")
            .execute(&mut *db)
            .await?;
        version = 10;
    }
    if version == 10 {
        sqlx::raw_sql(include_str!("schema_v11.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=11")
            .execute(&mut *db)
            .await?;
        version = 11;
    }
    if version == 11 {
        sqlx::raw_sql(include_str!("schema_v12.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=12")
            .execute(&mut *db)
            .await?;
        version = 12;
    }
    if version == 12 {
        sqlx::raw_sql(include_str!("schema_v13.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=13")
            .execute(&mut *db)
            .await?;
        version = 13;
    }
    if version == 13 {
        for sql in [
            include_str!("schema_project_authority.sql"),
            include_str!("schema_acp_turns.sql"),
            include_str!("schema_model_probes.sql"),
            include_str!("schema_probe_approvals.sql"),
            include_str!("schema_webhook_receipts.sql"),
            include_str!("schema_replay_input.sql"),
            include_str!("legacy_model_credentials.sql"),
            include_str!("schema_extension_owners.sql"),
            include_str!("schema_credential_bindings.sql"),
        ] {
            sqlx::raw_sql(sql).execute(&mut *db).await?;
        }
        sqlx::query(
            "CREATE INDEX calls_provider_id ON calls(run_id,json_extract(call,'$.id'),seq)",
        )
        .execute(&mut *db)
        .await?;
        super::secret_backfill::upgrade(db).await?;
        crate::im_channels::upgrade_endpoints(db, root).await?;
        sqlx::query("PRAGMA user_version=14")
            .execute(&mut *db)
            .await?;
        version = 14;
    }
    if version == 14 {
        sqlx::raw_sql(include_str!("schema_v15.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=15")
            .execute(&mut *db)
            .await?;
        version = 15;
    }
    if version == 15 {
        sqlx::query("CREATE TABLE project_mcp_consents(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            server TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(project_id,server))").execute(&mut *db).await?;
        sqlx::query("PRAGMA user_version=16").execute(&mut *db).await?;
        version = 16;
    }
    if version == 16 {
        sqlx::raw_sql(include_str!("schema_v17.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=17")
            .execute(&mut *db)
            .await?;
        version = 17;
    }
    if version == 17 {
        sqlx::raw_sql(include_str!("schema_v18.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=18")
            .execute(&mut *db)
            .await?;
        version = 18;
    }
    if version == 18 {
        sqlx::raw_sql(include_str!("schema_v19.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=19")
            .execute(&mut *db)
            .await?;
        version = 19;
    }
    if version == 19 {
        sqlx::raw_sql(include_str!("schema_v20.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=20")
            .execute(&mut *db)
            .await?;
        version = 20;
    }
    if version == 20 {
        sqlx::raw_sql(include_str!("schema_v21.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=21")
            .execute(&mut *db)
            .await?;
        version = 21;
    }
    if version == 21 {
        reconcile_v21(db).await?;
        sqlx::raw_sql(include_str!("schema_v22.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=22").execute(&mut *db).await?;
        version = 22;
    }
    if version == 22 {
        sqlx::raw_sql(include_str!("schema_v23.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=23").execute(&mut *db).await?;
        version = 23;
    }
    if version == 23 {
        sqlx::raw_sql(include_str!("schema_v24.sql"))
            .execute(&mut *db)
            .await?;
        sqlx::query("PRAGMA user_version=24").execute(&mut *db).await?;
        version = 24;
    }
    if version == 24 {
        for sql in [
            include_str!("schema_v25.sql"),
            include_str!("schema_v25_memory.sql"),
            include_str!("schema_v25_dream.sql"),
            include_str!("schema_v25_recurring.sql"),
            include_str!("schema_v25_guard.sql"),
        ] {
            sqlx::raw_sql(sql).execute(&mut *db).await?;
        }
        sqlx::query("PRAGMA user_version=25").execute(&mut *db).await?;
        version = 25;
    }
    if version == 25 {
        sqlx::raw_sql(include_str!("schema_v26.sql")).execute(&mut *db).await?;
        sqlx::query("PRAGMA user_version=26").execute(&mut *db).await?;
        version = 26;
    }
    if version != VERSION {
        return Err(Fault::conflict(
            "database requires a different Subwake backend version",
        ));
    }
    // Additive only. Earlier desktops can still open the database on rollback.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS model_service_http_consents (
             service_id TEXT PRIMARY KEY REFERENCES model_services(id) ON DELETE CASCADE,
             approved_url TEXT NOT NULL
         )",
    )
    .execute(&mut *db)
    .await?;
    // Creation receipts hold hashes and IDs, never message or settings bodies.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS chat_creation_receipts (
             request_key TEXT PRIMARY KEY, request_hash TEXT NOT NULL,
             chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE
         )",
    )
    .execute(&mut *db)
    .await?;
    sqlx::raw_sql(include_str!("qq_groups.sql")).execute(&mut *db).await?;
    // Preserve the insertion order of existing QQ batches. Keep the trigger
    // installed so a rollback to a client without enqueue_seq is safe too.
    let sequenced: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('qq_bridge_outgoing') WHERE name='enqueue_seq')",
    )
    .fetch_one(&mut *db)
    .await?;
    if !sequenced {
        sqlx::raw_sql(
            "ALTER TABLE qq_bridge_outgoing ADD COLUMN enqueue_seq INTEGER;
             UPDATE qq_bridge_outgoing SET enqueue_seq=rowid;
             CREATE UNIQUE INDEX qq_outgoing_seq ON qq_bridge_outgoing(enqueue_seq);
             CREATE INDEX qq_outgoing_claim ON qq_bridge_outgoing(status,enqueue_seq);
             CREATE TRIGGER qq_outgoing_sequence AFTER INSERT ON qq_bridge_outgoing
             WHEN NEW.enqueue_seq IS NULL BEGIN
                 UPDATE qq_bridge_outgoing
                    SET enqueue_seq=(SELECT COALESCE(MAX(enqueue_seq),0)+1 FROM qq_bridge_outgoing)
                  WHERE rowid=NEW.rowid;
             END;",
        )
        .execute(&mut *db)
        .await?;
    }
    super::run_usage::ensure(db).await?;
    super::persistent::ensure(db).await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS cli_session_origins (
            task_id TEXT PRIMARY KEY REFERENCES acp_sessions(task_id) ON DELETE CASCADE,
            external_id TEXT NOT NULL, cwd TEXT NOT NULL
         )",
    ).execute(&mut *db).await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS cli_reconnects (
            task_id TEXT PRIMARY KEY REFERENCES acp_sessions(task_id) ON DELETE CASCADE,
            failed_seq INTEGER NOT NULL
         )",
    ).execute(&mut *db).await?;
    sqlx::raw_sql(
        "CREATE TABLE IF NOT EXISTS cli_provider_profiles (
          worker_id TEXT NOT NULL REFERENCES acp_workers(id) ON DELETE CASCADE,
          service_id TEXT NOT NULL REFERENCES model_services(id) ON DELETE RESTRICT,
          profile TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(worker_id,service_id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS cli_one_provider
            ON cli_provider_profiles(worker_id) WHERE active=1;
        CREATE TABLE IF NOT EXISTS cli_run_scopes (
          run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
          service_id TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS cli_parked_picks (
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          worker_id TEXT NOT NULL REFERENCES acp_workers(id) ON DELETE CASCADE,
          scope TEXT NOT NULL, model TEXT, effort TEXT,
          PRIMARY KEY(chat_id,worker_id,scope)
        );
        CREATE TABLE IF NOT EXISTS cli_parked_threads (
          task_id TEXT NOT NULL REFERENCES acp_sessions(task_id) ON DELETE CASCADE,
          scope TEXT NOT NULL, sid TEXT NOT NULL, checkpoint TEXT, failed_seq INTEGER,
          origin_id TEXT, cwd TEXT, PRIMARY KEY(task_id,scope)
        );",
    ).execute(&mut *db).await?;
    crate::acp::library::ensure_chat_workspaces(db).await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS mcp_task_receipts (
            call_id TEXT PRIMARY KEY REFERENCES calls(id) ON DELETE CASCADE,
            binding TEXT NOT NULL, remote_id TEXT NOT NULL, deadline_ms INTEGER NOT NULL
         )",
    ).execute(&mut *db).await?;
    sqlx::raw_sql(include_str!("chatgpt_plan.sql")).execute(&mut *db).await?;
    sqlx::raw_sql(include_str!("read_indexes.sql")).execute(db).await?;
    Ok(())
}
