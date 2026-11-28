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
    pub(super) async fn workspace_tool(
        &self,
        store: &Store,
        chat: &Chat,
        run: &Run,
        name: &str,
        args: Value,
        writes: Arc<Mutex<()>>,
    ) -> Result<Value> {
        let selected = self
            .root
            .as_deref()
            .ok_or_else(|| Fault::invalid("this chat has no workspace"))?;
        let root = store.workspace(chat).await?;
        if root != selected {
            return Err(Fault::conflict("project root changed during the run"));
        }
        match name {
            "publish_artifact" => {
                let file = store
                    .publish(chat, Some(run), required(&args, "path")?)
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
                    crate::store::validate_check_id(cid)?;
                    if let Some(task_id) = &run.task_id {
                        let task = store.task(task_id).await?;
                        if !task.spec.checks.is_empty()
                            && !task.spec.checks.iter().any(|c| c.id == *cid)
                        {
                            let valid: Vec<_> =
                                task.spec.checks.iter().map(|c| c.id.as_str()).collect();
                            return Err(Fault::invalid(format!(
                                "unknown check_id '{cid}' for task {task_id}; valid check IDs: {}",
                                valid.join(", ")
                            )));
                        }
                    }
                }
                let mut result = crate::process::shell(
                    &root,
                    command,
                    args["timeout_seconds"].as_u64().unwrap_or(120),
                )
                .await?;
                if let (Some(cid), Some(obj)) = (check_id, result.as_object_mut()) {
                    obj.insert("check_id".into(), json!(cid));
                }
                Ok(result)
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
            "list_files" | "read_file" => {
                let action = name.to_owned();
                tokio::task::spawn_blocking(move || workspace_read(&root, &action, &args))
                    .await
                    .map_err(Fault::internal)?
            }
            _ => Err(Fault::missing("tool")),
        }
    }
}

fn workspace_read(root: &Path, name: &str, args: &Value) -> Result<Value> {
    if name == "list_files" {
        workspace::list(root, args["path"].as_str())
    } else {
        workspace::read_text(
            root,
            required(args, "path")?,
            args["start_line"].as_u64().unwrap_or(1) as usize,
            args["line_count"].as_u64().unwrap_or(180) as usize,
        )
    }
}
