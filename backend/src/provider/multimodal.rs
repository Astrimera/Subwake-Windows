//! Resolve media only at the last hop. History, estimates, checkpoints and
//! diagnostics use small attachment handles rather than unbounded base64.
use super::{
    ContextFile, RegistryReply,
    registry::{ModelSpec, PersistentMode, Wire},
};
use crate::{
    error::{Fault, Result},
    store::Store,
    types::Run,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::collections::HashSet;

const HANDLE: &str = "_subwake_media";

pub(crate) fn reference(id: &str, file: &ContextFile) -> Option<Value> {
    if file.source_task.is_some() {
        return None;
    }
    let kind = if file.media_type.starts_with("audio/") {
        "input_audio"
    } else if file.media_type.starts_with("video/") {
        "input_video_reference"
    } else {
        return None;
    };
    Some(json!({"type":kind, (HANDLE):id}))
}

pub(crate) fn is_reference(part: &Value) -> bool {
    matches!(
        part["type"].as_str(),
        Some("input_audio" | "input_video_reference")
    ) && part[HANDLE].is_string()
}

// Resolve against the *configured* wire before adapting the ephemeral copy.
// Ordinary text chats keep their endpoint, history and provider binding.
pub(crate) fn persistent_wire(model: &ModelSpec) -> &'static str {
    if !model.auth.is_api() {
        "plan-local"
    } else if model.native_persistent() {
        "clock-24h"
    } else {
        "disabled"
    }
}

pub(crate) fn use_astra_responses(model: &mut ModelSpec) -> Result<()> {
    if model.wire == Wire::ChatCompletions && model.auth.is_api() && model.is_astra63() {
        if model.persistent_mode.is_none() {
            model.persistent_mode = Some(PersistentMode::Local);
        }
        let before = model.endpoint()?;
        let base = model.url.trim_end_matches('/');
        if let Some(prefix) = base.strip_suffix("/chat/completions") {
            model.url = format!("{prefix}/responses");
        }
        model.wire = Wire::Responses;
        if model.endpoint()?.origin() != before.origin() {
            return Err(Fault::invalid(
                "media requests must stay on the configured service",
            ));
        }
    }
    Ok(())
}

pub(crate) async fn adapt(store: &Store, run: &Run, model: &mut ModelSpec) -> Result<()> {
    if !model.auth.is_api() || model.wire != Wire::ChatCompletions || !model.is_astra63() {
        return Ok(());
    }
    let persistent = run
        .effort
        .as_deref()
        .or(model.default_reasoning_level.as_deref())
        == Some("persistent");
    // Look at real user messages only. Merely picking a file, deleting a
    // message, or a tool producing a clip must not reroute the conversation.
    let has_media = !persistent
        && (model.accepts_audio() || model.accepts_video())
        && sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM files f
             WHERE f.chat_id=? AND f.run_id IS NULL
             AND ((? AND f.media_type LIKE 'audio/%') OR (? AND f.media_type LIKE 'video/%'))
             AND EXISTS(SELECT 1 FROM messages m, json_each(m.item,'$.files') part
                 WHERE m.chat_id=f.chat_id AND json_extract(m.item,'$.type')='user'
                 AND part.value=f.id))",
        )
        .bind(&run.chat_id)
        .bind(model.accepts_audio())
        .bind(model.accepts_video())
        .fetch_one(&store.pool)
        .await?;
    if persistent || has_media {
        use_astra_responses(model)?;
    }
    Ok(())
}

fn hosted_tool(body: &mut Value, definition: Value) {
    if !body["tools"].is_array() {
        body["tools"] = json!([]);
    }
    if let Some(tools) = body["tools"].as_array_mut()
        && !tools.iter().any(|t| t["type"] == definition["type"])
    {
        tools.push(definition);
    }
}

pub(crate) fn finalize(model: &ModelSpec, effort: Option<&str>, body: &mut Value) {
    if model.wire != Wire::Responses {
        return;
    }
    if effort == Some("persistent") && model.native_persistent() {
        body["reasoning"] = json!({"experimental":{"persistent":{"deadline":"24h"}}});
        body["include"] = json!(["reasoning.encrypted_content"]);
        body["store"] = json!(false);
        hosted_tool(body, json!({"type":"clock"}));
    }
}

// Some Responses-compatible relays reject the hosted clock before sampling.
// Cache just this negative capability for the current model binding. A service,
// credential or model change gets a fresh negotiation. Explicit Native mode
// must always send the hosted protocol and surface a rejection to the caller.
static NO_CLOCK: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>,
> = std::sync::LazyLock::new(Default::default);

pub(super) fn can_negotiate_clock(model: &ModelSpec, body: &Value) -> bool {
    model.persistent_mode.is_none()
        && body
            .pointer("/reasoning/experimental/persistent/deadline")
            .is_some()
        && model.native_persistent()
        && body["tools"]
            .as_array()
            .is_some_and(|tools| tools.iter().any(|t| t["type"] == "clock"))
        && !body["input"].as_array().into_iter().flatten().any(|item| {
            matches!(
                item["type"].as_str(),
                Some(
                    "clock_call"
                        | "clock_call_output"
                        | "reasoning_deadline"
                        | "current_time_reminder"
                )
            )
        })
}

pub(super) fn clock_rejected(detail: &str) -> bool {
    // Accept only a known relay envelope and an optional opaque request ID.
    // Do not retry on unrelated validation errors that merely mention a clock.
    let normalized = detail.trim().trim_end_matches('.').to_ascii_lowercase();
    let detail = normalized
        .strip_prefix("upstream rejected the request: ")
        .unwrap_or(&normalized);
    let message = match detail.rsplit_once(" (request id: ") {
        Some((message, suffix))
            if suffix.strip_suffix(')').is_some_and(|id| {
                (1..=192).contains(&id.len())
                    && id
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            }) =>
        {
            message
        }
        _ => detail,
    };
    matches!(
        message,
        "unsupported tool type: clock"
            | "unsupported tool type: 'clock'"
            | "unsupported tool type: \"clock\""
    )
}

pub(super) fn clock_unavailable(binding: &str) -> bool {
    let mut unavailable = NO_CLOCK.lock().unwrap_or_else(|e| e.into_inner());
    unavailable.retain(|_, at| at.elapsed() < std::time::Duration::from_secs(1800));
    unavailable.contains_key(binding)
}

pub(super) fn remember_clock_rejection(binding: &str) {
    let mut unavailable = NO_CLOCK.lock().unwrap_or_else(|e| e.into_inner());
    if unavailable.len() < 256 {
        unavailable.insert(binding.to_owned(), std::time::Instant::now());
    }
}

pub(super) fn use_local_clock(body: &mut Value) {
    if let Some(tools) = body["tools"].as_array_mut() {
        tools.retain(|t| t["type"] != "clock");
    }
    body["reasoning"] = json!({"effort": crate::store::persistent::responses_effort("persistent")});
}

fn omitted(responses: bool, why: &str) -> Value {
    let kind = if responses { "input_text" } else { "text" };
    json!({"type":kind,"text":format!("[Media omitted: {why}. Do not infer its contents.]")})
}

fn data_url(kind: &str, bytes: &[u8]) -> String {
    let mut url = String::with_capacity(bytes.len().div_ceil(3) * 4 + 64);
    url.push_str("data:");
    url.push_str(kind);
    url.push_str(";base64,");
    STANDARD.encode_string(bytes, &mut url);
    url
}

pub(super) async fn resolve(
    client: &reqwest::Client,
    store: Option<&Store>,
    selected: &RegistryReply,
    turn: Option<&str>,
    body: &mut Value,
    compact: bool,
) -> Result<()> {
    let model = &selected.model.spec;
    let responses = model.wire == Wire::Responses;
    let key = if responses { "input" } else { "messages" };
    let mut refs = Vec::new();
    let mut video = false;
    let Some(items) = body[key].as_array() else {
        return Ok(());
    };
    for (i, item) in items.iter().enumerate().rev() {
        if matches!(
            item["type"].as_str(),
            Some("video_read_call" | "video_read_call_output")
        ) {
            video = true;
        }
        if item["role"] != "user" {
            continue;
        }
        for (j, part) in item["content"].as_array().into_iter().flatten().enumerate() {
            if is_reference(part) {
                refs.push((
                    i,
                    j,
                    part[HANDLE].as_str().unwrap().to_owned(),
                    part["type"] == "input_audio",
                ));
            }
        }
    }
    // Hosted tools are attached outside the normal tool renderer. Respect the
    // same per-model switch, including on history replay and before any upload.
    let clock = body["tools"].as_array().is_some_and(|tools| tools.iter().any(|t| t["type"] == "clock"));
    let tools_disabled = if responses && (clock || video || refs.iter().any(|r| !r.3))
        && let (Some(store), Some(_)) = (store, turn)
    {
        !store.capabilities(&selected.model.id).await?.tools_enabled()
    } else {
        false
    };
    if clock && tools_disabled {
        if model.persistent_mode == Some(PersistentMode::Native) {
            return Err(Fault::invalid("native Persistent mode requires the clock tool"));
        }
        use_local_clock(body);
        if let Some(fields) = body.as_object_mut() {
            fields.remove("tools");
            fields.remove("tool_choice");
            fields.remove("parallel_tool_calls");
        }
    }
    if video && responses && !compact && !tools_disabled {
        hosted_tool(body, json!({"type":"video_read","execution":"server"}));
    }
    if refs.is_empty() {
        return Ok(());
    }
    let mut files = std::collections::HashMap::new();
    if let (Some(store), Some(turn)) = (store, turn)
        && !compact
    {
        let run = store.run(turn).await?;
        if run.model_id != selected.model.id {
            return Err(Fault::conflict("the model changed before attaching media"));
        }
        // Bind the handle to an actual retained user upload, even on cold
        // checkpoint replay. Never hydrate an output, path or cross-chat ID.
        let ids: Vec<_> = refs.iter().map(|r| r.2.as_str()).collect();
        let rows = sqlx::query_as::<_, crate::files::File>(
            "SELECT f.* FROM files f WHERE f.chat_id=? AND f.run_id IS NULL
             AND f.id IN (SELECT value FROM json_each(?))
             AND EXISTS(SELECT 1 FROM messages m, json_each(m.item,'$.files') part
                 WHERE m.chat_id=f.chat_id AND json_extract(m.item,'$.type')='user'
                 AND part.value=f.id)",
        )
        .bind(&run.chat_id)
        .bind(serde_json::to_string(&ids)?)
        .fetch_all(&store.pool)
        .await?;
        for file in rows {
            files.insert(file.id.clone(), file);
        }
    }
    let official =
        responses && model.auth.is_api() && model.endpoint()?.host_str() == Some("api.openai.com");
    let mut budget =
        super::encoded::MAX_BODY_BYTES.saturating_sub(serde_json::to_vec(body)?.len() + 4096);
    let latest = body[key]
        .as_array()
        .and_then(|items| items.iter().rposition(|m| m["role"] == "user"));
    let mut seen = HashSet::new();
    for (i, j, id, audio) in refs {
        let part = &mut body[key][i]["content"][j];
        if compact {
            *part = omitted(responses, "summary only");
            continue;
        }
        if (audio && !model.accepts_audio()) || (!audio && !model.accepts_video()) {
            *part = omitted(responses, "model input disabled");
            continue;
        }
        if !audio && tools_disabled {
            if Some(i) == latest {
                return Err(Fault::invalid("video input requires the video_read tool"));
            }
            *part = omitted(responses, "video_read tool disabled");
            continue;
        }
        let Some(file) = files.get(&id).filter(|f| {
            f.media_type
                .starts_with(if audio { "audio/" } else { "video/" })
        }) else {
            *part = omitted(responses, "unavailable attachment");
            continue;
        };
        if !seen.insert(id) {
            *part = omitted(
                responses,
                "duplicate attachment, supplied with a later message",
            );
            continue;
        }
        let bytes = if official && !audio {
            256
        } else {
            (file.bytes as usize).div_ceil(3) * 4 + 256
        };
        if bytes > budget {
            // Do not silently skip a newly attached file.
            if Some(i) == latest {
                return Err(Fault::invalid(
                    "Attached media exceeds this request's size limit. Send fewer or shorter clips.",
                ));
            }
            *part = omitted(responses, "earlier clip outside the request size limit");
            continue;
        }
        budget -= bytes;
        let store = store.ok_or_else(|| Fault::invalid("media store is unavailable"))?;
        let bytes = store.file_bytes(file).await?;
        let mime = file.media_type.as_str();
        *part = match (responses, audio) {
            (true, true) => json!({"type":"input_audio","audio_url":data_url(mime,&bytes)}),
            (true, false) if official => {
                let file_id = super::video_upload::upload(client, selected, file, bytes).await?;
                video = true;
                json!({"type":"input_video_reference","execution":"server","file_id":file_id})
            }
            (true, false) => {
                video = true;
                json!({"type":"input_video_reference","execution":"server","video_url":data_url(mime,&bytes)})
            }
            (false, true) if matches!(mime, "audio/wav" | "audio/mpeg") => {
                let fmt = if mime == "audio/wav" { "wav" } else { "mp3" };
                json!({"type":"input_audio","input_audio":{"format":fmt,"data":STANDARD.encode(bytes)}})
            }
            (false, true) => {
                return Err(Fault::invalid(
                    "Chat Completions audio requires WAV or MP3. Use Responses for other formats.",
                ));
            }
            (false, false) => json!({"type":"video_url","video_url":{"url":data_url(mime,&bytes)}}),
        };
    }
    if video && responses && !compact && !tools_disabled {
        hosted_tool(body, json!({"type":"video_read","execution":"server"}));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_explicit_clock_rejection_allows_negotiation() {
        assert!(clock_rejected("Unsupported tool type: clock"));
        assert!(clock_rejected(
            "Upstream rejected the request: Unsupported tool type: clock (request id: qa_123-AB)"
        ));
        assert!(!clock_rejected(
            "Unsupported tool type: clock (request id: wrong) extra"
        ));
        assert!(!clock_rejected(
            "Other failure: Unsupported tool type: clock"
        ));
        assert!(!clock_rejected(
            "Unsupported tool type: clock (request id: )"
        ));
        assert!(clock_rejected("Unsupported tool type: 'clock'."));
        for message in [
            "unsupported",
            "bad tool",
            "Unsupported tool type: video_read",
            "invalid request",
            "unsupported tool type: clock override",
        ] {
            assert!(!clock_rejected(message));
        }
    }
}
