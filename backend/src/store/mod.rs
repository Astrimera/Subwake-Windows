pub(crate) mod agent_architecture;
mod agent_memory;
mod answered_questions;
mod approvals;
mod command_review;
mod chats;
pub(crate) mod commitments;
pub(crate) mod credentials;
mod database_path;
mod dispatch_receipts;
mod effects;
pub(crate) mod episodes;
mod events;
pub(crate) mod execpolicy;
pub(crate) mod findings;
pub(crate) mod history;
mod inputs;
mod migrate;
pub(crate) mod model_retry;
#[cfg(windows)]
pub(crate) mod private_windows;
pub(crate) mod paging;
mod permissions;
pub(crate) mod persistent;
pub(crate) mod plans;
pub(crate) mod probe_approval;
pub mod prompt_injection;
mod projects;
pub(crate) mod project_goals;
mod recovery;
mod restart;
#[cfg(test)]
mod regressions;

#[cfg(test)]
pub(crate) async fn desktop_steer_fixture()
    -> anyhow::Result<(tempfile::TempDir, Store, crate::types::Run)>
{
    let (dir, store) = regressions::fresh().await?;
    store.submit("top", regressions::prompt("open", "original")).await?;
    let run = regressions::claim(&store).await?;
    store.apply_inputs(&run).await?;
    store.steer(&run.id, "edit", regressions::prompt("extra", "follow").input).await?;
    Ok((dir, store, run))
}

#[cfg(test)]
mod simulation;
mod requests;
pub(crate) mod responsibilities;
mod runs;
mod run_usage;
mod secret_backfill;
pub(crate) mod secret_history;
mod shutdown;
pub(crate) mod snapshots;
mod summaries;
mod supervision;
mod review_override;
mod task_followup;
mod task_review;
mod tasks;
mod usage_guard;
mod usage_budget;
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
use tokio::sync::{Mutex, Notify, broadcast};

pub(crate) use chats::insert_chat;
pub use chats::{ChatChange, ChatFilter, ChatMode, NewChat};
pub use effects::{CallStart, PendingCall, ToolAccess};
pub use events::EphemeralEvent;
pub(crate) use events::{event, insert_message};
pub use migrate::VERSION as SCHEMA_VERSION;
pub use permissions::{GlobalPermissions, PermissionPatch};
pub use requests::Submission;
pub(crate) use requests::{CommitmentRef, insert_submission, steer};
pub(crate) use runs::RunLane;
pub use snapshots::{FileEditRecord, ForkRequest, RewindRequest};
pub use summaries::{Summary, SummarySettings};
pub use task_followup::ChatFollowUp;
pub use tasks::{Task, TaskCheck, TaskSpec};
pub(crate) use tasks::validate_check_id;
pub(crate) use usage_budget::{CacheGuardMode, CacheGuardSettings};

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
    pub(crate) codex_compat: crate::provider::codex_compat::Compatibility,
    pub changed: Arc<Notify>,
    pub live_events: broadcast::Sender<EphemeralEvent>,
    pub(crate) qq_delivery_lock: Arc<Mutex<()>>,
    pub(crate) terminal_grants: Arc<crate::process::terminal_grants::TerminalGrants>,
    pub(crate) cli_runtime: Arc<crate::acp::CliRuntimeTracker>,
    review_client: Arc<tokio::sync::OnceCell<reqwest::Client>>,
    operation_locks: Arc<Mutex<HashMap<String, std::sync::Weak<Mutex<()>>>>>,
    usage_slots: usage_budget::Slots,
}

impl Store {
    pub async fn open(root: PathBuf) -> Result<Self> {
        let options = SqliteConnectOptions::new()
            .filename(database_path::select(&root)?)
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
        migrate::upgrade(&mut tx, &root).await?;
        sqlx::query(
            "INSERT OR IGNORE INTO chats(id,kind,title,settings,created_at,updated_at)
                     VALUES('top','top','顶层 Subwake','{}',?,?)",
        )
        .bind(now())
        .bind(now())
        .execute(&mut *tx)
        .await?;
        crate::coordinator_profile::initialize(&mut tx, &root).await?;
        permissions::initialize(&mut tx).await?;
        commitments::recover_reminders(&mut tx).await?;
        tx.commit().await?;
        secret_backfill::reclaim_pages(&pool).await?;
        std::fs::create_dir_all(root.join("files")).map_err(Fault::internal)?;
        let (live_events, _) = broadcast::channel(1024);
        let store = Self {
            codex_compat: crate::provider::codex_compat::Compatibility::installed(&root),
            pool,
            root,
            changed: Arc::new(Notify::new()),
            live_events,
            qq_delivery_lock: Arc::new(Mutex::new(())),
            terminal_grants: Arc::default(),
            cli_runtime: Arc::default(),
            review_client: Arc::default(),
            operation_locks: Arc::new(Mutex::new(HashMap::new())),
            usage_slots: Default::default(),
        };
        snapshots::repair_legacy_forks(&store).await?;
        let _ = store.prune_old_events(50_000).await;
        Ok(store)
    }

    pub async fn write(&self) -> Result<Transaction<'_, Sqlite>> {
        Ok(self.pool.begin_with("BEGIN IMMEDIATE").await?)
    }

    pub(crate) async fn oauth_lock(&self, server: &str) -> Arc<Mutex<()>> {
        self.operation_lock(&format!("oauth:{server}")).await
    }

    pub(crate) async fn operation_lock(&self, key: &str) -> Arc<Mutex<()>> {
        let mut locks = self.operation_locks.lock().await;
        if let Some(lock) = locks.get(key).and_then(std::sync::Weak::upgrade) {
            return lock;
        }
        locks.retain(|_, lock| lock.strong_count() > 0);
        let lock = Arc::new(Mutex::new(()));
        locks.insert(key.into(), Arc::downgrade(&lock));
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
