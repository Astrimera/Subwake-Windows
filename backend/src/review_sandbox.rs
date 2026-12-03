#[cfg(not(windows))]
use crate::error::Fault;
use crate::error::Result;
use serde_json::Value;
use std::path::Path;

#[cfg(windows)]
mod windows;

/// Only review workers use this path. Failure to create confinement is a
/// failed check, including on hosts without a supported sandbox.
pub(crate) async fn check(root: &Path, command: &str, seconds: u64) -> Result<Value> {
    #[cfg(windows)]
    {
        windows::check(root, command, seconds).await
    }
    #[cfg(target_os = "linux")]
    {
        use std::process::Stdio;
        let mut process = crate::process::command("/usr/bin/bwrap");
        process.env_clear().args([
            "--unshare-all",
            "--die-with-parent",
            "--new-session",
            "--ro-bind",
            "/usr",
            "/usr",
        ]);
        for dir in ["/bin", "/sbin", "/lib", "/lib64"] {
            if Path::new(dir).is_dir() {
                process.args(["--ro-bind", dir, dir]);
            }
        }
        process
            .args([
                "--proc",
                "/proc",
                "--dev",
                "/dev",
                "--tmpfs",
                "/tmp",
                "--ro-bind",
            ])
            .arg(root)
            .args([
                "/workspace",
                "--chdir",
                "/workspace",
                "--setenv",
                "PATH",
                "/usr/bin:/bin",
                "--setenv",
                "HOME",
                "/tmp",
                "--setenv",
                "TMPDIR",
                "/tmp",
                "--",
                "/bin/sh",
                "-c",
                command,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let tree = crate::process::spawn(&mut process).map_err(|_| {
            Fault::invalid("read-only checks need a working /usr/bin/bwrap installation")
        })?;
        let out = crate::process::collect_output(
            tree,
            std::time::Duration::from_secs(seconds.clamp(1, 600)),
            48 * 1024,
        )
        .await
        .map_err(Fault::internal)?;
        Ok(
            serde_json::json!({"ok":out.status.success(),"exit_code":out.status.code(),
            "stdout":String::from_utf8_lossy(&out.stdout),"stderr":String::from_utf8_lossy(&out.stderr),
            "output_truncated":out.truncated,"sandbox":"read_only"}),
        )
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = (root, command, seconds);
        Err(Fault::invalid(
            "read-only command sandbox is unavailable on this platform",
        ))
    }
}
