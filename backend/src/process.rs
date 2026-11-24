use crate::error::{Fault, Result};
use serde_json::{Value, json};
use std::path::Path;
use std::process::Stdio;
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

pub async fn shell(root: &Path, script: &str, seconds: u64) -> Result<Value> {
    #[cfg(windows)]
    let mut command = {
        let system = std::env::var_os("SystemRoot")
            .ok_or_else(|| Fault::invalid("SystemRoot is unavailable"))?;
        let powershell =
            std::path::PathBuf::from(system).join("System32/WindowsPowerShell/v1.0/powershell.exe");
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
    let (mut child, tree) = spawn(&mut command)?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| Fault::invalid("command stdout is unavailable"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| Fault::invalid("command stderr is unavailable"))?;
    let wait = async move {
        let result = child.wait().await;
        drop(tree);
        result
    };
    let result = tokio::time::timeout(Duration::from_secs(seconds.clamp(1, 600)), async {
        tokio::try_join!(wait, capture(stdout), capture(stderr))
    })
    .await;
    match result {
        Ok(Ok((status, stdout, stderr))) => {
            Ok(json!({"ok":status.success(),"exit_code":status.code(),
            "stdout":stdout.0,"stderr":stderr.0,"output_truncated":stdout.1 || stderr.1}))
        }
        Ok(Err(_)) => {
            Ok(json!({"ok":false,"error":"could not observe command exit","outcome_unknown":true}))
        }
        Err(_) => Ok(json!({"ok":false,"error":"command timed out","outcome_unknown":true})),
    }
}

async fn capture(mut stream: impl AsyncRead + Unpin) -> std::io::Result<(String, bool)> {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 4096];
    let mut truncated = false;
    loop {
        let size = stream.read(&mut chunk).await?;
        if size == 0 {
            break;
        }
        let keep = size.min(48 * 1024 - bytes.len());
        bytes.extend_from_slice(&chunk[..keep]);
        truncated |= keep < size;
    }
    Ok((String::from_utf8_lossy(&bytes).into_owned(), truncated))
}
