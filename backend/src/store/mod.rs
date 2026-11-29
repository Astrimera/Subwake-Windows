mod agent_memory;
mod approvals;
mod chats;
mod effects;
mod events;
mod inputs;
mod migrate;
pub(crate) mod paging;
mod permissions;
mod projects;
mod recovery;
#[cfg(test)]
mod regressions;
mod requests;
pub(crate) mod responsibilities;
mod runs;
mod shutdown;
mod summaries;
mod supervision;
mod task_followup;
mod task_review;
mod tasks;
pub(crate) mod work_memory;

use crate::error::{Fault, Result};
use crate::types::now;
use sqlx::{
    Sqlite, SqliteConnection, SqlitePool, Transaction,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, Notify};

pub(crate) use chats::insert_chat;
pub use chats::{ChatChange, ChatFilter, ChatMode, NewChat};
pub use effects::{CallStart, PendingCall, ToolAccess};
pub(crate) use events::{event, insert_message};
pub use migrate::VERSION as SCHEMA_VERSION;
pub use permissions::{GlobalPermissions, PermissionPatch};
pub use requests::Submission;
pub(crate) use runs::RunLane;
pub use summaries::{Summary, SummarySettings};
pub use tasks::{Task, TaskCheck, TaskSpec};
pub(crate) use tasks::validate_check_id;

pub(crate) async fn emit(
    db: &mut SqliteConnection,
    kind: &str,
    data: serde_json::Value,
) -> Result<()> {
    events::event(db, kind, None, None, None, data).await?;
    Ok(())
}

#[derive(Clone)]
pub struct Store {
    pub(crate) pool: SqlitePool,
    pub root: PathBuf,
    pub changed: Arc<Notify>,
    oauth_locks: Arc<Mutex<HashMap<String, std::sync::Weak<Mutex<()>>>>>,
}

impl Store {
    pub async fn open(root: PathBuf) -> Result<Self> {
        let options = SqliteConnectOptions::new()
            .filename(root.join("codey.sqlite3"))
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Full)
            .busy_timeout(Duration::from_secs(5));
        let pool = SqlitePoolOptions::new()
            .max_connections(6)
            .connect_with(options)
            .await?;
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        migrate::upgrade(&mut tx).await?;
        sqlx::query(
            "INSERT OR IGNORE INTO chats(id,kind,title,settings,created_at,updated_at)
                     VALUES('top','top','顶层 Subwake','{}',?,?)",
        )
        .bind(now())
        .bind(now())
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE chats SET title='顶层 Subwake' WHERE id='top' AND title='顶层 CodeY'")
            .execute(&mut *tx)
            .await?;
        crate::coordinator_profile::initialize(&mut tx, &root).await?;
        permissions::initialize(&mut tx).await?;
        tx.commit().await?;
        std::fs::create_dir_all(root.join("files")).map_err(Fault::internal)?;
        Ok(Self {
            pool,
            root,
            changed: Arc::new(Notify::new()),
            oauth_locks: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    pub async fn write(&self) -> Result<Transaction<'_, Sqlite>> {
        Ok(self.pool.begin_with("BEGIN IMMEDIATE").await?)
    }

    pub(crate) async fn oauth_lock(&self, server: &str) -> Arc<Mutex<()>> {
        let mut locks = self.oauth_locks.lock().await;
        if let Some(lock) = locks.get(server).and_then(std::sync::Weak::upgrade) {
            return lock;
        }
        locks.retain(|_, lock| lock.strong_count() > 0);
        let lock = Arc::new(Mutex::new(()));
        locks.insert(server.into(), Arc::downgrade(&lock));
        lock
    }

    pub async fn commit(&self, tx: Transaction<'_, Sqlite>) -> Result<()> {
        tx.commit().await?;
        self.changed.notify_waiters();
        Ok(())
    }
}

pub(crate) async fn require_chat(
    db: &mut SqliteConnection,
    id: &str,
) -> Result<crate::types::Chat> {
    sqlx::query_as("SELECT * FROM chats WHERE id=?")
        .bind(id)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| Fault::missing("chat"))
}
