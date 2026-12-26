use super::{Role, policy};
use crate::error::{Fault, Result};
use crate::files::workspace;
use crate::types::{Decision, Permissions, nonempty};
use serde_json::Value;
use std::path::Path;

const MAX_ROLE_BYTES: usize = 256 * 1024;

/// Use the importer's parser before the desktop editor writes a draft. Never
/// echo the source (including embedded environment values) in diagnostics.
pub(crate) fn validate_draft(content: &str) -> Value {
    use serde_json::json;
    if content.len() > MAX_ROLE_BYTES {
        return json!({"issue":"size"});
    }
    let raw = content.strip_prefix('\u{feff}').unwrap_or(content);
    let fields: toml::Value = match toml::from_str(raw) {
        Ok(fields) => fields,
        Err(error) => {
            let pos = error.span().map_or(0, |span| span.start.min(raw.len()));
            let line = 1 + raw.as_bytes()[..pos].iter().filter(|&&b| b == b'\n').count();
            return json!({"issue":"syntax","line":line});
        }
    };
    let Ok(fields) = serde_json::to_value(fields) else {
        return json!({"issue":"fields"});
    };
    if parse_fields(Path::new("draft.toml"), String::new(), fields, String::new()).is_err() {
        return json!({"issue":"fields"});
    }
    json!({"ok":true})
}

pub(super) fn load(file: &Path, format: Option<&str>) -> Result<(Role, String)> {
    if !file.is_absolute() {
        return Err(Fault::invalid("use an absolute agent role file"));
    }
    let file = dunce::canonicalize(file).map_err(|_| Fault::missing("agent role file"))?;
    let root = file
        .parent()
        .ok_or_else(|| Fault::invalid("agent role parent is missing"))?;
    let bytes = workspace::read_scoped(root, &file, MAX_ROLE_BYTES)?;
    let raw = std::str::from_utf8(bytes.strip_prefix(&[239, 187, 191]).unwrap_or(&bytes))
        .map_err(|_| Fault::invalid("agent role must be UTF-8"))?;
    let format = format.unwrap_or_else(|| {
        if file
            .extension()
            .is_some_and(|value| value.eq_ignore_ascii_case("toml"))
        {
            "subwake_toml"
        } else {
            "claude"
        }
    });
    let (fields, body) = match format {
        "subwake_toml" | "codey_toml" => {
            let fields: toml::Value =
                toml::from_str(raw).map_err(|_| Fault::invalid("invalid Subwake role TOML"))?;
            (serde_json::to_value(fields)?, String::new())
        }
        "claude" => frontmatter(raw)?,
        _ => {
            return Err(Fault::invalid(
                "use subwake_toml, codey_toml or claude role format",
            ));
        }
    };
    let id = crate::extensions::stable_id(root, "role", &file.to_string_lossy());
    let role = parse_fields(&file, id, fields, body)?;
    Ok((role, crate::imports::config_digest(&file, format, &bytes)))
}

fn parse_fields(file: &Path, id: String, fields: Value, body: String) -> Result<Role> {
    let subwake = match (fields.get("subwake"), fields.get("codey")) {
        (Some(_), Some(_)) => {
            return Err(Fault::invalid(
                "use only one role settings table: subwake or codey",
            ));
        }
        (Some(settings), None) | (None, Some(settings)) if settings.is_object() => settings,
        (None, None) => &Value::Null,
        _ => return Err(Fault::invalid("role settings must be a table")),
    };
    let name = fields["name"].as_str().unwrap_or_else(|| {
        file.file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or("agent")
    });
    nonempty(name, 128, "role name")?;
    let description = fields["description"].as_str().unwrap_or_default();
    if description.len() > 2048 {
        return Err(Fault::invalid("role description is too long"));
    }
    let instructions = fields["developer_instructions"]
        .as_str()
        .or_else(|| fields["instructions"].as_str())
        .unwrap_or(&body);
    if instructions.len() > 64 * 1024 {
        return Err(Fault::invalid("role instructions exceed 64 KiB"));
    }
    let hinted = subwake["model_hint"]
        .as_str()
        .or_else(|| fields["model"].as_str())
        .filter(|value| !matches!(*value, "" | "inherit"));
    let effort = fields["model_reasoning_effort"]
        .as_str()
        .or_else(|| fields["effort"].as_str());
    if let Some(effort) = effort {
        nonempty(effort, 32, "role effort")?;
    }
    let mut report = vec![];
    for (value, field) in [
        (&fields["hooks"], "hooks"),
        (&subwake["isolation"], "isolation"),
        (&fields["isolation"], "isolation"),
        (&subwake["memory"], "memory"),
        (&fields["memory"], "memory"),
        (&subwake["context"], "context"),
        (&fields["background"], "background"),
    ] {
        if !value.is_null() {
            report.push(format!("{field} needs a Subwake adapter"))
        }
    }
    let tools = optional_list(fields.get("tools").or_else(|| subwake.get("tools")))?;
    let denied = list(
        fields
            .get("disallowedTools")
            .or_else(|| fields.get("disallowed_tools"))
            .or_else(|| subwake.get("disallowed_tools")),
    )?;
    let raw_mcp = subwake
        .get("mcp_servers")
        .or_else(|| fields.get("mcpServers"));
    let mcp_servers = mcp_references(raw_mcp, &mut report)?;
    let skills = list(subwake.get("skills").or_else(|| fields.get("skills")))?;
    let completion_checks = list(
        subwake
            .get("completion_checks")
            .or_else(|| fields.get("completion_checks")),
    )?;
    if completion_checks.len() > 16
        || completion_checks
            .iter()
            .any(|line| nonempty(line, 1024, "completion check").is_err())
    {
        return Err(Fault::invalid("invalid role completion checks"));
    }
    let mut permissions = Permissions {
        write: Decision::Allow,
        shell: Decision::Allow,
        mcp: Decision::Allow,
    };
    for section in [&fields, subwake] {
        if let Some(object) = section.as_object()
            && object.keys().any(|key| {
                key.to_ascii_lowercase().starts_with("permission")
                    && !matches!(key.as_str(), "permissions" | "permissionMode")
            })
        {
            return Err(Fault::invalid("unsupported role permission field"));
        }
        match section.get("permissionMode") {
            None => (),
            Some(mode) if mode == "plan" => {
                permissions.write = Decision::Deny;
                permissions.shell = Decision::Deny;
                permissions.mcp = Decision::Deny;
            }
            Some(mode) if mode == "default" => (),
            Some(_) => return Err(Fault::invalid("unsupported role permissionMode")),
        }
        if let Some(declared) = section.get("permissions") {
            let declared: Permissions = serde_json::from_value(declared.clone())
                .map_err(|_| Fault::invalid("invalid role permission settings"))?;
            permissions = permissions.restrict(&declared);
        }
    }
    let role = Role {
        id,
        name: name.into(),
        description: description.into(),
        instructions: instructions.into(),
        model_hint: hinted.map(str::to_owned),
        model_id: None,
        effort: effort.map(str::to_owned),
        tools: tools.map(|values| policy::normalize(values, false, &mut report)),
        disallowed_tools: policy::normalize(denied, true, &mut report),
        permissions,
        skills,
        mcp_servers,
        completion_checks,
        report,
    };
    Ok(role)
}

#[cfg(test)]
#[test]
fn validate_role_draft_before_writing() {
    assert_eq!(validate_draft("\u{feff}name = '本地助手'\n[ subwake ]\ncontext = 'summary'")["ok"], true);
    let invalid = validate_draft("name = 'helper'\ndescription = \"unclosed private text");
    assert_eq!(invalid, serde_json::json!({"issue":"syntax","line":2}));
    assert_eq!(validate_draft("[subwake]\n[codey]")["issue"], "fields");
    assert_eq!(validate_draft(&"中".repeat(MAX_ROLE_BYTES / 3 + 1))["issue"], "size");
}

fn frontmatter(raw: &str) -> Result<(Value, String)> {
    let mut lines = raw.split_inclusive('\n');
    if lines.next().is_none_or(|line| line.trim_end() != "---") {
        return Ok((Value::Null, raw.into()));
    }
    let mut header = String::new();
    while let Some(line) = lines.next() {
        if line.trim_end() == "---" {
            let value = serde_saphyr::from_str(&header)
                .map_err(|_| Fault::invalid("invalid Claude agent YAML header"))?;
            return Ok((value, lines.collect()));
        }
        header.push_str(line);
    }
    Err(Fault::invalid(
        "Claude agent header omitted its closing delimiter",
    ))
}

fn list(value: Option<&Value>) -> Result<Vec<String>> {
    let Some(value) = value.filter(|item| !item.is_null()) else {
        return Ok(vec![]);
    };
    let items = if let Some(text) = value.as_str() {
        text.split(',')
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
            .collect::<Vec<_>>()
    } else if let Some(list) = value.as_array() {
        list.iter()
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| Fault::invalid("role list entries must be strings"))
            })
            .collect::<Result<Vec<_>>>()?
    } else {
        return Err(Fault::invalid("role list must be text or an array"));
    };
    if items.len() > 64 {
        return Err(Fault::invalid("role list is too long"));
    }
    Ok(items)
}

fn optional_list(value: Option<&Value>) -> Result<Option<Vec<String>>> {
    value
        .filter(|item| !item.is_null())
        .map(|item| list(Some(item)))
        .transpose()
}

fn mcp_references(value: Option<&Value>, report: &mut Vec<String>) -> Result<Option<Vec<String>>> {
    if let Some(items) = value.and_then(Value::as_array)
        && items.iter().any(Value::is_object)
    {
        report.push("inline MCP definitions require explicit registration in Subwake".into());
        return Ok(Some(
            items
                .iter()
                .filter_map(Value::as_str)
                .take(64)
                .map(str::to_owned)
                .collect(),
        ));
    }
    optional_list(value)
}
