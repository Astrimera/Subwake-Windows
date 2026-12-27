use super::*;
use crate::process::{self, ProcessTree};
use std::path::Path;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};

const FRAME: u64 = 32 * 1024 * 1024;

/// Both the Codex App Server and the Claude Agent SDK exchange newline-framed
/// JSON. Subwake owns only this pipe and its child, never the desktop window.
pub(super) struct Pipe {
    _child: Child,
    _tree: ProcessTree,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    partial: Vec<u8>,
}

impl Pipe {
    pub fn spawn(exe: &Path, cwd: &Path, args: &[&str]) -> Result<Self> {
        if !exe.is_absolute() || !exe.is_file() || !cwd.is_absolute() || !cwd.is_dir() {
            return Err(Fault::conflict("未找到桌面后端或会话工作目录。"));
        }
        let mut cmd = process::command(exe);
        cmd.current_dir(cwd)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        // Keep the installed app's login and network environment. Never
        // substitute a Subwake provider, shell command or worker env variable.
        for key in [
            "SystemDrive",
            "ComSpec",
            "COMPUTERNAME",
            "USERNAME",
            "USERDOMAIN",
            "PROCESSOR_ARCHITECTURE",
            "NUMBER_OF_PROCESSORS",
            "ProgramFiles",
            "ProgramData",
            "HOMEDRIVE",
            "HOMEPATH",
            "HTTPS_PROXY",
            "HTTP_PROXY",
            "ALL_PROXY",
            "NO_PROXY",
            "SSL_CERT_FILE",
            "NODE_EXTRA_CA_CERTS",
            "CODEX_HOME",
            "CLAUDE_CONFIG_DIR",
        ] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        Self::from_command(cmd)
    }

    pub(super) fn from_command(mut cmd: tokio::process::Command) -> Result<Self> {
        let (mut child, tree) = process::spawn(&mut cmd)
            .map_err(|_| Fault::conflict("无法启动桌面后端，请检查应用是否已安装或更新。"))?;
        let stdin = child.stdin.take().ok_or_else(unsupported)?;
        let stdout = BufReader::new(child.stdout.take().ok_or_else(unsupported)?);
        Ok(Self {
            _child: child,
            _tree: tree,
            stdin,
            stdout,
            partial: Vec::new(),
        })
    }

    pub async fn write(&mut self, data: Value) -> Result<()> {
        let mut line = serde_json::to_vec(&data).map_err(|_| unsupported())?;
        line.push(b'\n');
        self.stdin.write_all(&line).await.map_err(|_| uncertain())?;
        self.stdin.flush().await.map_err(|_| uncertain())
    }

    pub async fn read(&mut self) -> Result<Value> {
        loop {
            // A steer can interrupt the read in the middle of a UTF-8 frame.
            let size = (&mut self.stdout)
                .take((FRAME + 1).saturating_sub(self.partial.len() as u64))
                .read_until(b'\n', &mut self.partial)
                .await
                .map_err(|_| closed())?;
            if size == 0 {
                return Err(closed());
            }
            let line = std::mem::take(&mut self.partial);
            if line.len() as u64 > FRAME {
                return Err(Fault::conflict(
                    "桌面后端返回的单条记录过大，请缩小历史范围。",
                ));
            }
            if !line.iter().all(u8::is_ascii_whitespace) {
                return serde_json::from_slice(&line)
                    .map_err(|_| Fault::conflict("桌面后端协议格式不兼容。"));
            }
        }
    }
}

fn closed() -> Fault {
    Fault::conflict("桌面后端连接已断开，请核对原会话和登录状态。")
}
