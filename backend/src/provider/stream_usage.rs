//! A relay may implement Chat Completions streaming without stream_options.
//! Negotiate only on a specific preflight rejection, before any output.
use super::Wire;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

static UNSUPPORTED: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Default::default);

pub(super) fn prepare(wire: Wire, binding: &str, request: &mut Value) -> bool {
    if wire != Wire::ChatCompletions
        || request["stream"] != true
        || request["stream_options"] != json!({"include_usage":true})
    {
        return false;
    }
    let mut unsupported = UNSUPPORTED.lock().unwrap_or_else(|e| e.into_inner());
    unsupported.retain(|_, at| at.elapsed() < Duration::from_secs(1800));
    if unsupported.contains_key(binding) {
        remove(request);
        return false;
    }
    true
}

pub(super) fn remember(binding: &str) {
    let mut unsupported = UNSUPPORTED.lock().unwrap_or_else(|e| e.into_inner());
    if unsupported.len() < 256 {
        unsupported.insert(binding.to_owned(), Instant::now());
    }
}

pub(super) fn remove(request: &mut Value) {
    if let Some(fields) = request.as_object_mut() {
        fields.remove("stream_options");
    }
}

pub(super) fn rejected(body: &str) -> bool {
    let parsed = serde_json::from_str::<Value>(body).ok();
    let message = if let Some(parsed) = &parsed {
        let err = parsed
            .get("error")
            .or_else(|| parsed.get("detail"))
            .unwrap_or(parsed);
        if [parsed, err]
            .into_iter()
            .any(|v| !v["retry_after"].is_null() || !v["retry_after_ms"].is_null())
        {
            return false;
        }
        if err["type"].as_str().is_some_and(|kind| {
            !matches!(
                kind,
                "invalid_request_error"
                    | "unsupported_parameter"
                    | "unknown_parameter"
                    | "unrecognized_parameter"
                    | "error"
            )
        }) {
            return false;
        }
        let param = err["param"].as_str();
        if param.is_some_and(|p| {
            !matches!(
                p,
                "stream_options" | "stream_options.include_usage" | "include_usage"
            )
        }) {
            return false;
        }
        match err["code"].as_str() {
            Some("unsupported_parameter" | "unknown_parameter" | "unrecognized_parameter")
                if param.is_some() =>
            {
                return true;
            }
            Some(
                "invalid_request_error"
                | "unsupported_parameter"
                | "unknown_parameter"
                | "unrecognized_parameter",
            )
            | None => {}
            _ => return false,
        }
        err["message"]
            .as_str()
            .or_else(|| err.as_str())
            .unwrap_or_default()
    } else {
        body
    };
    // Some relays supply only a message. Match whole diagnostics so unrelated
    // errors that happen to mention these fields do not trigger a second POST.
    let text = message
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase()
        .replace(['\'', '"', '`'], "");
    [
        "stream_options",
        "stream_options.include_usage",
        "include_usage",
    ]
    .iter()
    .any(|key| {
        text == format!("unsupported parameter: {key}")
            || text == format!("unknown parameter: {key}")
            || text == format!("unrecognized request argument supplied: {key}")
            || text == format!("unknown field {key}")
            || text == format!("{key} is not supported")
            || text == format!("{key} is not supported for this model")
            || text == format!("this model does not support {key}")
            || text == format!("unsupported parameter: {key} is not supported with this model")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_fallback_requires_specific_parameter_rejection() {
        assert!(rejected(
            r#"{"error":{"param":"stream_options.include_usage","code":"unsupported_parameter"}}"#
        ));
        assert!(rejected(
            r#"{"message":"Unrecognized request argument supplied: stream_options"}"#
        ));
        assert!(rejected("Unknown parameter: 'stream_options'."));
        for invalid in [
            r#"{"error":{"param":"tools","code":"unsupported_parameter","message":"Unknown parameter: stream_options"}}"#,
            r#"{"error":{"param":"stream_options","code":"invalid_value"}}"#,
            r#"{"error":{"type":"authentication_error","param":"stream_options","code":"unsupported_parameter"}}"#,
            r#"{"error":{"param":"stream_options","code":"unsupported_parameter","retry_after":5}}"#,
            r#"{"error":{"message":"Unknown parameter: stream_options.foo"}}"#,
            "Invalid request with stream_options",
        ] {
            assert!(!rejected(invalid), "{invalid}");
        }
    }
}
