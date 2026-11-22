//! Durable, tree-scoped work items with atomic claims and native execution receipts.

use serde::Deserialize;
use serde::Serialize;
use std::fs;
use std::fs::OpenOptions;
use std::path::Path;
use std::path::PathBuf;

use super::codey::runtime_directory;
use crate::config::Config;
use crate::turn_timing::now_unix_timestamp_ms;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct AgentTask {
    pub id: String,
    pub request_id: String,
    pub title: String,
    pub instructions: String,
    pub depends_on: Vec<String>,
    pub state: String,
    pub owner: Option<String>,
    pub lease: Option<String>,
    pub run_id: Option<String>,
    pub checks: Vec<String>,
    pub outputs: Vec<Artifact>,
    pub result: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub cwd: PathBuf,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Artifact {
    pub path: PathBuf,
    pub bytes: u64,
    pub sha1: String,
}

#[derive(Default, Serialize, Deserialize)]
pub(crate) struct TaskBoard {
    pub revision: u64,
    pub tasks: Vec<AgentTask>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TaskAction {
    pub action: String,
    pub task_id: Option<String>,
    pub title: Option<String>,
    pub instructions: Option<String>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    pub checks: Option<Vec<String>>,
    pub lease: Option<String>,
    pub result: Option<String>,
    #[serde(default)]
    pub outputs: Vec<PathBuf>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct ExecutionReceipt {
    pub call_id: String,
    pub turn_id: String,
    pub command_sha1: String,
    pub exit_code: i64,
    pub completed_at: i64,
}

pub(crate) fn digest(text: &[u8]) -> String {
    use sha1::Digest;
    format!("{:x}", sha1::Sha1::digest(text))
}

pub(crate) fn atomic_json(path: &Path, value: &impl Serialize) -> anyhow::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("missing parent directory"))?;
    fs::create_dir_all(parent)?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer_pretty(file.as_file_mut(), value)?;
    file.as_file().sync_all()?;
    let mut retries = 0;
    loop {
        match file.persist(path) {
            Ok(_) => return Ok(()),
            Err(failure) => {
                let transient = matches!(failure.error.raw_os_error(), Some(5 | 32 | 33));
                if !cfg!(windows) || !transient || retries >= 20 {
                    return Err(failure.error.into());
                }
                file = failure.file;
                retries += 1;
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
        }
    }
}

pub(crate) fn with_board<T>(
    directory: &Path,
    root: &str,
    operation: impl FnOnce(&mut TaskBoard) -> anyhow::Result<T>,
) -> anyhow::Result<T> {
    // The stable lock file is separate from the atomically replaced data file.
    uuid::Uuid::parse_str(root)?;
    let directory = directory.join("tasks");
    fs::create_dir_all(&directory)?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(directory.join(format!("{root}.lock")))?;
    lock.lock()?;
    let path = directory.join(format!("{root}.json"));
    let mut board: TaskBoard = match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => TaskBoard::default(),
        Err(error) => return Err(error.into()),
    };
    let result = operation(&mut board)?;
    board.revision += 1;
    atomic_json(&path, &board)?;
    Ok(result)
}

pub(crate) fn act(
    config: &Config,
    root: &str,
    actor: &str,
    request_id: &str,
    action: TaskAction,
) -> anyhow::Result<serde_json::Value> {
    let directory = runtime_directory(config);
    act_at(
        &directory,
        config.cwd.as_path(),
        root,
        actor,
        request_id,
        action,
    )
}

fn act_at(
    directory: &Path,
    cwd: &Path,
    root: &str,
    actor: &str,
    request_id: &str,
    action: TaskAction,
) -> anyhow::Result<serde_json::Value> {
    let request_id = format!("{actor}:{request_id}");
    with_board(directory, root, |board| {
        board.recover_known_runs();
        board.refresh_dependencies();
        if action.action == "list" {
            return Ok(serde_json::to_value(board)?);
        }
        if action.action == "create" {
            if let Some(existing) = board
                .tasks
                .iter()
                .find(|task| task.request_id == request_id)
            {
                return Ok(serde_json::to_value(existing)?);
            }
            let title = action
                .title
                .filter(|title| !title.trim().is_empty())
                .ok_or_else(|| anyhow::anyhow!("create requires a nonempty title"))?;
            for dependency in &action.depends_on {
                anyhow::ensure!(
                    board.tasks.iter().any(|task| &task.id == dependency),
                    "unknown dependency {dependency}"
                );
            }
            let task = AgentTask {
                id: uuid::Uuid::new_v4().to_string(),
                request_id: request_id.to_owned(),
                title,
                instructions: action.instructions.unwrap_or_default(),
                depends_on: action.depends_on,
                state: "pending".to_owned(),
                owner: None,
                lease: None,
                run_id: None,
                checks: action.checks.unwrap_or_default(),
                outputs: Vec::new(),
                result: None,
                created_at: now_unix_timestamp_ms(),
                updated_at: now_unix_timestamp_ms(),
                cwd: cwd.to_path_buf(),
            };
            board.tasks.push(task);
            board.refresh_dependencies();
            return Ok(serde_json::to_value(board.tasks.last())?);
        }
        let index = if action.action == "claim_next" {
            board
                .tasks
                .iter()
                .position(|task| task.state == "ready")
                .ok_or_else(|| anyhow::anyhow!("no ready task"))?
        } else {
            board
                .tasks
                .iter()
                .position(|task| Some(&task.id) == action.task_id.as_ref())
                .ok_or_else(|| anyhow::anyhow!("unknown task_id"))?
        };
        let task = &mut board.tasks[index];
        match action.action.as_str() {
            "claim" | "claim_next" => {
                if task.state == "running" && task.owner.as_deref() == Some(actor) {
                    return Ok(serde_json::to_value(task)?);
                }
                anyhow::ensure!(
                    task.state == "ready",
                    "task is {}; its dependencies must complete before claiming",
                    task.state
                );
                task.state = "running".into();
                task.owner = Some(actor.into());
                task.lease = Some(uuid::Uuid::new_v4().to_string());
                task.run_id = Some(current_run());
                task.cwd = cwd.to_path_buf();
            }
            "complete" | "fail" | "release" | "verify" => {
                anyhow::ensure!(task.state == "running", "task is not running");
                anyhow::ensure!(
                    task.owner.as_deref() == Some(actor),
                    "only the owner can update this task"
                );
                anyhow::ensure!(
                    task.lease == action.lease && task.lease.is_some(),
                    "stale or missing lease"
                );
                if matches!(action.action.as_str(), "complete" | "verify") {
                    verify_checks(directory, actor, &task.checks, task.created_at)?;
                    let mut artifacts = Vec::new();
                    let output_paths = if action.outputs.is_empty() {
                        task.outputs
                            .iter()
                            .map(|artifact| artifact.path.clone())
                            .collect::<Vec<_>>()
                    } else {
                        action.outputs.clone()
                    };
                    for path in &output_paths {
                        let path = if path.is_absolute() {
                            path.clone()
                        } else {
                            task.cwd.join(path)
                        };
                        artifacts.push(inspect_artifact(path)?);
                    }
                    task.outputs = artifacts;
                }
                if action.action != "verify" {
                    task.state = match action.action.as_str() {
                        "complete" => "completed",
                        "fail" => "failed",
                        _ => "pending",
                    }
                    .into();
                    task.result = action.result;
                    task.lease = None;
                    if action.action == "release" {
                        task.owner = None;
                    }
                }
            }
            "recover" => {
                anyhow::ensure!(
                    actor == root,
                    "only the root can recover an interrupted task"
                );
                anyhow::ensure!(
                    task.state != "completed",
                    "completed tasks cannot be recovered"
                );
                if let Some(checks) = action.checks {
                    task.checks = checks;
                }
                task.state = "pending".into();
                task.owner = None;
                task.lease = None;
                task.run_id = None;
                task.result = Some(
                    "Recovered. Reconcile previous tool effects before repeating work.".into(),
                );
            }
            "cancel" => {
                anyhow::ensure!(
                    task.state != "completed",
                    "completed tasks cannot be cancelled"
                );
                anyhow::ensure!(
                    actor == root || task.owner.as_deref() == Some(actor),
                    "only the root or owner can cancel"
                );
                task.state = "cancelled".into();
                task.lease = None;
            }
            _ => anyhow::bail!("unknown action"),
        }
        task.updated_at = now_unix_timestamp_ms();
        let cancelled_agents = if action.action == "cancel" {
            let mut cancelled = std::collections::HashSet::from([task.id.clone()]);
            loop {
                let previous = cancelled.len();
                for task in &mut board.tasks {
                    if task.state != "completed"
                        && (cancelled.contains(&task.id)
                            || task.depends_on.iter().any(|id| cancelled.contains(id)))
                    {
                        cancelled.insert(task.id.clone());
                        task.state = "cancelled".into();
                        task.lease = None;
                        task.updated_at = now_unix_timestamp_ms();
                    }
                }
                if cancelled.len() == previous {
                    break;
                }
            }
            board
                .tasks
                .iter()
                .filter(|task| cancelled.contains(&task.id))
                .filter_map(|task| task.owner.clone())
                .collect::<std::collections::BTreeSet<_>>()
        } else {
            std::collections::BTreeSet::new()
        };
        board.refresh_dependencies();
        let mut result = serde_json::to_value(&board.tasks[index])?;
        if action.action == "cancel" {
            result["cancelled_agents"] = serde_json::to_value(cancelled_agents)?;
        }
        Ok(result)
    })
}

fn inspect_artifact(path: PathBuf) -> anyhow::Result<Artifact> {
    use sha1::Digest;
    use std::io::Read;
    let mut file = fs::File::open(&path)?;
    let before = file.metadata()?;
    anyhow::ensure!(before.is_file(), "artifact must be a file");
    let mut hash = sha1::Sha1::new();
    let mut bytes = 0;
    let mut buffer = [0_u8; 65536];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
        bytes += count as u64;
    }
    let after = file.metadata()?;
    anyhow::ensure!(
        before.len() == after.len() && before.modified()? == after.modified()?,
        "artifact changed during verification; retry after its writer finishes"
    );
    Ok(Artifact {
        path,
        bytes,
        sha1: format!("{:x}", hash.finalize()),
    })
}

impl TaskBoard {
    fn refresh_dependencies(&mut self) {
        let complete: std::collections::HashSet<_> = self
            .tasks
            .iter()
            .filter(|task| task.state == "completed")
            .map(|task| task.id.clone())
            .collect();
        for task in &mut self.tasks {
            if matches!(task.state.as_str(), "pending" | "ready") {
                task.state = if task.depends_on.iter().all(|id| complete.contains(id)) {
                    "ready"
                } else {
                    "pending"
                }
                .into();
            }
        }
    }

    fn recover_known_runs(&mut self) {
        let runs = std::env::var("CODEY_RECOVERED_RUNS").unwrap_or_default();
        let interrupted: std::collections::HashSet<_> =
            runs.split(',').filter(|run| !run.is_empty()).collect();
        for task in &mut self.tasks {
            if task.state == "running"
                && task
                    .run_id
                    .as_deref()
                    .is_some_and(|id| interrupted.contains(id))
            {
                task.state = "pending".into();
                task.owner = None;
                task.lease = None;
                task.result = Some(
                    "Backend restarted. Reconcile previous tool effects before repeating work."
                        .into(),
                );
                task.updated_at = now_unix_timestamp_ms();
            }
        }
    }
}

pub(crate) fn current_run() -> String {
    std::env::var("CODEY_RUN_ID").unwrap_or_else(|_| format!("process-{}", std::process::id()))
}

pub(crate) fn verify_checks(
    directory: &Path,
    actor: &str,
    checks: &[String],
    since: i64,
) -> anyhow::Result<()> {
    let path = directory.join("receipts").join(format!("{actor}.json"));
    let receipts: Vec<ExecutionReceipt> = match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error.into()),
    };
    for check in checks {
        let hash = digest(check.as_bytes());
        anyhow::ensure!(
            receipts
                .iter()
                .rev()
                .find(|receipt| receipt.command_sha1 == hash && receipt.completed_at >= since)
                .is_some_and(|receipt| receipt.exit_code == 0),
            "Missing a successful exec_command receipt for this exact command: {check}\n\
             If the check is invalid, report it to the root. Once the worker has stopped, \
             the root can recover the same task with corrected checks, claim it, and verify \
             the existing deliverables. Do not cancel a task to repair its checks."
        );
    }
    Ok(())
}

pub(crate) fn verify_turn_checks(config: &Config, actor: &str, turn: &str) -> anyhow::Result<()> {
    if config.codey.completion_checks.is_empty() {
        return Ok(());
    }
    let path = runtime_directory(config)
        .join("receipts")
        .join(format!("{actor}.json"));
    let receipts: Vec<ExecutionReceipt> = match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error.into()),
    };
    for check in &config.codey.completion_checks {
        let hash = digest(check.as_bytes());
        anyhow::ensure!(
            receipts
                .iter()
                .rev()
                .find(|receipt| receipt.turn_id == turn && receipt.command_sha1 == hash)
                .is_some_and(|receipt| receipt.exit_code == 0),
            "Run the required check successfully with exec_command before completing: {check}"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dependencies_leases_and_artifacts_survive_reload() {
        let directory = tempfile::tempdir().unwrap();
        let root = uuid::Uuid::new_v4().to_string();
        let worker = uuid::Uuid::new_v4().to_string();
        let run = |actor: &str, request: &str, action: TaskAction| {
            act_at(
                directory.path(),
                directory.path(),
                &root,
                actor,
                request,
                action,
            )
        };
        let create = TaskAction {
            action: "create".into(),
            title: Some("build".into()),
            ..Default::default()
        };
        let first = run(&root, "first", create.clone()).unwrap();
        assert_eq!(first, run(&root, "first", create).unwrap());
        let first_id = first["id"].as_str().unwrap().to_owned();
        let second = run(
            &root,
            "second",
            TaskAction {
                action: "create".into(),
                title: Some("review".into()),
                depends_on: vec![first_id.clone()],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(second["state"], "pending");
        assert!(
            run(
                &worker,
                "early",
                TaskAction {
                    action: "claim".into(),
                    task_id: second["id"].as_str().map(str::to_owned),
                    ..Default::default()
                }
            )
            .is_err()
        );
        let claim = run(
            &worker,
            "claim",
            TaskAction {
                action: "claim_next".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(claim["id"], first["id"]);
        assert!(
            run(
                &root,
                "contend",
                TaskAction {
                    action: "claim".into(),
                    task_id: Some(first_id.clone()),
                    ..Default::default()
                }
            )
            .is_err()
        );
        let mut complete = TaskAction {
            action: "complete".into(),
            task_id: Some(first_id),
            lease: Some("stale".into()),
            ..Default::default()
        };
        assert!(run(&worker, "stale", complete.clone()).is_err());
        complete.lease = claim["lease"].as_str().map(str::to_owned);
        complete.outputs = vec![PathBuf::from("result.txt")];
        assert!(run(&worker, "missing", complete.clone()).is_err());
        fs::write(directory.path().join("result.txt"), "verified").unwrap();
        let mut verify = complete.clone();
        verify.action = "verify".into();
        run(&worker, "verify", verify).unwrap();
        complete.outputs.clear();
        let done = run(&worker, "done", complete).unwrap();
        assert_eq!(done["state"], "completed");
        assert_eq!(done["outputs"][0]["sha1"], digest(b"verified"));
        let next = run(
            &worker,
            "next",
            TaskAction {
                action: "claim_next".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(next["id"], second["id"]);
        assert!(
            run(
                &worker,
                "recover",
                TaskAction {
                    action: "recover".into(),
                    task_id: second["id"].as_str().map(str::to_owned),
                    ..Default::default()
                }
            )
            .is_err()
        );
        let recovered = run(
            &root,
            "recover",
            TaskAction {
                action: "recover".into(),
                task_id: second["id"].as_str().map(str::to_owned),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(recovered["state"], "ready");
        assert!(recovered["lease"].is_null());
        let third = run(
            &root,
            "third",
            TaskAction {
                action: "create".into(),
                title: Some("dependent".into()),
                depends_on: vec![second["id"].as_str().unwrap().to_owned()],
                ..Default::default()
            },
        )
        .unwrap();
        run(
            &root,
            "cancel",
            TaskAction {
                action: "cancel".into(),
                task_id: second["id"].as_str().map(str::to_owned),
                ..Default::default()
            },
        )
        .unwrap();
        let board = run(
            &root,
            "list",
            TaskAction {
                action: "list".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(
            board["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .any(|task| task["id"] == third["id"] && task["state"] == "cancelled")
        );
        assert_eq!(board["tasks"][0]["state"], "completed");
    }

    #[test]
    fn root_can_repair_checks_and_complete_the_original_task() {
        let directory = tempfile::tempdir().unwrap();
        let root = uuid::Uuid::new_v4().to_string();
        let worker = uuid::Uuid::new_v4().to_string();
        let run = |actor: &str, request: &str, args: serde_json::Value| {
            act_at(
                directory.path(),
                directory.path(),
                &root,
                actor,
                request,
                serde_json::from_value(args).unwrap(),
            )
        };
        use serde_json::json;
        let task = run(
            &root,
            "build",
            json!({
                "action": "create", "title": "build", "checks": ["Open the model in Blender"]
            }),
        )
        .unwrap();
        let id = &task["id"];
        let review = run(
            &root,
            "review",
            json!({
                "action": "create", "title": "review", "depends_on": [id]
            }),
        )
        .unwrap();
        let claim = json!({"action": "claim", "task_id": id});
        let worker_claim = run(&worker, "claim", claim.clone()).unwrap();
        fs::write(directory.path().join("model.blend"), "existing model").unwrap();
        let completion = |lease: &serde_json::Value| {
            json!({
                "action": "complete", "task_id": id, "lease": lease, "outputs": ["model.blend"]
            })
        };
        let worker_completion = completion(&worker_claim["lease"]);
        assert!(run(&worker, "complete", worker_completion.clone()).is_err());

        let check = "blender -b model.blend";
        let repair = json!({"action": "recover", "task_id": id, "checks": [check]});
        assert!(run(&worker, "recover", repair.clone()).is_err());
        let recovered = run(&root, "recover", repair).unwrap();
        assert_eq!(recovered["id"], *id);
        assert_eq!(recovered["state"], "ready");
        assert_eq!(recovered["checks"], json!([check]));
        let root_claim = run(&root, "claim", claim).unwrap();
        assert!(run(&worker, "stale", worker_completion).is_err());
        let root_completion = completion(&root_claim["lease"]);
        assert!(run(&root, "unchecked", root_completion.clone()).is_err());

        atomic_json(
            &directory
                .path()
                .join("receipts")
                .join(format!("{root}.json")),
            &vec![ExecutionReceipt {
                call_id: "call".into(),
                turn_id: "turn".into(),
                command_sha1: digest(check.as_bytes()),
                exit_code: 0,
                completed_at: now_unix_timestamp_ms(),
            }],
        )
        .unwrap();
        let done = run(&root, "complete", root_completion).unwrap();
        assert_eq!(done["state"], "completed");
        assert_eq!(done["outputs"][0]["sha1"], digest(b"existing model"));
        let next = run(&worker, "next", json!({"action": "claim_next"})).unwrap();
        assert_eq!(next["id"], review["id"]);
    }

    #[test]
    fn contending_workers_claim_distinct_tasks() {
        let directory = tempfile::tempdir().unwrap();
        let root = uuid::Uuid::new_v4().to_string();
        for index in 0..8 {
            act_at(
                directory.path(),
                directory.path(),
                &root,
                &root,
                &index.to_string(),
                TaskAction {
                    action: "create".into(),
                    title: Some(format!("task {index}")),
                    ..Default::default()
                },
            )
            .unwrap();
        }
        let claimed = std::thread::scope(|scope| {
            (0..8)
                .map(|index| {
                    let directory = directory.path();
                    let root = &root;
                    scope.spawn(move || {
                        act_at(
                            directory,
                            directory,
                            root,
                            &index.to_string(),
                            "claim",
                            TaskAction {
                                action: "claim_next".into(),
                                ..Default::default()
                            },
                        )
                        .unwrap()["id"]
                            .as_str()
                            .unwrap()
                            .to_owned()
                    })
                })
                .collect::<Vec<_>>()
                .into_iter()
                .map(|job| job.join().unwrap())
                .collect::<std::collections::HashSet<_>>()
        });
        assert_eq!(claimed.len(), 8);
    }

    #[test]
    fn create_request_ids_are_scoped_by_actor() {
        let directory = tempfile::tempdir().unwrap();
        let root = uuid::Uuid::new_v4().to_string();
        let create = TaskAction {
            action: "create".into(),
            title: Some("work".into()),
            ..Default::default()
        };
        let first = act_at(
            directory.path(),
            directory.path(),
            &root,
            "first",
            "call-1",
            create.clone(),
        )
        .unwrap();
        let second = act_at(
            directory.path(),
            directory.path(),
            &root,
            "second",
            "call-1",
            create,
        )
        .unwrap();
        assert_ne!(first["id"], second["id"]);
    }

    #[test]
    fn concurrent_updates_are_atomic_and_persist() {
        let directory = tempfile::tempdir().unwrap();
        let root = uuid::Uuid::new_v4().to_string();
        std::thread::scope(|scope| {
            for _ in 0..8 {
                let directory = directory.path();
                let root = &root;
                scope.spawn(move || {
                    for _ in 0..20 {
                        with_board(directory, root, |_| Ok(())).unwrap();
                    }
                });
            }
        });
        with_board(directory.path(), &root, |board| {
            assert_eq!(board.revision, 160);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn checks_require_real_successful_receipts() {
        let directory = tempfile::tempdir().unwrap();
        let actor = uuid::Uuid::new_v4().to_string();
        let checks = vec!["cargo test".into()];
        assert!(verify_checks(directory.path(), &actor, &checks, 100).is_err());
        let path = directory
            .path()
            .join("receipts")
            .join(format!("{actor}.json"));
        let receipt = ExecutionReceipt {
            call_id: "call".into(),
            turn_id: "turn".into(),
            command_sha1: digest(b"cargo test"),
            exit_code: 0,
            completed_at: 101,
        };
        atomic_json(&path, &vec![receipt]).unwrap();
        verify_checks(directory.path(), &actor, &checks, 100).unwrap();
        assert!(verify_checks(directory.path(), &actor, &checks, 102).is_err());
    }
}
