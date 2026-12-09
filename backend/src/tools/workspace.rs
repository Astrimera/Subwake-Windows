use super::{Tools, required};
use crate::error::{Fault, Result};
use crate::files::workspace;
use crate::store::Store;
use crate::types::{Chat, Run, nonempty};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use tokio::sync::Mutex;

impl Tools {
    pub(crate) async fn workspace_root_for_service(
        &self,
        store: &Store,
        chat: &Chat,
        args: &Value,
    ) -> Result<std::path::PathBuf> {
        self.workspace_root(store, chat, args).await
    }

    pub(super) async fn workspace_root(
        &self,
        store: &Store,
        chat: &Chat,
        args: &Value,
    ) -> Result<std::path::PathBuf> {
        if let Some(dir) = args.get("workdir") {
            if !self.full_access || !store.global_permissions().await?.full_access {
                return Err(Fault::invalid(
                    "selecting a working directory requires full access",
                ));
            }
            let root = crate::files::paths::absolute_directory(
                dir.as_str()
                    .ok_or_else(|| Fault::invalid("workdir must be an absolute directory"))?,
            )?;
            let live = store.chat(&chat.id).await?;
            use crate::codex_mode::config::CodexSandboxMode;
            if live.settings.sandbox_mode.as_deref().and_then(CodexSandboxMode::parse)
                .is_some_and(|mode| mode != CodexSandboxMode::DangerFullAccess)
            {
                let registered = store.workspace(&live).await?;
                if self.root.as_deref() != Some(&registered) || !root.starts_with(&registered) {
                    return Err(Fault::invalid("working directory leaves the registered workspace"));
                }
            }
            return Ok(root);
        }
        let selected = self.root.as_deref().ok_or_else(|| {
            Fault::invalid("choose a project or supply an absolute workdir in full access mode")
        })?;
        let root = store.workspace(chat).await?;
        if root != selected {
            return Err(Fault::conflict("project root changed during the run"));
        }
        Ok(root)
    }

    pub(crate) async fn run_command(
        &self,
        store: &Store,
        chat: &Chat,
        run: &Run,
        call: &crate::store::PendingCall,
        args: &Value,
        grant: Arc<tokio_util::sync::CancellationToken>,
    ) -> Result<Value> {
        let root = self.workspace_root(store, chat, args).await?;
        let command = required(args, "command")?;
        nonempty(command, 16384, "shell command")?;
        let check_id = args["check_id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if let Some(ref cid) = check_id {
            if self.root.as_deref() != Some(root.as_path()) {
                return Err(Fault::invalid(
                    "a registered check must run in its assigned project",
                ));
            }
            crate::store::validate_check_id(cid)?;
            let task_id = run.task_id.as_deref().ok_or_else(|| {
                Fault::invalid("check_id requires a task with a registered check")
            })?;
            let task = store.task(task_id).await?;
            let check = task.spec.checks.iter().find(|check| check.id == *cid)
                .ok_or_else(|| Fault::invalid(format!("unknown check_id '{cid}' for task {task_id}")))?;
            if command != check.command {
                return Err(Fault::invalid(format!(
                    "command must match the registered command for check '{cid}' verbatim"
                )));
            }
        }
        let timeout = args["timeout_seconds"].as_u64().unwrap_or(120);
        let require_escalated = args["require_escalated"].as_bool().unwrap_or(false);
        let mode = crate::review_sandbox::tool_mode(store, run, "run_command", Some(command), call.approved, require_escalated).await?;
        let command = crate::store::execpolicy::prepare_shell(command, &mode, call.approved)?;
        let mut result = crate::review_sandbox::command(&mode, &root, &command, timeout, grant.as_ref().clone()).await?;
        crate::process::spill_oversized_output(
            &store.root,
            &run.id,
            &call.id,
            &mut result,
        );
        if let (Some(cid), Some(obj)) = (check_id, result.as_object_mut()) {
            obj.insert("check_id".into(), json!(cid));
        }
        Ok(result)
    }

    pub(super) async fn workspace_tool(
        &self,
        store: &Store,
        chat: &Chat,
        run: &Run,
        name: &str,
        args: Value,
        writes: Arc<Mutex<()>>,
    ) -> Result<Value> {
        let root = self.workspace_root(store, chat, &args).await?;
        if matches!(name, "write_file" | "apply_patch") {
            use crate::codex_mode::config::CodexSandboxMode;
            let live = store.chat(&chat.id).await?;
            let (_, scope) = store.execution_policy(run).await?;
            if scope.read_only || live.settings.sandbox_mode.as_deref().and_then(CodexSandboxMode::parse) == Some(CodexSandboxMode::ReadOnly) {
                return Err(Fault::invalid("workspace is read-only"));
            }
        }
        match name {
            "view_image" => {
                let rel_path = required(&args, "path")?;
                let root_clone = root.clone();
                let rel_owned = rel_path.to_owned();
                let (filename, bytes, media_type) = tokio::task::spawn_blocking(move || {
                    let clean_rel = crate::files::paths::relative(&rel_owned)?;
                    let full = crate::files::paths::existing(&root_clone, &clean_rel)?;
                    let data = crate::files::workspace::read_scoped(&root_clone, &full, 8 * 1024 * 1024)?;
                    let mime = crate::files::raster_media(&data).ok_or_else(|| Fault::invalid("view_image requires PNG, JPEG, GIF, or WEBP content"))?;
                    let fname = full
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("image.png")
                        .to_owned();
                    Ok::<_, Fault>((fname, data, mime))
                })
                .await
                .map_err(Fault::internal)??;
                let file = store
                    .store_file(&run.chat_id, Some(&run.id), filename, Some(rel_path.to_owned()), bytes)
                    .await?;
                Ok(json!({
                    "ok": true,
                    "path": rel_path,
                    "file_id": file.id,
                    "media_type": media_type,
                    "bytes": file.bytes,
                    "artifact_files": [file.id],
                }))
            }
            "publish_artifact" => {
                let file = store
                    .publish_from(
                        chat,
                        Some(run),
                        required(&args, "path")?,
                        &root,
                        self.root.as_deref() == Some(&root),
                    )
                    .await?;
                Ok(json!({"ok":true,"artifact":file}))
            }
            "apply_patch" => {
                let guard = writes.lock_owned().await;
                let root_clone = root.clone();
                let (mut output, records, _guard) = tokio::task::spawn_blocking(move || {
                    crate::files::patch::apply_with_records(
                        &root_clone,
                        required(&args, "patch")?,
                        args.get("expected_sha256"),
                    ).map(|(output, records)| (output, records, guard))
                })
                .await
                .map_err(Fault::internal)??;
                if let Err(err) = store
                    .record_file_edits(run, &format!("patch-{}", crate::types::now()), &root, &records)
                    .await
                {
                    tracing::warn!(%err, "failed to persist apply_patch snapshot");
                    output["checkpoint"] = json!({"available": false, "error": format!("Edit applied. Rewind checkpoint unavailable: {err}")});
                }
                Ok(output)
            }
            "write_file" => {
                let guard = writes.lock_owned().await;
                let root_clone = root.clone();
                let (mut output, record, _guard) = tokio::task::spawn_blocking(move || {
                    workspace::write_with_record(
                        &root_clone,
                        required(&args, "path")?,
                        required(&args, "text")?,
                        args["expected_sha256"].as_str(),
                    ).map(|(output, records)| (output, records, guard))
                })
                .await
                .map_err(Fault::internal)??;
                if let Err(err) = store
                    .record_file_edits(run, &format!("write-{}", crate::types::now()), &root, &[record])
                    .await
                {
                    tracing::warn!(%err, "failed to persist write_file snapshot");
                    output["checkpoint"] = json!({"available": false, "error": format!("Edit applied. Rewind checkpoint unavailable: {err}")});
                }
                Ok(output)
            }
            "list_files" | "read_file" | "grep_files" | "find_files" => {
                let action = name.to_owned();
                tokio::task::spawn_blocking(move || workspace_read(&root, &action, &args))
                    .await
                    .map_err(Fault::internal)?
            }
            _ => Err(Fault::missing("tool")),
        }
    }
}

pub(super) fn run_readonly(root: &Path, name: &str, args: &Value) -> Result<Value> {
    workspace_read(root, name, args)
}

fn workspace_read(root: &Path, name: &str, args: &Value) -> Result<Value> {
    match name {
        "list_files" => workspace::list(root, args["path"].as_str()),
        "grep_files" => crate::files::search::grep(
            root,
            required(args, "pattern")?,
            args["path"].as_str(),
            args["glob"].as_str(),
            args["case_sensitive"].as_bool().unwrap_or(true),
            args["max_results"].as_u64().unwrap_or(50) as usize,
        ),
        "find_files" => crate::files::search::find(
            root,
            args["pattern"].as_str(),
            args["path"].as_str(),
            args["max_results"].as_u64().unwrap_or(200) as usize,
        ),
        _ => workspace::read_text(
            root,
            required(args, "path")?,
            args["start_line"].as_u64().unwrap_or(1) as usize,
            args["line_count"].as_u64().unwrap_or(180) as usize,
        ),
    }
}
