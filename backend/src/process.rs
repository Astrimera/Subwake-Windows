use crate::error::{Fault, Result};
use serde_json::{Value, json};
use std::path::Path;
use std::process::{ExitStatus, Stdio};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};

pub struct ProcessTree {
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
    #[cfg(unix)]
    group: i32,
}

pub fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    command.env_clear().kill_on_drop(true);
    for key in [
        "PATH",
        "PATHEXT",
        "SystemRoot",
        "WINDIR",
        "TEMP",
        "TMP",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "CARGO_HOME",
        "RUSTUP_HOME",
        "INCLUDE",
        "LIB",
        "LIBPATH",
        "JAVA_HOME",
        "VIRTUAL_ENV",
        "DOTNET_ROOT",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    command
}

pub fn spawn(command: &mut Command) -> Result<(Child, ProcessTree)> {
    let mut child = command
        .spawn()
        .map_err(|_| Fault::invalid("command could not be started"))?;
    match ProcessTree::attach(&child) {
        Ok(tree) => Ok((child, tree)),
        Err(error) => {
            let _ = child.start_kill();
            Err(error)
        }
    }
}

impl ProcessTree {
    #[cfg(windows)]
    fn attach(child: &Child) -> Result<Self> {
        use std::mem::size_of;
        use std::os::windows::io::FromRawHandle;
        use std::ptr::null;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        };
        let process = child
            .raw_handle()
            .ok_or_else(|| Fault::invalid("process handle is unavailable"))?;
        // Create an unnamed job and close it on every branch after ownership is acquired.
        let job = unsafe { CreateJobObjectW(null(), null()) };
        if job.is_null() {
            return Err(Fault::invalid("cannot create a process job"));
        }
        let tree = Self {
            _job: unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(job) },
        };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let attached = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) != 0
                && AssignProcessToJobObject(job, process.cast()) != 0
        };
        if !attached {
            return Err(Fault::invalid("cannot attach the command to a Windows job"));
        }
        Ok(tree)
    }

    #[cfg(unix)]
    fn attach(child: &Child) -> Result<Self> {
        Ok(Self {
            group: child
                .id()
                .ok_or_else(|| Fault::invalid("process already exited"))? as i32,
        })
    }
}

#[cfg(unix)]
impl Drop for ProcessTree {
    fn drop(&mut self) {
        unsafe {
            libc::kill(-self.group, libc::SIGKILL);
        }
    }
}

#[cfg(windows)]
pub(crate) fn windows_system_dir() -> Result<std::path::PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
    let mut buf = [0u16; 1024];
    let n = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as _) } as usize;
    if n == 0 || n >= buf.len() {
        return Err(Fault::invalid("Windows system directory unavailable"));
    }
    Ok(std::ffi::OsString::from_wide(&buf[..n]).into())
}

pub(crate) fn spawn_shell(root: &Path, script: &str) -> Result<(Child, ProcessTree)> {
    #[cfg(windows)]
    let mut command = {
        let powershell = windows_system_dir()?
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        let mut command = command(powershell);
        let script = format!(
            "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding;\n{script}"
        );
        command.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &script,
        ]);
        command
    };
    #[cfg(unix)]
    let mut command = {
        let mut command = command("/bin/sh");
        command.args(["-c", script]);
        command
    };
    command
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    spawn(&mut command)
}

pub(crate) struct CapturedOutput {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub truncated: bool,
}

pub(crate) async fn collect_output(
    process: (Child, ProcessTree),
    timeout: Duration,
    per_stream_limit: usize,
) -> std::io::Result<CapturedOutput> {
    match observe_output(process, timeout, per_stream_limit, false).await? {
        OutputOutcome::Exited(output) => Ok(output),
        OutputOutcome::TimedOut { .. } => Err(std::io::ErrorKind::TimedOut.into()),
    }
}

enum OutputOutcome {
    Exited(CapturedOutput),
    TimedOut { stdout: Vec<u8>, stderr: Vec<u8> },
}

async fn observe_output(
    (mut child, tree): (Child, ProcessTree),
    timeout: Duration,
    limit: usize,
    head_tail: bool,
) -> std::io::Result<OutputOutcome> {
    let stdout = child.stdout.take().ok_or_else(|| std::io::Error::other("missing stdout pipe"))?;
    let stderr = child.stderr.take().ok_or_else(|| std::io::Error::other("missing stderr pipe"))?;
    let mut tree = Some(tree);
    if head_tail {
        let mut out = HeadTailBuffer::new(limit);
        let mut err = HeadTailBuffer::new(limit);
        let observation = async {
            let wait = async {
                let status = child.wait().await?;
                // Descendants may still hold the pipes open after the shell exits.
                drop(tree.take());
                Ok::<_, std::io::Error>(status)
            };
            tokio::try_join!(
                wait,
                capture_into_head_tail(stdout, &mut out),
                capture_into_head_tail(stderr, &mut err)
            )
        };
        return match tokio::time::timeout(timeout, observation).await {
            Ok(result) => {
                let (status, out_truncated, err_truncated) = result?;
                Ok(OutputOutcome::Exited(CapturedOutput {
                    status,
                    stdout: out.into_bytes(),
                    stderr: err.into_bytes(),
                    truncated: out_truncated || err_truncated,
                }))
            }
            Err(_) => {
                drop(tree.take());
                tokio::time::timeout(Duration::from_secs(5), child.wait())
                    .await
                    .map_err(|_| std::io::Error::other("command termination unconfirmed"))??;
                Ok(OutputOutcome::TimedOut {
                    stdout: out.into_bytes(),
                    stderr: err.into_bytes(),
                })
            }
        };
    }

    let mut out = Vec::new();
    let mut err = Vec::new();
    let observation = async {
        let wait = async {
            let status = child.wait().await?;
            // Descendants may still hold the pipes open after the shell exits.
            drop(tree.take());
            Ok::<_, std::io::Error>(status)
        };
        tokio::try_join!(
            wait,
            capture(stdout, limit, &mut out),
            capture(stderr, limit, &mut err)
        )
    };
    match tokio::time::timeout(timeout, observation).await {
        Ok(result) => {
            let (status, out_truncated, err_truncated) = result?;
            Ok(OutputOutcome::Exited(CapturedOutput {
                status, stdout: out, stderr: err, truncated: out_truncated || err_truncated,
            }))
        }
        Err(_) => {
            // Close the job / kill the process group, then verify the shell exited.
            // If termination cannot be observed, keep the uncertain-outcome path.
            drop(tree.take());
            tokio::time::timeout(Duration::from_secs(5), child.wait())
                .await
                .map_err(|_| std::io::Error::other("command termination unconfirmed"))??;
            Ok(OutputOutcome::TimedOut { stdout: out, stderr: err })
        }
    }
}

pub async fn shell(root: &Path, script: &str, seconds: u64) -> Result<Value> {
    let child = spawn_shell(root, script)?;
    let seconds = seconds.clamp(1, 600);
    match observe_output(child, Duration::from_secs(seconds), 48 * 1024, true).await {
        Ok(OutputOutcome::Exited(output)) => Ok(json!({
            "ok":output.status.success(), "exit_code":output.status.code(),
            "stdout":String::from_utf8_lossy(&output.stdout), "stderr":String::from_utf8_lossy(&output.stderr),
            "output_truncated":output.truncated,
        })),
        Ok(OutputOutcome::TimedOut { stdout, stderr }) => Ok(json!({
            "ok":false, "exit_code":null, "timed_out":true, "timeout_seconds":seconds,
            "error":"Command timed out and the shell exited. Check any partial effects before retrying.",
            "stdout":String::from_utf8_lossy(&stdout), "stderr":String::from_utf8_lossy(&stderr),
            "output_truncated":true,
        })),
        Err(_) => Ok(json!({"ok":false,"error":"could not observe command exit","outcome_unknown":true})),
    }
}

async fn capture(
    mut stream: impl AsyncRead + Unpin,
    limit: usize,
    bytes: &mut Vec<u8>,
) -> std::io::Result<bool> {
    let mut chunk = [0u8; 4096];
    let mut truncated = false;
    loop {
        let size = stream.read(&mut chunk).await?;
        if size == 0 {
            break;
        }
        let keep = size.min(limit - bytes.len());
        bytes.extend_from_slice(&chunk[..keep]);
        truncated |= keep < size;
    }
    Ok(truncated)
}

struct HeadTailBuffer {
    limit: usize,
    head_cap: usize,
    tail_cap: usize,
    head: Vec<u8>,
    tail: std::collections::VecDeque<u8>,
    total_bytes: usize,
}

impl HeadTailBuffer {
    fn new(limit: usize) -> Self {
        let head_cap = limit / 3;
        let tail_cap = limit.saturating_sub(head_cap);
        Self {
            limit,
            head_cap,
            tail_cap,
            head: Vec::new(),
            tail: std::collections::VecDeque::new(),
            total_bytes: 0,
        }
    }

    fn push(&mut self, mut slice: &[u8]) {
        self.total_bytes = self.total_bytes.saturating_add(slice.len());
        if self.limit == 0 {
            return;
        }
        if self.head.len() < self.head_cap {
            let take = slice.len().min(self.head_cap - self.head.len());
            self.head.extend_from_slice(&slice[..take]);
            slice = &slice[take..];
        }
        if !slice.is_empty() && self.tail_cap > 0 {
            if slice.len() >= self.tail_cap {
                self.tail.clear();
                self.tail.extend(&slice[slice.len() - self.tail_cap..]);
            } else {
                let overflow = (self.tail.len() + slice.len()).saturating_sub(self.tail_cap);
                if overflow > 0 {
                    self.tail.drain(..overflow);
                }
                self.tail.extend(slice);
            }
        }
    }

    fn truncated(&self) -> bool {
        self.total_bytes > self.limit
    }

    fn into_bytes(self) -> Vec<u8> {
        if self.limit == 0 {
            return Vec::new();
        }
        if self.total_bytes <= self.limit {
            let mut assembled = Vec::with_capacity(self.head.len() + self.tail.len());
            assembled.extend_from_slice(&self.head);
            let (a, b) = self.tail.as_slices();
            assembled.extend_from_slice(a);
            assembled.extend_from_slice(b);
            return assembled;
        }
        let omitted = self.total_bytes.saturating_sub(self.limit);
        let marker = format!("\n...[{} bytes omitted]...\n", omitted);
        let marker_bytes = marker.as_bytes();
        let mut assembled = Vec::with_capacity(self.limit);
        if marker_bytes.len() >= self.limit {
            assembled.extend_from_slice(&marker_bytes[..self.limit]);
        } else {
            let head_keep = self
                .head
                .len()
                .min(self.head_cap.min(self.limit - marker_bytes.len()));
            let tail_keep = self.limit - head_keep - marker_bytes.len();
            assembled.extend_from_slice(&self.head[..head_keep]);
            assembled.extend_from_slice(marker_bytes);
            let skip = self.tail.len().saturating_sub(tail_keep);
            for &byte in self.tail.iter().skip(skip).take(tail_keep) {
                assembled.push(byte);
            }
        }
        assembled
    }
}

async fn capture_into_head_tail(
    mut stream: impl AsyncRead + Unpin,
    buffer: &mut HeadTailBuffer,
) -> std::io::Result<bool> {
    let mut chunk = [0u8; 4096];
    loop {
        let size = stream.read(&mut chunk).await?;
        if size == 0 {
            break;
        }
        buffer.push(&chunk[..size]);
    }
    Ok(buffer.truncated())
}

#[cfg(test)]
async fn capture_head_tail(
    stream: impl AsyncRead + Unpin,
    limit: usize,
    bytes: &mut Vec<u8>,
) -> std::io::Result<bool> {
    let mut buf = HeadTailBuffer::new(limit);
    let truncated = capture_into_head_tail(stream, &mut buf).await?;
    *bytes = buf.into_bytes();
    Ok(truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bounded_capture_drains_an_oversized_stream() -> std::io::Result<()> {
        let limit = 512 * 1024;
        let mut input = tokio::io::repeat(42).take(16 * 1024 * 1024);
        let mut bytes = Vec::new();
        let truncated = capture(&mut input, limit, &mut bytes).await?;
        assert!(truncated);
        assert_eq!(input.limit(), 0);
        assert_eq!(bytes.len(), limit);
        assert_eq!(bytes.capacity(), limit);
        Ok(())
    }

    #[tokio::test]
    async fn head_tail_capture_preserves_beginning_and_trailing_errors() -> std::io::Result<()> {
        let mut log = String::from("HEADER: starting build\n");
        for i in 0..4000 {
            log.push_str(&format!("compiling module {i:04} with verbose diagnostics...\n"));
        }
        log.push_str("error[E0425]: cannot find value `foo` in this scope\nBUILD FAILED\n");

        let mut bytes = Vec::new();
        let limit = 4096;
        let truncated = capture_head_tail(log.as_bytes(), limit, &mut bytes).await?;
        assert!(truncated);
        assert_eq!(bytes.len(), limit);
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.starts_with("HEADER: starting build\n"));
        assert!(text.contains("bytes omitted"));
        assert!(text.ends_with("error[E0425]: cannot find value `foo` in this scope\nBUILD FAILED\n"));
        Ok(())
    }
}
