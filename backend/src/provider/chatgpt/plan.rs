//! Wire rules specific to the ChatGPT plan usage preview. Never run these
//! transformations for user API keys, local providers, or external harnesses.
use super::*;

const NAMESPACE: &str = "subwake";
const LIMIT: &str = "subscription_sharing_usage_limit_exceeded";
pub(crate) const REVOKED: &str = "chatgpt_grant_revoked";
const UNSUPPORTED: &str = "subscription_sharing_unsupported_capability";

pub(crate) fn request_id(headers: &reqwest::header::HeaderMap) -> Option<String> {
    headers
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .and_then(safe_tag)
}
fn safe_tag(s: &str) -> Option<String> {
    (!s.is_empty()
        && s.len() <= 180
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-[]:/".contains(&b)))
    .then(|| s.to_owned())
}
fn error_object(body: &Value) -> &Value {
    body.pointer("/response/error")
        .filter(|v| !v.is_null())
        .or_else(|| body.get("error"))
        .unwrap_or(body)
}
pub(crate) fn error_code(body: &Value) -> &str {
    let err = error_object(body);
    err["code"]
        .as_str()
        .or_else(|| err.as_str())
        .or_else(|| body["code"].as_str())
        .or_else(|| {
            err["type"]
                .as_str()
                .filter(|s| *s != "error" && !s.starts_with("response."))
        })
        .unwrap_or_default()
}
pub(crate) fn is_revoked(code: &str) -> bool {
    matches!(
        code,
        REVOKED
            | "token_revoked"
            | "access_token_revoked"
            | "authorization_revoked"
            | "app_disconnected"
    )
}

pub(crate) fn should_refresh(status: StatusCode, code: &str) -> bool {
    status == StatusCode::UNAUTHORIZED
        && matches!(
            code,
            "" | "invalid_token"
                | "expired_token"
                | "token_expired"
                | "access_token_expired"
                | "invalid_api_key"
                | "authentication_error"
        )
}

pub(crate) fn plan_error(status: StatusCode, body: &Value, rid: Option<&str>) -> Fault {
    let err = error_object(body);
    let code = error_code(body);
    let (kind, detail) = match code {
        code if is_revoked(code) => (
            REVOKED,
            "This ChatGPT authorization was revoked. Sign in again in Models & API.",
        ),
        LIMIT => (
            LIMIT,
            "ChatGPT plan usage is paused. Check https://chatgpt.com/settings/usage and resume in Models & API.",
        ),
        UNSUPPORTED => (
            UNSUPPORTED,
            "This capability is not supported for ChatGPT plan usage. Check the indicated parameter.",
        ),
        "subscription_sharing_user_not_eligible" => (
            "subscription_sharing_user_not_eligible",
            "The selected ChatGPT account, workspace or policy does not allow plan usage.",
        ),
        "subscription_sharing_usage_unavailable" | "subscription_sharing_user_unavailable" => (
            "chatgpt_temporarily_unavailable",
            "ChatGPT could not verify plan availability. Retry later.",
        ),
        "subscription_sharing_route_not_supported" => (
            "subscription_sharing_route_not_supported",
            "This endpoint is unavailable for ChatGPT plan usage.",
        ),
        "subscription_sharing_invalid_user" => (
            "subscription_sharing_invalid_user",
            "ChatGPT could not validate the subscriber. Check the selected account.",
        ),
        "chatpass_v2_scope_not_authorized" | "chatpass_v2_invalid_authorization_context" => (
            "chatgpt_grant_error",
            "This ChatGPT grant does not allow this operation. Check plan permissions.",
        ),
        _ => ("chatgpt_provider_error", "ChatGPT plan request failed."),
    };
    let mut message = format!("{detail} HTTP {}", status.as_u16());
    if let Some(c) = safe_tag(code) {
        message.push_str(&format!(" [{c}]"))
    }
    if let Some(p) = err["param"].as_str().and_then(safe_tag) {
        message.push_str(&format!(" param={p}"))
    }
    if let Some(r) = rid
        .or_else(|| body["request_id"].as_str())
        .and_then(safe_tag)
    {
        message.push_str(&format!(" request_id={r}"));
    }
    if kind == "chatgpt_provider_error"
        && let Some(msg) = err["message"]
            .as_str()
            .or_else(|| err["detail"].as_str())
            .or_else(|| body["detail"].as_str())
    {
        let clean = crate::store::secret_history::scrub_inline_secrets(msg)
            .unwrap_or_else(|| msg.to_owned());
        message.push(' ');
        message.extend(clean.chars().take(420));
    }
    Fault::new(status, kind, message)
}

/// A tier is a request, not a guarantee. Only copy known tier codes into run
/// diagnostics. An omitted or new code is unknown, never proof of Fast mode.
pub(crate) fn service_tier(message: &Value) -> Option<&'static str> {
    let reported = message["service_tier"].as_str()?;
    [
        "default",
        "priority",
        "fast",
        "standard",
        "auto",
        "flex",
        "ultrafast",
        "scale",
    ]
    .into_iter()
    .find(|tier| *tier == reported)
}

pub(crate) fn record_tier(usage: &mut Value, requested: Option<&str>, actual: Option<&str>) {
    if requested.is_some() || actual.is_some() {
        if !usage.is_object() {
            *usage = json!({});
        }
        usage["subwake_plan_tier"] = json!({"requested":requested, "actual":actual});
    }
}

pub(crate) fn inspect_event(event: &Value, rid: Option<&str>) -> Result<()> {
    let kind = event["type"].as_str().unwrap_or_default();
    if kind == "response.incomplete"
        || event.pointer("/response/status") == Some(&json!("incomplete"))
    {
        return Err(Fault::upstream(format!(
            "ChatGPT response.incomplete ({}). Check the partial result before retrying.",
            event
                .pointer("/response/incomplete_details/reason")
                .and_then(Value::as_str)
                .and_then(safe_tag)
                .as_deref()
                .unwrap_or("unknown")
        )));
    }
    if matches!(kind, "response.failed" | "error")
        || event.pointer("/response/status") == Some(&json!("failed"))
        || event
            .pointer("/response/error")
            .is_some_and(|v| !v.is_null())
        || event.get("error").is_some_and(|v| !v.is_null())
    {
        let status = event["status"]
            .as_u64()
            .and_then(|s| u16::try_from(s).ok())
            .and_then(|s| StatusCode::from_u16(s).ok())
            .filter(|s| s.is_client_error() || s.is_server_error())
            .unwrap_or_else(|| match error_code(event) {
                LIMIT => StatusCode::TOO_MANY_REQUESTS,
                UNSUPPORTED => StatusCode::BAD_REQUEST,
                "subscription_sharing_user_not_eligible"
                | "subscription_sharing_route_not_supported" => StatusCode::FORBIDDEN,
                "subscription_sharing_invalid_user" => StatusCode::UNAUTHORIZED,
                code if is_revoked(code) => StatusCode::UNAUTHORIZED,
                _ => StatusCode::BAD_GATEWAY,
            });
        return Err(plan_error(status, event, rid));
    }
    Ok(())
}

fn media(part: &Value) -> bool {
    matches!(
        part["type"].as_str(),
        Some("input_audio" | "input_video" | "input_video_reference" | "audio_url" | "video_url")
    ) || part.get("_subwake_media").is_some()
        || ["file_data", "file_url", "mime_type"]
            .iter()
            .filter_map(|k| part[k].as_str())
            .any(|s| {
                s.starts_with("data:audio/")
                    || s.starts_with("data:video/")
                    || s.starts_with("audio/")
                    || s.starts_with("video/")
            })
}
fn clean_function(mut tool: Value) -> Option<Value> {
    if !matches!(tool["type"].as_str(), Some("function" | "custom")) {
        return None;
    }
    tool.as_object_mut()?.remove("defer_loading");
    Some(tool)
}

pub(crate) fn prepare_plan_request(body: &mut Value, model: &ModelSpec) -> Result<()> {
    let fields = body
        .as_object_mut()
        .ok_or_else(|| Fault::invalid("Expected a Responses request"))?;
    for key in [
        "background",
        "conversation",
        "max_output_tokens",
        "max_tool_calls",
        "metadata",
        "moderation",
        "multi_agent",
        "prompt",
        "prompt_cache_retention",
        "safety_identifier",
        "temperature",
        "top_logprobs",
        "top_p",
        "truncation",
        "user",
        "previous_response_id",
        "context_management",
    ] {
        fields.remove(key);
    }
    fields.insert("stream".into(), json!(true));
    fields.insert("store".into(), json!(false));
    // The hosted clock and the old "disabled" marker are not plan features.
    // Use normal model reasoning and Subwake's durable sleep/wake controls.
    if fields
        .get("reasoning")
        .and_then(|r| r.get("effort"))
        .is_some_and(|e| e == "disabled" || e == "persistent")
    {
        fields.remove("reasoning");
    }
    // GPT-6.2+ renders top-level instructions after all eligible cache
    // boundaries. Put reusable chat guidance in the initial developer block.
    // Native mode already emits this block. Leave one-off requests alone.
    let stable_instructions = if fields
        .get("prompt_cache_key")
        .and_then(Value::as_str)
        .is_some_and(|k| !k.is_empty())
        && matches!(
            super::super::pricing::model_slug(&model.model).as_str(),
            "gpt-6.3-astra" | "gpt-6.2-astra" | "gpt-6.2-sol"
        )
        && fields
            .get("instructions")
            .and_then(Value::as_str)
            .is_some_and(|text| !text.trim().is_empty())
    {
        fields.remove("instructions")
    } else {
        None
    };
    let items = fields
        .get_mut("input")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| Fault::invalid("ChatGPT plan requests require an input array"))?;
    if let Some(text) = stable_instructions {
        items.insert(0, json!({"type":"message","role":"developer","content":[{"type":"input_text","text":text}]}));
    }
    items.retain(|item| {
        !matches!(
            item["type"].as_str(),
            Some(
                "tool_search_call"
                    | "tool_search_output"
                    | "video_read_call"
                    | "video_read_call_output"
                    | "clock_call"
                    | "clock_call_output"
            )
        )
    });
    let last_user = items.iter().rposition(|item| item["role"] == "user");
    for (pos, item) in items.iter_mut().enumerate() {
        // Keep older mixed-media chats usable. Never upload historical audio
        // or video; the newest turn receives an explicit capability error.
        if last_user.is_some_and(|last| pos < last)
            && let Some(parts) = item.get_mut("content").and_then(Value::as_array_mut)
        {
            for part in parts.iter_mut().filter(|p| media(p)) {
                *part = json!({"type":"input_text","text":"[Earlier audio/video omitted: unavailable on this plan connection.]"});
            }
        }
        if media(item)
            || item["content"]
                .as_array()
                .is_some_and(|parts| parts.iter().any(media))
        {
            return Err(Fault::invalid(
                "ChatGPT plan usage does not accept audio or video. Choose a compatible API model or remove the media.",
            ));
        }
        if item["role"] == "system" {
            item["role"] = json!("developer");
        }
        if matches!(
            item["type"].as_str(),
            Some("function_call" | "custom_tool_call")
        ) && item["namespace"].is_null()
        {
            item["namespace"] = json!(NAMESPACE);
        }
    }
    if let Some(tier) = fields.get("service_tier").and_then(Value::as_str)
        && !model.service_tiers.iter().any(|t| t.id == tier)
    {
        return Err(Fault::invalid(
            "The selected ChatGPT model does not advertise that service tier.",
        ));
    }
    if let Some(Value::Array(tools)) = fields.remove("tools") {
        let mut local = Vec::new();
        let mut hosted = Vec::new();
        for mut tool in tools {
            match tool["type"].as_str() {
                Some("function" | "custom") => local.extend(clean_function(tool)),
                Some("namespace") => {
                    if let Some(Value::Array(children)) =
                        tool.as_object_mut().and_then(|v| v.remove("tools"))
                    {
                        let children: Vec<_> =
                            children.into_iter().filter_map(clean_function).collect();
                        if !children.is_empty() {
                            tool["tools"] = Value::Array(children);
                            hosted.push(tool);
                        }
                    }
                }
                Some("web_search" | "web_search_preview")
                    if model.supports_search_tool != Some(false) =>
                {
                    hosted.push(tool)
                }
                _ => {}
            }
        }
        if !local.is_empty() {
            hosted.insert(0,json!({"type":"namespace","name":NAMESPACE,
            "description":"Local Subwake tools. Invoke only within the user's granted permissions.","tools":local}));
        }
        if !hosted.is_empty() {
            fields.insert("tools".into(), Value::Array(hosted));
        } else {
            fields.remove("tool_choice");
            fields.remove("parallel_tool_calls");
        }
    }
    Ok(())
}
