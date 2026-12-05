use super::super::Mode;
use crate::error::{Fault, Result};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

pub(super) const NO_CONSOLE: u32 = 0x0800_0000;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct Identity {
    pub machine: String,
    pub session: u32,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Bootstrap {
    pub mode: Mode,
    pub token: String,
    pub host: Identity,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Hello {
    pub mode: Mode,
    pub token: String,
    pub identity: Identity,
    pub error: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Request {
    pub token: String,
    pub sequence: u64,
    pub args: Value,
    pub policy_revision: Option<String>,
    pub expires_at: i64,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Reply {
    pub token: String,
    pub sequence: u64,
    pub output: Value,
}

pub(super) fn read_json<T: DeserializeOwned>(path: &Path, limit: usize) -> Result<Option<T>> {
    // The replies folder may be writable by the guest. Open the file itself without following reparse points.
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(0x0020_0000)
        .open(path)
    {
        Ok(file) => file,
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::NotFound | ErrorKind::PermissionDenied
            ) || matches!(error.raw_os_error(), Some(32 | 33)) =>
        {
            return Ok(None);
        }
        Err(error) => return Err(Fault::internal(error)),
    };
    let metadata = file.metadata().map_err(Fault::internal)?;
    if !metadata.is_file()
        || metadata.file_attributes() & 0x400 != 0
        || metadata.len() > limit as u64
    {
        return Err(Fault::invalid("invalid computer session message"));
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(Fault::internal)?;
    if bytes.len() > limit {
        return Err(Fault::invalid("computer session message is too large"));
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| Fault::invalid("malformed computer session message"))
}

pub(super) fn write_json<T: Serialize>(
    directory: &Path,
    filename: &str,
    value: &T,
) -> anyhow::Result<()> {
    let bytes = serde_json::to_vec(value)?;
    // Sandbox drive redirection can hold a destination handle open during rename.
    // Messages are immutable and sequence-named. Readers wait for the exclusive writer to close.
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .share_mode(0)
        .open(directory.join(filename))?;
    output.write_all(&bytes)?;
    Ok(())
}

pub(super) fn next_request(
    directory: &Path,
    completed: u64,
) -> anyhow::Result<Option<(u64, PathBuf)>> {
    let mut next = None;
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(sequence) = name
            .to_str()
            .and_then(|name| name.strip_prefix("request-"))
            .and_then(|number| number.strip_suffix(".json"))
            .filter(|number| number.len() == 16)
            .and_then(|number| u64::from_str_radix(number, 16).ok())
            .filter(|sequence| *sequence > completed)
        else {
            continue;
        };
        if next.as_ref().is_none_or(|(found, _)| *found < sequence) {
            next = Some((sequence, entry.path()));
        }
    }
    Ok(next)
}

pub(super) struct Pending(pub PathBuf);

impl Drop for Pending {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
