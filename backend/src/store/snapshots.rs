//! File edit snapshots, TurnDiffTracker queries, workspace/conversation rewind,
//! and conversation forking.

use super::{Store, chats::insert_chat, events::event, require_chat};
use crate::error::{Fault, Result};
mod fork_files;
mod legacy_forks;
mod rewind_files;
pub(super) use legacy_forks::repair_legacy_forks;

use crate::files::diff::{FileDiff, TurnDiffSummary, unified_file_diff};
use crate::types::{Chat, Message, Run, digest, now};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug)]
pub struct FileEditRecord {
    pub rel_path: String,
    pub action: String,
    pub before: Option<Vec<u8>>,
    pub after: Option<Vec<u8>>,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct FileSnapshotRow {
    pub seq: i64,
    pub chat_id: String,
    pub run_id: String,
    pub call_id: String,
    pub after_message_seq: i64,
    pub workspace_root: String,
    pub rel_path: String,
    pub action: String,
    pub before_sha256: Option<String>,
    pub after_sha256: Option<String>,
    pub created_at: i64,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RewindMode {
    Files,
    Conversation,
    Both,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RewindRequest {
    pub target_message_seq: i64,
    #[serde(default = "default_rewind_mode")]
    pub mode: RewindMode,
}

fn default_rewind_mode() -> RewindMode {
    RewindMode::Both
}

#[derive(Debug, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct ForkRequest {
    pub at_message_seq: Option<i64>,
    pub title: Option<String>,
}

impl Store {
    fn snapshot_blob_path(&self, sha: &str) -> PathBuf {
        self.root.join("snapshots").join(sha)
    }

    fn write_snapshot_blob(&self, bytes: &[u8]) -> Result<String> {
        let sha = digest(bytes);
        let dir = self.root.join("snapshots");
        std::fs::create_dir_all(&dir).map_err(Fault::internal)?;
        let path = dir.join(&sha);
        if !path.exists() {
            let mut tmp = tempfile::NamedTempFile::new_in(&dir).map_err(Fault::internal)?;
            tmp.write_all(bytes).map_err(Fault::internal)?;
            tmp.as_file().sync_all().map_err(Fault::internal)?;
            match tmp.persist_noclobber(&path) {
                Ok(_) => return Ok(sha),
                Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(err) => return Err(Fault::internal(err.error)),
            }
        }
        self.read_snapshot_blob(&sha)?;
        Ok(sha)
    }

    fn read_snapshot_blob(&self, sha: &str) -> Result<Vec<u8>> {
        if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Fault::invalid("invalid snapshot digest"));
        }
        let bytes = crate::files::workspace::read_scoped(
            &self.root,
            &self.snapshot_blob_path(sha),
            2 * 1024 * 1024,
        )
        .map_err(|_| Fault::conflict("snapshot content unavailable"))?;
        if digest(&bytes) != sha {
            return Err(Fault::conflict("snapshot content changed"));
        }
        Ok(bytes)
    }

    /// Persist pre/post-edit file snapshots for a `write_file` or `apply_patch`
    /// call and emit a live `turn.diff` ephemeral event for the UI.
    pub async fn record_file_edits(
        &self,
        run: &Run,
        call_id: &str,
        workspace_root: &Path,
        edits: &[FileEditRecord],
    ) -> Result<()> {
        if edits.is_empty() {
            return Ok(());
        }
        let root_str = workspace_root.to_string_lossy().into_owned();
        let mut prepared = Vec::with_capacity(edits.len());
        for edit in edits {
            let before_sha = match &edit.before {
                Some(b) => Some(self.write_snapshot_blob(b)?),
                None => None,
            };
            let after_sha = match &edit.after {
                Some(b) => Some(self.write_snapshot_blob(b)?),
                None => None,
            };
            prepared.push((
                edit.rel_path.clone(),
                edit.action.clone(),
                before_sha,
                after_sha,
            ));
        }

        let mut tx = self.write().await?;
        let after_message_seq: i64 =
            sqlx::query_scalar("SELECT COALESCE(MAX(seq), 0) FROM messages WHERE chat_id=?")
                .bind(&run.chat_id)
                .fetch_one(&mut *tx)
                .await?;
        let ts = now();
        for (rel_path, action, before_sha, after_sha) in prepared {
            sqlx::query(
                "INSERT INTO file_snapshots(chat_id,run_id,call_id,after_message_seq,workspace_root,rel_path,action,before_sha256,after_sha256,created_at)
                 VALUES(?,?,?,?,?,?,?,?,?,?)",
            )
            .bind(&run.chat_id)
            .bind(&run.id)
            .bind(call_id)
            .bind(after_message_seq)
            .bind(&root_str)
            .bind(&rel_path)
            .bind(&action)
            .bind(before_sha)
            .bind(after_sha)
            .bind(ts)
            .execute(&mut *tx)
            .await?;
        }
        self.commit(tx).await?;

        if let Ok(summary) = self.run_diff(&run.id).await {
            self.emit_ephemeral(
                run,
                "turn.diff",
                json!({
                    "files_changed": summary.files.len(),
                    "total_added": summary.total_added,
                    "total_removed": summary.total_removed,
                    "files": summary.files.iter().map(|f| json!({
                        "path": f.path,
                        "status": f.status,
                        "lines_added": f.lines_added,
                        "lines_removed": f.lines_removed,
                    })).collect::<Vec<_>>(),
                }),
            );
        }
        Ok(())
    }

    /// Compute the net unified diff (`TurnDiffTracker`) for all file edits
    /// performed during `run_id`.
    pub async fn run_diff(&self, run_id: &str) -> Result<TurnDiffSummary> {
        let rows: Vec<FileSnapshotRow> =
            sqlx::query_as("SELECT * FROM file_snapshots WHERE run_id=? ORDER BY seq ASC")
                .bind(run_id)
                .fetch_all(&self.pool)
                .await?;
        let mut by_path: BTreeMap<String, (Option<String>, Option<String>)> = BTreeMap::new();
        for row in rows {
            by_path
                .entry(row.rel_path)
                .and_modify(|(_, latest_after)| *latest_after = row.after_sha256.clone())
                .or_insert((row.before_sha256, row.after_sha256));
        }
        let mut files: Vec<FileDiff> = Vec::new();
        let mut total_added = 0usize;
        let mut total_removed = 0usize;
        let mut combined = String::new();
        for (path, (before_sha, after_sha)) in by_path {
            if before_sha == after_sha {
                continue;
            }
            let before_bytes = before_sha
                .as_deref()
                .map(|s| self.read_snapshot_blob(s))
                .transpose()?;
            let after_bytes = after_sha
                .as_deref()
                .map(|s| self.read_snapshot_blob(s))
                .transpose()?;
            let diff = unified_file_diff(&path, before_bytes.as_deref(), after_bytes.as_deref());
            total_added += diff.lines_added;
            total_removed += diff.lines_removed;
            if !diff.unified_diff.is_empty() {
                combined.push_str(&diff.unified_diff);
            }
            files.push(diff);
        }
        Ok(TurnDiffSummary {
            run_id: run_id.to_owned(),
            files,
            total_added,
            total_removed,
            unified_diff: combined,
        })
    }

    pub async fn chat_checkpoints(&self, chat_id: &str) -> Result<Vec<FileSnapshotRow>> {
        self.chat(chat_id).await?;
        Ok(sqlx::query_as(
            "SELECT * FROM file_snapshots WHERE chat_id=? ORDER BY seq DESC LIMIT 200",
        )
        .bind(chat_id)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Rewind workspace file edits and/or conversation history back to `target_message_seq`.
    pub async fn rewind_chat(&self, chat_id: &str, req: RewindRequest) -> Result<Value> {
        let chat = self.chat(chat_id).await?;
        let rewinds_files = matches!(req.mode, RewindMode::Files | RewindMode::Both);
        let scope = if rewinds_files && chat.project_id.is_some() {
            let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM file_snapshots WHERE chat_id=? AND after_message_seq>=?)")
                .bind(chat_id).bind(req.target_message_seq).fetch_one(&self.pool).await?;
            if exists {
                Some(self.workspace_with_lease(&chat).await?)
            } else {
                None
            }
        } else {
            None
        };
        // Worktree cleanup and provisioning acquire the worktree lease before the SQLite writer.
        let mut tx = self.write().await?;
        let active_runs: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM runs r JOIN chats c ON c.id=r.chat_id
             WHERE (c.id=? OR (? AND c.project_id=?)) AND r.state NOT IN ('succeeded','failed','cancelled')",
        )
        .bind(chat_id).bind(rewinds_files).bind(chat.project_id.as_deref())
        .fetch_one(&mut *tx)
        .await?;
        if active_runs > 0 {
            return Err(Fault::conflict(
                "stop or finish active runs in this chat before rewinding",
            ));
        }

        let mut restored_files: Vec<Value> = Vec::new();
        let mut disk = rewind_files::RestoreBatch::new(self);
        if matches!(req.mode, RewindMode::Files | RewindMode::Both) {
            let snapshots: Vec<FileSnapshotRow> = sqlx::query_as(
                "SELECT * FROM file_snapshots WHERE chat_id=? AND after_message_seq >= ? ORDER BY seq ASC",
            )
            .bind(chat_id)
            .bind(req.target_message_seq)
            .fetch_all(&mut *tx)
            .await?;

            if !snapshots.is_empty() {
                if let Some(project) = &chat.project_id {
                    self.project_root(project).await?;
                    if scope.is_none() {
                        return Err(Fault::conflict("checkpoints changed; retry rewind"));
                    }
                }
                let allowed = scope.as_ref().map(|(root, _)| root.as_path());
                let full = super::permissions::full_access(&mut tx).await?;
                restored_files = disk.apply(&snapshots, allowed, full)?;
            }

            sqlx::query("DELETE FROM file_snapshots WHERE chat_id=? AND after_message_seq >= ?")
                .bind(chat_id)
                .bind(req.target_message_seq)
                .execute(&mut *tx)
                .await?;
        }

        let mut deleted_messages = 0u64;
        if matches!(req.mode, RewindMode::Conversation | RewindMode::Both) {
            // Clear inputs/tasks pointers referencing deleted messages first so FKs stay valid.
            sqlx::query(
                "UPDATE inputs SET message_seq=NULL WHERE message_seq IN (SELECT seq FROM messages WHERE chat_id=? AND seq>?)",
            )
            .bind(chat_id)
            .bind(req.target_message_seq)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "UPDATE tasks SET result_message_seq=NULL WHERE result_message_seq IN (SELECT seq FROM messages WHERE chat_id=? AND seq>?)",
            )
            .bind(chat_id)
            .bind(req.target_message_seq)
            .execute(&mut *tx)
            .await?;
            deleted_messages = sqlx::query("DELETE FROM messages WHERE chat_id=? AND seq>?")
                .bind(chat_id)
                .bind(req.target_message_seq)
                .execute(&mut *tx)
                .await?
                .rows_affected();
            sqlx::query("DELETE FROM summaries WHERE chat_id=?")
                .bind(chat_id)
                .execute(&mut *tx)
                .await?;
            sqlx::query("UPDATE chats SET read_seq=MIN(read_seq, ?), updated_at=? WHERE id=?")
                .bind(req.target_message_seq)
                .bind(now())
                .bind(chat_id)
                .execute(&mut *tx)
                .await?;
        }

        event(
            &mut tx,
            "chat.rewound",
            Some(chat_id),
            None,
            None,
            json!({
                "target_message_seq": req.target_message_seq,
                "mode": req.mode,
                "restored_files": restored_files.len(),
                "deleted_messages": deleted_messages,
            }),
        )
        .await?;
        self.commit(tx).await?;
        disk.commit();
        Ok(json!({
            "ok": true,
            "chat_id": chat_id,
            "target_message_seq": req.target_message_seq,
            "restored_files": restored_files,
            "deleted_messages": deleted_messages,
        }))
    }

    /// Fork a conversation into a brand-new independent chat copying history up
    /// to `at_message_seq` (or the latest message if omitted).
    pub async fn fork_chat(&self, source_chat_id: &str, req: ForkRequest) -> Result<Chat> {
        self.fork_with_settings(source_chat_id, req, None, true, None)
            .await
    }

    pub(crate) async fn fork_with_settings(
        &self,
        source_chat_id: &str,
        req: ForkRequest,
        worker: Option<(crate::types::ChatSettings, super::Submission)>,
        copy_history: bool,
        parent_run: Option<&crate::types::Run>,
    ) -> Result<Chat> {
        let mut tx = self.write().await?;
        let source = require_chat(&mut tx, source_chat_id).await?;
        let cutoff = req.at_message_seq.unwrap_or(i64::MAX);
        let title = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{} (Fork)", source.title));
        let (mut worker_settings, submission) = worker.unzip();
        if let (Some(settings), Some(parent)) = (&mut worker_settings, parent_run) {
            super::effects::assert_active(&mut tx, parent).await?;
            let model = crate::provider::registry::select_model(&mut tx, settings.model_id.as_deref(), None).await?;
            let (model, effort) = super::delegation_routing::choose_for_fork(
                &mut tx, model, settings.effort.take(), settings.model_id.as_deref() != Some(&parent.model_id),
            ).await?;
            settings.model_id = Some(model.id);
            settings.effort = effort;
        }
        let new_mode = if worker_settings.is_some() || source.mode == "quick" {
            super::ChatMode::Quick
        } else {
            super::ChatMode::Workspace
        };
        if let Some(settings) = &worker_settings {
            super::requests::validate_chat_settings(&mut tx, settings).await?;
        }
        let parent = worker_settings
            .as_ref()
            .map(|_| (&source, crate::agents::DelegationTarget::Worker));
        let forked = insert_chat(
            &mut tx,
            super::NewChat {
                title: Some(title),
                project_id: source.project_id.clone(),
                settings: worker_settings.unwrap_or_else(|| source.settings.clone()),
                mode: new_mode,
            },
            parent,
        )
        .await?;

        if !copy_history {
            if let Some(request) = submission {
                insert_fork_run(&mut tx, &forked, request, parent_run).await?;
            }
            self.commit(tx).await?;
            return Ok(forked);
        }

        let messages: Vec<Message> = sqlx::query_as(
            "SELECT m.* FROM messages m LEFT JOIN runs r ON r.id=m.run_id
             WHERE m.chat_id=? AND m.seq<=? AND COALESCE(r.silent,0)=0 ORDER BY m.seq",
        )
        .bind(source_chat_id)
        .bind(cutoff)
        .fetch_all(&mut *tx)
        .await?;
        let mut files = fork_files::ForkFiles::default();
        for mut msg in messages {
            files
                .copy_for_message(self, &mut tx, source_chat_id, &forked.id, &mut msg.item)
                .await?;
            super::events::insert_message(&mut tx, &forked.id, None, &msg.item, msg.created_at)
                .await?;
        }
        event(
            &mut tx,
            "chat.forked",
            Some(&forked.id),
            None,
            None,
            json!({"source_chat_id": source_chat_id, "at_message_seq": req.at_message_seq, "attachments_version":2}),
        )
        .await?;
        if let Some(request) = submission {
            insert_fork_run(&mut tx, &forked, request, parent_run).await?;
        }
        self.commit(tx).await?;
        files.commit();
        self.chat(&forked.id).await
    }
}

async fn insert_fork_run(
    db: &mut sqlx::SqliteConnection,
    chat: &Chat,
    request: super::Submission,
    parent: Option<&crate::types::Run>,
) -> Result<()> {
    let run = super::requests::insert_submission(db, chat, None, false, request).await?;
    if let Some(parent) = parent {
        sqlx::query("UPDATE runs SET wakeup_cause=? WHERE id=?")
            .bind(json!({"trigger_rule":"codex_spawn","parent_run_id":parent.id}).to_string())
            .bind(run.id)
            .execute(db).await?;
    }
    Ok(())
}
