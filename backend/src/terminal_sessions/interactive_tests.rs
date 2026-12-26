use super::*;
#[cfg(windows)]
use crate::codex_mode::{
    environment::detect_default_shell, tools::CodexExecPool, truncate::TruncationPolicy,
};

#[cfg(windows)]
const READ_LINE: &str = "[Console]::WriteLine('ready'); $reply = [Console]::ReadLine(); [Console]::WriteLine(('GOT-' + $reply))";

#[cfg(windows)]
#[tokio::test]
async fn both_restricted_terminals_yield_then_finish_after_input() -> anyhow::Result<()> {
    check_interactive_utf8(CodexSandboxMode::ReadOnly).await
}

#[cfg(windows)]
#[tokio::test]
async fn both_host_terminals_preserve_utf8_input() -> anyhow::Result<()> {
    check_interactive_utf8(CodexSandboxMode::DangerFullAccess).await
}

#[cfg(windows)]
async fn check_interactive_utf8(mode: CodexSandboxMode) -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = dunce::canonicalize(tmp.path())?;
    let mgr = TerminalManager::new();
    let started = mgr
        .exec_command(
            "chat",
            &root,
            READ_LINE,
            250,
            4096,
            &root,
            &mode,
            Arc::default(),
        )
        .await?;
    let sid = started["session_id"].as_str().unwrap();
    assert_eq!(started["status"], "running", "{started}");
    let finished = mgr
        .write_stdin(
            "chat",
            sid,
            "hello 交互🌲\r\n",
            false,
            10_000,
            4096,
            &mode,
            Some(&root),
        )
        .await?;
    assert_eq!(finished["ok"], true, "{finished}");
    assert!(
        finished["output"].as_str().unwrap().contains("GOT-hello 交互🌲"),
        "{finished}"
    );

    let pool = CodexExecPool::default();
    let policy = TruncationPolicy::default();
    let (started, _, _) = pool
        .exec_command(
            &json!({"cmd":READ_LINE,"yield_time_ms":250,"login":false}),
            &root,
            &detect_default_shell(),
            &mode,
            None,
            policy,
            Arc::default(),
        )
        .await?;
    let sid: u32 = started
        .lines()
        .find_map(|s| s.strip_prefix("Process running with session ID "))
        .unwrap()
        .parse()?;
    let finished = pool
        .write_stdin(
            &json!({"session_id":sid,"chars":"hello 交互🌲\r\n","yield_time_ms":10_000}),
            policy,
            &mode,
            Some(&root),
        )
        .await?;
    assert!(
        finished.contains("Process exited with code 0") && finished.contains("GOT-hello 交互🌲"),
        "{finished}"
    );
    Ok(())
}

#[cfg(windows)]
#[tokio::test]
async fn restricted_terminal_reports_writeback_conflicts_and_interruptions() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = dunce::canonicalize(tmp.path())?;
    let file = root.join("note.txt");
    let mode = CodexSandboxMode::WorkspaceWrite;
    let cmd = "[Console]::ReadLine() | Out-Null; Set-Content -LiteralPath 'note.txt' 'agent'";
    let mgr = TerminalManager::new();
    std::fs::write(&file, "initial")?;
    let started = mgr
        .exec_command("chat", &root, cmd, 250, 4096, &root, &mode, Arc::default())
        .await?;
    std::fs::write(&file, "user")?;
    let result = mgr
        .write_stdin(
            "chat",
            started["session_id"].as_str().unwrap(),
            "go\r\n",
            false,
            5000,
            4096,
            &mode,
            Some(&root),
        )
        .await?;
    assert_eq!(result["ok"], false, "{result}");
    assert_eq!(result["error_code"], "conflict", "{result}");
    assert!(
        result["error"].as_str().unwrap().contains("note.txt"),
        "{result}"
    );
    assert_eq!(std::fs::read_to_string(&file)?, "user");
    let pool = CodexExecPool::default();
    let policy = TruncationPolicy::default();
    for (input, message) in [("go\r\n", "note.txt"), ("\u{3}", "cancelled")] {
        std::fs::write(&file, "initial")?;
        let (started, _, _) = pool
            .exec_command(
                &json!({"cmd":cmd,"yield_time_ms":250}),
                &root,
                &detect_default_shell(),
                &mode,
                None,
                policy,
                Arc::default(),
            )
            .await?;
        let sid: u32 = started
            .lines()
            .find_map(|s| s.strip_prefix("Process running with session ID "))
            .unwrap()
            .parse()?;
        std::fs::write(&file, "user")?;
        let fault = pool
            .write_stdin(
                &json!({"session_id":sid,"chars":input,"yield_time_ms":5000}),
                policy,
                &mode,
                Some(&root),
            )
            .await
            .unwrap_err();
        assert_eq!(fault.code, "conflict", "{fault}");
        assert!(fault.message.contains(message), "{fault}");
        assert_eq!(std::fs::read_to_string(&file)?, "user");
    }
    Ok(())
}

#[tokio::test]
async fn downgrade_rejects_input_and_shutdown_interrupts_blocked_write() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = dunce::canonicalize(tmp.path())?;
    let mode = CodexSandboxMode::DangerFullAccess;
    let mgr = TerminalManager::new();
    #[cfg(windows)]
    let wait = "Start-Sleep -Seconds 30";
    #[cfg(unix)]
    let wait = "sleep 30";
    let started = mgr
        .exec_command("chat", &root, wait, 250, 4096, &root, &mode, Arc::default())
        .await?;
    let sid = started["session_id"].as_str().unwrap().to_owned();
    let writer = tokio::spawn({
        let mgr = mgr.clone();
        let sid = sid.clone();
        async move {
            mgr.write_stdin(
                "chat",
                &sid,
                &"x".repeat(1 << 20),
                false,
                5000,
                4096,
                &CodexSandboxMode::DangerFullAccess,
                None,
            )
            .await
        }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    let revoked = tokio::time::timeout(
        Duration::from_secs(2),
        mgr.write_stdin(
            "chat",
            &sid,
            "hello",
            false,
            250,
            4096,
            &CodexSandboxMode::ReadOnly,
            Some(&root),
        ),
    )
    .await?;
    assert!(
        revoked
            .unwrap_err()
            .message
            .contains("original permissions")
    );
    assert!(
        tokio::time::timeout(Duration::from_secs(2), writer)
            .await??
            .is_err()
    );
    assert!(mgr.list_sessions(None).await.is_empty());
    Ok(())
}

#[tokio::test]
async fn stored_policy_revokes_waiting_terminals_without_a_new_poll() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let store = crate::store::Store::open(tmp.path().into()).await?;
    let patch = |v| serde_json::from_value(v);
    store
        .change_global_permissions(patch(json!({"full_access":true}))?)
        .await?;
    let held = store.terminal_grants.begin("top", "held");
    let other = store.terminal_grants.begin("other", "other");
    let settings = crate::types::ChatSettings {
        sandbox_mode: Some("read_only".into()),
        ..Default::default()
    };
    store
        .change_chat("top", serde_json::from_value(json!({"settings":settings}))?)
        .await?;
    assert!(held.is_cancelled() && !other.is_cancelled());
    store
        .change_global_permissions(patch(json!({"full_access":false}))?)
        .await?;
    assert!(other.is_cancelled());
    let new = store.terminal_grants.begin("top", "next");
    assert!(!new.is_cancelled());
    let sibling = store.terminal_grants.begin("other", "sibling");
    let next = store.terminal_grants.begin("other", "another");
    store.terminal_grants.revoke_run("another");
    assert!(next.is_cancelled() && !sibling.is_cancelled());
    let mut policy = store.execpolicy().await?;
    policy.auto_allow_readonly = false;
    store.save_execpolicy(policy, None).await?;
    assert!(new.is_cancelled() && sibling.is_cancelled());
    Ok(())
}
