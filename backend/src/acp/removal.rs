//! Removal is scoped to the links shown to the user. Never leave a chat
//! pointing at a deleted worker or reroute work that is already underway.
use super::{CliRuntimeTracker, Store, emit};
use crate::error::{Fault, Result};
use crate::types::digest;
use serde::Serialize;
use serde_json::json;
use sqlx::SqliteConnection;
use std::sync::Arc;
use tokio::sync::RwLock;

#[derive(Serialize, sqlx::FromRow)]
struct LinkedChat {
    id: String,
    title: String,
    project: Option<String>,
    archived: bool,
    active: bool,
}

#[derive(Serialize)]
pub(crate) struct WorkerRemoval {
    name: String,
    chats: Vec<LinkedChat>,
    sessions: usize,
    busy: bool,
    confirmation: String,
}

impl CliRuntimeTracker {
    // Shared across different chat turns for the same CLI. Taking the
    // exclusive side protects the gap before the live-turn tracker starts.
    pub(super) fn worker_lifetime(&self, id: &str) -> Result<Arc<RwLock<()>>> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| Fault::internal("CLI tracker unavailable"))?;
        state.lifetimes.retain(|_, entry| entry.strong_count() > 0);
        if let Some(lock) = state.lifetimes.get(id).and_then(|entry| entry.upgrade()) {
            return Ok(lock);
        }
        let lock = Arc::new(RwLock::new(()));
        state.lifetimes.insert(id.to_owned(), Arc::downgrade(&lock));
        Ok(lock)
    }
}

async fn inspect(db: &mut SqliteConnection, id: &str) -> Result<WorkerRemoval> {
    let (name, version): (String, i64) =
        sqlx::query_as("SELECT name,updated_at FROM acp_workers WHERE id=?")
            .bind(id)
            .fetch_optional(&mut *db)
            .await?
            .ok_or_else(|| Fault::missing("acp worker"))?;
    let chats: Vec<LinkedChat> = sqlx::query_as(
        "SELECT c.id,c.title,p.title AS project,c.archived,
          EXISTS(SELECT 1 FROM runs r WHERE r.chat_id=c.id AND r.state NOT IN
            ('succeeded','failed','cancelled')) AS active
         FROM chats c LEFT JOIN projects p ON p.id=c.project_id
         WHERE json_extract(c.settings,'$.acp_worker_id')=?
         ORDER BY c.archived,c.title,c.id",
    )
    .bind(id)
    .fetch_all(&mut *db)
    .await?;
    let sessions: Vec<(String, i64)> = sqlx::query_as(
        "SELECT task_id,updated_at FROM acp_sessions WHERE worker_id=? ORDER BY task_id",
    )
    .bind(id)
    .fetch_all(&mut *db)
    .await?;
    let task: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM tasks WHERE state IN ('open','review')
          AND json_extract(spec,'$.acp_worker_id')=?)",
    )
    .bind(id)
    .fetch_one(&mut *db)
    .await?;
    let confirmation = digest(&serde_json::to_vec(&(
        id, version, &name, &chats, &sessions,
    ))?);
    Ok(WorkerRemoval {
        name,
        sessions: sessions.len(),
        busy: task || chats.iter().any(|chat| chat.active),
        chats,
        confirmation,
    })
}

impl Store {
    pub(crate) async fn worker_removal(&self, id: &str) -> Result<WorkerRemoval> {
        let mut tx = self.pool.begin().await?;
        let mut preview = inspect(&mut tx, id).await?;
        tx.commit().await?;
        preview.busy |= self.cli_runtime.worker_lifetime(id)?.try_write().is_err();
        Ok(preview)
    }

    pub async fn delete_acp_worker(&self, id: &str) -> Result<()> {
        self.remove_acp_worker(id, None).await
    }

    pub(crate) async fn remove_acp_worker(
        &self,
        id: &str,
        confirmation: Option<&str>,
    ) -> Result<()> {
        let _lifetime = self
            .cli_runtime
            .worker_lifetime(id)?
            .try_write_owned()
            .map_err(|_| Fault::conflict("worker is in use"))?;
        let (_worker, _guard) = self.worker_for_change(id).await?;
        let mut tx = self.write().await?;
        let current = inspect(&mut tx, id).await?;
        if current.busy {
            return Err(Fault::conflict("worker is in use"));
        }
        if confirmation.is_some_and(|token| current.confirmation != token)
            || (confirmation.is_none() && !current.chats.is_empty())
        {
            return Err(Fault::conflict(
                "review current chat links before removing this worker",
            ));
        }
        if !current.chats.is_empty() {
            sqlx::query(
                "UPDATE chats SET settings=json_remove(settings,'$.acp_worker_id')
                         WHERE json_extract(settings,'$.acp_worker_id')=?",
            )
            .bind(id)
            .execute(&mut *tx)
            .await?;
            for chat in &current.chats {
                crate::store::event(
                    &mut tx,
                    "chat.updated",
                    Some(&chat.id),
                    None,
                    None,
                    json!({}),
                )
                .await?;
            }
        }
        sqlx::query("DELETE FROM acp_sessions WHERE worker_id=?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM acp_workers WHERE id=?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        emit(&mut tx, "acp_workers.changed", json!({"id":id})).await?;
        self.commit(tx).await?;
        self.cli_runtime.remove_probe(id);
        Ok(())
    }
}

#[tokio::test]
async fn worker_removal_rechecks_the_exact_links_and_preserves_chat_settings() -> anyhow::Result<()>
{
    let temp = tempfile::tempdir()?;
    let store = Store::open(temp.path().to_owned()).await?;
    let worker = store
        .save_acp_worker(serde_json::from_value(json!({
            "kind":"custom","name":"Local fixture","command":"offline","protocol":"cli"
        }))?)
        .await?;
    let id = worker.id.as_str();
    let linked = || {
        serde_json::from_value(json!({"mode":"quick","title":"Keep me",
        "settings":{"acp_worker_id":id,"agent_mode":"subwake"}}))
    };
    let first = store.create_chat(linked()?).await?;
    let initial = store.worker_removal(id).await?;
    assert_eq!(initial.chats.len(), 1);
    assert!(store.delete_acp_worker(id).await.is_err());
    let next = store.create_chat(linked()?).await?;
    assert!(
        store
            .remove_acp_worker(id, Some(&initial.confirmation))
            .await
            .is_err()
    );
    assert_eq!(
        store
            .chat(&first.id)
            .await?
            .settings
            .acp_worker_id
            .as_deref(),
        Some(id)
    );
    let held = store.cli_runtime.worker_lifetime(id)?.read_owned().await;
    let current = store.worker_removal(id).await?;
    assert!(current.busy);
    assert!(
        store
            .remove_acp_worker(id, Some(&current.confirmation))
            .await
            .is_err()
    );
    drop(held);
    store
        .remove_acp_worker(id, Some(&current.confirmation))
        .await?;
    assert!(store.acp_worker(id).await.is_err());
    for chat in [first, next] {
        let fresh = store.chat(&chat.id).await?;
        assert_eq!(fresh.title, chat.title);
        assert_eq!(fresh.settings.agent_mode, chat.settings.agent_mode);
        assert!(fresh.settings.acp_worker_id.is_none());
    }
    Ok(())
}
