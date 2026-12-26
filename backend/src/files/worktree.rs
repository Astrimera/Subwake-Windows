//! Git worktree isolation for parallel execution workers.
//!
//! When a supervisor delegates a task with `isolation: "worktree"`, Subwake
//! provisions an isolated git worktree under `<data_dir>/worktrees/task-<task_id>`
//! on branch `subwake/task-<task_id>`. All file and shell tools for that
//! worker chat automatically resolve `Store::workspace` to its dedicated
//! worktree so parallel workers never race on files, builds, or `.git/index`.

use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::now;
use serde::Serialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Stdio;

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct TaskWorktree {
    pub task_id: String,
    pub project_root: String,
    pub worktree_path: String,
    pub branch_name: String,
    pub base_commit: String,
    pub state: String,
    pub created_at: i64,
    pub updated_at: i64,
}

fn find_git_binary() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(path_var) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let candidate = dir.join("git.exe");
                if candidate.is_file() {
                    return candidate;
                }
            }
        }
        let mut fallbacks = Vec::new();
        for drive in ['C', 'D', 'E', 'F', 'G', 'H'] {
            fallbacks.push(PathBuf::from(format!(
                r"{drive}:\Program Files\Git\cmd\git.exe"
            )));
            fallbacks.push(PathBuf::from(format!(
                r"{drive}:\Program Files\Git\bin\git.exe"
            )));
            fallbacks.push(PathBuf::from(format!(
                r"{drive}:\Program Files (x86)\Git\cmd\git.exe"
            )));
            fallbacks.push(PathBuf::from(format!(r"{drive}:\Git\cmd\git.exe")));
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            fallbacks.push(PathBuf::from(local).join(r"Programs\Git\cmd\git.exe"));
        }
        for candidate in fallbacks {
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    PathBuf::from("git")
}

async fn run_git(cwd: &Path, args: &[&str]) -> Result<String> {
    // Checkout/status can invoke user-defined clean, smudge or long-running filters.
    // Read names only; never run filters or materialize external LFS content for an internal Git job.
    let mut overrides = Vec::new();
    if matches!(args.first(), Some(&"worktree" | &"status" | &"diff")) {
        let keys = git_output(
            cwd,
            &[],
            &["config", "--includes", "--null", "--name-only", "--list"],
        )
        .await?;
        for key in keys.split('\0').filter(|key| key.starts_with("filter.")) {
            if let Some((_, setting)) = key.rsplit_once('.') {
                match setting {
                    "smudge" | "clean" | "process" => overrides.push(format!("{key}=")),
                    "required" => overrides.push(format!("{key}=false")),
                    _ => {}
                }
            }
        }
        overrides.sort();
        overrides.dedup();
    }
    git_output(cwd, &overrides, args).await
}

async fn git_output(cwd: &Path, overrides: &[String], args: &[&str]) -> Result<String> {
    let mut cmd = crate::process::command(find_git_binary());
    cmd.args([
        "--no-pager",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotePath=false",
        "-c",
        "submodule.recurse=false",
        "-c",
        "diff.ignoreSubmodules=all",
        "-c",
        "gc.auto=0",
        "-c",
        "maintenance.auto=false",
        "-c",
        "core.useReplaceRefs=false",
    ])
    .env("GIT_ALLOW_PROTOCOL", "")
    .env("GIT_NO_LAZY_FETCH", "1")
    .env_remove("GIT_EXTERNAL_DIFF");
    for item in overrides {
        cmd.arg("-c").arg(item);
    }
    cmd.args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = crate::process::spawn(&mut cmd)?;
    let output =
        crate::process::collect_output(child, std::time::Duration::from_secs(90), 256 * 1024)
            .await
            .map_err(|e| Fault::conflict(format!("git worktree operation failed: {e}")))?;
    if output.truncated {
        return Err(Fault::conflict("internal Git output exceeded the limit"));
    }
    if !output.status.success() {
        return Err(Fault::conflict(format!(
            "git worktree operation failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    // The leading space in a porcelain status record is the index column.
    Ok(String::from_utf8_lossy(&output.stdout).trim_end_matches(['\r', '\n']).to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    #[tokio::test]
    async fn directory_probe_respects_an_open_checkout_without_removing_files() -> anyhow::Result<()> {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };
        let temp = tempfile::tempdir()?;
        let path = temp.path();
        let pin = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)?;
        std::fs::write(path.join("note.txt"), b"keep")?;
        assert!(wait_for_directory_release(path).await.is_err());
        drop(pin);
        wait_for_directory_release(path).await?;
        assert_eq!(std::fs::read(path.join("note.txt"))?, b"keep");
        Ok(())
    }

    #[tokio::test]
    async fn interrupted_removal_only_retries_empty_detached_checkouts() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let data = dunce::canonicalize(temp.path())?;
        let root = data.join("repo");
        std::fs::create_dir(&root)?;
        run_git(&root, &["init"]).await?;
        let (path, branch_name) = layout(&data, "fixture");
        std::fs::create_dir_all(&path)?;
        let mut row = TaskWorktree {
            task_id: "fixture".into(),
            project_root: root.to_string_lossy().into_owned(),
            worktree_path: path.to_string_lossy().into_owned(),
            branch_name,
            base_commit: String::new(),
            state: "active".into(),
            created_at: 0,
            updated_at: 0,
        };
        assert!(registered_checkout(&root, &root).await?);
        assert!(cleanup_pending(&root, &path, &row).await?);
        let note = path.join("keep.txt");
        std::fs::write(&note, "unsaved")?;
        assert!(!cleanup_pending(&root, &path, &row).await?);
        assert!(finish_empty_checkout(&data, &root, &row).await.is_err());
        assert_eq!(std::fs::read_to_string(&note)?, "unsaved");
        std::fs::remove_file(&note)?;
        finish_empty_checkout(&data, &root, &row).await?;
        assert!(!path.exists());
        assert!(!cleanup_pending(&root, &path, &row).await?);
        row.state = "cleaning".into();
        assert!(cleanup_pending(&root, &path, &row).await?);
        row.state = "cleaned".into();
        assert!(!cleanup_pending(&root, &path, &row).await?);
        Ok(())
    }

    #[tokio::test]
    async fn internal_worktrees_skip_checkout_hooks_and_external_filters() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("repo");
        let checkout = temp.path().join("work");
        std::fs::create_dir(&root)?;
        std::fs::write(root.join("note.txt"), "fixture")?;
        for args in [
            vec!["init"],
            vec!["add", "note.txt"],
            vec![
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "-m",
                "fixture",
            ],
        ] {
            run_git(&root, &args).await?;
        }
        let hook = root.join(".git/hooks/post-checkout");
        // Both fixture helpers only return failure. Successful checkout proves neither is required or invoked.
        std::fs::write(&hook, "#!/bin/sh\nexit 1\n")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o700))?;
        }
        std::fs::write(
            root.join(".git/info/attributes"),
            "note.txt filter=fixture\n",
        )?;
        run_git(&root, &["config", "filter.fixture.smudge", "false"]).await?;
        run_git(&root, &["config", "filter.fixture.required", "true"]).await?;
        run_git(
            &root,
            &[
                "worktree",
                "add",
                "--detach",
                checkout.to_str().unwrap(),
                "HEAD",
            ],
        )
        .await?;
        assert_eq!(std::fs::read(checkout.join("note.txt"))?, b"fixture");
        assert!(
            run_git(&checkout, &["status", "--porcelain"])
                .await?
                .is_empty()
        );
        Ok(())
    }
}

pub(crate) fn layout(data: &Path, task: &str) -> (PathBuf, String) {
    (
        data.join("worktrees").join(format!("task-{task}")),
        format!("subwake/task-{task}"),
    )
}

fn validate_path(data: &Path, row: &TaskWorktree) -> Result<PathBuf> {
    let path = PathBuf::from(&row.worktree_path);
    let parent = data.join("worktrees");
    let legacy: String = row
        .task_id
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(12)
        .collect();
    if ![layout(data, &row.task_id), layout(data, &legacy)]
        .contains(&(path.clone(), row.branch_name.clone()))
    {
        return Err(Fault::conflict(
            "isolated worktree does not match this task",
        ));
    }
    if path.parent() != Some(parent.as_path())
        || dunce::canonicalize(&parent).ok().as_ref() != Some(&parent)
        || (path.try_exists().map_err(Fault::internal)?
            && dunce::canonicalize(&path).ok().as_ref() != Some(&path))
    {
        return Err(Fault::conflict("isolated worktree directory changed"));
    }
    Ok(path)
}

async fn registered_checkout(root: &Path, path: &Path) -> Result<bool> {
    let listing = run_git(root, &["worktree", "list", "--porcelain", "-z"]).await?;
    Ok(listing
        .split('\0')
        .filter_map(|line| line.strip_prefix("worktree "))
        .any(|s| Path::new(s) == path))
}

// Git for Windows can unregister a worktree yet fail to remove its final
// directory when another process briefly holds a handle. Only retry that last
// non-recursive step. A registered, reused or non-empty path is never eligible.
async fn cleanup_pending(root: &Path, path: &Path, row: &TaskWorktree) -> Result<bool> {
    if !matches!(row.state.as_str(), "active" | "cleaning") {
        return Ok(false);
    }
    match std::fs::symlink_metadata(path) {
        Ok(metadata) => {
            if !metadata.is_dir() || metadata.is_symlink()
                || std::fs::read_dir(path).map_err(Fault::internal)?.next().is_some()
            {
                return Ok(false);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && row.state == "cleaning" => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(Fault::internal(e)),
    }
    Ok(!registered_checkout(root, path).await?)
}

#[cfg(windows)]
async fn wait_for_directory_release(path: &Path) -> Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    // Request delete access without marking anything for deletion. Do this
    // before Git can unregister a checkout whose directory is locked.
    for ms in [0, 50, 150, 350, 750] {
        if ms != 0 {
            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
        }
        match std::fs::OpenOptions::new()
            .access_mode(DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
        {
            Ok(_) => return Ok(()),
            Err(e) if directory_busy(&e) => continue,
            Err(e) => return Err(Fault::conflict(format!("cannot remove worktree directory: {e}"))),
        }
    }
    Err(Fault::conflict("worktree directory is busy; close programs using it and retry cleanup"))
}

fn directory_busy(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::PermissionDenied
        || (cfg!(windows) && error.raw_os_error() == Some(32)) // ERROR_SHARING_VIOLATION
}

async fn finish_empty_checkout(data: &Path, root: &Path, row: &TaskWorktree) -> Result<()> {
    for ms in [0, 50, 150, 350, 750] {
        if ms != 0 {
            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
        }
        let path = validate_path(data, row)?;
        if !cleanup_pending(root, &path, row).await? {
            return Err(Fault::conflict("worktree directory changed during cleanup"));
        }
        match std::fs::remove_dir(&path) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) if directory_busy(&e) => continue,
            Err(_) => return Err(Fault::conflict("worktree directory is no longer empty or accessible")),
        }
    }
    Err(Fault::conflict("worktree directory is busy; close programs using it and retry cleanup"))
}

async fn validate_checkout(root: &Path, path: &Path) -> Result<()> {
    if !path.join(".git").is_file() {
        return Err(Fault::conflict("isolated worktree is missing"));
    }
    // Git must recognize the checkout at this exact path in the registered repository.
    if !registered_checkout(root, path).await? {
        return Err(Fault::conflict(
            "isolated worktree no longer belongs to this project",
        ));
    }
    let common = run_git(
        root,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .await?;
    let admin = run_git(path, &["rev-parse", "--absolute-git-dir"]).await?;
    let admin = dunce::canonicalize(admin).map_err(Fault::internal)?;
    let expected_admin = dunce::canonicalize(common)
        .map_err(Fault::internal)?
        .join("worktrees");
    let backlink = std::fs::read_to_string(admin.join("gitdir"))
        .map_err(|_| Fault::conflict("worktree identity is missing"))?;
    if admin.parent() != Some(expected_admin.as_path())
        || Path::new(backlink.trim_end()) != path.join(".git")
    {
        return Err(Fault::conflict("isolated worktree identity changed"));
    }
    Ok(())
}

impl Store {
    // Resolve the current checkout without provisioning anything from a read.
    // Only a chat with no worktree record may fall back to the shared project.
    pub(crate) async fn agent_workspace(&self, chat_id: &str) -> Result<Value> {
        let row: Option<TaskWorktree> = sqlx::query_as(
            "SELECT w.* FROM task_worktrees w JOIN tasks t ON t.id=w.task_id
             WHERE t.target_chat_id=? ORDER BY w.created_at DESC,w.task_id DESC LIMIT 1",
        )
        .bind(chat_id)
        .fetch_optional(&self.pool)
        .await?;
        let Some(row) = row else { return Ok(json!({"kind":"shared"})) };
        let _lock = self
            .operation_lock(&format!("worktree:{}", row.task_id))
            .await
            .lock_owned()
            .await;
        let row = self.worktree_record(&row.task_id).await?;
        let mut result = json!({
            "kind":"worktree", "task_id":row.task_id, "state":row.state,
            "branch_name":row.branch_name,
        });
        if row.state == "active" {
            let root = self.worktree_project(&row).await?;
            let path = validate_path(&self.root, &row)?;
            validate_checkout(&root, &path).await?;
            result["path"] = json!(path);
        }
        Ok(result)
    }

    pub(crate) async fn locked_chat_worktree(
        &self,
        chat_id: &str,
        root: &Path,
    ) -> Result<Option<(PathBuf, tokio::sync::OwnedMutexGuard<()>)>> {
        let row: Option<TaskWorktree> = sqlx::query_as(
            "SELECT w.* FROM task_worktrees w JOIN tasks t ON t.id=w.task_id
             WHERE t.target_chat_id=? ORDER BY w.created_at DESC,w.task_id DESC LIMIT 1",
        )
        .bind(chat_id)
        .fetch_optional(&self.pool)
        .await?;
        let Some(row) = row else { return Ok(None) };
        let _lock = self
            .operation_lock(&format!("worktree:{}", row.task_id))
            .await
            .lock_owned()
            .await;
        let row = self.worktree_record(&row.task_id).await?;
        if Path::new(&row.project_root) != root {
            return Err(Fault::conflict("worktree project root changed"));
        }
        let container = self.root.join("worktrees");
        if row.state == "provisioning" {
            std::fs::create_dir_all(&container).map_err(Fault::internal)?;
        }
        let path = validate_path(&self.root, &row)?;
        match row.state.as_str() {
            "active" => validate_checkout(root, &path).await?,
            "provisioning" => {
                if !path.try_exists().map_err(Fault::internal)? {
                    let head = run_git(root, &["rev-parse", "--verify", "HEAD"]).await?;
                    let existing = run_git(root, &["branch", "--list", &row.branch_name]).await?;
                    if existing.is_empty() {
                        run_git(
                            root,
                            &[
                                "worktree",
                                "add",
                                "-b",
                                &row.branch_name,
                                &row.worktree_path,
                                &head,
                            ],
                        )
                        .await?;
                    } else {
                        // Recovery after Git created the task branch but never finished the checkout.
                        run_git(
                            root,
                            &["worktree", "add", &row.worktree_path, &row.branch_name],
                        )
                        .await?;
                    }
                }
                validate_checkout(root, &path).await?;
                if run_git(&path, &["symbolic-ref", "--short", "HEAD"]).await? != row.branch_name {
                    return Err(Fault::conflict(
                        "worktree branch does not match pending reservation",
                    ));
                }
                let base = run_git(&path, &["rev-parse", "--verify", "HEAD"]).await?;
                sqlx::query("UPDATE task_worktrees SET state='active',base_commit=?,updated_at=? WHERE task_id=? AND state='provisioning'")
                    .bind(base).bind(now()).bind(&row.task_id).execute(&self.pool).await?;
            }
            _ => {
                return Err(Fault::conflict(
                    "isolated worktree is closed or being cleaned",
                ));
            }
        }
        Ok(Some((path, _lock)))
    }

    async fn worktree_record(&self, task_id: &str) -> Result<TaskWorktree> {
        sqlx::query_as("SELECT * FROM task_worktrees WHERE task_id=?")
            .bind(task_id)
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(|| Fault::missing("task worktree"))
    }

    async fn worktree_project(&self, row: &TaskWorktree) -> Result<PathBuf> {
        let project_id: String = sqlx::query_scalar(
            "SELECT c.project_id FROM chats c JOIN tasks t ON c.id=t.target_chat_id WHERE t.id=?",
        )
        .bind(&row.task_id)
        .fetch_one(&self.pool)
        .await?;
        let root = self.project_root(&project_id).await?;
        if Path::new(&row.project_root) != root {
            return Err(Fault::conflict("worktree project root changed"));
        }
        Ok(root)
    }

    pub async fn task_worktree(&self, task_id: &str) -> Result<Option<Value>> {
        let row = match self.worktree_record(task_id).await {
            Err(e) if e.code == "not_found" => return Ok(None),
            r => r?,
        };
        let root = self.worktree_project(&row).await?;
        let path = validate_path(&self.root, &row)?;
        let git = if cleanup_pending(&root, &path, &row).await? {
            json!({"missing":true, "cleanup_pending":true})
        } else if path.is_dir() {
            validate_checkout(&root, &path).await?;
            let head = run_git(&path, &["rev-parse", "--verify", "HEAD"]).await?;
            let status = run_git(
                &path,
                &["status", "--porcelain", "--untracked-files=all", "--ignored=matching"],
            ).await?;
            let ignored = status.lines().filter(|line| line.starts_with("!! ")).count();
            let branch = run_git(&path, &["rev-parse", "--abbrev-ref", "HEAD"]).await?;
            let diff = run_git(
                &path,
                &[
                    "diff",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--ignore-submodules=all",
                    "--stat",
                    &row.base_commit,
                ],
            )
            .await?;
            json!({"head":head,"base_commit":row.base_commit,"branch":branch,
                "dirty_files":status.lines().count() - ignored,"ignored_files":ignored,
                "status":status,"diff_stat":diff})
        } else {
            json!({"missing":true})
        };
        Ok(Some(json!({"worktree":row, "git":git})))
    }

}

impl crate::engine::Service {
    pub async fn cleanup_task_worktree(&self, task_id: &str, delete_branch: bool) -> Result<Value> {
        let store = &self.store;
        let _lock = store
            .operation_lock(&format!("worktree:{task_id}"))
            .await
            .lock_owned()
            .await;
        let row = store.worktree_record(task_id).await?;
        let root = store.worktree_project(&row).await?;
        let path = validate_path(&store.root, &row)?;
        let target = store.task(task_id).await?.target_chat_id;
        let mut tx = store.write().await?;
        let active: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM runs WHERE chat_id=(SELECT target_chat_id FROM tasks WHERE id=?) AND state NOT IN ('succeeded','failed','cancelled'))")
            .bind(task_id).fetch_one(&mut *tx).await?;
        if active {
            return Err(Fault::conflict("finish active work before cleanup"));
        }
        if row.state == "active" && !path.try_exists().map_err(Fault::internal)? {
            return Err(Fault::conflict(
                "active worktree directory was removed externally",
            ));
        }
        if row.state != "cleaned" {
            sqlx::query("UPDATE task_worktrees SET state='cleaning',updated_at=? WHERE task_id=?")
                .bind(now())
                .bind(task_id)
                .execute(&mut *tx)
                .await?;
        }
        store.commit(tx).await?;
        let mut row = row;
        if row.state != "cleaned" {
            row.state = "cleaning".into();
        }
        if path.try_exists().map_err(Fault::internal)? {
            if row.state == "cleaned" {
                return Err(Fault::conflict("closed worktree path has been reused"));
            }
            let removal = async {
                if cleanup_pending(&root, &path, &row).await? {
                    self.release_checkout_tools(&target, &path).await;
                    return finish_empty_checkout(&store.root, &root, &row).await;
                }
                validate_checkout(&root, &path).await?;
                let checkout = run_git(&path, &["symbolic-ref", "--short", "HEAD"]).await?;
                if checkout != row.branch_name {
                    return Err(Fault::conflict(
                        "restore the task branch before cleaning its checkout",
                    ));
                }
                if delete_branch
                    && run_git(
                        &root,
                        &["branch", "--merged", "HEAD", "--list", &row.branch_name],
                    )
                    .await?
                    .is_empty()
                {
                    return Err(Fault::conflict(
                        "merge the task branch or retain it during cleanup",
                    ));
                }
                let changes = run_git(
                    &path,
                    &[
                        "status",
                        "--porcelain",
                        "--untracked-files=all",
                        "--ignored=matching",
                    ],
                )
                .await?;
                if !changes.is_empty() {
                    return Err(Fault::conflict(
                        "worktree contains local files or uncommitted changes",
                    ));
                }
                // A warm stdio peer may still be using this checkout as its cwd.
                self.release_checkout_tools(&target, &path).await;
                #[cfg(windows)]
                wait_for_directory_release(&path).await?;
                // Git independently rejects dirty, locked, and unsafe checkouts.
                match run_git(&root, &["worktree", "remove", &row.worktree_path]).await {
                    Ok(_) => Ok(()),
                    Err(_) if cleanup_pending(&root, &path, &row).await? => {
                        finish_empty_checkout(&store.root, &root, &row).await
                    }
                    Err(e) => Err(e),
                }
            }
            .await;
            if let Err(e) = removal {
                // Keep an interrupted removal retryable. Never label a detached
                // checkout active or allow its worker to use the shared root.
                if !path.join(".git").is_file() {
                    return Err(e);
                }
                sqlx::query("UPDATE task_worktrees SET state='active', updated_at=? WHERE task_id=? AND state='cleaning'")
                    .bind(now()).bind(task_id).execute(&store.pool).await?;
                return Err(e);
            }
        } else if row.state == "cleaning" && registered_checkout(&root, &path).await? {
            return Err(Fault::conflict("missing worktree is still registered with Git"));
        }
        if delete_branch {
            let existing = run_git(&root, &["branch", "--list", &row.branch_name]).await?;
            if !existing.is_empty() {
                // Recheck for retries where the checkout no longer exists.
                if run_git(&root, &["branch", "--merged", "HEAD", "--list", &row.branch_name])
                    .await?
                    .is_empty()
                {
                    return Err(Fault::conflict("merge the task branch or retain it during cleanup"));
                }
                run_git(&root, &["branch", "-d", &row.branch_name]).await?;
            }
        }
        sqlx::query("UPDATE task_worktrees SET state='cleaned', updated_at=? WHERE task_id=?")
            .bind(now())
            .bind(task_id)
            .execute(&store.pool)
            .await?;
        Ok(
            json!({"ok":true,"task_id":task_id,"branch_name":row.branch_name,"branch_deleted":delete_branch}),
        )
    }
}
