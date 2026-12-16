use crate::error::{Fault, Result};
use sqlx::SqliteConnection;

pub const VERSION: i64 = 21;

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
        sqlx::query(
            "ALTER TABLE projects ADD COLUMN removed INTEGER NOT NULL DEFAULT 0
             CHECK (removed IN (0, 1))",
        )
        .execute(&mut *db)
        .await?;
        sqlx::query("PRAGMA user_version=21")
            .execute(&mut *db)
            .await?;
        version = 21;
    }
    if version != VERSION {
        return Err(Fault::conflict(
            "database requires a different Subwake backend version",
        ));
    }
    Ok(())
}
