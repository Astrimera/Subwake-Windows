use super::{guard::Directory, paths};
use crate::error::{Fault, Result};
use crate::types::digest;
use serde_json::{Value, json};
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;

pub(super) fn open_regular(path: &Path) -> std::io::Result<File> {
    open_regular_for(path, false)
}

pub(super) fn check_writable(path: &Path) -> std::io::Result<()> {
    open_regular_for(path, true).map(drop)
}

fn open_regular_for(path: &Path, write: bool) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(!write).write(write);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };
        options
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE);
    }
    if !std::fs::symlink_metadata(path)?.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "expected a regular file",
        ));
    }
    options.open(path)
}

pub fn read_scoped(root: &Path, path: &Path, limit: usize) -> Result<Vec<u8>> {
    read_limited(open_scoped(root, path)?, limit)
}

/// Open the verified file handle so callers can stream without reopening a path.
pub(crate) fn open_scoped(root: &Path, path: &Path) -> Result<File> {
    let name = path
        .file_name()
        .ok_or_else(|| Fault::invalid("expected a file path"))?;
    let directory = Directory::pin(root, path.parent().unwrap_or(root), false)?;
    directory.open_file(name)
}

fn read_limited(file: File, limit: usize) -> Result<Vec<u8>> {
    let metadata = file
        .metadata()
        .map_err(|_| Fault::invalid("file metadata is unavailable"))?;
    if !metadata.is_file() || metadata.len() > limit as u64 {
        return Err(Fault::invalid(
            "file is not regular or exceeds the read limit",
        ));
    }
    let mut data = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| Fault::invalid("file cannot be read"))?;
    if data.len() > limit {
        return Err(Fault::invalid("file exceeds the read limit"));
    }
    Ok(data)
}

pub fn read_text(root: &Path, path: &str, start: usize, count: usize) -> Result<Value> {
    let data = read_scoped(root, &paths::existing(root, path)?, 2 * 1024 * 1024)?;
    let text = std::str::from_utf8(&data).map_err(|_| Fault::invalid("file is not UTF-8 text"))?;
    let mut lines = Vec::new();
    let mut bytes = 0;
    for line in text
        .lines()
        .skip(start.saturating_sub(1))
        .take(count.clamp(1, 800))
    {
        bytes += line.len();
        if bytes > 64 * 1024 {
            break;
        }
        lines.push(line);
    }
    Ok(
        json!({"ok":true,"path":path,"start_line":start.max(1),"total_lines":text.lines().count(),
        "lines":lines,"sha256":digest(&data),"limited":bytes>64*1024}),
    )
}

pub fn list(root: &Path, path: Option<&str>) -> Result<Value> {
    let directory = match path {
        Some(path) => paths::existing(root, path)?,
        None => root.to_path_buf(),
    };
    let scoped = Directory::pin(root, &directory, false)?;
    let entries = std::fs::read_dir(scoped.path())
        .map_err(|_| Fault::invalid("workspace directory is unavailable"))?;
    let mut result = Vec::new();
    for entry in entries.take(401) {
        let entry = entry.map_err(Fault::internal)?;
        let relative = directory
            .join(entry.file_name())
            .strip_prefix(root)
            .map_err(Fault::internal)?
            .to_string_lossy()
            .replace('\\', "/");
        let kind = entry.file_type().map_err(Fault::internal)?;
        result.push((
            relative,
            if kind.is_dir() {
                "directory"
            } else if kind.is_symlink() {
                "symlink"
            } else {
                "file"
            },
        ));
    }
    let truncated = result.len() > 400;
    result.truncate(400);
    result.sort_unstable();
    Ok(
        json!({"ok":true,"entries":result.into_iter().map(|(path, kind)| json!({"path":path,"kind":kind})).collect::<Vec<_>>(),
        "truncated":truncated}),
    )
}

pub fn write_with_record(
    root: &Path,
    path: &str,
    text: &str,
    expected: Option<&str>,
) -> Result<(Value, crate::store::FileEditRecord)> {
    let _guard = super::workspace_write_guard();
    if text.len() > 2 * 1024 * 1024 {
        return Err(Fault::invalid("write exceeds 2 MiB"));
    }
    let rel = paths::relative(path)?;
    let destination = root.join(&rel);
    let name = destination
        .file_name()
        .ok_or_else(|| Fault::invalid("expected a file path"))?;
    let directory = Directory::pin(root, destination.parent().unwrap_or(root), true)?;
    let target = directory.child(name);
    let exists = match std::fs::symlink_metadata(&target) {
        Ok(metadata) if metadata.is_file() => true,
        Ok(_) => return Err(Fault::invalid("workspace write requires a regular file")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(Fault::internal(error)),
    };
    let mut before = None;
    if exists {
        let current = read_limited(directory.open_file(name)?, 2 * 1024 * 1024)?;
        if expected != Some(digest(&current).as_str()) {
            return Err(Fault::conflict(
                "read the existing file and send its sha256 for replacement",
            ));
        }
        before = Some(current);
        check_writable(&target)
            .map_err(|_| Fault::invalid("existing file is read-only"))?;
    } else if expected.is_some() {
        return Err(Fault::conflict("the file being replaced no longer exists"));
    }
    let mut staged = tempfile::NamedTempFile::new_in(directory.path()).map_err(Fault::internal)?;
    staged.write_all(text.as_bytes()).map_err(Fault::internal)?;
    if exists {
        staged
            .as_file()
            .set_permissions(
                directory
                    .open_file(name)?
                    .metadata()
                    .map_err(Fault::internal)?
                    .permissions(),
            )
            .map_err(Fault::internal)?;
    }
    staged.as_file().sync_all().map_err(Fault::internal)?;
    directory.verify()?;
    if exists {
        if expected
            != Some(digest(&read_limited(directory.open_file(name)?, 2 * 1024 * 1024)?).as_str())
        {
            return Err(Fault::conflict("file changed during save"));
        }
        staged
            .persist(&target)
            .map_err(|e| Fault::internal(e.error))?;
    } else {
        staged.persist_noclobber(&target).map_err(|e| {
            if e.error.kind() == std::io::ErrorKind::AlreadyExists {
                Fault::conflict("file was created concurrently")
            } else {
                Fault::internal(e.error)
            }
        })?;
    }
    let record = crate::store::FileEditRecord {
        rel_path: rel,
        action: if exists { "updated" } else { "added" }.into(),
        before,
        after: Some(text.as_bytes().to_vec()),
    };
    Ok((
        json!({"ok":true,"path":path,"sha256":digest(text.as_bytes())}),
        record,
    ))
}
