use super::{ControlState, is_mutating_action};
use crate::error::{Fault, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::Write;
use std::path::Path;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub(super) struct SavedPolicy {
    pub paused: bool,
    pub restricted: bool,
    pub allow_foreground_fallback: bool,
    pub revision: String,
}

impl SavedPolicy {
    pub fn load(root: &Path) -> Result<Self> {
        let path = root.join("policy.json");
        match std::fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(Fault::internal(e)),
            Ok(_) => Ok(serde_json::from_slice(
                &crate::files::workspace::read_scoped(root, &path, 8192)?,
            )?),
        }
    }

    pub fn save(&self, root: &Path) -> Result<()> {
        std::fs::create_dir_all(root).map_err(Fault::internal)?;
        let mut file = tempfile::NamedTempFile::new_in(root).map_err(Fault::internal)?;
        file.write_all(&serde_json::to_vec(self)?)
            .map_err(Fault::internal)?;
        file.as_file().sync_all().map_err(Fault::internal)?;
        file.persist(root.join("policy.json"))
            .map_err(Fault::internal)?;
        Ok(())
    }
}

impl ControlState {
    pub(super) fn check(&self, action: &str, args: &Value, management: bool) -> Result<()> {
        if management || matches!(action, "help" | "status" | "start" | "stop") {
            return Ok(());
        }
        if self.policy.paused && is_mutating_action(action) {
            return Err(Fault::conflict("computer control is paused by the user"));
        }
        if self.policy.restricted {
            let pinned = args["window_id"]
                .as_str()
                .is_some_and(|id| self.allowed_window_ids.iter().any(|allowed| allowed == id));
            let allowed = match action {
                "list_windows" => true, // Results are filtered before delivery.
                "wait" => {
                    args["title_contains"].is_null() && (pinned || args["window_id"].is_null())
                }
                "desktop_state" | "launch_app" | "list_apps" => false,
                _ => pinned,
            };
            if !allowed {
                return Err(Fault::conflict(
                    "outside the user's allowed background control scope",
                ));
            }
        }
        Ok(())
    }
}
