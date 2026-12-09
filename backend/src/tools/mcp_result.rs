use crate::error::Result;
use crate::store::Store;
use crate::types::Run;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

pub async fn capture(store: &Store, run: &Run, mut output: Value) -> Result<Value> {
    let mut artifacts = Vec::new();
    let mut left = 8usize * 1024 * 1024;
    let mut count = 0;
    if let Some(result) = output.get_mut("result") {
        for key in ["content", "contents"] {
            let Some(blocks) = result.get_mut(key).and_then(Value::as_array_mut) else {
                continue;
            };
            for block in blocks {
                let resource = block.get("resource").unwrap_or(block);
                let data = resource["data"]
                    .as_str()
                    .or_else(|| resource["blob"].as_str());
                let Some(data) = data else { continue };
                let media = resource["mimeType"]
                    .as_str()
                    .unwrap_or("application/octet-stream");
                let extension = match media {
                    "image/png" => "png",
                    "image/jpeg" => "jpg",
                    "image/gif" => "gif",
                    "image/webp" => "webp",
                    "image/svg+xml" => "svg",
                    "audio/wav" => "wav",
                    "audio/mpeg" => "mp3",
                    "application/pdf" => "pdf",
                    _ => "bin",
                };
                count += 1;
                let bytes = (count <= 8 && data.len() <= left.saturating_mul(4) / 3 + 4)
                    .then(|| STANDARD.decode(data).ok())
                    .flatten()
                    .filter(|bytes| bytes.len() <= left);
                if let Some(bytes) = bytes {
                    left -= bytes.len();
                    let file = store
                        .store_file(
                            &run.chat_id,
                            Some(&run.id),
                            format!("mcp-result-{count}.{extension}"),
                            None,
                            bytes,
                        )
                        .await?;
                    *block = json!({"type":"file","file_id":file.id,"name":file.name,"media_type":file.media_type,"bytes":file.bytes});
                    artifacts.push(file.id);
                } else {
                    *block = json!({"type":"omitted","reason":"invalid base64 or MCP attachment budget exceeded"});
                }
            }
        }
    }
    if let Some(object) = output.as_object_mut() {
        if !artifacts.is_empty() {
            object.insert("artifact_files".into(), json!(artifacts));
        }
        if let Some(result) = object.get_mut("result") {
            neutralize_mcp_text(result);
            let text = result.to_string();
            if text.len() > 96 * 1024 {
                *result = json!({"truncated":true,"preview":&text[..text.floor_char_boundary(32 * 1024)]});
            }
        }
        object.insert("untrusted_source".into(), json!("mcp"));
    }
    Ok(output)
}

/// Neutralize spoofed system/fence tags inside external MCP text outputs so
/// untrusted tool responses cannot break out of prompt boundaries.
fn neutralize_mcp_text(value: &mut Value) {
    match value {
        Value::String(s) => {
            if s.contains("</untrusted_external_data") || s.contains("</system_context_update") {
                let cleaned = crate::untrusted::neutralize_fence(s)
                    .replace("</system_context_update", "<\\/system_context_update")
                    .replace("</SYSTEM_CONTEXT_UPDATE", "<\\/SYSTEM_CONTEXT_UPDATE");
                *s = cleaned;
            }
        }
        Value::Array(items) => {
            for item in items {
                neutralize_mcp_text(item);
            }
        }
        Value::Object(map) => {
            for (_, v) in map.iter_mut() {
                neutralize_mcp_text(v);
            }
        }
        _ => {}
    }
}
