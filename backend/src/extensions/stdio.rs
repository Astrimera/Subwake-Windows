use crate::error::{Fault, Result};
use crate::process::{self, ProcessTree};
use crate::provider::secret;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};

pub(super) const CLOSED: &str = "mcp_stdio_closed";

pub struct StdioPeer {
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    _tree: ProcessTree,
    _child: Child,
}

impl StdioPeer {
    pub fn start(
        executable: &str,
        args: &[String],
        env: &BTreeMap<String, String>,
        cwd: Option<&Path>,
    ) -> Result<Self> {
        let mut command = process::command(executable);
        command
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(cwd) = cwd {
            command.current_dir(cwd);
        }
        for (key, name) in env {
            command.env(key, secret::read_env(name)?);
        }
        let (mut child, tree) = process::spawn(&mut command)?;
        let input = child
            .stdin
            .take()
            .ok_or_else(|| Fault::upstream("MCP stdin is unavailable"))?;
        let output = child
            .stdout
            .take()
            .ok_or_else(|| Fault::upstream("MCP stdout is unavailable"))?;
        Ok(Self {
            input,
            output: BufReader::new(output),
            _tree: tree,
            _child: child,
        })
    }

    pub async fn send(&mut self, message: &Value) -> Result<()> {
        let mut bytes = serde_json::to_vec(message)?;
        bytes.push(b'\n');
        self.input
            .write_all(&bytes)
            .await
            .map_err(|_| Fault::upstream("could not write to MCP process"))?;
        self.input
            .flush()
            .await
            .map_err(|_| Fault::upstream("could not flush MCP process"))
    }

    pub async fn receive(&mut self) -> Result<Value> {
        let mut line = Vec::new();
        loop {
            let buffer = self
                .output
                .fill_buf()
                .await
                .map_err(|_| Fault::upstream("could not read MCP process"))?;
            if buffer.is_empty() {
                return Err(Fault::new(
                    axum::http::StatusCode::BAD_GATEWAY,
                    CLOSED,
                    "MCP process ended before the reply",
                ));
            }
            let end = buffer.iter().position(|byte| *byte == b'\n');
            let read = end.map_or(buffer.len(), |i| i + 1);
            if line.len() + read > 4 * 1024 * 1024 {
                return Err(Fault::upstream("MCP message is too large"));
            }
            line.extend_from_slice(&buffer[..read]);
            self.output.consume(read);
            if end.is_some() {
                break;
            }
        }
        serde_json::from_slice(&line)
            .map_err(|_| Fault::upstream("MCP process returned invalid JSON-RPC"))
    }
}
