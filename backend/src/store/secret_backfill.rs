//! Remove structured tool secrets persisted by versions before schema v14.
use super::secret_history;
use crate::error::{Fault, Result};
use crate::types::{Call, Item};
use serde_json::Value;
use sqlx::{SqliteConnection, SqlitePool};

const RECLAIM: &str = "v14_reclaim_credential_pages";
const PAGE_ROWS: i64 = 32;

pub(super) async fn upgrade(db: &mut SqliteConnection) -> Result<()> {
    sqlx::query("ALTER TABLE calls ADD COLUMN protected_arguments BLOB")
        .execute(&mut *db)
        .await?;
    let mut affected = scrub_calls(db).await?;
    affected |= scrub_records(db, Record::Message).await?;
    affected |= scrub_records(db, Record::Approval).await?;
    affected |= scrub_records(db, Record::Event).await?;
    if affected {
        // Keep the marker across interruption between schema commit and physical cleanup.
        sqlx::query("INSERT OR REPLACE INTO preferences(key,value) VALUES(?,'1')")
            .bind(RECLAIM)
            .execute(&mut *db)
            .await?;
    }
    Ok(())
}

pub(super) async fn reclaim_pages(pool: &SqlitePool) -> Result<()> {
    let mut db = pool.acquire().await?;
    let needed: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM preferences WHERE key=?)")
        .bind(RECLAIM)
        .fetch_one(&mut *db)
        .await?;
    if !needed {
        return Ok(());
    }
    // SQLite can retain old plaintext in unused pages and previous WAL frames.
    // Both commands run outside a transaction, before the backend accepts traffic.
    sqlx::query("VACUUM").execute(&mut *db).await?;
    let (busy, _, _): (i64, i64, i64) = sqlx::query_as("PRAGMA wal_checkpoint(TRUNCATE)")
        .fetch_one(&mut *db)
        .await?;
    if busy != 0 {
        return Err(Fault::conflict(
            "Close other readers of the Subwake database and restart to finish credential cleanup.",
        ));
    }
    sqlx::query("DELETE FROM preferences WHERE key=?")
        .bind(RECLAIM)
        .execute(&mut *db)
        .await?;
    Ok(())
}

async fn scrub_calls(db: &mut SqliteConnection) -> Result<bool> {
    let mut cursor = 0_i64;
    let mut affected = false;
    loop {
        let rows: Vec<(i64, String, String, Option<String>, bool)> = sqlx::query_as(
            "SELECT c.seq,c.call,c.state,c.output,r.state NOT IN ('succeeded','failed','cancelled')
             FROM calls c JOIN runs r ON r.id=c.run_id
             WHERE c.seq>? AND json_extract(c.call,'$.name') IN ('agent_credentials','subwake_app')
             ORDER BY c.seq LIMIT ?",
        )
        .bind(cursor)
        .bind(PAGE_ROWS)
        .fetch_all(&mut *db)
        .await?;
        if rows.is_empty() {
            return Ok(affected);
        }
        for (seq, raw, state, output, active_run) in rows {
            cursor = seq;
            let call: Call = serde_json::from_str(&raw)?;
            // The old end-of-turn cleanup may have already removed the live fields
            // while leaving their bytes behind in obsolete database pages.
            affected |= call.name == super::credentials::TOOL_NAME;
            let mut public = call.clone();
            let changed = secret_history::redact_call(&mut public);
            let mut parsed: Option<Value> =
                output.as_deref().map(serde_json::from_str).transpose()?;
            let changed_output = parsed
                .as_mut()
                .is_some_and(|v| secret_history::redact_output(&call.name, v));
            if !changed && !changed_output {
                continue;
            }
            affected = true;
            let mut protected: Option<Vec<u8>> = None;
            if changed && active_run && state != "done" {
                if crate::provider::secret::supported() {
                    protected = secret_history::pending_call(&call)?.1;
                } else {
                    // Previous versions could queue a vault write on a platform
                    // without encrypted storage. Fail argument validation on retry instead
                    // of applying a redacted placeholder as a real credential.
                    public.arguments = "{}".to_owned();
                }
            }
            sqlx::query("UPDATE calls SET call=?,output=?,protected_arguments=? WHERE seq=?")
                .bind(serde_json::to_string(&public)?)
                .bind(parsed.map(|v| v.to_string()))
                .bind(protected)
                .bind(seq)
                .execute(&mut *db)
                .await?;
        }
    }
}

#[derive(Clone, Copy)]
enum Record {
    Message,
    Approval,
    Event,
}

impl Record {
    fn select(self) -> &'static str {
        match self {
            Self::Message => "SELECT seq,item FROM messages WHERE seq>?
                AND (instr(item,'agent_credentials') OR instr(item,'subwake_app'))
                AND json_extract(item,'$.type') IN ('assistant','tool') ORDER BY seq LIMIT ?",
            Self::Approval => "SELECT rowid,detail FROM approvals WHERE rowid>?
                AND json_extract(detail,'$.tool') IN ('agent_credentials','subwake_app') ORDER BY rowid LIMIT ?",
            Self::Event => "SELECT seq,data FROM events WHERE seq>? AND kind='approval.requested'
                AND json_extract(data,'$.detail.tool') IN ('agent_credentials','subwake_app') ORDER BY seq LIMIT ?",
        }
    }

    fn update(self) -> &'static str {
        match self {
            Self::Message => "UPDATE messages SET item=? WHERE seq=?",
            Self::Approval => "UPDATE approvals SET detail=? WHERE rowid=?",
            Self::Event => "UPDATE events SET data=? WHERE seq=?",
        }
    }

    fn scrub(self, raw: &str) -> Result<Option<String>> {
        match self {
            Self::Message => {
                let mut item: Item = serde_json::from_str(raw)?;
                Ok(secret_history::redact_item(&mut item)
                    .then(|| serde_json::to_string(&item))
                    .transpose()?)
            }
            Self::Approval | Self::Event => {
                let mut value: Value = serde_json::from_str(raw)?;
                let detail = if matches!(self, Self::Event) {
                    &mut value["detail"]
                } else {
                    &mut value
                };
                let name = detail["tool"].as_str().unwrap_or_default().to_owned();
                let changed = detail
                    .get_mut("arguments")
                    .is_some_and(|args| secret_history::redact_arguments(&name, args));
                Ok(changed.then(|| value.to_string()))
            }
        }
    }
}

async fn scrub_records(db: &mut SqliteConnection, record: Record) -> Result<bool> {
    let mut cursor = 0_i64;
    let mut changed = false;
    loop {
        let rows: Vec<(i64, String)> = sqlx::query_as(record.select())
            .bind(cursor)
            .bind(PAGE_ROWS)
            .fetch_all(&mut *db)
            .await?;
        if rows.is_empty() {
            return Ok(changed);
        }
        for (seq, raw) in rows {
            cursor = seq;
            if let Some(redacted) = record.scrub(&raw)? {
                sqlx::query(record.update())
                    .bind(redacted)
                    .bind(seq)
                    .execute(&mut *db)
                    .await?;
                changed = true;
            }
        }
    }
}

#[cfg(test)]
mod tests;
