use super::{guard::Directory, workspace};
use crate::error::{Fault, Result};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const FILES_LIMIT: usize = 256;
const BYTES_LIMIT: usize = 16 * 1024 * 1024;

pub(crate) struct Tree {
    pub files: Vec<(PathBuf, Vec<u8>)>,
    pub bytes: usize,
    entries: usize,
}

impl Tree {
    pub fn read(root: &Path) -> Result<Self> {
        let mut tree = Self {
            files: vec![],
            bytes: 0,
            entries: 0,
        };
        tree.visit(root, Path::new(""), 0)?;
        tree.files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        Ok(tree)
    }

    fn visit(&mut self, root: &Path, prefix: &Path, depth: usize) -> Result<()> {
        if depth > 12 {
            return Err(Fault::invalid(
                "skill resource nesting exceeds 12 directories",
            ));
        }
        let directory = Directory::pin(root, &root.join(prefix), false)?;
        let entries = std::fs::read_dir(directory.path())
            .map_err(|_| Fault::invalid("skill resource directory is unavailable"))?;
        for entry in entries {
            if self.entries >= FILES_LIMIT {
                return Err(Fault::invalid("skill exceeds 256 resource entries"));
            }
            self.entries += 1;
            let entry = entry.map_err(|_| Fault::invalid("skill resource cannot be read"))?;
            let kind = entry
                .file_type()
                .map_err(|_| Fault::invalid("skill resource type is unavailable"))?;
            let relative = prefix.join(entry.file_name());
            if relative.to_str().is_none() {
                return Err(Fault::invalid("skill resource path must be Unicode"));
            }
            if kind.is_dir() {
                self.visit(root, &relative, depth + 1)?;
            } else if kind.is_file() {
                let data =
                    workspace::read_scoped(root, &root.join(&relative), BYTES_LIMIT - self.bytes)?;
                self.bytes += data.len();
                self.files.push((relative, data));
            } else {
                return Err(Fault::invalid(
                    "skill resources must be regular files and directories",
                ));
            }
        }
        Ok(())
    }

    pub fn key(&self) -> String {
        let mut hasher = Sha256::new();
        hasher.update(b"subwake-managed-skill-v1\0");
        for (path, bytes) in &self.files {
            let name = path.to_string_lossy().replace('\\', "/");
            hasher.update((name.len() as u64).to_le_bytes());
            hasher.update(name.as_bytes());
            hasher.update((bytes.len() as u64).to_le_bytes());
            hasher.update(bytes);
        }
        format!("{:x}", hasher.finalize())
    }
}
