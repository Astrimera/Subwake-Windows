use super::{FileSnapshotRow, Store};
use crate::error::{Fault, Result};
use crate::files::{Directory, paths};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

struct Change {
    root: PathBuf,
    path: String,
    before: Option<String>,
    after: Option<String>,
}

impl Change {
    fn current(&self) -> Result<Option<String>> {
        let target = self.root.join(&self.path);
        match std::fs::symlink_metadata(&target) {
            Ok(meta) if meta.is_file() => {}
            Ok(_) => {
                return Err(Fault::conflict(format!(
                    "expected a regular file: {}",
                    self.path
                )));
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(Fault::internal(e)),
        }
        let dir = Directory::pin(&self.root, target.parent().unwrap(), false)?;
        let mut file = dir.open_file(target.file_name().unwrap())?;
        let mut hash = Sha256::new();
        io::copy(&mut file, &mut hash).map_err(Fault::internal)?;
        Ok(Some(format!("{:x}", hash.finalize())))
    }

    fn set(&self, store: &Store, expected: &Option<String>, want: &Option<String>) -> Result<()> {
        let target = self.root.join(&self.path);
        let dir = Directory::pin(&self.root, target.parent().unwrap(), want.is_some())?;
        let name = target.file_name().unwrap();
        let staged = if let Some(sha) = want {
            let bytes = store.read_snapshot_blob(sha)?;
            let mut tmp = tempfile::NamedTempFile::new_in(dir.path()).map_err(Fault::internal)?;
            tmp.write_all(&bytes).map_err(Fault::internal)?;
            if expected.is_some() {
                let permissions = dir
                    .open_file(name)?
                    .metadata()
                    .map_err(Fault::internal)?
                    .permissions();
                tmp.as_file()
                    .set_permissions(permissions)
                    .map_err(Fault::internal)?;
            }
            tmp.as_file().sync_all().map_err(Fault::internal)?;
            Some(tmp)
        } else {
            None
        };
        dir.verify()?;
        if self.current()? != *expected {
            return Err(Fault::conflict(format!(
                "file changed during rewind: {}",
                self.path
            )));
        }
        if let Some(tmp) = staged {
            if expected.is_none() {
                tmp.persist_noclobber(dir.child(name))
                    .map_err(|e| Fault::internal(e.error))?;
            } else {
                tmp.persist(dir.child(name))
                    .map_err(|e| Fault::internal(e.error))?;
            }
        } else {
            std::fs::remove_file(dir.child(name)).map_err(Fault::internal)?;
        }
        Ok(())
    }
}

/// SQLite retains both sides of each change until commit. A retry can finish an
/// interrupted rewind when a file is already at its intended before-image.
pub(super) struct RestoreBatch<'a> {
    store: &'a Store,
    applied: Vec<Change>,
}

impl<'a> RestoreBatch<'a> {
    pub fn new(store: &'a Store) -> Self {
        Self {
            store,
            applied: vec![],
        }
    }

    pub fn apply(
        &mut self,
        snapshots: &[FileSnapshotRow],
        workspace: Option<&Path>,
        full_access: bool,
    ) -> Result<Vec<Value>> {
        let mut paths_to_restore = BTreeMap::new();
        for row in snapshots {
            let root = PathBuf::from(&row.workspace_root);
            if (!full_access && !workspace.is_some_and(|allowed| root.starts_with(allowed)))
                || dunce::canonicalize(&root).ok().as_deref() != Some(&root)
            {
                return Err(Fault::conflict(
                    "snapshot workspace changed or is no longer authorized",
                ));
            }
            let path = paths::relative(&row.rel_path)?;
            let edit = paths_to_restore
                .entry((root.clone(), path.clone()))
                .or_insert_with(|| Change {
                    root,
                    path,
                    before: row.before_sha256.clone(),
                    after: row.before_sha256.clone(),
                });
            if edit.after != row.before_sha256 {
                return Err(Fault::conflict(format!(
                    "another edit intervened between checkpoints for {}",
                    edit.path
                )));
            }
            edit.after.clone_from(&row.after_sha256);
        }

        // Check the entire batch and both recovery images before changing any file.
        for change in paths_to_restore.values() {
            for sha in [&change.before, &change.after].into_iter().flatten() {
                self.store.read_snapshot_blob(sha)?;
            }
            let current = change.current()?;
            if current != change.after && current != change.before {
                return Err(Fault::conflict(format!(
                    "file has subsequent edits: {}",
                    change.path
                )));
            }
        }
        let mut restored = Vec::new();
        for change in paths_to_restore.into_values() {
            restored.push(json!({"path":change.path,"action":if change.before.is_some() {"restored"} else {"removed_created"},"sha256":change.before}));
            if change.current()? != change.before {
                change.set(self.store, &change.after, &change.before)?;
                self.applied.push(change);
            }
        }
        Ok(restored)
    }

    pub fn commit(&mut self) {
        self.applied.clear();
    }
}

impl Drop for RestoreBatch<'_> {
    fn drop(&mut self) {
        for change in self.applied.drain(..).rev() {
            if let Err(e) = change.set(self.store, &change.before, &change.after) {
                tracing::warn!(path=%change.path, error=%e,"rewind interrupted; snapshots retained for recovery");
            }
        }
    }
}
