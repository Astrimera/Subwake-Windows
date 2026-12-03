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
    let mut cmd = crate::process::command(find_git_binary());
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
    if !output.status.success() {
        return Err(Fault::conflict(format!(
            "git worktree operation failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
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

async fn validate_checkout(root: &Path, path: &Path) -> Result<()> {
    if !path.join(".git").is_file() {
        return Err(Fault::conflict("isolated worktree is missing"));
    }
    // Git must recognize the checkout at this exact path in the registered repository.
    let listing = run_git(root, &["worktree", "list", "--porcelain", "-z"]).await?;
    if !listing
        .split('\0')
        .filter_map(|line| line.strip_prefix("worktree "))
        .any(|s| Path::new(s) == path)
    {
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
        let git = if path.is_dir() {
            validate_checkout(&root, &path).await?;
            let head = run_git(&path, &["rev-parse", "--verify", "HEAD"]).await?;
            let status = run_git(&path, &["status", "--porcelain"]).await?;
            let diff = run_git(&path, &["diff", "--stat", &row.base_commit]).await?;
            json!({"head":head,"base_commit":row.base_commit,"dirty_files":status.lines().count(),"status":status,"diff_stat":diff})
        } else {
            json!({"missing":true})
        };
        Ok(Some(json!({"worktree":row, "git":git})))
    }

    pub async fn cleanup_task_worktree(&self, task_id: &str, delete_branch: bool) -> Result<Value> {
        let _lock = self
            .operation_lock(&format!("worktree:{task_id}"))
            .await
            .lock_owned()
            .await;
        let row = self.worktree_record(task_id).await?;
        let root = self.worktree_project(&row).await?;
        let path = validate_path(&self.root, &row)?;
        let mut tx = self.write().await?;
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
        self.commit(tx).await?;
        if path.try_exists().map_err(Fault::internal)? {
            if row.state == "cleaned" {
                return Err(Fault::conflict("closed worktree path has been reused"));
            }
            let removal = async {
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
                // Git independently rejects dirty, locked, and unsafe checkouts.
                run_git(&root, &["worktree", "remove", &row.worktree_path]).await
            }
            .await;
            if let Err(e) = removal {
                sqlx::query("UPDATE task_worktrees SET state='active', updated_at=? WHERE task_id=? AND state='cleaning'")
                    .bind(now()).bind(task_id).execute(&self.pool).await?;
                return Err(e);
            }
        }
        if delete_branch {
            let existing = run_git(&root, &["branch", "--list", &row.branch_name]).await?;
            if !existing.is_empty() {
                run_git(&root, &["branch", "-d", &row.branch_name]).await?;
            }
        }
        sqlx::query("UPDATE task_worktrees SET state='cleaned', updated_at=? WHERE task_id=?")
            .bind(now())
            .bind(task_id)
            .execute(&self.pool)
            .await?;
        Ok(
            json!({"ok":true,"task_id":task_id,"branch_name":row.branch_name,"branch_deleted":delete_branch}),
        )
    }
}
