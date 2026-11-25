pub(crate) mod chats;

use crate::error::{Fault, Result};
use crate::files::workspace;
use std::path::{Path, PathBuf};

pub(crate) fn read_file(path: &Path, limit: usize) -> Result<(PathBuf, Vec<u8>)> {
    if !path.is_absolute() {
        return Err(Fault::invalid("choose an absolute import file path"));
    }
    let path = dunce::canonicalize(path).map_err(|_| Fault::missing("import file"))?;
    let root = path
        .parent()
        .ok_or_else(|| Fault::invalid("import file has no parent directory"))?;
    let bytes = workspace::read_scoped(root, &path, limit)?;
    Ok((path, bytes))
}

pub(crate) fn utf8(bytes: &[u8]) -> Result<&str> {
    std::str::from_utf8(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes))
        .map_err(|_| Fault::invalid("import file must be UTF-8"))
}
