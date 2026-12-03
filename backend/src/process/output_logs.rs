//! Disposable diagnostic snapshots. The same quota covers foreground and interactive commands.
mod redact;
pub(crate) use redact::{LogRedactor, sanitized};

use crate::error::{Fault, Result};
use crate::files::Directory;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

pub(crate) const FILE_BYTES: usize = 1024 * 1024;
const TOTAL_BYTES: u64 = 64 * 1024 * 1024;
const FILE_COUNT: usize = 256;
const RETENTION: Duration = Duration::from_secs(7 * 24 * 3600);
static WRITER: Mutex<()> = Mutex::new(());

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 128
        && key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

/// Remove only our two-level log files. Never descend into symlinks or junctions.
fn reclaim(root: &Path, reserve: u64, slots: usize, now: SystemTime) -> Result<()> {
    let dir = root.join("tool_outputs");
    if !dir.try_exists().map_err(Fault::internal)? {
        return Ok(());
    }
    let base = Directory::pin(root, &dir, false)?;
    let mut files = Vec::new();
    let mut total = 0u64;
    for group in std::fs::read_dir(base.path()).map_err(Fault::internal)? {
        let group = group.map_err(Fault::internal)?;
        if !group.file_type().map_err(Fault::internal)?.is_dir() {
            continue;
        }
        let group_path = dir.join(group.file_name());
        let Ok(holder) = Directory::pin(root, &group_path, false) else {
            continue;
        };
        for entry in std::fs::read_dir(holder.path()).map_err(Fault::internal)? {
            let entry = entry.map_err(Fault::internal)?;
            let name = entry.file_name();
            if Path::new(&name).extension().is_none_or(|ext| ext != "log")
                || !entry.file_type().map_err(Fault::internal)?.is_file()
            {
                continue;
            }
            let meta = entry.metadata().map_err(Fault::internal)?;
            let modified = meta.modified().map_err(Fault::internal)?;
            let size = meta.len();
            if size > FILE_BYTES as u64
                || now.duration_since(modified).unwrap_or_default() >= RETENTION
            {
                std::fs::remove_file(holder.child(&name)).map_err(Fault::internal)?;
            } else {
                total = total.saturating_add(size);
                files.push((modified, group_path.clone(), name, size));
            }
        }
        drop(holder);
        // Empty run directories also accumulate; remove_dir only succeeds if empty.
        let _ = std::fs::remove_dir(base.child(&group.file_name()));
    }
    files.sort_unstable_by_key(|file| file.0);
    let mut count = files.len();
    for (_, group, name, size) in files {
        if total.saturating_add(reserve) <= TOTAL_BYTES && count + slots <= FILE_COUNT {
            break;
        }
        let holder = Directory::pin(root, &group, false)?;
        std::fs::remove_file(holder.child(&name)).map_err(Fault::internal)?;
        total -= size;
        count -= 1;
    }
    Ok(())
}

pub(crate) fn cleanup(root: &Path) -> Result<()> {
    let _lock = WRITER.lock().map_err(Fault::internal)?;
    reclaim(root, 0, 0, SystemTime::now())
}

pub(crate) fn snapshot(root: &Path, scope: &str, key: &str, safe: &[u8]) -> Result<PathBuf> {
    if !valid_key(scope) || !valid_key(key) || safe.len() > FILE_BYTES {
        return Err(Fault::invalid("invalid diagnostic snapshot"));
    }
    let _lock = WRITER.lock().map_err(Fault::internal)?;
    reclaim(root, safe.len() as u64, 1, SystemTime::now())?;
    let group = root.join("tool_outputs").join(scope);
    let pinned = Directory::pin(root, &group, true)?;
    let name = format!("{key}.log");
    let mut temp = tempfile::Builder::new()
        .prefix("writing-")
        .suffix(".log")
        .tempfile_in(pinned.path())
        .map_err(Fault::internal)?;
    temp.write_all(safe).map_err(Fault::internal)?;
    pinned.verify()?;
    temp.persist(pinned.child(name.as_ref()))
        .map_err(Fault::internal)?;
    Ok(group.join(name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_expire_old_files_and_reclaim_space_across_runs() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = dunce::canonicalize(temp.path())?;
        let first = root.join("tool_outputs/first");
        std::fs::create_dir_all(&first)?;
        let now = SystemTime::now();
        let expired = first.join("expired.log");
        std::fs::File::create(&expired)?.set_modified(now - RETENTION)?;
        let big = first.join("legacy.log");
        std::fs::File::create(&big)?.set_len(FILE_BYTES as u64 + 1)?;
        let other = first.join("user.txt");
        std::fs::write(&other, "keep")?;
        for i in 0..TOTAL_BYTES / FILE_BYTES as u64 {
            std::fs::File::create(first.join(format!("{i}.log")))?.set_len(FILE_BYTES as u64)?;
        }
        let new = snapshot(&root, "second", "output", b"tested")?;
        assert_eq!(std::fs::read(new)?, b"tested");
        assert!(!expired.exists() && !big.exists());
        assert_eq!(std::fs::read(other)?, b"keep");
        let bytes: u64 = std::fs::read_dir(first)?
            .flatten()
            .filter(|f| f.path().extension().is_some_and(|x| x == "log"))
            .map(|f| f.metadata().unwrap().len())
            .sum();
        assert!(bytes + 6 <= TOTAL_BYTES);
        assert!(snapshot(&root, "../other", "x", b"text").is_err());
        Ok(())
    }

    #[test]
    fn split_credentials_are_removed_before_retention_or_truncation() {
        let mut r = LogRedactor::default();
        let mut out = Vec::new();
        for chunk in [
            b"start\nghp_".as_slice(),
            b"abcdefghijklmnopqrst\npass",
            b"word=short\n",
            b"-----BEGIN PRIVATE KEY-----\nopaque\n",
            b"-----END PRIVATE KEY-----\ncomplete",
        ] {
            r.push(chunk, &mut out);
        }
        r.flush(&mut out);
        assert_eq!(
            out,
            b"start\n[REDACTED]\n[REDACTED]\n[REDACTED]\n[REDACTED]\n[REDACTED]\ncomplete"
        );
    }
}
