mod manifests;
mod servers;

use super::Skill;
use super::catalog::{McpEntry, McpSpec, Plugin};
use crate::error::{Fault, Result};
use crate::files::{paths, workspace};
use crate::types::{digest, nonempty};
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Serialize)]
pub struct Component {
    kind: String,
    name: String,
    status: &'static str,
    detail: String,
}

#[derive(Default)]
pub(super) struct Components {
    pub skills: Vec<Skill>,
    pub servers: Vec<McpEntry>,
    pub report: Vec<Component>,
}

impl Components {
    fn record(&mut self, kind: &str, name: &str, status: &'static str, detail: &str) {
        self.report.push(Component {
            kind: kind.into(),
            name: name.into(),
            status,
            detail: detail.into(),
        });
    }

    fn skill(&mut self, root: &Path, path: &Path) -> Result<()> {
        if self.skills.len() >= 64 {
            return Err(Fault::invalid("plugin has more than 64 skills"));
        }
        let mut skill = Skill::read(path)?;
        skill.id = stable_id(root, "skill", &skill.root.to_string_lossy());
        if self.skills.iter().any(|entry| entry.id == skill.id) {
            return Ok(());
        }
        self.record(
            "skill",
            &skill.name,
            "available",
            "SKILL.md and scoped resources",
        );
        self.skills.push(skill);
        Ok(())
    }

    pub(super) fn server(&mut self, root: &Path, spec: McpSpec) -> Result<()> {
        super::catalog::validate_mcp(&spec)?;
        if self.servers.len() >= 16 {
            return Err(Fault::invalid("plugin has more than 16 MCP servers"));
        }
        if self
            .servers
            .iter()
            .any(|entry| entry.spec.name == spec.name)
        {
            return Err(Fault::invalid("plugin has duplicate MCP names"));
        }
        let (status, detail) = if spec.transport.has_oauth() {
            ("authorization_required", "authorize this endpoint in CodeY")
        } else {
            (
                "available",
                "enable the plugin to use the registered server",
            )
        };
        self.record("mcp", &spec.name, status, detail);
        self.servers.push(McpEntry {
            id: stable_id(root, "mcp", &digest(&serde_json::to_vec(&spec)?)),
            spec,
        });
        Ok(())
    }
}

pub(super) fn inspect(directory: &Path) -> Result<(Plugin, Components)> {
    if !directory.is_absolute() {
        return Err(Fault::invalid("use an absolute plugin directory"));
    }
    let root = dunce::canonicalize(directory)
        .map_err(|_| Fault::invalid("plugin directory cannot be opened"))?;
    let (name, description, format, parts) = manifests::read(&root)?;
    nonempty(&name, 128, "plugin name")?;
    if description.len() > 1024 {
        return Err(Fault::invalid("plugin description is too long"));
    }
    let plugin = Plugin {
        id: stable_id(&root, "plugin", &name),
        name,
        description,
        skills: parts.skills.iter().map(|skill| skill.id.clone()).collect(),
        mcp_servers: parts.servers.iter().map(|entry| entry.id.clone()).collect(),
        format: Some(format.into()),
        report: serde_json::to_value(&parts.report)?,
    };
    Ok((plugin, parts))
}

pub(super) fn inspect_servers(file: &Path) -> Result<Components> {
    if !file.is_absolute() {
        return Err(Fault::invalid("use an absolute MCP configuration path"));
    }
    let file = dunce::canonicalize(file).map_err(|_| Fault::missing("MCP configuration file"))?;
    let (Some(root), Some(name)) = (
        file.parent(),
        file.file_name().and_then(|name| name.to_str()),
    ) else {
        return Err(Fault::invalid("invalid MCP configuration path"));
    };
    let mut parts = Components::default();
    servers::read(root, &read_json(root, name)?, &mut parts)?;
    Ok(parts)
}

pub fn stable_id(root: &Path, category: &str, name: &str) -> String {
    digest(format!("{}\0{category}\0{name}", root.display()).as_bytes())[..32].into()
}

fn resolve(root: &Path, path: &str) -> Result<PathBuf> {
    let path = path
        .strip_prefix("./")
        .unwrap_or(path)
        .trim_end_matches('/');
    paths::existing(root, path)
}

fn read_json(root: &Path, name: &str) -> Result<Value> {
    let path = resolve(root, name)?;
    let bytes = workspace::read_scoped(root, &path, 256 * 1024)?;
    serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
        .map_err(|_| Fault::invalid("extension configuration contains invalid JSON"))
}

fn skill_root(root: &Path, directory: &str, parts: &mut Components) -> Result<()> {
    let path = resolve(root, directory)?;
    if path.is_file() && path.file_name().is_some_and(|name| name == "SKILL.md") {
        return parts.skill(
            root,
            path.parent()
                .ok_or_else(|| Fault::invalid("skill parent not found"))?,
        );
    }
    if !path.is_dir() {
        return Err(Fault::invalid("invalid skill directory"));
    }
    if path.join("SKILL.md").is_file() {
        return parts.skill(root, &path);
    }
    let entries = workspace::list(&path, None)?;
    let names = entries["entries"]
        .as_array()
        .ok_or_else(|| Fault::internal("workspace list has no entries"))?;
    for entry in names {
        if entry["kind"] == "directory" {
            let child = entry["path"]
                .as_str()
                .ok_or_else(|| Fault::internal("workspace entry has no path"))?;
            let dir = resolve(&path, child)?;
            if dir.join("SKILL.md").is_file() {
                match parts.skill(root, &dir) {
                    Ok(()) => {}
                    Err(error) => {
                        parts.record("skill", child, "requires_configuration", &error.message)
                    }
                }
            }
        }
    }
    if entries["truncated"] == true {
        return Err(Fault::invalid("plugin skill discovery limit exceeded"));
    }
    Ok(())
}
