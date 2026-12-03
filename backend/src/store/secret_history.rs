//! Only the executing tool receives original secret-bearing arguments. All
//! transcripts, approval cards and provider replay data use the public form.
use super::credentials::TOOL_NAME;
use crate::error::Result;
use crate::provider::secret;
use crate::types::{Call, Item};
use serde_json::Value;

const REDACTED: &str = "[REDACTED]";

fn managed(name: &str) -> bool {
    name == TOOL_NAME || name == "subwake_app"
}

fn secret_field(key: &str) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "secret"
            | "api_key"
            | "password"
            | "access_token"
            | "refresh_token"
            | "client_secret"
            | "authorization"
            | "headers"
            | "env"
    )
}

fn redact_fields(value: &mut Value) -> bool {
    let mut changed = false;
    match value {
        Value::Object(fields) => {
            for (name, value) in fields {
                if secret_field(name) && !value.is_null() {
                    if value.as_str() != Some(REDACTED) {
                        *value = Value::String(REDACTED.into());
                        changed = true;
                    }
                } else {
                    changed |= redact_fields(value);
                }
            }
        }
        Value::Array(values) => {
            for value in values {
                changed |= redact_fields(value);
            }
        }
        _ => {}
    }
    changed
}

pub(crate) fn redact_arguments(name: &str, args: &mut Value) -> bool {
    managed(name) && redact_fields(args)
}

pub(crate) fn redact_output(name: &str, output: &mut Value) -> bool {
    managed(name) && redact_fields(output)
}

fn redact_arguments_json(name: &str, raw: &str) -> Option<String> {
    if !managed(name) {
        return None;
    }
    match serde_json::from_str::<Value>(raw) {
        Ok(mut value) => redact_fields(&mut value).then(|| value.to_string()),
        // An incomplete JSON string can already contain an entire credential.
        // The original parse error will still be returned to the executing tool.
        Err(_) => Some("{}".into()),
    }
}

pub(crate) fn redact_call(call: &mut Call) -> bool {
    if let Some(redacted) = redact_arguments_json(&call.name, &call.arguments) {
        call.arguments = redacted;
        return true;
    }
    false
}

pub(crate) fn pending_call(call: &Call) -> Result<(Call, Option<Vec<u8>>)> {
    let mut public = call.clone();
    let protected = if redact_call(&mut public) {
        Some(secret::protect(&call.arguments)?)
    } else {
        None
    };
    Ok((public, protected))
}

pub(crate) fn redact_item(item: &mut Item) -> bool {
    match item {
        Item::Assistant {
            calls,
            provider_items,
            ..
        } => {
            let mut changed = false;
            for call in calls.iter_mut() {
                changed |= redact_call(call);
            }
            // Raw replay envelopes also include opaque reasoning and auxiliary
            // provider fields. Rebuild these turns from normalized calls rather
            // than preserving another copy whose format depends on the provider.
            let private_turn = changed
                || calls.iter().any(|call| call.name == TOOL_NAME)
                || provider_items.iter().any(|envelope| {
                    envelope["items"].as_array().is_some_and(|items| {
                        items.iter().any(|item| {
                            let name = item["name"].as_str().unwrap_or_default();
                            name == TOOL_NAME
                                || (name == "subwake_app"
                                    && item["arguments"].as_str().is_none_or(|raw| {
                                        redact_arguments_json(name, raw).is_some()
                                            || raw.contains(REDACTED)
                                    }))
                        })
                    })
                });
            if private_turn && !provider_items.is_empty() {
                provider_items.clear();
                changed = true;
            }
            changed
        }
        Item::Tool { name, output, .. } => redact_output(name, output),
        _ => false,
    }
}
