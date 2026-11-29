use crate::error::{Fault, Result};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::{Value, json};

pub const VERSION: &str = "2026-07-28";
pub const VERSION_KEY: &str = "io.modelcontextprotocol/protocolVersion";

pub fn metadata(params: &mut Value) {
    if !params.is_object() {
        *params = json!({})
    }
    if !params["_meta"].is_object() {
        params["_meta"] = json!({})
    }
    params["_meta"][VERSION_KEY] = json!(VERSION);
    params["_meta"]["io.modelcontextprotocol/clientInfo"] =
        json!({"name":"Subwake","version":env!("CARGO_PKG_VERSION")});
    params["_meta"]["io.modelcontextprotocol/clientCapabilities"] = json!({});
}

pub fn request_headers(headers: &mut HeaderMap, message: &Value) -> Result<bool> {
    if message["params"]["_meta"][VERSION_KEY] != VERSION {
        return Ok(false);
    }
    let method = message["method"]
        .as_str()
        .ok_or_else(|| Fault::invalid("MCP method is missing"))?;
    headers.insert("mcp-protocol-version", HeaderValue::from_static(VERSION));
    headers.insert(
        "mcp-method",
        HeaderValue::from_str(method).map_err(Fault::internal)?,
    );
    let name = match method {
        "tools/call" | "prompts/get" => message["params"]["name"].as_str(),
        "resources/read" => message["params"]["uri"].as_str(),
        _ => None,
    };
    if let Some(name) = name {
        headers.insert("mcp-name", encode(name)?);
    }
    Ok(true)
}

#[derive(Clone)]
pub struct HeaderRule {
    name: HeaderName,
    path: Vec<String>,
}

pub fn header_rules(schema: &Value) -> Result<Vec<HeaderRule>> {
    let mut rules = vec![];
    collect(schema, &mut vec![], &mut rules)?;
    if rules.len() > 24 {
        return Err(Fault::invalid("too many MCP tool-routing headers"));
    }
    Ok(rules)
}

fn collect(schema: &Value, path: &mut Vec<String>, rules: &mut Vec<HeaderRule>) -> Result<()> {
    if let Some(annotation) = schema.get("x-mcp-header") {
        let name = annotation
            .as_str()
            .ok_or_else(|| Fault::invalid("invalid x-mcp-header"))?;
        if path.is_empty()
            || name.is_empty()
            || name.len() > 64
            || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            || !matches!(
                schema["type"].as_str(),
                Some("string" | "integer" | "boolean")
            )
        {
            return Err(Fault::invalid("invalid MCP tool-routing header annotation"));
        }
        let name = HeaderName::from_bytes(format!("mcp-param-{name}").as_bytes())
            .map_err(Fault::internal)?;
        if rules.iter().any(|rule| rule.name == name) {
            return Err(Fault::invalid("duplicate MCP parameter header"));
        }
        rules.push(HeaderRule {
            name,
            path: path.clone(),
        });
    }
    if let Some(fields) = schema["properties"].as_object() {
        for (name, child) in fields {
            path.push(name.clone());
            collect(child, path, rules)?;
            path.pop();
        }
    }
    if let Some(fields) = schema.as_object() {
        for (field, subtree) in fields {
            if field != "properties" && field != "x-mcp-header" && includes_annotation(subtree) {
                return Err(Fault::invalid(
                    "MCP header annotation is outside an exact property path",
                ));
            }
        }
    }
    Ok(())
}

fn includes_annotation(value: &Value) -> bool {
    match value {
        Value::Object(map) => {
            map.contains_key("x-mcp-header") || map.values().any(includes_annotation)
        }
        Value::Array(list) => list.iter().any(includes_annotation),
        _ => false,
    }
}

pub fn encoded_parameters(rules: &[HeaderRule], args: &Value) -> Result<HeaderMap> {
    let mut headers = HeaderMap::new();
    for rule in rules {
        let value = rule.path.iter().fold(args, |node, key| &node[key]);
        let text = match value {
            Value::Null => continue,
            Value::String(value) => value.clone(),
            Value::Bool(value) => value.to_string(),
            Value::Number(number) if number.is_i64() || number.is_u64() => number.to_string(),
            _ => {
                return Err(Fault::invalid(
                    "MCP routing parameter must be a string, integer or boolean",
                ));
            }
        };
        headers.insert(rule.name.clone(), encode(&text)?);
    }
    Ok(headers)
}

fn encode(value: &str) -> Result<HeaderValue> {
    if value.len() > 4096 {
        return Err(Fault::invalid("MCP routing parameter is too long"));
    }
    let safe = value.trim() == value
        && value.bytes().all(|byte| matches!(byte, 0x20..=0x7e | 0x09))
        && !(value.starts_with("=?base64?") && value.ends_with("?="));
    let mut header = if safe {
        HeaderValue::from_str(value)
    } else {
        HeaderValue::from_str(&format!("=?base64?{}?=", STANDARD.encode(value)))
    }
    .map_err(|_| Fault::invalid("invalid MCP routing header"))?;
    header.set_sensitive(true);
    Ok(header)
}
