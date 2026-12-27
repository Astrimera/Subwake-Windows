use super::{Components, read_json, servers, skill_root};
use crate::error::{Fault, Result};
use serde_json::Value;
use std::path::Path;

pub(super) fn read(root: &Path) -> Result<(String, String, &'static str, Components)> {
    let mut parts = Components::default();
    let (manifest, format) = if root.join("subwake-plugin.json").exists() {
        (read_json(root, "subwake-plugin.json")?, "subwake")
    } else if root.join("plugin.json").exists() {
        (read_json(root, "plugin.json")?, "portable")
    } else if root.join(".codex-plugin/plugin.json").exists() {
        (read_json(root, ".codex-plugin/plugin.json")?, "codex")
    } else {
        return Err(Fault::missing("Subwake, portable or Codex plugin manifest"));
    };
    let name = manifest["name"]
        .as_str()
        .ok_or_else(|| Fault::invalid("plugin name is required"))?;
    let description = manifest["description"].as_str().unwrap_or_default();
    match format {
        "subwake" => {
            if manifest["manifest_version"] != 1 {
                return Err(Fault::invalid("unsupported Subwake plugin version"));
            }
            for item in items(&manifest["skills"])? {
                skill_root(root, item, &mut parts)?;
            }
            if let Some(servers) = manifest["mcp_servers"].as_array() {
                for item in servers {
                    let spec = serde_json::from_value(item.clone())
                        .map_err(|_| Fault::invalid("invalid Subwake MCP definition"))?;
                    parts.server(root, spec)?;
                }
            }
        }
        "portable" => {
            if root.join("skills").exists() {
                skill_root(root, "skills", &mut parts)?;
            }
            if root.join("mcp.json").exists() {
                servers::read(root, &read_json(root, "mcp.json")?, &mut parts)?;
            }
            let overlay = if manifest["extensions"]["com.openai"].is_object() {
                manifest["extensions"]["com.openai"].clone()
            } else if root.join(".codex-plugin/plugin.json").exists() {
                read_json(root, ".codex-plugin/plugin.json")?
            } else {
                Value::Null
            };
            host_components(&overlay, &mut parts);
            desktop_component(&manifest, &mut parts);
        }
        _ => {
            let directories = items(&manifest["skills"])?;
            if directories.is_empty() && root.join("skills").exists() {
                skill_root(root, "skills", &mut parts)?;
            }
            for item in directories {
                skill_root(root, item, &mut parts)?;
            }
            let mcp = &manifest["mcpServers"];
            if let Some(path) = mcp.as_str() {
                servers::read(root, &read_json(root, path)?, &mut parts)?;
            } else if mcp.is_object() {
                servers::read(root, mcp, &mut parts)?;
            } else if root.join(".mcp.json").exists() {
                servers::read(root, &read_json(root, ".mcp.json")?, &mut parts)?;
            }
            host_components(&manifest, &mut parts);
            desktop_component(&manifest, &mut parts);
        }
    }
    Ok((name.into(), description.into(), format, parts))
}

fn items(field: &Value) -> Result<Vec<&str>> {
    if field.is_null() {
        return Ok(vec![]);
    }
    if let Some(value) = field.as_str() {
        return Ok(vec![value]);
    }
    let Some(array) = field.as_array() else {
        return Err(Fault::invalid("skill path must be a directory or list"));
    };
    if array.len() > 64 {
        return Err(Fault::invalid("too many skill paths"));
    }
    array
        .iter()
        .map(|v| {
            v.as_str()
                .ok_or_else(|| Fault::invalid("expected a relative skill path"))
        })
        .collect()
}

/// Codex manifests keep host data under namespaced `extensions`; the desktop
/// app runs `extensions.subwake.desktop` once the user enables it.
fn desktop_component(manifest: &Value, parts: &mut Components) {
    if manifest["extensions"]["subwake"]["desktop"].is_object() {
        parts.record(
            "desktop",
            "extensions.subwake.desktop",
            "available",
            "enable the desktop component in the plugin details",
        );
    }
}

fn host_components(manifest: &Value, parts: &mut Components) {
    for (field, kind, note) in [
        (
            "apps",
            "connector",
            "requires an independent service endpoint and Subwake authorization",
        ),
        (
            "hooks",
            "hooks",
            "requires a Subwake lifecycle hook implementation",
        ),
        (
            "onboardingSkill",
            "onboarding",
            "open the imported skill explicitly after enabling the plugin",
        ),
    ] {
        if !manifest[field].is_null() {
            parts.record(kind, field, "requires_adapter", note);
        }
    }
}
