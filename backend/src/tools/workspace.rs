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
            return crate::files::paths::absolute_directory(
                dir.as_str()
                    .ok_or_else(|| Fault::invalid("workdir must be an absolute directory"))?,
            );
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
        match name {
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
            "run_command" => {
                let command = required(&args, "command")?;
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
                let (_, role) = store.execution_policy(run).await?;
                let mut result = if role.read_only {
                    if !role.review_shell { return Err(Fault::invalid("shell denied for read-only task")); }
                    crate::review_sandbox::check(&root, command, timeout).await?
                } else {
                    crate::process::shell(&root, command, timeout).await?
                };
                if let (Some(cid), Some(obj)) = (check_id, result.as_object_mut()) {
                    obj.insert("check_id".into(), json!(cid));
                }
                Ok(result)
            }
            "apply_patch" => {
                let guard = writes.lock_owned().await;
                tokio::task::spawn_blocking(move || {
                    let _guard = guard;
                    crate::files::patch::apply(
                        &root,
                        required(&args, "patch")?,
                        args.get("expected_sha256"),
                    )
                })
                .await
                .map_err(Fault::internal)?
            }
            "write_file" => {
                let guard = writes.lock_owned().await;
                tokio::task::spawn_blocking(move || {
                    let _guard = guard;
                    workspace::write(
                        &root,
                        required(&args, "path")?,
                        required(&args, "text")?,
                        args["expected_sha256"].as_str(),
                    )
                })
                .await
                .map_err(Fault::internal)?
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
