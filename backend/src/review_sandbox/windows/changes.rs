use crate::error::{Fault, Result};
use crate::files::{Directory, patch, paths, workspace};
use crate::store::FileEditRecord;
use crate::types::digest;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, GetFileInformationByHandle,
};

#[derive(Default)]
pub(super) struct Manifest {
    pub(super) files: BTreeMap<PathBuf, String>,
    pub(super) directories: BTreeSet<PathBuf>,
}
const LIMIT: usize = 512 * 1024 * 1024;

// Only copy regular file bytes back. Never mirror ACLs, reparse points, or links
// from a directory the sandbox controlled. Every destination is pinned and checked
// against its original digest before committing or rolling back a mutation.
pub(super) fn commit(
    root: &Path,
    work: &Path,
    mut baseline: Manifest,
    cancel: &CancellationToken,
) -> Result<()> {
    let mut pending = vec![PathBuf::new()];
    let mut records = Vec::new();
    let mut new_dirs = Vec::new();
    let mut remaining = LIMIT;
    let mut entries = 0;
    while let Some(relative) = pending.pop() {
        let parent = Directory::pin(work, &work.join(&relative), false)?;
        for item in std::fs::read_dir(parent.path()).map_err(Fault::internal)? {
            super::ensure_active(cancel)?;
            let item = item.map_err(Fault::internal)?;
            entries += 1;
            if entries > 50_000 {
                return Err(Fault::invalid("sandbox workspace exceeds the entry limit"));
            }
            let rel = relative.join(item.file_name());
            let meta = std::fs::symlink_metadata(item.path()).map_err(Fault::internal)?;
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(Fault::invalid(
                    "sandbox workspace contains an unsupported link",
                ));
            }
            if meta.is_dir() {
                if baseline.files.contains_key(&rel) {
                    return Err(Fault::invalid(
                        "sandbox cannot replace a file with a directory",
                    ));
                }
                if !baseline.directories.remove(&rel) {
                    new_dirs.push(rel.clone());
                }
                pending.push(rel);
                continue;
            }
            let file = parent.open_file(&item.file_name())?;
            let mut info = BY_HANDLE_FILE_INFORMATION::default();
            if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
                || info.nNumberOfLinks != 1
            {
                return Err(Fault::invalid(
                    "sandbox workspace file identity could not be verified",
                ));
            }
            if meta.len() > remaining as u64 {
                return Err(Fault::invalid("sandbox workspace exceeds the byte limit"));
            }
            let mut bytes = Vec::new();
            file.take(remaining as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(Fault::internal)?;
            remaining = remaining
                .checked_sub(bytes.len())
                .ok_or_else(|| Fault::invalid("sandbox workspace exceeds the byte limit"))?;
            if baseline.directories.contains(&rel) {
                return Err(Fault::invalid(
                    "sandbox cannot replace a directory with a file",
                ));
            }
            let original = baseline.files.remove(&rel);
            if original.as_ref() != Some(&digest(&bytes)) {
                records.push(transition(root, &rel, original.as_deref(), Some(bytes))?);
            }
        }
    }
    for (rel, original) in baseline.files {
        super::ensure_active(cancel)?;
        records.push(transition(root, &rel, Some(&original), None)?);
    }
    let _guard = crate::files::workspace_write_guard();
    super::ensure_active(cancel)?;
    new_dirs.sort_by_key(|p| p.components().count());
    let mut removed = Vec::new();
    let mut created = Vec::new();
    let mut files_applied = false;
    let result = (|| {
        for dir in new_dirs {
            super::ensure_active(cancel)?;
            change_directory(root, &dir, true)?;
            created.push(dir);
        }
        patch::apply_changes_checked_locked(root, &records, || super::ensure_active(cancel))?;
        files_applied = true;
        let mut obsolete: Vec<_> = baseline.directories.into_iter().collect();
        obsolete.sort_by_key(|p| std::cmp::Reverse(p.components().count()));
        for dir in obsolete {
            super::ensure_active(cancel)?;
            change_directory(root, &dir, false)?;
            removed.push(dir);
        }
        super::ensure_active(cancel)
    })();
    if let Err(mut error) = result {
        for dir in removed.iter().rev() {
            if let Err(e) = change_directory(root, dir, true) {
                error = Fault::conflict(format!("{error}; directory rollback: {e}"));
            }
        }
        if files_applied {
            error = patch::rollback_changes(root, &records, error);
        }
        for dir in created.iter().rev() {
            if let Err(e) = change_directory(root, dir, false) {
                error = Fault::conflict(format!("{error}; directory rollback: {e}"));
            }
        }
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_user_edits_are_preserved() -> anyhow::Result<()> {
        let project = tempfile::tempdir()?;
        let result = tempfile::tempdir()?;
        let root = dunce::canonicalize(project.path())?;
        let work = dunce::canonicalize(result.path())?;
        let mut baseline = Manifest::default();
        baseline
            .files
            .insert(PathBuf::from("a.txt"), digest(b"initial"));
        baseline
            .files
            .insert(PathBuf::from("b.txt"), digest(b"initial"));
        std::fs::write(root.join("a.txt"), b"initial")?;
        std::fs::write(root.join("b.txt"), b"user")?;
        std::fs::write(work.join("a.txt"), b"agent")?;
        std::fs::write(work.join("b.txt"), b"agent")?;
        assert!(commit(&root, &work, baseline, &CancellationToken::new()).is_err());
        assert_eq!(std::fs::read(root.join("a.txt"))?, b"initial");
        assert_eq!(std::fs::read(root.join("b.txt"))?, b"user");
        Ok(())
    }
}

fn change_directory(root: &Path, rel: &Path, create: bool) -> Result<()> {
    let rel = paths::relative(
        rel.to_str()
            .ok_or_else(|| Fault::invalid("invalid sandbox directory name"))?,
    )?;
    let destination = root.join(rel);
    let parent = Directory::pin(
        root,
        destination
            .parent()
            .ok_or_else(|| Fault::invalid("invalid sandbox directory"))?,
        false,
    )?;
    let target = parent.child(
        destination
            .file_name()
            .ok_or_else(|| Fault::invalid("invalid sandbox directory"))?,
    );
    if create {
        std::fs::create_dir(target)
    } else {
        std::fs::remove_dir(target)
    }
    .map_err(Fault::internal)
}

fn transition(
    root: &Path,
    rel: &Path,
    expected: Option<&str>,
    after: Option<Vec<u8>>,
) -> Result<FileEditRecord> {
    let name = paths::relative(
        rel.to_str()
            .ok_or_else(|| Fault::invalid("invalid sandbox workspace filename"))?,
    )?;
    let before = if let Some(expected) = expected {
        let bytes = workspace::read_scoped(root, &root.join(&name), LIMIT)?;
        if digest(&bytes) != expected {
            return Err(Fault::conflict(format!(
                "workspace file changed during command: {name}"
            )));
        }
        Some(bytes)
    } else {
        None
    };
    Ok(FileEditRecord {
        rel_path: name,
        action: if after.is_none() {
            "delete"
        } else if before.is_none() {
            "add"
        } else {
            "update"
        }
        .to_owned(),
        before,
        after,
    })
}
