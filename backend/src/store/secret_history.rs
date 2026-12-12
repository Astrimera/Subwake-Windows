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
            | "env_json"
            | "webhook_secret"
            | "onebot_token"
            | "event_secret"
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

fn base64_data_url_span(rest: &str) -> Option<usize> {
    let bytes = rest.as_bytes();
    if bytes.len() < 16 || !bytes[..5].eq_ignore_ascii_case(b"data:") {
        return None;
    }
    let header_limit = bytes.len().min(128);
    let comma_idx = bytes[5..header_limit].iter().position(|&b| b == b',')? + 5;
    let header = &rest[5..comma_idx];
    if header.bytes().any(|b| {
        b.is_ascii_whitespace()
            || b.is_ascii_control()
            || matches!(b, b'"' | b'\'' | b'<' | b'>')
    }) {
        return None;
    }
    let lower_header = header.to_ascii_lowercase();
    if !lower_header.contains('/') || !lower_header.ends_with(";base64") {
        return None;
    }
    let payload_start = comma_idx + 1;
    let payload_len = bytes[payload_start..]
        .iter()
        .take_while(|&&b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'-' | b'_'))
        .count();
    (payload_len >= 16).then_some(payload_start + payload_len)
}

fn is_base64_data_url(text: &str) -> bool {
    let trimmed = text.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 16 || !bytes[..5].eq_ignore_ascii_case(b"data:") {
        return false;
    }
    let header_limit = bytes.len().min(128);
    let Some(comma_rel) = bytes[5..header_limit].iter().position(|&b| b == b',') else {
        return false;
    };
    let comma_idx = comma_rel + 5;
    let header = &trimmed[5..comma_idx];
    if header.bytes().any(|b| {
        b.is_ascii_whitespace()
            || b.is_ascii_control()
            || matches!(b, b'"' | b'\'' | b'<' | b'>')
    }) {
        return false;
    }
    let lower_header = header.to_ascii_lowercase();
    if !lower_header.contains('/') || !lower_header.ends_with(";base64") {
        return false;
    }
    let payload = &bytes[comma_idx + 1..];
    let mut non_ws = 0usize;
    for &b in payload {
        if b.is_ascii_whitespace() {
            continue;
        }
        if !(b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'-' | b'_')) {
            return false;
        }
        non_ws += 1;
    }
    non_ws >= 16
}

/// Scrub common high-entropy inline API tokens / bearer credentials from
/// arbitrary strings (e.g., shell commands, tool outputs, MCP payloads) so
/// secrets passed outside `agent_credentials` do not persist in plaintext.
pub(crate) fn scrub_inline_secrets(text: &str) -> Option<String> {
    const PREFIXES: &[&str] = &[
        "sk-proj-",
        "sk-ant-",
        "sk-",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "github_pat_",
        "AIza",
        "AKIA",
        "xoxb-",
        "xoxp-",
    ];
    if !PREFIXES.iter().any(|p| text.contains(p)) && !text.contains("Bearer ") {
        return None;
    }
    // Never mutate pure base64 data URLs (e.g., `data:image/jpeg;base64,...`):
    // high-entropy binary image payloads routinely contain random 4-char sequences
    // like `AIza` or `AKIA`, and replacing them with `[REDACTED]` corrupts the image.
    if is_base64_data_url(text) {
        return None;
    }
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    let mut changed = false;
    while i < bytes.len() {
        let rest = &text[i..];
        if let Some(span) = base64_data_url_span(rest) {
            out.push_str(&rest[..span]);
            i += span;
            continue;
        }
        let left_boundary_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        if left_boundary_ok
            && let Some(after_bearer) = rest.strip_prefix("Bearer ")
        {
            let tok_len = after_bearer
                .bytes()
                .take_while(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'+' | b'/' | b'=')
                })
                .count();
            if tok_len >= 24 {
                out.push_str("Bearer ");
                out.push_str(REDACTED);
                i += "Bearer ".len() + tok_len;
                changed = true;
                continue;
            }
        }
        let mut matched_prefix = None;
        if left_boundary_ok {
            for prefix in PREFIXES {
                if rest.starts_with(prefix) {
                    matched_prefix = Some(*prefix);
                    break;
                }
            }
        }
        if let Some(prefix) = matched_prefix {
            let tok_len = rest
                .bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                .count();
            if tok_len >= prefix.len() + 14 {
                out.push_str(REDACTED);
                i += tok_len;
                changed = true;
                continue;
            }
        }
        let ch = rest.chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    changed.then_some(out)
}

fn is_media_object(map: &serde_json::Map<String, Value>) -> bool {
    matches!(
        map.get("type").and_then(Value::as_str),
        Some("input_image" | "image_url" | "image")
    )
}

fn scrub_value_strings(value: &mut Value) -> bool {
    match value {
        Value::String(text) => {
            if let Some(scrubbed) = scrub_inline_secrets(text) {
                *text = scrubbed;
                true
            } else {
                false
            }
        }
        Value::Array(items) => {
            let mut changed = false;
            for item in items {
                changed |= scrub_value_strings(item);
            }
            changed
        }
        Value::Object(map) => {
            let media_obj = is_media_object(map);
            let mut changed = false;
            for (k, v) in map.iter_mut() {
                if media_obj && matches!(k.as_str(), "image_url" | "data") {
                    continue;
                }
                changed |= scrub_value_strings(v);
            }
            changed
        }
        _ => false,
    }
}

/// Hook commands receive only public, scrubbed event data, including nested MCP arguments.
pub(crate) fn redact_hook_payload(payload: &mut Value) -> bool {
    fn private_fields(value: &mut Value) -> bool {
        let mut changed = false;
        match value {
            Value::Object(fields) => {
                for (key, value) in fields {
                    let normalized = key.to_ascii_lowercase().replace(['_', '-'], "");
                    if secret_field(key)
                        || matches!(
                            normalized.as_str(),
                            "token"
                                | "apikey"
                                | "xapikey"
                                | "cookie"
                                | "setcookie"
                                | "privatekey"
                                | "accesstoken"
                                | "refreshtoken"
                                | "clientsecret"
                                | "proxyauthorization"
                                | "passphrase"
                                | "database64"
                        )
                    {
                        if !value.is_null() && value.as_str() != Some(REDACTED) {
                            *value = Value::String(REDACTED.into());
                            changed = true;
                        }
                    } else {
                        changed |= private_fields(value);
                    }
                }
            }
            Value::Array(values) => {
                for value in values {
                    changed |= private_fields(value);
                }
            }
            _ => {}
        }
        changed
    }
    let fields = private_fields(payload);
    scrub_value_strings(payload) || fields
}

pub(crate) fn redact_arguments(name: &str, args: &mut Value) -> bool {
    let mut changed = managed(name) && redact_fields(args);
    changed |= scrub_value_strings(args);
    changed
}

pub(crate) fn redact_output(name: &str, output: &mut Value) -> bool {
    let mut changed = managed(name) && redact_fields(output);
    changed |= scrub_value_strings(output);
    changed
}

fn redact_arguments_json(name: &str, raw: &str) -> Option<String> {
    if managed(name) {
        return match serde_json::from_str::<Value>(raw) {
            Ok(mut value) => {
                let mut changed = redact_fields(&mut value);
                changed |= scrub_value_strings(&mut value);
                changed.then(|| value.to_string())
            }
            // An incomplete JSON string can already contain an entire credential.
            // The original parse error will still be returned to the executing tool.
            Err(_) => Some("{}".into()),
        };
    }
    scrub_inline_secrets(raw)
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
            text,
        } => {
            let mut changed = false;
            if let Some(scrubbed) = scrub_inline_secrets(text) {
                *text = scrubbed;
                changed = true;
            }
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn never_corrupts_base64_image_data_urls_containing_random_secret_prefixes() {
        let data_url = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/mX+pxXQtCJdsj99qjPPoKHtcVjr/AIzaQlxoVrfxxqTaTLuOP4X4/niux0Lw/AKIA1234567890ABCDEFGH==";
        assert_eq!(scrub_inline_secrets(data_url), None);

        let mut output = json!({
            "ok": true,
            "path": "C:\\temp\\photo.png",
            "__codex_wire_item": {
                "type": "function_call_output",
                "call_id": "call_1",
                "output": [{
                    "type": "input_image",
                    "image_url": data_url,
                    "detail": "high"
                }]
            }
        });
        assert!(!redact_output("view_image", &mut output));
        assert_eq!(
            output["__codex_wire_item"]["output"][0]["image_url"].as_str(),
            Some(data_url)
        );
    }

    #[test]
    fn preserves_embedded_base64_data_urls_while_still_scrubbing_real_inline_secrets() {
        let embedded = "preview=data:image/png;base64,iVBORw0KGgo/AIzaQlxoVrfxxqTaTLuOP4X4/niux0Lw== token=AIzaSyDummyGoogleApiKey123456789012345";
        let scrubbed = scrub_inline_secrets(embedded).expect("real inline key should be scrubbed");
        assert!(scrubbed.contains("data:image/png;base64,iVBORw0KGgo/AIzaQlxoVrfxxqTaTLuOP4X4/niux0Lw=="));
        assert!(scrubbed.ends_with("token=[REDACTED]"));
        assert!(!scrubbed.contains("DummyGoogleApiKey"));
    }

    #[test]
    fn still_redacts_real_inline_secrets_and_hook_data_base64() {
        let text = "curl -H 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc123' https://api.example.com?k=sk-proj-1234567890abcdefghij";
        let scrubbed = scrub_inline_secrets(text).expect("inline secrets should be scrubbed");
        assert!(scrubbed.contains("Bearer [REDACTED]"));
        assert!(scrubbed.contains("?k=[REDACTED]"));

        let mut hook_payload = json!({
            "data_base64": "YWJjZGVm",
            "other": "ok"
        });
        assert!(redact_hook_payload(&mut hook_payload));
        assert_eq!(hook_payload["data_base64"], "[REDACTED]");
    }
}
