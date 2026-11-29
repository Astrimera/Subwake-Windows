use super::paths::absolute_directory;
use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::Project;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const ENTRY_LIMIT: usize = 6_000;
const RESULT_LIMIT: usize = 32;
const SEARCH_TIME: Duration = Duration::from_secs(2);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FolderSearch {
    within: Option<String>,
    query: Option<String>,
}

impl Store {
    pub(crate) async fn find_project_folders(&self, request: FolderSearch) -> Result<Value> {
        let storage = self.root.clone();
        let registered = if request.within.is_none() {
            self.projects().await?
        } else {
            vec![]
        };
        tokio::task::spawn_blocking(move || find(request, &storage, &registered))
            .await
            .map_err(Fault::internal)?
    }
}

fn find(request: FolderSearch, storage: &Path, registered: &[Project]) -> Result<Value> {
    let query = request.query.as_deref().unwrap_or("").trim().to_lowercase();
    if query.len() > 1024 || query.contains(['/', '\\', '\0']) {
        return Err(Fault::invalid(
            "search by folder name, or put an absolute path in within",
        ));
    }
    let explicit = request.within.is_some();
    let roots = match request.within {
        Some(root) => {
            let path = absolute_directory(&root)?;
            if path.starts_with(storage) {
                return Err(Fault::invalid("select a folder outside Subwake storage"));
            }
            vec![path]
        }
        None => default_roots(storage, registered),
    };
    let max_depth = if query.is_empty() { 1 } else { 4 };
    let mut queue: VecDeque<_> = roots.iter().cloned().map(|root| (root, 1)).collect();
    let mut scanned = HashSet::new();
    let mut seen = HashSet::new();
    let mut matches = vec![];
    let mut inspected = 0;
    let mut truncated = false;
    let started = Instant::now();
    'search: while let Some((path, depth)) = queue.pop_front() {
        if started.elapsed() >= SEARCH_TIME {
            truncated = true;
            break;
        }
        if !scanned.insert(path.clone()) {
            continue;
        }
        let entries = match fs::read_dir(&path) {
            Ok(entries) => entries,
            Err(_) if explicit && depth == 1 => {
                return Err(Fault::invalid("cannot list the selected directory"));
            }
            Err(_) => continue,
        };
        for entry in entries {
            if inspected >= ENTRY_LIMIT || started.elapsed() >= SEARCH_TIME {
                truncated = true;
                break 'search;
            }
            inspected += 1;
            let Ok(entry) = entry else { continue };
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let name = name.to_lowercase();
            if name.starts_with(['.', '$'])
                || matches!(
                    name.as_str(),
                    "appdata" | "node_modules" | "system volume information"
                )
                || path.starts_with(storage)
                || path.to_str().is_none()
                || !directory_entry(&entry)
                || !seen.insert(path.clone())
            {
                continue;
            }
            if !storage.starts_with(&path) && name.contains(&query) {
                matches.push((name != query, depth, path.clone()));
            }
            if depth < max_depth {
                queue.push_back((path, depth + 1));
            }
        }
    }
    matches.sort_unstable();
    truncated |= matches.len() > RESULT_LIMIT;
    let folders: Vec<_> = matches.into_iter().take(RESULT_LIMIT).map(|(_, _, path)| {
        json!({"path":path,"name":path.file_name().and_then(|name| name.to_str())})
    }).collect();
    Ok(json!({"ok":true,"folders":folders,"searched_roots":roots,"truncated":truncated}))
}

fn default_roots(storage: &Path, registered: &[Project]) -> Vec<PathBuf> {
    let mut paths = vec![];
    if let Some(home) = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
        let home = PathBuf::from(home);
        paths.extend([home.join("Documents"), home.join("Desktop"), home]);
    }
    paths.extend(
        registered
            .iter()
            .filter_map(|project| Path::new(&project.root).parent().map(Path::to_path_buf)),
    );
    #[cfg(windows)]
    paths.extend(fixed_drives());
    let mut seen = HashSet::new();
    paths
        .into_iter()
        .filter_map(|path| absolute_directory(path.to_str()?).ok())
        .filter(|path| !path.starts_with(storage) && seen.insert(path.clone()))
        .collect()
}

fn directory_entry(entry: &fs::DirEntry) -> bool {
    if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        entry
            .metadata()
            .is_ok_and(|metadata| metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0)
    }
    #[cfg(not(windows))]
    true
}

#[cfg(windows)]
fn fixed_drives() -> impl Iterator<Item = PathBuf> {
    use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, GetLogicalDrives};
    const DRIVE_FIXED: u32 = 3;
    // GetLogicalDrives has no arguments. Each GetDriveTypeW call receives a live NUL-terminated root.
    let present = unsafe { GetLogicalDrives() };
    (b'A'..=b'Z').filter_map(move |letter| {
        let mask = 1 << (letter - b'A');
        let root = [u16::from(letter), u16::from(b':'), u16::from(b'\\'), 0];
        (present & mask != 0 && unsafe { GetDriveTypeW(root.as_ptr()) } == DRIVE_FIXED)
            .then(|| PathBuf::from(format!("{}:\\", char::from(letter))))
    })
}
