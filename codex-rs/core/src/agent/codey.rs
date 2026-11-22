//! Role capabilities, installed-skill handoff and local runtime observations.

use crate::config::Config;
use crate::session::session::Session;
use crate::session::step_context::StepContext;
use crate::tools::context::ToolInvocation;
use crate::tools::registry::AnyToolResult;
use codex_config::CodeyAgentConfig;
use codex_tools::ToolName;
use serde_json::json;
use std::fs;
use std::path::PathBuf;

pub(crate) fn runtime_directory(config: &Config) -> PathBuf {
    std::env::var_os("CODEY_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| config.codex_home.join("codey-runtime").into_path_buf())
}

pub(crate) fn validate_role_config(config: &CodeyAgentConfig) -> anyhow::Result<()> {
    if let Some(context) = &config.context {
        anyhow::ensure!(
            matches!(context.as_str(), "all" | "none" | "summary"),
            "codey.context must be all, none, or summary"
        );
    }
    if let Some(isolation) = &config.isolation {
        anyhow::ensure!(
            matches!(isolation.as_str(), "shared" | "worktree"),
            "codey.isolation must be shared or worktree"
        );
    }
    if let Some(memory) = &config.memory {
        anyhow::ensure!(
            matches!(memory.as_str(), "user" | "project" | "local"),
            "codey.memory must be user, project, or local"
        );
    }
    anyhow::ensure!(
        config.completion_checks.is_empty()
            || tool_allowed(config, &ToolName::plain("exec_command")),
        "completion_checks require access to exec_command"
    );
    Ok(())
}

fn matches_pattern(pattern: &str, value: &str) -> bool {
    let pattern = pattern.as_bytes();
    let value = value.as_bytes();
    let mut pattern_index = 0;
    let mut value_index = 0;
    let mut star_index = None;
    let mut retry_index = 0;
    while value_index < value.len() {
        if pattern.get(pattern_index) == Some(&b'*') {
            star_index = Some(pattern_index);
            pattern_index += 1;
            retry_index = value_index;
        } else if pattern.get(pattern_index) == value.get(value_index) {
            pattern_index += 1;
            value_index += 1;
        } else if let Some(star) = star_index {
            retry_index += 1;
            value_index = retry_index;
            pattern_index = star + 1;
        } else {
            return false;
        }
    }
    while pattern.get(pattern_index) == Some(&b'*') {
        pattern_index += 1;
    }
    pattern_index == pattern.len()
}

pub(crate) fn tool_allowed(config: &CodeyAgentConfig, name: &ToolName) -> bool {
    if matches!(
        name.name.as_str(),
        codex_code_mode::PUBLIC_TOOL_NAME | codex_code_mode::WAIT_TOOL_NAME
    ) {
        return true;
    }
    let qualified = name.to_string();
    let compatible = match name.namespace.as_deref() {
        Some("codey") => Some(ToolName::namespaced("collaboration", &name.name).to_string()),
        Some("collaboration") => Some(ToolName::namespaced("codey", &name.name).to_string()),
        _ => None,
    };
    let matches = |pattern: &String| {
        matches_pattern(pattern, &qualified)
            || matches_pattern(pattern, &name.name)
            || compatible
                .as_ref()
                .is_some_and(|alias| matches_pattern(pattern, alias))
    };
    if config.disallowed_tools.iter().any(matches) {
        return false;
    }
    if config
        .tools
        .as_ref()
        .is_some_and(|tools| !tools.iter().any(matches))
    {
        return false;
    }
    config
        .inherited_tool_limits
        .iter()
        .all(|tools| tools.iter().any(matches))
}

pub(crate) async fn skill_text(
    session: &Session,
    step: &StepContext,
    name: &str,
) -> anyhow::Result<String> {
    let snapshot = session
        .host_skills_for_step(&step.turn, &step.inherited_environments)
        .await;
    let candidates: Vec<_> = snapshot
        .outcome()
        .skills
        .iter()
        .filter(|skill| skill.name == name && snapshot.outcome().is_skill_enabled(skill))
        .collect();
    anyhow::ensure!(
        candidates.len() == 1,
        "installed skill {name} is missing, disabled, or ambiguous"
    );
    let environments = step.environments();
    let accessors: Vec<&dyn codex_exec_server::EnvironmentAccess> = environments
        .iter()
        .map(|(_, accessor)| accessor as &dyn codex_exec_server::EnvironmentAccess)
        .collect();
    let text = snapshot.read_skill_text(candidates[0], &accessors).await?;
    anyhow::ensure!(
        text.len() <= 131072,
        "skill {name} exceeds the 128 KiB preload limit"
    );
    Ok(format!(
        "\n<preloaded_skill name={name:?}>\nSkill source: {}\nResolve referenced files relative to this skill's directory.\n{text}\n</preloaded_skill>\n",
        candidates[0].path_to_skills_md
    ))
}

pub(crate) fn append_instructions(config: &mut Config, instructions: &str) {
    config
        .developer_instructions
        .get_or_insert_default()
        .push_str(instructions);
}

fn memory_directory(config: &Config, role: &str) -> anyhow::Result<PathBuf> {
    let scope = config
        .codey
        .memory
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("this role has no memory scope configured"))?;
    let name: String = role
        .chars()
        .map(|value| {
            if value.is_ascii_alphanumeric() || matches!(value, '_' | '-') {
                value
            } else {
                '_'
            }
        })
        .collect();
    let project = codex_git_utils::repository_identity(config.cwd.as_path())
        .map(|identity| identity.primary_root.into_path_buf())
        .unwrap_or_else(|| config.cwd.to_path_buf());
    let base = match scope {
        "user" => config.codex_home.join("agent-memory").into_path_buf(),
        "project" => project.join(".codex/agent-memory"),
        "local" => config
            .codex_home
            .join("agent-memory-local")
            .join(super::task_board::digest(project.as_os_str().as_encoded_bytes()).as_str())
            .into_path_buf(),
        _ => anyhow::bail!("invalid role memory scope"),
    };
    Ok(base.join(name))
}

pub(crate) fn role_memory(
    config: &Config,
    role: &str,
    action: &str,
    text: Option<&str>,
) -> anyhow::Result<serde_json::Value> {
    use std::io::Write;
    let directory = memory_directory(config, role)?;
    fs::create_dir_all(&directory)?;
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join("memory.lock"))?;
    lock.lock()?;
    let path = directory.join("MEMORY.md");
    let mut notes = match fs::read_to_string(&path) {
        Ok(notes) => notes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error.into()),
    };
    match action {
        "read" => {}
        "append" => {
            let text = text
                .filter(|text| !text.trim().is_empty())
                .ok_or_else(|| anyhow::anyhow!("append requires text"))?;
            let addition = format!("\n{}\n", text.trim());
            if notes.contains(&addition) {
                return Ok(json!({"path": path, "text": notes}));
            }
            anyhow::ensure!(
                notes.len() + addition.len() <= 65536,
                "role notes exceed 64 KiB; consolidate the notes before appending"
            );
            notes.push_str(&addition);
            let mut staged = tempfile::NamedTempFile::new_in(&directory)?;
            staged.write_all(notes.as_bytes())?;
            staged.as_file().sync_all()?;
            staged.persist(&path).map_err(|error| error.error)?;
        }
        _ => anyhow::bail!("unknown memory action"),
    }
    Ok(json!({"path":path,"text":notes}))
}

pub(crate) async fn create_agent_worktree(
    config: &Config,
) -> anyhow::Result<codex_utils_absolute_path::AbsolutePathBuf> {
    let policy = config.permissions.file_system_sandbox_policy();
    anyhow::ensure!(
        policy.has_full_disk_write_access() || policy.has_legacy_write_intent(config.cwd.as_path()),
        "worktree creation requires the parent's filesystem write permission"
    );
    let source = config.cwd.to_path_buf();
    let home = config.codex_home.to_path_buf();
    tokio::task::spawn_blocking(move || {
        use std::io::Write;
        use std::process::Stdio;
        let manager = codex_worktree::WorktreeManager::new(
            codex_worktree::WorktreeSettings::for_cli(&home, None)?,
        );
        let worktree = manager.create(&codex_worktree::CreateWorktree {
            source_cwd: source,
            base: None,
        })?;
        let snapshot = (|| -> anyhow::Result<()> {
            let diff = git_command(&worktree.source_root)
                .args(["diff", "--binary", "HEAD"])
                .output()?;
            anyhow::ensure!(diff.status.success(), "git diff failed");
            if !diff.stdout.is_empty() {
                let mut apply = git_command(&worktree.root)
                    .args(["apply", "--binary", "-"])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .spawn()?;
                apply
                    .stdin
                    .take()
                    .ok_or_else(|| anyhow::anyhow!("git apply stdin unavailable"))?
                    .write_all(&diff.stdout)?;
                let output = apply.wait_with_output()?;
                anyhow::ensure!(
                    output.status.success(),
                    "cannot apply source changes: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
            }
            let untracked = git_command(&worktree.source_root)
                .args(["ls-files", "--others", "--exclude-standard", "-z"])
                .output()?;
            anyhow::ensure!(untracked.status.success(), "cannot list untracked files");
            for name in untracked
                .stdout
                .split(|byte| *byte == 0)
                .filter(|name| !name.is_empty())
            {
                let relative = std::str::from_utf8(name)?;
                let source = worktree.source_root.join(relative);
                let target = worktree.root.join(relative);
                anyhow::ensure!(
                    source
                        .canonicalize()?
                        .starts_with(worktree.source_root.canonicalize()?),
                    "untracked file escapes the source checkout"
                );
                anyhow::ensure!(
                    !fs::symlink_metadata(&source)?.file_type().is_symlink(),
                    "untracked symlink requires an explicit worktree setup: {relative}"
                );
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::copy(source, target)?;
            }
            Ok(())
        })();
        if let Err(error) = snapshot {
            return Err(anyhow::anyhow!(
                "Worktree snapshot failed at {}: {error}",
                worktree.root.display()
            ));
        }
        codex_utils_absolute_path::AbsolutePathBuf::from_absolute_path(worktree.cwd)
            .map_err(Into::into)
    })
    .await?
}

pub(crate) fn configure_worktree(
    config: &mut Config,
    cwd: &codex_utils_absolute_path::AbsolutePathBuf,
) -> anyhow::Result<()> {
    let current = config.permissions.permission_profile();
    let mut file_system = current.file_system_sandbox_policy();
    if file_system.has_full_disk_write_access()
        || file_system.has_legacy_write_intent(config.cwd.as_path())
    {
        file_system =
            file_system.with_additional_legacy_workspace_writable_roots(std::slice::from_ref(cwd));
    }
    let profile =
        codex_protocol::models::PermissionProfile::from_runtime_permissions_with_enforcement(
            current.enforcement(),
            &file_system,
            current.network_sandbox_policy(),
        );
    config.permissions.set_permission_profile(profile)?;
    let mut roots = config.permissions.workspace_roots().to_vec();
    if !roots.contains(cwd) {
        roots.push(cwd.clone());
    }
    config.permissions.set_workspace_roots(roots);
    config.cwd = cwd.clone();
    Ok(())
}

fn git_command(cwd: &std::path::Path) -> std::process::Command {
    let mut command = std::process::Command::new("git");
    command.current_dir(cwd);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

pub(crate) async fn prepare_role_context(
    session: &Session,
    step: &StepContext,
    config: &mut Config,
    role: &str,
) -> anyhow::Result<()> {
    validate_role_config(&config.codey)?;
    for name in config.codey.skills.clone() {
        let text = skill_text(session, step, &name).await?;
        append_instructions(config, &text);
    }
    if let Some(servers) = &config.codey.mcp_servers {
        let mut filtered = config.mcp_servers.get().clone();
        filtered.retain(|name, _| servers.contains(name));
        config
            .mcp_servers
            .set(filtered)
            .map_err(|error| anyhow::anyhow!(error.to_string()))?;
    }
    if config.codey.memory.is_some() {
        let directory = memory_directory(config, role)?;
        let notes = match fs::read_to_string(directory.join("MEMORY.md")) {
            Ok(text) => text.chars().take(16000).collect::<String>(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(error) => return Err(error.into()),
        };
        append_instructions(
            config,
            &format!(
                "\nRole memory directory: {}\nConsult these role notes for this task. Use agent_memory to read or append concise verified findings when the task requests memory updates.\n<role_memory>\n{notes}\n</role_memory>\n",
                directory.display()
            ),
        );
    }
    if !config.codey.completion_checks.is_empty() {
        append_instructions(
            config,
            &format!(
                "\nBefore completing this role, run these exact checks with exec_command and report their actual results:\n{}\n",
                config.codey.completion_checks.join("\n")
            ),
        );
    }
    Ok(())
}

pub(crate) fn observe_tool(
    invocation: &ToolInvocation,
    status: &str,
    result: Option<&AnyToolResult>,
) {
    if let Err(error) = observe_tool_inner(invocation, status, result) {
        tracing::warn!(%error, "CodeY runtime observation could not be saved");
    }
}

fn observe_tool_inner(
    invocation: &ToolInvocation,
    status: &str,
    result: Option<&AnyToolResult>,
) -> anyhow::Result<()> {
    let config = &invocation.turn.config;
    let directory = runtime_directory(config);
    let actor = invocation.session.thread_id.to_string();
    let now = crate::turn_timing::now_unix_timestamp_ms();
    if let Err(error) = super::task_board::atomic_json(
        &directory.join("agents").join(format!("{actor}.json")),
        &json!({
            "thread_id": actor, "agent_path": invocation.turn.session_source.get_agent_path().map(|path| path.to_string()),
            "turn_id": invocation.turn.sub_id, "model": invocation.step_context.settings.model_info.slug,
            "effort": invocation.step_context.settings.effective_reasoning_effort(),
            "cwd": config.cwd, "status": status, "tool": invocation.tool_name.to_string(),
            "updated_at": now, "pid": std::process::id(), "run_id": super::task_board::current_run(),
        }),
    ) {
        tracing::warn!(%error, "CodeY activity snapshot could not be saved");
    }
    let Some(result) = result else {
        return Ok(());
    };
    let value = result.result.code_mode_result(&result.payload);
    let crate::tools::context::ToolPayload::Function { arguments } = &invocation.payload else {
        return Ok(());
    };
    let arguments: serde_json::Value = serde_json::from_str(arguments)?;
    let command_hash = if invocation.tool_name.name == "exec_command" {
        arguments
            .get("cmd")
            .and_then(|value| value.as_str())
            .map(|command| super::task_board::digest(command.as_bytes()))
    } else if invocation.tool_name.name == "write_stdin" {
        let session = arguments.get("session_id").and_then(|value| value.as_i64());
        session.and_then(|session| {
            fs::read_to_string(
                directory
                    .join("terminal-checks")
                    .join(format!("{actor}-{session}.txt")),
            )
            .ok()
        })
    } else {
        None
    };
    let Some(command_hash) = command_hash else {
        return Ok(());
    };
    if let Some(session) = value.get("session_id").and_then(|value| value.as_i64()) {
        let path = directory.join("terminal-checks");
        fs::create_dir_all(&path)?;
        fs::write(path.join(format!("{actor}-{session}.txt")), &command_hash)?;
    }
    if let Some(exit_code) = value.get("exit_code").and_then(|value| value.as_i64()) {
        let parent = directory.join("receipts");
        fs::create_dir_all(&parent)?;
        let lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(parent.join(format!("{actor}.lock")))?;
        lock.lock()?;
        let path = parent.join(format!("{actor}.json"));
        let mut receipts: Vec<super::task_board::ExecutionReceipt> = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(error.into()),
        };
        receipts.push(super::task_board::ExecutionReceipt {
            call_id: invocation.call_id.clone(),
            turn_id: invocation.turn.sub_id.clone(),
            command_sha1: command_hash,
            exit_code,
            completed_at: now,
        });
        if receipts.len() > 1000 {
            receipts.drain(..receipts.len() - 1000);
        }
        super::task_board::atomic_json(&path, &receipts)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn role_memory_append_is_atomic_and_idempotent() {
        let directory = tempfile::tempdir().unwrap();
        let mut config = crate::config::test_config().await;
        config.codex_home =
            codex_utils_absolute_path::AbsolutePathBuf::from_absolute_path(directory.path())
                .unwrap();
        config.codey.memory = Some("user".into());
        let first = role_memory(&config, "reviewer", "append", Some("Tested finding")).unwrap();
        let retry = role_memory(&config, "reviewer", "append", Some("Tested finding")).unwrap();
        assert_eq!(first, retry);
        assert_eq!(
            role_memory(&config, "reviewer", "read", None).unwrap(),
            first
        );
        assert_eq!(
            role_memory(&config, "worker", "read", None).unwrap()["text"],
            ""
        );
    }

    #[tokio::test]
    async fn worktree_snapshots_dirty_files_and_uses_stable_project_memory() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("source");
        fs::create_dir(&source).unwrap();
        let run = |args: &[&str]| {
            let output = git_command(&source).args(args).output().unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        run(&["init"]);
        run(&["config", "user.name", "CodeY test"]);
        run(&["config", "user.email", "codey-test@example.invalid"]);
        fs::write(source.join("tracked.txt"), "initial").unwrap();
        run(&["add", "."]);
        run(&["commit", "-m", "initial"]);
        fs::write(source.join("tracked.txt"), "dirty").unwrap();
        fs::write(source.join("untracked.txt"), "extra").unwrap();
        let mut config = crate::config::test_config().await;
        config.cwd =
            codex_utils_absolute_path::AbsolutePathBuf::from_absolute_path(&source).unwrap();
        config.codex_home = codex_utils_absolute_path::AbsolutePathBuf::from_absolute_path(
            directory.path().join("home"),
        )
        .unwrap();
        config.codey.memory = Some("project".into());
        config
            .permissions
            .set_workspace_roots(vec![config.cwd.clone()]);
        config
            .permissions
            .set_legacy_sandbox_policy(
                codex_protocol::protocol::SandboxPolicy::WorkspaceWrite {
                    writable_roots: Vec::new(),
                    network_access: false,
                    exclude_tmpdir_env_var: false,
                    exclude_slash_tmp: false,
                },
                config.cwd.as_path(),
            )
            .unwrap();
        let original_memory = memory_directory(&config, "reviewer").unwrap();
        let checkout = create_agent_worktree(&config).await.unwrap();
        assert_eq!(
            fs::read_to_string(checkout.join("tracked.txt")).unwrap(),
            "dirty"
        );
        assert_eq!(
            fs::read_to_string(checkout.join("untracked.txt")).unwrap(),
            "extra"
        );
        fs::write(checkout.join("tracked.txt"), "child edit").unwrap();
        assert_eq!(
            fs::read_to_string(source.join("tracked.txt")).unwrap(),
            "dirty"
        );
        config.cwd = checkout;
        assert_eq!(
            memory_directory(&config, "reviewer").unwrap(),
            original_memory
        );
    }

    #[test]
    fn agent_namespace_migration_preserves_role_limits() {
        for namespace in ["codey", "collaboration"] {
            let mut config = CodeyAgentConfig {
                tools: Some(vec![
                    ToolName::namespaced(namespace, "spawn_agent").to_string(),
                ]),
                ..Default::default()
            };
            for target in ["codey", "collaboration"] {
                assert!(tool_allowed(
                    &config,
                    &ToolName::namespaced(target, "spawn_agent")
                ));
                assert!(!tool_allowed(
                    &config,
                    &ToolName::namespaced(target, "agent_memory")
                ));
            }
            config.disallowed_tools = config.tools.clone().unwrap();
            for target in ["codey", "collaboration"] {
                assert!(!tool_allowed(
                    &config,
                    &ToolName::namespaced(target, "spawn_agent")
                ));
            }
        }
    }

    #[test]
    fn role_tool_limits_intersect() {
        let parent = CodeyAgentConfig {
            tools: Some(vec!["read_*".into()]),
            ..Default::default()
        };
        let mut child = CodeyAgentConfig {
            tools: Some(vec!["*".into()]),
            ..Default::default()
        };
        child.inherit_limits(&parent);
        assert!(tool_allowed(&child, &ToolName::plain("read_file")));
        assert!(!tool_allowed(&child, &ToolName::plain("exec_command")));
        assert!(matches_pattern("mcp__*__read", "mcp__server__read"));
        assert!(!matches_pattern("read_*", "xread_file"));
        assert!(matches_pattern("*aba", "ababa"));
        assert!(matches_pattern("*a*a", "aaa"));
        assert!(matches_pattern("*", ""));
    }
}
