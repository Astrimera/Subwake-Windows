mod blobs;
pub(crate) mod context;
pub mod diff;
mod guard;
mod runtime_state;
pub(crate) use runtime_state::persist_state;
pub(crate) use guard::Directory;
pub mod patch;
pub mod paths;
pub(crate) mod project_folders;
pub mod search;
mod svg;
pub(crate) mod tree;
pub mod workspace;
pub(crate) mod worktree;

pub use blobs::{File, Upload};
pub(crate) use blobs::raster_media;
pub(crate) use svg::SAVE_REQUEST_LIMIT;

use crate::error::{Fault, Result};
use crate::store::Store;
use serde_json::Value;
use std::path::PathBuf;

// The last hash check and rename must be serialized across all in-process
// workspace writers, including isolated shell write-back and patch rollback.
pub(crate) fn workspace_write_guard() -> std::sync::MutexGuard<'static, ()> {
    static WRITES: std::sync::Mutex<()> = std::sync::Mutex::new(());
    WRITES.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Store {
    async fn svg_source(&self, file: &File) -> Result<(PathBuf, PathBuf)> {
        if let Some(path) = file
            .workspace_path
            .as_ref()
            .filter(|_| file.run_id.is_none())
        {
            // Legacy fork metadata without a stored registration must not open a live project file.
            let registration = self.blob_path(&file.id).join(&file.name);
            if !std::fs::symlink_metadata(registration).is_ok_and(|m| m.is_file()) {
                return Err(Fault::conflict("workspace attachment registration is unavailable"));
            }
            let chat = self.chat(&file.chat_id).await?;
            let root = self.workspace(&chat).await?;
            let path = paths::existing(&root, path)?;
            Ok((root, path))
        } else {
            Ok((self.root.clone(), self.blob_path(&file.id).join(&file.name)))
        }
    }

    pub async fn read_svg(&self, id: &str, revision: Option<String>) -> Result<Value> {
        let file = self.file(id).await?;
        let (root, path) = self.svg_source(&file).await?;
        let frozen =
            (file.run_id.is_some() || file.workspace_path.is_none()).then_some(file.sha256);
        tokio::task::spawn_blocking(move || {
            svg::read(&root, &path, revision.as_deref(), frozen.as_deref())
        })
        .await
        .map_err(Fault::internal)?
        .map_err(|e| Fault::invalid(e.to_string()))
    }

    pub async fn save_svg(
        &self,
        id: &str,
        revision: String,
        text: String,
        guard: tokio::sync::OwnedMutexGuard<()>,
    ) -> Result<Value> {
        let file = self.file(id).await?;
        if file.workspace_path.is_none() || file.run_id.is_some() {
            return Err(Fault::conflict(
                "register the workspace SVG to edit its live file",
            ));
        }
        let (root, path) = self.svg_source(&file).await?;
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            svg::save(&root, &path, &revision, &text)
        })
        .await
        .map_err(Fault::internal)?
        .map_err(|e| Fault::invalid(e.to_string()))
    }
}
