use crate::error::{Fault, Result};
use std::ffi::OsStr;
use std::fs::{File, OpenOptions};
use std::io;
use std::path::{Component, Path, PathBuf};

pub(super) struct Directory {
    handles: Vec<(File, PathBuf)>,
}

impl Directory {
    pub fn pin(root: &Path, directory: &Path, create: bool) -> Result<Self> {
        let relative = directory
            .strip_prefix(root)
            .map_err(|_| Fault::invalid("path leaves its registered directory"))?;
        let mut held = Self {
            handles: Vec::new(),
        };
        let mut logical = root.to_path_buf();
        held.handles
            .push((open_directory(root, root)?, logical.clone()));
        for part in relative.components() {
            let Component::Normal(name) = part else {
                return Err(Fault::invalid("invalid directory component"));
            };
            logical.push(name);
            let actual = held.child(name);
            if create {
                match std::fs::create_dir(&actual) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(Fault::internal(error)),
                }
            }
            held.handles
                .push((open_directory(&actual, &logical)?, logical.clone()));
        }
        Ok(held)
    }

    pub fn path(&self) -> PathBuf {
        let (directory, logical) = self.handles.last().expect("root directory is pinned");
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            let _ = logical;
            PathBuf::from(format!("/proc/self/fd/{}", directory.as_raw_fd()))
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = directory;
            logical.clone()
        }
    }

    pub fn child(&self, name: &OsStr) -> PathBuf {
        self.path().join(name)
    }

    pub fn verify(&self) -> Result<()> {
        for (handle, path) in &self.handles {
            verify_location(handle, path)?;
        }
        Ok(())
    }

    pub fn open_file(&self, name: &OsStr) -> Result<File> {
        self.verify()?;
        let file = super::workspace::open_regular(&self.child(name))
            .map_err(|_| Fault::invalid("regular file is unavailable"))?;
        verify_location(&file, &self.handles.last().unwrap().1.join(name))?;
        Ok(file)
    }
}

fn open_directory(actual: &Path, logical: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            FILE_SHARE_WRITE,
        };
        // A directory handle without FILE_SHARE_DELETE pins this path against rename/replacement.
        options
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE);
    }
    let handle = options
        .open(actual)
        .map_err(|_| Fault::invalid("directory could not be pinned"))?;
    if !handle.metadata().map_err(Fault::internal)?.is_dir() {
        return Err(Fault::invalid("expected a regular directory"));
    }
    verify_location(&handle, logical)?;
    Ok(handle)
}

#[cfg(windows)]
fn verify_location(file: &File, logical: &Path) -> Result<()> {
    use std::ffi::OsString;
    use std::os::windows::{ffi::OsStringExt, fs::MetadataExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, GetFinalPathNameByHandleW,
    };
    if file.metadata().map_err(Fault::internal)?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT
        != 0
    {
        return Err(Fault::invalid(
            "a filesystem link replaced the selected path",
        ));
    }
    let mut name = vec![0u16; 32768];
    // The handle and the output buffer stay valid for the duration of the call.
    let size = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            name.as_mut_ptr(),
            name.len() as u32,
            0,
        )
    } as usize;
    if size == 0 || size >= name.len() {
        return Err(Fault::invalid(
            "the opened filesystem path cannot be verified",
        ));
    }
    let opened = PathBuf::from(OsString::from_wide(&name[..size]));
    check_path(dunce::simplified(&opened), logical)
}

#[cfg(target_os = "linux")]
fn verify_location(file: &File, logical: &Path) -> Result<()> {
    use std::os::fd::AsRawFd;
    let opened = std::fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))
        .map_err(|_| Fault::invalid("the opened filesystem path cannot be verified"))?;
    check_path(&opened, logical)
}

#[cfg(all(unix, not(target_os = "linux")))]
fn verify_location(file: &File, logical: &Path) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    let actual = file.metadata().map_err(Fault::internal)?;
    let current = std::fs::symlink_metadata(logical).map_err(Fault::internal)?;
    if current.ino() != actual.ino() || current.dev() != actual.dev() {
        return Err(Fault::conflict("filesystem location changed during access"));
    }
    check_path(
        &dunce::canonicalize(logical).map_err(Fault::internal)?,
        logical,
    )
}

fn check_path(actual: &Path, expected: &Path) -> Result<()> {
    if actual != expected {
        return Err(Fault::conflict("filesystem location changed during access"));
    }
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn directory_handle_blocks_rename_while_a_file_is_opened() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = dunce::canonicalize(temp.path())?;
        let child = root.join("original");
        let moved = root.join("moved");
        std::fs::create_dir(&child)?;
        std::fs::write(child.join("value.txt"), b"original")?;
        let directory = Directory::pin(&root, &child, false)?;
        assert!(std::fs::rename(&child, &moved).is_err());
        assert!(directory.open_file(OsStr::new("value.txt")).is_ok());
        drop(directory);
        std::fs::rename(&child, &moved)?;
        Ok(())
    }
}
