use crate::{items, str_field};
use anyhow::{Result, ensure};
use axum::http::StatusCode;
use bytes::Bytes;
use futures::{Stream, StreamExt};
use regex::Regex;
use serde::de::{Deserializer, Error, MapAccess, Visitor};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::LazyLock;

pub(super) const INVALID_VERDICT: &str =
    "Automatic approval returned an invalid or incomplete JSON verdict";

pub(super) fn approval_schema(body: &Value) -> Option<&Value> {
    let format = &body["text"]["format"];
    let schema = &format["schema"];
    let fields = schema["properties"].as_object()?;
    (format["type"] == "json_schema"
        && schema["type"] == "object"
        && schema["additionalProperties"] == false
        && schema["required"] == json!(["outcome"])
        && fields.len() == 4
        && ["outcome", "risk_level", "user_authorization", "rationale"]
            .iter()
            .all(|key| fields.contains_key(*key))
        && fields["outcome"] == json!({"type":"string","enum":["allow","deny"]})
        && fields.values().all(|field| {
            field["type"] == "string"
                && field
                    .as_object()
                    .is_some_and(|f| f.keys().all(|name| name == "type" || name == "enum"))
        }))
    .then_some(schema)
}

pub(super) fn set_format(body: &mut Value, mode: &str, chat: bool) {
    if chat {
        if mode == "json_object" {
            body["response_format"] = json!({"type":mode});
        } else if let Some(request) = body.as_object_mut() {
            request.remove("response_format");
        }
    } else if mode == "json_object" {
        body["text"]["format"] = json!({"type":mode});
    } else if let Some(text) = body.get_mut("text").and_then(Value::as_object_mut) {
        text.remove("format");
        if text.is_empty()
            && let Some(body) = body.as_object_mut()
        {
            body.remove("text");
        }
    }
}

pub(super) fn rejects_format(details: &Value, status: StatusCode, host: &str) -> bool {
    static FORMAT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"response[_ .-]format|text\.format|json[_ .-](schema|object|mode)|structured outputs?|响应格式|输出格式|结构化输出").unwrap()
    });
    static REJECT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"unsupported|not supported|not available|unavailable|unknown|unrecognized|not (allowed|compatible|enabled)|invalid schema|cannot be used|(only|must) (be|use|support)|requires?\s+.*strict|不支持|不可用").unwrap()
    });
    let message = str_field(details, "message").to_lowercase();
    if host == "openrouter.ai" && status == StatusCode::NOT_FOUND {
        return message.starts_with("no endpoints found that can handle the requested parameters");
    }
    let param = str_field(details, "param").to_ascii_lowercase();
    let code = str_field(details, "code").to_ascii_lowercase();
    matches!(status.as_u16(), 400 | 422)
        && (param == "text" || FORMAT.is_match(&param) || FORMAT.is_match(&message))
        && (matches!(
            code.as_str(),
            "unsupported_parameter"
                | "unsupported_value"
                | "unknown_parameter"
                | "invalid_json_schema"
        ) || REJECT.is_match(&message))
}

pub(super) fn validate_approval(text: &str, schema: &Value) -> Result<()> {
    struct Verdict;
    impl<'de> Visitor<'de> for Verdict {
        type Value = HashMap<String, String>;
        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("one approval verdict")
        }
        fn visit_map<A: MapAccess<'de>>(
            self,
            mut map: A,
        ) -> std::result::Result<Self::Value, A::Error> {
            let mut fields = HashMap::new();
            while let Some((key, value)) = map.next_entry()? {
                if fields.insert(key, value).is_some() {
                    return Err(A::Error::custom("repeated approval field"));
                }
            }
            Ok(fields)
        }
    }
    let mut parser = serde_json::Deserializer::from_str(text);
    let fields = parser.deserialize_map(Verdict)?;
    parser.end()?;
    ensure!(fields.contains_key("outcome"), "{INVALID_VERDICT}");
    for (key, value) in fields {
        let spec = schema["properties"]
            .get(key)
            .filter(|spec| spec.is_object());
        ensure!(
            spec.is_some_and(|spec| !spec["enum"].is_array()
                || items(&spec["enum"]).iter().any(|choice| choice == &value)),
            "{INVALID_VERDICT}"
        );
    }
    Ok(())
}

pub(super) fn sse(value: &Value) -> Bytes {
    Bytes::from(format!("data: {value}\n\n"))
}

pub(super) fn frames(response: reqwest::Response) -> impl Stream<Item = Result<Value>> {
    async_stream::try_stream! {
        let json = response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|header| header.to_str().ok())
            .is_some_and(|kind| kind.split(';').next() == Some("application/json"));
        if json {
            yield super::bounded_json(response,16 * 1024 * 1024).await?;
        } else {
            let mut stream = response.bytes_stream();
            let mut pending = Vec::new();
            let mut data = Vec::new();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk?;
                for segment in chunk.split_inclusive(|byte| *byte == b'\n') {
                    pending.extend_from_slice(segment);
                    if pending.len()+data.len() > 16 * 1024 * 1024 {
                        Err(anyhow::anyhow!("上游流事件过大"))?;
                    }
                    if !pending.ends_with(b"\n") { continue; }
                    let line = pending.strip_suffix(b"\n").unwrap_or_default();
                    let line = line.strip_suffix(b"\r").unwrap_or(line);
                    if let Some(value) = line.strip_prefix(b"data:") {
                        append(&mut data,value);
                    } else if line.is_empty() && !data.is_empty() {
                        if data == b"[DONE]" { return; }
                        yield serde_json::from_slice(&data)?;
                        data.clear();
                    }
                    pending.clear();
                }
            }
            if let Some(value) = pending.strip_prefix(b"data:") { append(&mut data,value); }
            if !data.is_empty() && data != b"[DONE]" { yield serde_json::from_slice(&data)?; }
        }
    }
}

fn append(data: &mut Vec<u8>, value: &[u8]) {
    if !data.is_empty() {
        data.push(b'\n');
    }
    data.extend_from_slice(value.trim_ascii_start());
}

pub(super) fn checked_responses(
    response: reqwest::Response,
    schema: Value,
) -> impl Stream<Item = Result<Bytes, Infallible>> {
    async_stream::stream! {
        let events = frames(response);
        futures::pin_mut!(events);
        let mut id = Value::Null;
        let mut message: Option<Value> = None;
        let mut multiple = false;
        let mut tool_call = false;
        while let Some(Ok(frame)) = events.next().await {
            let item = &frame["item"];
            let response = &frame["response"];
            if !response["id"].is_null() { id = response["id"].clone(); }
            let kind = str_field(&frame,"type");
            match kind {
                "response.failed" | "response.incomplete" | "error" => {
                    yield Ok(sse(&frame)); return;
                }
                "response.completed" => {
                    if !tool_call {
                        let Some(message) = message else { break; };
                        let item = &message["item"];
                        let content = items(&item["content"]);
                        let text = content.iter().filter_map(|part| part["text"].as_str()).collect::<String>();
                        if multiple || item["role"] != "assistant" || (!item["status"].is_null() && item["status"] != "completed")
                            || (!response["status"].is_null() && response["status"] != "completed")
                            || content.iter().any(|part| part["type"] != "output_text")
                            || validate_approval(&text,&schema).is_err()
                        { break; }
                        yield Ok(sse(&message));
                    }
                    yield Ok(sse(&frame)); return;
                }
                "response.output_item.added" if item["type"] == "message" => continue,
                "response.output_item.done" if item["type"] == "message" => {
                    multiple |= message.replace(frame).is_some();
                    continue;
                }
                "response.output_item.done" if item["type"] == "function_call" || item["type"] == "custom_tool_call" => {
                    tool_call = true;
                }
                _ if ["response.output_text.","response.refusal.","response.content_part."].iter().any(|prefix| kind.starts_with(prefix)) => continue,
                _ => {}
            }
            yield Ok(sse(&frame));
        }
        yield Ok(failed(&id,INVALID_VERDICT));
    }
}

pub(super) fn failed(id: &Value, message: &str) -> Bytes {
    sse(
        &json!({"type":"response.failed","response":{"id":id,"error":{"code":"upstream_error","message":message}}}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approval_requires_a_single_valid_verdict() {
        let schema = json!({"properties":{"outcome":{"type":"string","enum":["allow","deny"]},
            "rationale":{"type":"string"}}});
        assert!(validate_approval(r#"{"outcome":"allow","rationale":"test"}"#, &schema).is_ok());
        assert!(validate_approval(r#"{"outcome":"deny","outcome":"allow"}"#, &schema).is_err());
        assert!(validate_approval(r#"{"outcome":"maybe"}"#, &schema).is_err());
        assert!(validate_approval(r#"{"outcome":"allow","unexpected":"yes"}"#, &schema).is_err());
    }
}
