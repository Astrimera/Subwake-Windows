//! A project may supply hook definitions, but only a user-approved immutable
//! bundle is executed. Scripts and their local dependencies can be listed in
//! the optional "files" array in .subwake/hooks.json. The isolated cwd contains
//! only these reviewed files, so changing a referenced script invalidates trust.
use super::{HookEvent, HookRule, HookSettings};
use crate::error::{Fault, Result};
use crate::files::{paths, workspace};
use crate::store::Store;
use crate::types::digest;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;

pub(super) struct Bundle {
    pub rules: Vec<HookRule>,
    files: BTreeMap<String, Vec<u8>>,
    pub revision: String,
}

#[derive(Serialize)]
pub(crate) struct ProjectHooks {
    pub rules: Vec<HookRule>,
    pub files: BTreeMap<String, String>,
    pub revision: String,
    pub approved: bool,
    pub has_grant: bool,
}

impl Bundle {
    fn load(root: &Path) -> Result<Self> {
        let (rules, mut names) = load_project_rules(root)?;
        names.extend(conventional_files(root)?);
        names.sort();
        names.dedup();
        HookSettings {
            rules: rules.clone(),
        }
        .validate()?;
        if names.len() > 64 {
            return Err(Fault::invalid("at most 64 hook files may be listed"));
        }
        let mut files = BTreeMap::new();
        let mut remaining = 2 * 1024 * 1024;
        for name in names {
            let path = paths::relative(&name)?;
            let data = workspace::read_scoped(root, &root.join(&path), remaining.min(512 * 1024))?;
            remaining -= data.len();
            files.insert(path, data);
        }
        let hashes: BTreeMap<_, _> = files.iter().map(|(p, b)| (p, digest(b))).collect();
        let revision = digest(&serde_json::to_vec(&(&rules, hashes))?);
        Ok(Self {
            rules,
            files,
            revision,
        })
    }

    pub fn stage(&self) -> Result<tempfile::TempDir> {
        let dir = tempfile::tempdir().map_err(Fault::internal)?;
        for (name, bytes) in &self.files {
            let dest = dir.path().join(name);
            std::fs::create_dir_all(dest.parent().expect("hook file parent"))
                .map_err(Fault::internal)?;
            std::fs::write(&dest, bytes).map_err(Fault::internal)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o500))
                    .map_err(Fault::internal)?;
            }
        }
        Ok(dir)
    }

    fn status(self, grant: Option<&str>) -> ProjectHooks {
        let approved = grant == Some(self.revision.as_str());
        ProjectHooks {
            rules: self.rules,
            files: self
                .files
                .into_iter()
                .map(|(p, b)| (p, digest(&b)))
                .collect(),
            revision: self.revision,
            approved,
            has_grant: grant.is_some(),
        }
    }
}

/// Include conventional script directories so imported Claude configurations can
/// continue to name their scripts without adding a separate file manifest.
fn conventional_files(root: &Path) -> Result<Vec<String>> {
    let mut names = Vec::new();
    let mut dirs = Vec::new();
    let mut entries = 0;
    for name in [".claude/hooks", ".subwake/hooks"] {
        match std::fs::symlink_metadata(root.join(name)) {
            Ok(_) => dirs.push(name.to_owned()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(Fault::internal(error)),
        }
    }
    while let Some(name) = dirs.pop() {
        let pinned = crate::files::Directory::pin(root, &root.join(&name), false)?;
        for entry in std::fs::read_dir(pinned.path()).map_err(Fault::internal)? {
            entries += 1;
            if entries > 128 {
                return Err(Fault::invalid(
                    "hook script directories exceed the entry limit",
                ));
            }
            let entry = entry.map_err(Fault::internal)?;
            let filename = entry
                .file_name()
                .into_string()
                .map_err(|_| Fault::invalid("non-Unicode hook file path"))?;
            let next = format!("{name}/{filename}");
            let kind = entry.file_type().map_err(Fault::internal)?;
            if kind.is_dir() {
                dirs.push(next);
            } else if kind.is_file() {
                names.push(next);
            } else {
                return Err(Fault::invalid(
                    "hook script directories must contain ordinary files and directories",
                ));
            }
        }
        pinned.verify()?;
    }
    Ok(names)
}

fn read_config(root: &Path, rel: &str) -> Result<Option<Value>> {
    let path = root.join(rel);
    match std::fs::symlink_metadata(&path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(Fault::internal(err)),
        Ok(_) => Ok(Some(serde_json::from_slice(&workspace::read_scoped(
            root,
            &path,
            256 * 1024,
        )?)?)),
    }
}

impl Store {
    async fn project_hook_revision(&self, root: &Path) -> Result<Option<String>> {
        let path = root
            .to_str()
            .ok_or_else(|| Fault::invalid("invalid hook directory"))?;
        Ok(sqlx::query_scalar(
            "SELECT pref.value FROM projects p JOIN preferences pref ON pref.key='project_hooks:'||p.id||':'||p.root
             WHERE p.root=? OR EXISTS(SELECT 1 FROM task_worktrees w WHERE w.project_root=p.root AND w.worktree_path=? AND w.state='active') LIMIT 1")
            .bind(path).bind(path).fetch_optional(&self.pool).await?)
    }

    pub(super) async fn authorized_project_hooks(&self, root: &Path) -> Result<Option<Bundle>> {
        let Some(grant) = self.project_hook_revision(root).await? else {
            return Ok(None);
        };
        let bundle = Bundle::load(root)?;
        if bundle.revision != grant {
            return Err(Fault::conflict(
                "project hook rules or scripts changed; review or revoke their authorization",
            ));
        }
        Ok(Some(bundle))
    }

    pub(crate) async fn project_hook_status(&self, project: &str) -> Result<ProjectHooks> {
        let root = self.project_root(project).await?;
        let bundle = Bundle::load(&root)?;
        let grant = self.project_hook_revision(&root).await?;
        Ok(bundle.status(grant.as_deref()))
    }

    pub(crate) async fn set_project_hooks(&self, project: &str, grant: Option<&str>) -> Result<()> {
        let root = self.project_root(project).await?;
        let key = format!("project_hooks:{project}:{}", root.display());
        let mut tx = self.write().await?;
        if let Some(revision) = grant {
            let bundle = Bundle::load(&root)?;
            if revision != bundle.revision {
                return Err(Fault::conflict(
                    "project hook revision changed; review its current rules and files",
                ));
            }
            sqlx::query("INSERT INTO preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
                .bind(key).bind(revision).execute(&mut *tx).await?;
        } else {
            sqlx::query("DELETE FROM preferences WHERE key=?")
                .bind(key)
                .execute(&mut *tx)
                .await?;
        }
        crate::store::emit(
            &mut tx,
            "hooks.changed",
            json!({"project_id":project,"revision":grant}),
        )
        .await?;
        self.commit(tx).await
    }
}

/// Load project-local hooks from `.subwake/hooks.json` or Claude-compatible
/// `.claude/settings.json` / `.claude/settings.local.json`.
fn load_project_rules(root: &Path) -> Result<(Vec<HookRule>, Vec<String>)> {
    let mut rules = Vec::new();
    let mut files = Vec::new();
    if let Some(mut doc) = read_config(root, ".subwake/hooks.json")? {
        if let Some(list) = doc.as_object_mut().and_then(|obj| obj.remove("files")) {
            files = serde_json::from_value(list)?;
        }
        let parsed: HookSettings = serde_json::from_value(doc)?;
        parsed.validate()?;
        rules.extend(parsed.rules);
    }
    for rel in [".claude/settings.json", ".claude/settings.local.json"] {
        let Some(doc) = read_config(root, rel)? else {
            continue;
        };
        let Some(hooks_obj) = doc.get("hooks").and_then(Value::as_object) else {
            continue;
        };
        for (event_name, entries) in hooks_obj {
            let Some(event) = HookEvent::parse(event_name) else {
                continue;
            };
            let Some(arr) = entries.as_array() else {
                continue;
            };
            for entry in arr {
                let matcher = entry["matcher"].as_str().map(str::to_owned);
                if let Some(cmd) = entry["command"].as_str().filter(|s| !s.trim().is_empty()) {
                    rules.push(HookRule {
                        event,
                        matcher: matcher.clone(),
                        command: cmd.to_owned(),
                        timeout_seconds: entry["timeout"].as_u64().unwrap_or(15).clamp(1, 60),
                        enabled: true,
                    });
                }
                if let Some(inner) = entry["hooks"].as_array() {
                    for h in inner {
                        if let Some(cmd) = h["command"].as_str().filter(|s| !s.trim().is_empty()) {
                            rules.push(HookRule {
                                event,
                                matcher: matcher.clone(),
                                command: cmd.to_owned(),
                                timeout_seconds: h["timeout"].as_u64().unwrap_or(15).clamp(1, 60),
                                enabled: true,
                            });
                        }
                    }
                }
            }
        }
    }
    Ok((rules, files))
}
