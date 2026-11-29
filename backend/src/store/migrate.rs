use crate::error::{Fault, Result};
use sqlx::SqliteConnection;

pub const VERSION: i64 = 10;

pub(super) async fn upgrade(db: &mut SqliteConnection) -> Result<()> {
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
    if version != VERSION {
        return Err(Fault::conflict(
            "database requires a different CodeY backend version",
        ));
    }
    Ok(())
}
