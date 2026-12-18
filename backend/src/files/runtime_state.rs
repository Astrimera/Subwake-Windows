use std::io;
use std::path::Path;
use tempfile::NamedTempFile;

/// Atomically publish a runtime-owned state file. A short-lived reader on
/// Windows may temporarily disallow replacing the destination. Never delete
/// the old file, and never retry writes to a user workspace here.
pub(crate) fn persist_state(mut file: NamedTempFile, path: &Path) -> io::Result<()> {
    file.as_file().sync_all()?;
    let mut delays = [5, 15, 35, 75, 120].into_iter();
    loop {
        match file.persist(path) {
            Ok(_) => return Ok(()),
            Err(error) => {
                if cfg!(windows)
                    && matches!(error.error.raw_os_error(), Some(5 | 32 | 33))
                    && let Some(ms) = delays.next()
                {
                    file = error.file;
                    std::thread::sleep(std::time::Duration::from_millis(ms));
                } else {
                    return Err(error.error);
                }
            }
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::os::windows::fs::OpenOptionsExt;
    use std::time::Duration;

    #[test]
    fn persist_state_tolerates_brief_windows_locks_and_preserves_a_locked_file() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("policy.json");
        fs::write(&path, "original")?;
        // A reader without FILE_SHARE_DELETE forces replacement to fail.
        let reader = OpenOptions::new().read(true).share_mode(1).open(&path)?;
        let mut blocked = NamedTempFile::new_in(dir.path())?;
        blocked.write_all(b"blocked")?;
        assert!(persist_state(blocked, &path).is_err());
        assert_eq!(fs::read_to_string(&path)?, "original");
        let mut next = NamedTempFile::new_in(dir.path())?;
        next.write_all(b"new")?;
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(32));
            drop(reader);
        });
        persist_state(next, &path)?;
        release.join().unwrap();
        assert_eq!(fs::read_to_string(&path)?, "new");
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        Ok(())
    }
}
