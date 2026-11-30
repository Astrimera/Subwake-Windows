use super::{Components, resolve};
use crate::error::{Fault, Result};
use crate::extensions::{Transport, catalog::McpSpec, oauth::OAuthConfig};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;

pub(super) fn read(root: &Path, config: &Value, parts: &mut Components) -> Result<()> {
    let entries = config
        .get("mcpServers")
        .unwrap_or(config)
        .as_object()
        .ok_or_else(|| Fault::invalid("expected a named mcpServers object"))?;
    if entries.len() > 32 {
        return Err(Fault::invalid("too many MCP definitions"));
    }
    for (name, spec) in entries {
        if name == "$schema" {
            continue;
        }
        match parse(root, name, spec, false).and_then(|spec| parts.server(root, spec)) {
            Ok(()) => {}
            Err(error) => parts.record("mcp", name, "requires_configuration", &error.message),
        }
    }
    Ok(())
}

pub(super) fn parse(root: &Path, name: &str, spec: &Value, standalone: bool) -> Result<McpSpec> {
    let transport = if let Some(command) = spec["command"].as_str() {
        let args = spec["args"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .map(|item| {
                        item.as_str()
                            .ok_or_else(|| Fault::invalid("MCP args must be strings"))
                            .map(|text| expand(root, text))
                    })
                    .collect::<Result<Vec<_>>>()
            })
            .transpose()?
            .unwrap_or_default();
        let cwd = spec["cwd"]
            .as_str()
            .map(|value| {
                if value == "." {
                    return Ok(root.to_path_buf());
                }
                let expanded = expand(root, value);
                let candidate = Path::new(&expanded);
                if standalone && candidate.is_absolute() {
                    return dunce::canonicalize(candidate)
                        .map_err(|_| Fault::invalid("MCP working directory is unavailable"));
                }
                resolve(root, value)
            })
            .transpose()?;
        let mut env = env_map(&spec["env"], false)?;
        for variable in spec["env_vars"].as_array().into_iter().flatten() {
            let name = variable
                .as_str()
                .ok_or_else(|| Fault::invalid("MCP env_vars must contain variable names"))?;
            crate::provider::secret::validate_env(name)?;
            env.entry(name.into()).or_insert_with(|| name.into());
        }
        Transport::Stdio {
            command: expand(root, command),
            args,
            env,
            cwd,
        }
    } else {
        let url = spec["url"]
            .as_str()
            .ok_or_else(|| Fault::invalid("MCP endpoint or stdio command is required"))?;
        let kind = spec["type"].as_str().unwrap_or("streamable-http");
        if !matches!(kind, "streamable-http" | "streamable_http" | "http") {
            return Err(Fault::invalid(
                "select a Streamable HTTP endpoint for this server",
            ));
        }
        let auth = &spec["extensions"]["com.openai"]["auth"];
        let oauth = matches!(
            auth["type"].as_str(),
            Some("oauth" | "oauth2" | "oauth_2_1")
        ) || spec["oauth"].is_object()
            || spec["auth"]["type"] == "oauth";
        let config = spec
            .get("oauth")
            .or_else(|| (!auth.is_null()).then_some(auth))
            .or_else(|| spec.get("auth"))
            .unwrap_or(&Value::Null);
        let (bearer_env, headers_env) = http_credentials(spec)?;
        Transport::Http {
            url: url.into(),
            bearer_env,
            headers_env,
            oauth: oauth.then(|| OAuthConfig {
                client_id: config["client_id"]
                    .as_str()
                    .or(config["clientId"].as_str())
                    .map(str::to_owned),
                scopes: config["scopes"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect(),
            }),
        }
    };
    Ok(McpSpec {
        name: name.into(),
        transport,
    })
}

fn http_credentials(spec: &Value) -> Result<(Option<String>, BTreeMap<String, String>)> {
    let mut bearer = spec["bearer_token_env_var"].as_str().map(str::to_owned);
    let mut headers = BTreeMap::new();
    for (field, bare) in [
        ("headers", false),
        ("env_http_headers", true),
        ("http_headers", false),
    ] {
        for (name, value) in references(&spec[field])? {
            if !bare && name.eq_ignore_ascii_case("authorization") {
                let token = value
                    .as_str()
                    .and_then(|header| header.split_once(' '))
                    .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
                    .and_then(|(_, token)| env_reference(token))
                    .ok_or_else(|| {
                        Fault::invalid("bind the MCP bearer token to an environment variable")
                    })?;
                if bearer.as_deref().is_some_and(|prior| prior != token) {
                    return Err(Fault::invalid("conflicting MCP bearer token references"));
                }
                bearer = Some(token.into());
            } else {
                headers.insert(name.clone(), parse_env(name, value, bare)?);
            }
        }
    }
    Ok((bearer, headers))
}

fn expand(root: &Path, text: &str) -> String {
    let dir = root.to_string_lossy();
    text.replace("${PLUGIN_ROOT}", &dir)
        .replace("${CLAUDE_PLUGIN_ROOT}", &dir)
}

fn env_map(value: &Value, bare: bool) -> Result<BTreeMap<String, String>> {
    references(value)?
        .map(|(name, value)| Ok((name.clone(), parse_env(name, value, bare)?)))
        .collect()
}

fn references(value: &Value) -> Result<impl Iterator<Item = (&String, &Value)>> {
    let entries = if value.is_null() {
        None
    } else {
        Some(
            value
                .as_object()
                .ok_or_else(|| Fault::invalid("expected a map of environment references"))?,
        )
    };
    Ok(entries.into_iter().flatten())
}

fn parse_env(name: &str, value: &Value, bare: bool) -> Result<String> {
    let text = value
        .as_str()
        .ok_or_else(|| Fault::invalid("environment reference must be a string"))?;
    let env = if bare {
        text
    } else {
        env_reference(text)
            .ok_or_else(|| Fault::invalid(format!("bind {name} to a Subwake environment variable")))?
    };
    crate::provider::secret::validate_env(env)?;
    Ok(env.into())
}

fn env_reference(value: &str) -> Option<&str> {
    value
        .strip_prefix("${")
        .and_then(|value| value.strip_suffix('}'))
        .map(|value| value.strip_prefix("env:").unwrap_or(value))
        .or_else(|| {
            value
                .strip_prefix("{env:")
                .and_then(|text| text.strip_suffix('}'))
        })
        .or_else(|| {
            value
                .strip_prefix('%')
                .and_then(|text| text.strip_suffix('%'))
        })
        .or_else(|| value.strip_prefix('$'))
}
