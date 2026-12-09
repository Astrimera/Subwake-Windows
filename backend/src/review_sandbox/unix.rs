use crate::error::{Fault, Result};
use std::path::Path;
use std::process::Stdio;

pub(super) fn interactive(
    root: &Path,
    command: &str,
    writable: bool,
    cancel: tokio_util::sync::CancellationToken,
) -> Result<super::InteractiveChild> {
    use super::interactive::pipe_file;
    let (mut shell, scratch) = build(root, command, writable)?;
    let (input, stdin) = std::io::pipe().map_err(Fault::internal)?;
    let (stdout, out) = std::io::pipe().map_err(Fault::internal)?;
    let (stderr, err) = std::io::pipe().map_err(Fault::internal)?;
    shell.stdin(input).stdout(out).stderr(err);
    let (mut child, tree) = crate::process::spawn(&mut shell)?;
    let stop = cancel.clone();
    let wait = tokio::spawn(async move {
        let result = tokio::select! {
            biased;
            _ = stop.cancelled() => Err(Fault::conflict("terminal cancelled")),
            status = child.wait() => status.map(|s| s.code().unwrap_or(-1)).map_err(Fault::internal),
        };
        drop(tree);
        if result.is_err() {
            let _ = child.wait().await;
        }
        drop(scratch);
        result
    });
    Ok(super::InteractiveChild {
        stdin: tokio::fs::File::from_std(pipe_file(stdin)),
        stdout: tokio::fs::File::from_std(pipe_file(stdout)),
        stderr: tokio::fs::File::from_std(pipe_file(stderr)),
        wait,
        cancel,
    })
}

#[cfg(target_os = "linux")]
fn build(
    root: &Path,
    command: &str,
    writable: bool,
) -> Result<(tokio::process::Command, Option<tempfile::TempDir>)> {
    let mut process = crate::process::command("/usr/bin/bwrap");
    process.env_clear().args([
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--ro-bind",
        "/usr",
        "/usr",
    ]);
    for dir in [
        "/bin",
        "/sbin",
        "/lib",
        "/lib64",
        "/etc/ssl",
        "/etc/ca-certificates",
    ] {
        if Path::new(dir).is_dir() {
            process.args(["--ro-bind", dir, dir]);
        }
    }
    let bind_flag = if writable { "--bind" } else { "--ro-bind" };
    let mode = if writable {
        "workspace_write"
    } else {
        "read_only"
    };
    process
        .args([
            "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", bind_flag,
        ])
        .arg(root)
        .args([
            "/workspace",
            "--chdir",
            "/workspace",
            "--setenv",
            "PATH",
            "/usr/local/bin:/usr/bin:/bin",
            "--setenv",
            "HOME",
            "/tmp",
            "--setenv",
            "TMPDIR",
            "/tmp",
            "--setenv",
            "SUBWAKE_SANDBOX",
            mode,
            "--",
            "/bin/sh",
            "-c",
            command,
        ]);
    Ok((process, None))
}

#[cfg(target_os = "macos")]
fn build(
    root: &Path,
    command: &str,
    writable: bool,
) -> Result<(tokio::process::Command, Option<tempfile::TempDir>)> {
    let canon = dunce::canonicalize(root).map_err(Fault::internal)?;
    let scratch = tempfile::tempdir().map_err(Fault::internal)?;
    let scratch_path = dunce::canonicalize(scratch.path()).map_err(Fault::internal)?;
    let escape = |p: &Path| {
        p.to_string_lossy()
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
    };
    let root_literal = escape(&canon);
    let scratch_literal = escape(&scratch_path);
    let write_workspace = if writable {
        format!("(allow file-write* (subpath \"{root_literal}\"))")
    } else {
        String::new()
    };
    let profile = format!(
        r#"(version 1)
(deny default)
(allow process-exec process-fork sysctl-read)
(allow file-read* (subpath "/System") (subpath "/usr/bin") (subpath "/usr/sbin") (subpath "/usr/lib") (subpath "/usr/libexec") (subpath "/usr/share") (subpath "/bin") (subpath "/sbin") (literal "/dev/null") (literal "/dev/urandom") (subpath "{root_literal}") (subpath "{scratch_literal}"))
(allow file-write* (literal "/dev/null") (subpath "{scratch_literal}"))
{write_workspace}
(deny network*)
"#
    );
    let mode = if writable {
        "workspace_write"
    } else {
        "read_only"
    };
    let mut process = crate::process::command("/usr/bin/sandbox-exec");
    process
        .args(["-p", &profile, "/bin/sh", "-c", command])
        .current_dir(&canon)
        .env_clear()
        .env("HOME", &scratch_path)
        .env("TMPDIR", &scratch_path)
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .env("SUBWAKE_SANDBOX", mode);
    Ok((process, Some(scratch)))
}

pub(super) async fn run(
    root: &Path,
    command: &str,
    seconds: u64,
    writable: bool,
    input: &[u8],
) -> Result<serde_json::Value> {
    let (mut process, _scratch) = build(root, command, writable)?;
    process
        .stdin(Stdio::from(super::input_file(input)?))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = crate::process::spawn(&mut process)
        .map_err(|_| Fault::invalid("could not launch the operating system command sandbox"))?;
    let limit = seconds.clamp(1, 600);
    let mode = if writable {
        "workspace_write"
    } else {
        "read_only"
    };
    crate::process::collect_shell_result(
        child,
        std::time::Duration::from_secs(limit),
        limit,
        Some(mode),
    )
    .await
}
