//! Windows installers carry a versioned ripgrep outside the workspace.
//! Restricted shells get only the verified executable in their private stage.
use std::ffi::{OsStr, OsString};
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

// The x86_64-pc-windows-msvc executable from installer/stage-ripgrep.ps1.
const SHA256: &str = "a140ac0ec5346e6aa59e13bdb09f001237632bafcede54c13b885e08efcecf64";
const REPARSE_POINT: u32 = 0x400;

pub(crate) struct Bundled {
    dir: PathBuf,
    bytes: Vec<u8>,
    _pin: File,
}

impl Bundled {
    fn open(root: &Path) -> Option<Self> {
        let tools = root.join("tools");
        let dir = tools.join("ripgrep");
        let exe = dir.join("rg.exe");
        for path in [&tools, &dir, &exe] {
            if path.symlink_metadata().ok()?.file_attributes() & REPARSE_POINT != 0 {
                return None;
            }
        }
        let mut file = OpenOptions::new().read(true).share_mode(1).open(&exe).ok()?;
        let meta = file.metadata().ok()?;
        if !meta.is_file() || meta.len() != 4_074_496 {
            return None;
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        file.read_to_end(&mut bytes).ok()?;
        if crate::types::digest(&bytes) != SHA256 {
            return None;
        }
        Some(Self { dir, bytes, _pin: file })
    }

    pub(super) fn path_with_fallback(&self, path: Option<&OsStr>) -> Option<OsString> {
        let mut dirs: Vec<_> = path.into_iter().flat_map(std::env::split_paths).collect();
        if !dirs.contains(&self.dir) {
            dirs.push(self.dir.clone());
        }
        std::env::join_paths(dirs).ok()
    }

    pub(crate) fn stage(&self, root: &Path) -> std::io::Result<PathBuf> {
        let tools = root.join("tools");
        std::fs::create_dir(&tools)?;
        let exe = tools.join("rg.exe");
        std::fs::write(&exe, &self.bytes)?;
        Ok(exe)
    }
}

pub(crate) fn bundled() -> Option<&'static Bundled> {
    static TOOL: OnceLock<Option<Bundled>> = OnceLock::new();
    TOOL.get_or_init(|| Bundled::open(std::env::current_exe().ok()?.parent()?)).as_ref()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_a_shadow_executable_even_if_its_size_matches() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let tools = dir.path().join("tools/ripgrep");
        std::fs::create_dir_all(&tools)?;
        File::create(tools.join("rg.exe"))?.set_len(4_074_496)?;
        assert!(Bundled::open(dir.path()).is_none());
        Ok(())
    }
}
