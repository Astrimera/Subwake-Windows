//! Apply permissions by handle. Setting the kernel object's DACL does not traverse a junction.
use crate::error::{Fault, Result};
use std::fs::{File, OpenOptions};
use std::io;
use std::os::windows::{
    fs::{MetadataExt, OpenOptionsExt},
    io::AsRawHandle,
};
use std::path::Path;
use std::ptr::null_mut;
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::{Authorization::*, *},
    Storage::FileSystem::*,
};

const MARK: &str = ".subwake-private-v1";
const OWNED_DIRS: &[&str] = &[
    "files",
    "backups",
    "skills",
    "snapshots",
    "qq-bridge",
    "computer-use-ultra",
    "worktrees",
    "tool_outputs",
    "review-scratch",
    "installed-plugins",
    "installed-skills",
    "installed-mcp",
];
fn data_entry(name: &str) -> bool {
    OWNED_DIRS.contains(&name)
        || matches!(
            name,
            MARK | ".subwake-owned-data"
                | ".im-endpoint-key"
                | "backend.lock"
                | "connection-v1.json"
                | "coordinator-profile.json"
                | "database-choice.txt"
                | "cancel-agents-on-quit"
                | "AGENTS.md"
                | "AGENTS.override.md"
                | "codex-config.toml"
        )
        || ["subwake.sqlite3", "codey.sqlite3"].iter().any(|base| {
            name.strip_prefix(base)
                .is_some_and(|suffix| matches!(suffix, "" | "-shm" | "-wal" | "-journal"))
        })
}

struct Local(*mut std::ffi::c_void);
impl Drop for Local {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.0);
        }
    }
}

struct Privacy {
    user: String,
    directory: Local,
    file: Local,
}
impl Privacy {
    fn new() -> Result<Self> {
        let user = crate::review_sandbox::current_user_sid()?;
        let descriptor = |flags: &str| -> Result<Local> {
            let rule = format!("D:P(A;{flags};FA;;;{user})(A;{flags};FA;;;SY)(A;{flags};FA;;;BA)");
            let wide: Vec<_> = rule.encode_utf16().chain(Some(0)).collect();
            let mut sd = null_mut();
            if unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    wide.as_ptr(),
                    SDDL_REVISION_1,
                    &mut sd,
                    null_mut(),
                )
            } == 0
            {
                return Err(Fault::internal(io::Error::last_os_error()));
            }
            Ok(Local(sd))
        };
        Ok(Self {
            directory: descriptor("OICI")?,
            file: descriptor("")?,
            user,
        })
    }

    fn open(&self, path: &Path) -> Result<(File, bool)> {
        let file = OpenOptions::new()
            .access_mode(READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
            .map_err(Fault::internal)?;
        let meta = file.metadata().map_err(Fault::internal)?;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(Fault::invalid("Subwake storage contains a reparse point"));
        }
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(Fault::internal(io::Error::last_os_error()));
        }
        if !meta.is_dir() && info.nNumberOfLinks != 1 {
            return Err(Fault::invalid(
                "Subwake storage contains a hard-linked file",
            ));
        }
        Ok((file, meta.is_dir()))
    }

    fn is_private(&self, file: &File) -> Result<bool> {
        let mut owner = null_mut();
        let mut sd = null_mut();
        let mut dacl = null_mut();
        let info = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
        let err = unsafe {
            GetSecurityInfo(
                file.as_raw_handle(),
                SE_FILE_OBJECT,
                info,
                &mut owner,
                null_mut(),
                &mut dacl,
                null_mut(),
                &mut sd,
            )
        };
        if err != 0 {
            return Err(Fault::internal(io::Error::from_raw_os_error(err as i32)));
        }
        let _sd = Local(sd);
        let sid = crate::review_sandbox::sid_string(owner)?;
        if sid != self.user && sid != "S-1-5-18" && sid != "S-1-5-32-544" {
            return Err(Fault::invalid("Subwake storage has an unexpected owner"));
        }
        if dacl.is_null() {
            return Ok(false);
        }
        for index in 0..unsafe { (*dacl).AceCount } {
            let mut ace = null_mut();
            if unsafe { GetAce(dacl, index.into(), &mut ace) } == 0 {
                return Err(Fault::internal(io::Error::last_os_error()));
            }
            // Only standard allow/deny ACEs are used for application-private storage.
            match unsafe { (*ace.cast::<ACE_HEADER>()).AceType } {
                1 => continue,
                0 => {
                    let sid = unsafe {
                        std::ptr::addr_of_mut!((*ace.cast::<ACCESS_ALLOWED_ACE>()).SidStart)
                    };
                    let trustee = crate::review_sandbox::sid_string(sid.cast())?;
                    if trustee != self.user && trustee != "S-1-5-18" && trustee != "S-1-5-32-544" {
                        return Ok(false);
                    }
                }
                _ => return Ok(false),
            }
        }
        Ok(true)
    }

    fn set(&self, file: &File, dir: bool) -> Result<()> {
        let target = if dir { &self.directory } else { &self.file };
        if unsafe {
            SetKernelObjectSecurity(
                file.as_raw_handle(),
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                target.0,
            )
        } == 0
        {
            return Err(Fault::internal(io::Error::last_os_error()));
        }
        Ok(())
    }

    fn tree(&self, path: &Path) -> Result<()> {
        let (file, dir) = self.open(path)?;
        self.is_private(&file)?;
        self.set(&file, dir)?;
        if dir {
            for item in std::fs::read_dir(path).map_err(Fault::internal)? {
                let item = item.map_err(Fault::internal)?;
                let attrs = std::fs::symlink_metadata(item.path())
                    .map_err(Fault::internal)?
                    .file_attributes();
                if attrs & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
                    self.tree(&item.path())?;
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn new_data_directory_is_private_and_its_parents_remain_pinned() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("parent").join("subwake");
        let handles = pin_data_directory(&root)?;
        let policy = Privacy::new()?;
        let (file, _) = policy.open(&root)?;
        assert!(policy.is_private(&file)?);
        assert!(!root.join(MARK).exists());
        prepare(&root)?;
        prepare(&root)?;
        let (marker, dir) = policy.open(&root.join(MARK))?;
        assert!(!dir && policy.is_private(&marker)?);
        drop(marker);
        let parent = root.parent().unwrap();
        let other = temp.path().join("renamed");
        assert!(std::fs::rename(parent, &other).is_err());
        drop(file);
        drop(handles);
        std::fs::rename(parent, other)?;
        Ok(())
    }

    #[test]
    fn known_data_files_and_new_children_are_private_after_migration() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = dunce::canonicalize(temp.path())?;
        let db = root.join("subwake.sqlite3");
        std::fs::write(&db, "fixture")?;
        prepare(&root)?;
        prepare(&root)?;
        let wal = root.join("subwake.sqlite3-wal");
        std::fs::write(&wal, "fixture")?;
        let security = Privacy::new()?;
        for path in [&root, &db, &wal] {
            let (f, _) = security.open(path)?;
            assert!(security.is_private(&f)?, "{}", path.display());
        }
        Ok(())
    }
}

/// Keep each directory entry stable from the drive root through backend shutdown.
pub(crate) fn pin_data_directory(path: &Path) -> Result<Vec<File>> {
    use std::os::windows::ffi::OsStrExt;
    let absolute = std::path::absolute(path).map_err(Fault::internal)?;
    if absolute.parent().is_none() {
        return Err(Fault::invalid(
            "select a dedicated data directory below the drive root",
        ));
    }
    let parents: Vec<_> = absolute.ancestors().collect();
    let mut handles = Vec::with_capacity(parents.len());
    let open = |p: &Path| {
        OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(p)
    };
    for dir in parents.into_iter().rev() {
        let handle = match open(dir) {
            Err(e) if e.kind() == io::ErrorKind::NotFound && dir.parent().is_some() => {
                let created = if dir == absolute {
                    let policy = Privacy::new()?;
                    let attrs = SECURITY_ATTRIBUTES {
                        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                        lpSecurityDescriptor: policy.directory.0,
                        bInheritHandle: 0,
                    };
                    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
                    if unsafe { CreateDirectoryW(wide.as_ptr(), &attrs) } == 0 {
                        Err(io::Error::last_os_error())
                    } else {
                        Ok(())
                    }
                } else {
                    std::fs::create_dir(dir)
                };
                if let Err(e) = created
                    && e.kind() != io::ErrorKind::AlreadyExists
                {
                    return Err(Fault::internal(e));
                }
                open(dir)
            }
            result => result,
        }
        .map_err(Fault::internal)?;
        let meta = handle.metadata().map_err(Fault::internal)?;
        if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(Fault::invalid(
                "data directory contains a link or a non-directory",
            ));
        }
        handles.push(handle);
    }
    Ok(handles)
}

pub(crate) fn prepare(root: &Path) -> Result<()> {
    if root.parent().is_none() {
        return Err(Fault::invalid(
            "select a dedicated data directory below the drive root",
        ));
    }
    let security = Privacy::new()?;
    let (parent, _) = security.open(root)?;
    let private = security.is_private(&parent)?;
    let entries = std::fs::read_dir(root)
        .map_err(Fault::internal)?
        .collect::<std::io::Result<Vec<_>>>()
        .map_err(Fault::internal)?;
    let dedicated = entries.is_empty()
        || (entries
            .iter()
            .all(|e| data_entry(&e.file_name().to_string_lossy()))
            && [
                "subwake.sqlite3",
                "codey.sqlite3",
                ".subwake-owned-data",
                "backend.lock",
                "qq-bridge",
                "coordinator-profile.json",
                MARK,
            ]
            .iter()
            .any(|name| root.join(name).exists()));
    if !dedicated && !private {
        return Err(Fault::invalid(
            "select a dedicated Subwake data directory; shared directory permissions are too broad",
        ));
    }
    if dedicated {
        security.set(&parent, true)?;
    }

    let marker = root.join(MARK);
    // A freshly pinned directory is private before it has a marker. Opening
    // an absent marker as a required file would log a spurious startup error.
    let migrated = private
        && entries.iter().any(|entry| entry.file_name() == MARK)
        && security
            .open(&marker)
            .ok()
            .is_some_and(|(file, dir)| !dir && security.is_private(&file).unwrap_or(false));
    for entry in entries {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name != MARK && data_entry(&name) && (!migrated || !OWNED_DIRS.contains(&name.as_ref()))
        {
            security.tree(&entry.path())?;
        }
    }
    if !migrated {
        // A pre-existing marker cannot grant trust to an insecure directory.
        let marker_file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&marker);
        if let Err(e) = marker_file
            && e.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(Fault::internal(e));
        }
        security.tree(&marker)?;
    }
    Ok(())
}
