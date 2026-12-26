//! File edit snapshots, TurnDiffTracker queries, workspace/conversation rewind,
//! and conversation forking.

use super::{Store, chats::insert_chat, events::event, require_chat};
use crate::error::{Fault, Result};
mod fork_files;
mod legacy_forks;
mod rewind_files;
#[cfg(test)]
mod rewind_tests;
pub(super) use legacy_forks::repair_legacy_forks;

use crate::files::diff::{FileDiff, TurnDiffSummary, unified_file_diff};
use crate::types::{Chat, Item, Message, Run, digest, now};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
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
    /// Ordered, immutable snapshot IDs from a file-only recovery preview.
    /// Older API clients that do not send a preview retain their behavior.
    pub expected_snapshot_seqs: Option<Vec<i64>>,
}

impl RewindRequest {
    pub(crate) fn rewinds_conversation(&self) -> bool {
        matches!(self.mode, RewindMode::Conversation | RewindMode::Both)
    }

    async fn validate_target(&self, db: &mut sqlx::SqliteConnection, chat_id: &str) -> Result<()> {
        // Zero is the explicit beginning of the chat. Positive message IDs
        // are global and can have gaps, so a high-water mark is insufficient.
        if self.target_message_seq == 0 {
            return Ok(());
        }
        // A file-only checkpoint can outlive its message after a history edit.
        // It must never authorize a conversation rewind.
        let valid: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM messages WHERE chat_id=?1 AND seq=?2)
             OR (?3 AND EXISTS(SELECT 1 FROM file_snapshots
                 WHERE chat_id=?1 AND after_message_seq=?2))",
        )
        .bind(chat_id)
        .bind(self.target_message_seq)
        .bind(self.mode == RewindMode::Files)
        .fetch_one(db)
        .await?;
        if self.target_message_seq < 0 || !valid {
            return Err(Fault::invalid("invalid rewind target for this chat"));
        }
        Ok(())
    }
}

fn default_rewind_mode() -> RewindMode {
    RewindMode::Both
}

#[derive(Debug, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct ForkRequest {
    pub at_message_seq: Option<i64>,
    pub title: Option<String>,
    pub as_quick: bool,
    pub expected_history_revision: Option<i64>,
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
                        "workspace_root": f.workspace_root,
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
        // Reading and hashing the blobs and computing the LCS are blocking.
        // Keep them off the async workers serving the stream and approvals.
        let store = self.clone();
        let id = run_id.to_owned();
        tokio::task::spawn_blocking(move || store.build_turn_diff(&id, rows))
            .await
            .map_err(Fault::internal)?
    }

    fn build_turn_diff(&self, run_id: &str, rows: Vec<FileSnapshotRow>) -> Result<TurnDiffSummary> {
        const PREVIEW_BUDGET: usize = 2 * 1024 * 1024;
        let mut by_path = BTreeMap::new();
        for row in rows {
            let (_, latest_after) = by_path
                .entry((row.workspace_root, row.rel_path))
                .or_insert((row.before_sha256, None));
            *latest_after = row.after_sha256;
        }
        let mut files: Vec<FileDiff> = Vec::new();
        let mut total_added = 0usize;
        let mut total_removed = 0usize;
        let mut combined = String::new();
        for ((root, path), (before_sha, after_sha)) in by_path {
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
            let mut diff = unified_file_diff(&path, before_bytes.as_deref(), after_bytes.as_deref());
            diff.workspace_root = Some(root);
            if combined.len() + diff.unified_diff.len() > PREVIEW_BUDGET {
                diff.unified_diff = "... (turn diff truncated)\n".into();
            }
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
        if req.expected_snapshot_seqs.is_some() && req.mode != RewindMode::Files {
            return Err(Fault::invalid("a file preview cannot be used to rewind chat history"));
        }
        let chat = self.chat(chat_id).await?;
        let rewinds_files = matches!(req.mode, RewindMode::Files | RewindMode::Both);
        let scope = if rewinds_files && chat.project_id.is_some() {
            let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM file_snapshots WHERE chat_id=? AND after_message_seq>=?)")
                .bind(chat_id).bind(req.target_message_seq).fetch_one(&self.pool).await?;
            if exists {
                // Acquiring an agent's worktree can provision it on disk.
                req.validate_target(&mut *self.pool.acquire().await?, chat_id)
                    .await?;
                Some(self.workspace_with_lease(&chat).await?)
            } else {
                None
            }
        } else {
            None
        };
        // Worktree cleanup and provisioning acquire the worktree lease before the SQLite writer.
        let mut tx = self.write().await?;
        req.validate_target(&mut tx, chat_id).await?;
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

            // Hold the writer across the preview check and disk restore. New
            // checkpoints must not widen the user's selection after review.
            if let Some(expected) = &req.expected_snapshot_seqs
                && (expected.is_empty()
                    || expected.len() > 200
                    || !snapshots.iter().map(|row| row.seq).eq(expected.iter().copied()))
            {
                return Err(Fault::conflict("checkpoints changed; retry rewind"));
            }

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
        if req.rewinds_conversation() {
            // Unapplied receipts sort immediately after accepted_after, even
            // when the cut is the last live message. Keep retry identities.
            sqlx::query(
                "UPDATE inputs SET message_seq=NULL,rewound=1
                 WHERE run_id IN (SELECT id FROM runs WHERE chat_id=?1) AND rewound=0
                   AND (message_seq>?2 OR (message_seq IS NULL AND accepted_after>=?2))",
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
            super::plans::invalidate_rewound_plan(&mut tx, chat_id).await?;
            if deleted_messages > 0 {
                super::work_memory::invalidate_missing_sources(&mut tx).await?;
                if chat.kind != "top" {
                    super::commitments::evidence::invalidate_missing(&mut tx).await?;
                }
            }
            if chat.kind == "top" {
                if deleted_messages > 0 {
                    super::commitments::invalidate_missing_sources(&mut tx).await?;
                }
                // A merged episode may start before the cut and end after it.
                // The v19 trigger removes its FTS entry in this transaction.
                let removed = sqlx::query(
                    "DELETE FROM personal_episodes WHERE chat_id=?1 AND seq_end>?2
                     AND (json_array_length(source_seqs)=0 OR EXISTS(
                        SELECT 1 FROM json_each(source_seqs) WHERE value>?2))",
                )
                .bind(chat_id)
                .bind(req.target_message_seq)
                .execute(&mut *tx)
                .await?
                .rows_affected();
                // A prior range edit can have saved a cross-cut episode while
                // deleting only pre-cut messages. Keep that undo available,
                // but never restore the episode's now-invalid suffix.
                sqlx::query(
                    "DELETE FROM deleted_history_links WHERE kind='episode'
                       AND batch IN (SELECT id FROM chat_deletions WHERE chat_id=?)
                       AND json_extract(data,'$.seq_end')>?",
                )
                .bind(chat_id)
                .bind(req.target_message_seq)
                .execute(&mut *tx)
                .await?;
                if removed > 0 {
                    super::emit(
                        &mut tx,
                        "work.memory_changed",
                        json!({"episodes_removed": removed}),
                    )
                    .await?;
                }
            }
            // A conversation rewind is a separate destructive operation. Don't
            // let undo reintroduce messages or closed receipts beyond its cut.
            sqlx::query(
                "DELETE FROM chat_deletions WHERE chat_id=?1 AND (
                    EXISTS (SELECT 1 FROM deleted_messages
                            WHERE batch=chat_deletions.id AND seq>?2)
                    OR EXISTS (SELECT 1 FROM deleted_inputs d JOIN inputs i ON i.seq=d.seq
                               WHERE d.batch=chat_deletions.id AND d.message_seq IS NULL
                                 AND i.accepted_after>=?2))",
            )
            .bind(chat_id)
            .bind(req.target_message_seq)
            .execute(&mut *tx)
            .await?;
            super::history::reset_cli_history(&mut tx, chat_id).await?;
            sqlx::query("UPDATE chats SET read_seq=MIN(read_seq, ?), history_revision=history_revision+1, updated_at=? WHERE id=?")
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
        self.fork_with_settings(source_chat_id, req, None, true)
            .await
    }

    pub(crate) async fn fork_with_settings(
        &self,
        source_chat_id: &str,
        req: ForkRequest,
        worker: Option<(crate::types::ChatSettings, super::Submission)>,
        copy_history: bool,
    ) -> Result<Chat> {
        let mut tx = self.write().await?;
        let (forked, files) = self
            .stage_fork(&mut tx, source_chat_id, req, worker, copy_history)
            .await?;
        self.commit(tx).await?;
        files.commit();
        if copy_history {
            self.chat(&forked.id).await
        } else {
            Ok(forked)
        }
    }

    /// The internal call row is the unique dispatch key. Store its receipt in
    /// the same transaction as the child, before the normal post-tool hook.
    pub(crate) async fn spawn_codex_agent(
        &self,
        parent: &Run,
        call_id: &str,
        title: String,
        worker: (crate::types::ChatSettings, super::Submission),
        copy_history: bool,
        mut response: Value,
    ) -> Result<String> {
        let mut tx = self.write().await?;
        let prior: Option<String> = sqlx::query_scalar(
            "SELECT json_extract(c.output,'$.output') FROM calls c JOIN runs r ON r.id=c.run_id
             WHERE c.id=? AND c.run_id=? AND r.chat_id=? AND r.state='running'
               AND r.cancel_requested=0 AND c.state='running' AND json_extract(c.call,'$.name')='spawn_agent'",
        )
        .bind(call_id)
        .bind(&parent.id)
        .bind(&parent.chat_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Fault::conflict("spawn_agent call is no longer running"))?;
        if let Some(text) = prior {
            return Ok(text);
        }
        let req = ForkRequest { title: Some(title), ..Default::default() };
        let (forked, files) = self
            .stage_fork(&mut tx, &parent.chat_id, req, Some(worker), copy_history)
            .await?;
        response["agent_id"] = json!(forked.id);
        super::secret_history::redact_output("spawn_agent", &mut response);
        let text = response.to_string();
        let receipt = json!({"ok":true, "output":text, "__codex_wire_type":"function_call_output"});
        let updated = sqlx::query("UPDATE calls SET output=? WHERE id=? AND output IS NULL")
            .bind(receipt.to_string())
            .bind(call_id)
            .execute(&mut *tx)
            .await?;
        if updated.rows_affected() != 1 {
            return Err(Fault::conflict("spawn_agent receipt changed"));
        }
        self.commit(tx).await?;
        files.commit();
        Ok(text)
    }

    async fn stage_fork(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        source_chat_id: &str,
        req: ForkRequest,
        worker: Option<(crate::types::ChatSettings, super::Submission)>,
        copy_history: bool,
    ) -> Result<(Chat, fork_files::ForkFiles)> {
        let source = require_chat(tx, source_chat_id).await?;
        if req
            .expected_history_revision
            .is_some_and(|revision| revision != source.history_revision)
        {
            return Err(Fault::conflict("branch source history changed"));
        }
        if req.as_quick {
            if source.kind == "agent"
                || source.is_responsibility
                || source.settings.acp_worker_id.is_some()
            {
                return Err(Fault::invalid(
                    "cannot branch an externally managed conversation",
                ));
            }
            if req.at_message_seq.is_none() || req.expected_history_revision.is_none() {
                return Err(Fault::invalid(
                    "branch requires a message and history revision",
                ));
            }
        }
        let cutoff = req.at_message_seq.unwrap_or(i64::MAX);
        let title = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{} (Fork)", source.title));
        let (worker_settings, submission) = worker.unzip();
        let new_mode = if req.as_quick || worker_settings.is_some() || source.mode == "quick" {
            super::ChatMode::Quick
        } else {
            super::ChatMode::Workspace
        };
        if let Some(settings) = &worker_settings {
            super::requests::validate_chat_settings(tx, settings).await?;
        }
        let parent = worker_settings
            .as_ref()
            .map(|_| (&source, crate::agents::DelegationTarget::Worker));
        let forked = insert_chat(
            tx,
            super::NewChat {
                title: Some(title),
                project_id: source.project_id.clone(),
                settings: worker_settings.unwrap_or_else(|| source.settings.clone()),
                mode: new_mode,
            },
            parent,
        )
        .await?;

        let mut files = fork_files::ForkFiles::default();
        if !copy_history {
            if let Some(request) = submission {
                let child = super::requests::insert_submission(tx, &forked, None, false, request).await?;
                super::usage_budget::link_fork(tx, &child, source_chat_id).await?;
            }
            return Ok((forked, files));
        }

        // Bound the in-memory copy even for a long transcript. The source remains
        // in one write transaction so a concurrent range edit cannot mix versions.
        let mut cursor = 0;
        let mut pending = HashSet::new();
        loop {
            let messages: Vec<Message> = sqlx::query_as(
                "SELECT m.* FROM messages m LEFT JOIN runs r ON r.id=m.run_id
                 WHERE m.chat_id=? AND m.seq>? AND m.seq<=? AND COALESCE(r.silent,0)=0
                 ORDER BY m.seq LIMIT 64",
            )
            .bind(source_chat_id)
            .bind(cursor)
            .bind(cutoff)
            .fetch_all(&mut **tx)
            .await?;
            let last_page = messages.len() < 64;
            for mut msg in messages {
                cursor = msg.seq;
                if req.as_quick {
                    match &msg.item {
                        Item::Assistant { calls, .. } => {
                            pending.extend(
                                calls
                                    .iter()
                                    .map(|call| (msg.run_id.clone(), call.id.clone())),
                            );
                        }
                        Item::Tool { call_id, .. } => {
                            pending.remove(&(msg.run_id.clone(), call_id.clone()));
                        }
                        _ => {}
                    }
                    if cursor == cutoff
                        && (!pending.is_empty()
                            || !matches!(msg.item, Item::User { .. } | Item::Assistant { .. }))
                    {
                        return Err(Fault::conflict("branch would split a tool exchange"));
                    }
                }
                files
                    .copy_for_message(self, tx, source_chat_id, &forked.id, &mut msg.item)
                    .await?;
                super::events::insert_message(tx, &forked.id, None, &msg.item, msg.created_at)
                    .await?;
            }
            if last_page || cursor == cutoff {
                break;
            }
        }
        if req.as_quick && (cursor != cutoff || cursor <= 0) {
            return Err(Fault::conflict("branch source history changed"));
        }
        event(
            tx,
            "chat.forked",
            Some(&forked.id),
            None,
            None,
            json!({"source_chat_id": source_chat_id, "at_message_seq": req.at_message_seq, "attachments_version":2}),
        )
        .await?;
        if let Some(request) = submission {
            let child = super::requests::insert_submission(tx, &forked, None, false, request).await?;
            super::usage_budget::link_fork(tx, &child, source_chat_id).await?;
        }
        Ok((forked, files))
    }
}
