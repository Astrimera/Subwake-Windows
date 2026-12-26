//! Chat Completions expects multimodal parts in user messages. A tool's
//! string content must not contain a serialized array of base64 pictures.
use serde_json::{Value, json};

pub(super) fn is_image(part: &Value) -> bool {
    matches!(part["type"].as_str(), Some("input_image" | "image_url"))
}

// Take ownership of the URL. The normalized input may contain a plain
// Responses string or the nested Chat Completions form.
fn image(mut part: Value) -> Option<Value> {
    let source = part.get_mut("image_url")?.take();
    let mut image = match source {
        Value::String(url) => {
            let mut field = json!({});
            field["url"] = Value::String(url);
            field
        }
        Value::Object(mut fields) if fields.get("url")?.is_string() => {
            fields.retain(|key, _| matches!(key.as_str(), "url" | "detail"));
            Value::Object(fields)
        }
        _ => return None,
    };
    if let Some(detail @ ("low" | "high" | "auto")) = part["detail"].as_str() {
        image["detail"] = json!(detail);
    } else if !matches!(image["detail"].as_str(), Some("low" | "high" | "auto")) {
        image.as_object_mut()?.remove("detail");
    }
    let mut result = json!({"type":"image_url"});
    result["image_url"] = image;
    Some(result)
}

pub(super) fn user_parts(parts: Vec<Value>, vision: bool) -> Vec<Value> {
    parts
        .into_iter()
        .filter_map(|mut part| {
            if let Some(text) = part.get_mut("text").filter(|v| v.is_string()) {
                let mut field = json!({"type":"text"});
                field["text"] = text.take();
                return Some(field);
            }
            if crate::provider::multimodal::is_reference(&part) { return Some(part); }
            if !is_image(&part) {
                return None;
            }
            if !vision {
                return Some(json!({"type":"text","text":super::truncate::NO_IMAGE_TEXT}));
            }
            image(part)
        })
        .collect()
}

#[derive(Default)]
pub(super) struct ToolImages(Vec<Value>);

impl ToolImages {
    pub fn output(&mut self, call: &Value, value: Value, vision: bool) -> String {
        let parts = match value {
            Value::String(text) => return text,
            Value::Array(parts) if parts.iter().any(is_image) => parts,
            other => return other.to_string(),
        };
        let mut text = Vec::new();
        let mut labelled = false;
        for mut part in parts {
            if is_image(&part) {
                if !vision {
                    text.push(super::truncate::NO_IMAGE_TEXT.to_owned());
                } else if let Some(photo) = image(part) {
                    if !labelled {
                        self.0.push(json!({"type":"text","text":format!("Image data from tool call {call}.")}));
                        labelled = true;
                    }
                    self.0.push(photo);
                } else {
                    text.push("[Image unavailable]".to_owned());
                }
            } else if matches!(part["type"].as_str(), Some("input_text" | "text"))
                && let Value::String(body) = part["text"].take()
            {
                text.push(body);
            } else {
                text.push(part.to_string());
            }
        }
        if text.is_empty() {
            "See the image after the tool results.".to_owned()
        } else {
            text.join("\n")
        }
    }

    /// Never insert a user message between an assistant's parallel tool results.
    pub fn flush(&mut self, messages: &mut Vec<Value>) {
        if self.0.is_empty() {
            return;
        }
        let mut message = json!({"role":"user"});
        message["content"] = Value::Array(std::mem::take(&mut self.0));
        messages.push(message);
    }
}
