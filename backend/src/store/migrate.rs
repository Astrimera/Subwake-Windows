use crate::error::{Fault, Result};
use sqlx::SqliteConnection;

pub const VERSION: i64 = 3;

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
    if version != VERSION {
        return Err(Fault::conflict(
            "database requires a different CodeY backend version",
        ));
    }
    Ok(())
}
