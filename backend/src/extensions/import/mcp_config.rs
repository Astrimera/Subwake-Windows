mod jsonc;

use super::{Components, servers};
use crate::error::{Fault, Result};
use crate::imports::{read_file, utf8};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;

pub const FORMATS: &[&str] = &[
    "mcp_json",
    "codex_toml",
    "opencode_jsonc",
    "gemini_settings",
];

#[derive(Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpFormat {
    #[default]
    Auto,
    McpJson,
    CodexToml,
    OpencodeJsonc,
    GeminiSettings,
}

pub(in crate::extensions) fn inspect(
    path: &Path,
    requested: McpFormat,
) -> Result<(McpFormat, Components, String)> {
    let (file, bytes) = read_file(path, 256 * 1024)?;
    let root = file
        .parent()
        .ok_or_else(|| Fault::invalid("MCP config has no base directory"))?;
    let source = utf8(&bytes)?;
    let is_toml = file
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("toml"));
    let (format, config) =
        if requested == McpFormat::CodexToml || (requested == McpFormat::Auto && is_toml) {
            let table: toml::Value = toml::from_str(source)
                .map_err(|_| Fault::invalid("invalid Codex TOML configuration"))?;
            (McpFormat::CodexToml, serde_json::to_value(table)?)
        } else {
            let config = jsonc::parse(source)?;
            let format = if requested != McpFormat::Auto {
                requested
            } else if config["mcp"].is_object() && !config["mcpServers"].is_object() {
                McpFormat::OpencodeJsonc
            } else if config["mcpServers"]
                .as_object()
                .is_some_and(|map| map.values().any(|entry| entry.get("httpUrl").is_some()))
                || file
                    .file_name()
                    .is_some_and(|name| name.eq_ignore_ascii_case("settings.json"))
                    && config["mcpServers"].is_object()
            {
                McpFormat::GeminiSettings
            } else {
                McpFormat::McpJson
            };
            (format, config)
        };
    let entries = match format {
        McpFormat::CodexToml => &config["mcp_servers"],
        McpFormat::OpencodeJsonc => config["mcp"].get("servers").unwrap_or(&config["mcp"]),
        McpFormat::GeminiSettings => &config["mcpServers"],
        _ => config.get("mcpServers").unwrap_or(&config),
    }
    .as_object()
    .ok_or_else(|| Fault::invalid("no named MCP server map in the selected configuration"))?;
    if entries.len() > 32 {
        return Err(Fault::invalid("too many MCP definitions"));
    }
    let mut parts = Components::default();
    for (name, entry) in entries {
        if name == "$schema" {
            continue;
        }
        let converted = match format {
            McpFormat::OpencodeJsonc => convert_opencode(entry),
            McpFormat::GeminiSettings => convert_gemini(entry),
            _ => Ok(entry.clone()),
        };
        match converted
            .and_then(|value| servers::parse(root, name, &value, true))
            .and_then(|spec| parts.server(root, spec))
        {
            Ok(()) => {}
            Err(error) => parts.record("mcp", name, "requires_configuration", &error.message),
        }
    }
    // Independent imports list successful servers separately. Plugin-only
    // instructions are misleading in the configuration review.
    parts.report.retain(|entry| entry.status != "available");
    let preview_digest = crate::imports::config_digest(&file, &serde_json::to_string(&format)?, &bytes);
    Ok((format, parts, preview_digest))
}

fn convert_opencode(entry: &Value) -> Result<Value> {
    if entry["type"] == "local" {
        let command = entry["command"]
            .as_array()
            .ok_or_else(|| Fault::invalid("OpenCode local MCP requires a command array"))?;
        let (program, args) = command
            .split_first()
            .ok_or_else(|| Fault::invalid("OpenCode local MCP command is empty"))?;
        return Ok(
            json!({"command":program,"args":args,"env":entry["environment"],"cwd":entry["cwd"]}),
        );
    }
    if entry["type"] == "remote" {
        let mut result = entry.clone();
        result["type"] = Value::String("http".into());
        if entry["oauth"] == true {
            result["oauth"] = json!({});
        }
        return Ok(result);
    }
    Err(Fault::invalid(
        "expected an OpenCode local or remote MCP server",
    ))
}

fn convert_gemini(entry: &Value) -> Result<Value> {
    let Some(params) = entry.as_object() else {
        return Err(Fault::invalid("expected a Gemini MCP server object"));
    };
    let mut converted = params.clone();
    if let Some(http) = params.get("httpUrl") {
        converted.insert("url".into(), http.clone());
        converted.insert("type".into(), Value::String("http".into()));
    } else if params.get("url").is_some() && params.get("command").is_none() {
        return Err(Fault::invalid(
            "select Gemini httpUrl for a Streamable HTTP endpoint",
        ));
    }
    Ok(Value::Object(converted))
}
