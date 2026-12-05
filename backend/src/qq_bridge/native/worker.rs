use crate::error::{Fault, Result};
use tokio::process::{Child, ChildStdin, Command};

#[cfg(windows)]
pub(super) async fn spawn(
    command: &mut Command,
) -> Result<(
    Child,
    ChildStdin,
    tokio::net::windows::named_pipe::NamedPipeServer,
)> {
    use std::{io, os::windows::io::AsRawHandle, time::Duration};
    use tokio::net::windows::named_pipe::ServerOptions;
    use windows_sys::Win32::System::Pipes::GetNamedPipeClientProcessId;

    // The SDK also uses stdout for diagnostics. Only driver frames use this pipe.
    let name = format!(r"\\.\pipe\Subwake.Qq.{}", uuid::Uuid::new_v4());
    let output = ServerOptions::new()
        .first_pipe_instance(true)
        .reject_remote_clients(true)
        .create(&name)
        .map_err(Fault::internal)?;
    command.arg(name).creation_flags(0x0800_0000);
    let mut child = command.spawn().map_err(Fault::internal)?;
    let expected_pid = child
        .id()
        .ok_or_else(|| Fault::internal("QQ 连接器缺少进程标识"))?;
    // Child::wait closes stdin if the handle is still owned by Child.
    let input = child
        .stdin
        .take()
        .ok_or_else(|| Fault::internal("QQ 输入管道不可用"))?;

    tokio::select! {
        connected = tokio::time::timeout(Duration::from_secs(10), output.connect()) => {
            connected
                .map_err(|_| Fault::upstream("原生 QQ 通信通道连接超时"))?
                .map_err(Fault::internal)?;
        }
        exited = child.wait() => {
            let status = exited.map_err(Fault::internal)?;
            return Err(Fault::upstream(format!("原生 QQ 连接器在建立通信前退出：{status}")));
        }
    }

    let mut peer_pid = 0;
    if unsafe { GetNamedPipeClientProcessId(output.as_raw_handle(), &mut peer_pid) } == 0 {
        return Err(Fault::internal(io::Error::last_os_error()));
    }
    if peer_pid != expected_pid {
        return Err(Fault::invalid("原生 QQ 通信通道连接进程不匹配"));
    }
    Ok((child, input, output))
}

#[cfg(not(windows))]
pub(super) async fn spawn(_: &mut Command) -> Result<(Child, ChildStdin, tokio::io::Empty)> {
    Err(Fault::invalid("原生 QQ 连接器目前支持 Windows x64"))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::{process::Stdio, time::Duration};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    #[tokio::test]
    async fn worker_pipe_retains_stdin_and_carries_only_protocol_output() -> anyhow::Result<()> {
        let fixture = tempfile::tempdir()?;
        let script = fixture.path().join("worker.ps1");
        std::fs::write(
            &script,
            r#"
param([string]$Endpoint)
$ErrorActionPreference = 'Stop'
$name = $Endpoint.Substring('\\.\pipe\'.Length)
$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $name, [IO.Pipes.PipeDirection]::InOut)
$pipe.Connect(3000)
try {
    [Console]::WriteLine('diagnostic output')
    $writer = [IO.StreamWriter]::new($pipe, [Text.UTF8Encoding]::new($false))
    $writer.WriteLine([Console]::ReadLine())
    $writer.Flush()
} finally {
    $pipe.Dispose()
}
"#,
        )?;
        let shell =
            crate::process::windows_system_dir()?.join(r"WindowsPowerShell\v1.0\powershell.exe");
        let mut cmd = Command::new(shell);
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(script)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);

        let (mut child, mut input, output) = spawn(&mut cmd).await?;
        input.write_all(b"protocol fixture\n").await?;
        let mut lines = BufReader::new(output).lines();
        let line = tokio::time::timeout(Duration::from_secs(5), lines.next_line()).await??;
        assert_eq!(line.as_deref(), Some("protocol fixture"));
        assert!(
            tokio::time::timeout(Duration::from_secs(5), child.wait())
                .await??
                .success()
        );
        Ok(())
    }
}
