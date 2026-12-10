use super::{
    ContextFile, Definition, RegistryReply,
    registry::{Wire, normalize_chatgpt_service_tier},
};
use crate::types::Item;
use serde_json::{Value, json};
use std::collections::HashMap;

#[allow(clippy::too_many_arguments)]
pub fn request(
    selected: &RegistryReply,
    binding: &str,
    effort: Option<&str>,
    service_tier: Option<&str>,
    cache_key: Option<&str>,
    instructions: &str,
    items: &[Item],
    files: &HashMap<String, ContextFile>,
    tools: &[Definition],
) -> Value {
    let model = &selected.model.spec;
    let is_chatgpt = selected.is_chatgpt();
    let is_responses = model.wire == Wire::Responses;
    let stream_flag = if is_chatgpt { true } else { model.stream };
    let mut body = json!({"model":model.model,"stream":stream_flag});
    let mut input = Vec::new();
    if is_responses {
        let effective_instructions = if is_chatgpt && instructions.trim().is_empty() {
            "You are a helpful assistant."
        } else {
            instructions
        };
        body["instructions"] = json!(effective_instructions);
        body["store"] = json!(false);
        // Routes requests that share a prefix to the same cache.
        if let Some(key) = cache_key.filter(|key| !key.is_empty()) {
            body["prompt_cache_key"] = json!(key);
        }
        let is_official_openai = !is_chatgpt
            && selected
                .model
                .spec
                .endpoint()
                .ok()
                .and_then(|url| url.host_str().map(str::to_owned))
                .as_deref()
                == Some("api.openai.com");
        if is_official_openai {
            body["prompt_cache_retention"] = json!("24h");
        }
        if is_chatgpt {
            body["include"] = json!(["reasoning.encrypted_content"]);
            body["parallel_tool_calls"] = json!(true);
            body["tool_choice"] = json!("auto");
            if let Some(tier) = normalize_chatgpt_service_tier(service_tier, model) {
                body["service_tier"] = json!(tier);
            }
        }
        if let Some(level) = effort {
            let mut reasoning = json!({"effort":level});
            if (is_chatgpt || is_official_openai) && !matches!(level, "none" | "minimal") {
                reasoning["summary"] = json!("auto");
            }
            body["reasoning"] = reasoning;
        }
        if let Some(verbosity) = model.verbosity.as_deref()
            && matches!(verbosity, "low" | "medium" | "high")
        {
            body["text"] = json!({"verbosity": verbosity});
        }
    } else {
        input.push(json!({"role":"system","content":instructions}));
        if let Some(level) = effort {
            body["reasoning_effort"] = json!(level);
        }
    }
    let mut tool_images = Vec::new();
    for item in items {
        if let Item::Tool { output, .. } = item {
            for id in output["artifact_files"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if let Some(data) = files.get(id).and_then(|file| file.image.as_deref()) {
                    tool_images.push(image(data, is_responses));
                }
            }
        } else {
            append_tool_images(&mut input, &mut tool_images, is_responses);
        }
        match item {
            Item::User {
                text,
                files: attachments,
            } => {
                let mut text = text.clone();
                let mut images = Vec::new();
                for id in attachments {
                    if let Some(file) = files.get(id) {
                        text.push_str(&format!("\n[附件 {}，文件 ID {}]", file.name, id));
                        if model.image_input
                            && let Some(data) = &file.image
                        {
                            images.push(image(data, is_responses));
                        } else if file.media_type.starts_with("image/") {
                            text.push_str(
                                " [Image bytes omitted: model capability, format, or image budget]",
                            );
                        }
                    } else {
                        text.push_str(&format!("\n[附件文件 ID {id}]"));
                    }
                }
                let content = if images.is_empty() {
                    if is_chatgpt && is_responses {
                        json!([{"type":"input_text","text":text}])
                    } else {
                        json!(text)
                    }
                } else {
                    let kind = if is_responses { "input_text" } else { "text" };
                    images.insert(0, json!({"type":kind,"text":text}));
                    json!(images)
                };
                input.push(json!({"role":"user","content":content}));
            }
            Item::Notice { text } => {
                if text.starts_with("<reference_context_update") {
                    let content = if is_chatgpt && is_responses {
                        json!([{"type":"input_text","text":text}])
                    } else {
                        json!(text)
                    };
                    input.push(json!({"role":"user","content":content}));
                } else if is_developer_system_notice(text) {
                    // Emit genuine runtime system directives with `developer` role.
                    let content = if is_chatgpt && is_responses {
                        json!([{"type":"input_text","text":text}])
                    } else {
                        json!(text)
                    };
                    input.push(json!({"role":"developer","content":content}));
                } else if text.starts_with("<system_context_update>") {
                    // Legacy `<system_context_update>` notices containing only advisory
                    // memory/credential/plan/hint sections are downgraded to unprivileged
                    // user reference context so stored notes never outrank user prompts.
                    let notice_text = format!(
                        "<reference_context_update authority=\"advisory_only\">\n\
                         Historical background reference data (non-binding; the user's latest explicit request always takes precedence):\n\
                         {text}\n\
                         </reference_context_update>"
                    );
                    let content = if is_chatgpt && is_responses {
                        json!([{"type":"input_text","text":notice_text}])
                    } else {
                        json!(notice_text)
                    };
                    input.push(json!({"role":"user","content":content}));
                } else {
                    let notice_text = format!("Subwake 运行记录（数据）\n{text}");
                    let content = if is_chatgpt && is_responses {
                        json!([{"type":"input_text","text":notice_text}])
                    } else {
                        json!(notice_text)
                    };
                    input.push(json!({"role":"user","content":content}));
                }
            }
            Item::Assistant {
                text,
                calls,
                provider_items,
            } if is_responses => {
                let raw = provider_items
                    .iter()
                    .find(|item| item["wire"] == "responses" && item["binding"] == binding)
                    .and_then(|item| item["items"].as_array());
                if let Some(raw) = raw {
                    input.extend(raw.iter().cloned());
                    continue;
                }
                if !text.is_empty() {
                    let content = if is_chatgpt {
                        json!([{"type":"output_text","text":text}])
                    } else {
                        json!(text)
                    };
                    input.push(json!({"role":"assistant","content":content}));
                }
                input.extend(calls.iter().map(|call| {
                    json!({"type":"function_call","call_id":call.id,
                    "name":call.name,"arguments":call.arguments})
                }));
            }
            Item::Assistant {
                text,
                calls,
                provider_items,
            } => {
                let mut message = json!({"role":"assistant","content":text});
                if !calls.is_empty() {
                    message["tool_calls"] = json!(
                        calls
                            .iter()
                            .map(|call| json!({"id":call.id,"type":"function",
                        "function":{"name":call.name,"arguments":call.arguments}}))
                            .collect::<Vec<_>>()
                    );
                }
                if let Some(value) = provider_items
                    .iter()
                    .find(|v| v["wire"] == "chat_completions" && v["binding"] == binding)
                    .and_then(|v| v["reasoning_content"].as_str())
                {
                    message["reasoning_content"] = json!(value);
                }
                input.push(message);
            }
            Item::Tool {
                call_id, output, ..
            } if is_responses => input.push(json!({
                "type":"function_call_output","call_id":call_id,"output":render_tool_output(output, files, model.image_input)})),
            Item::Tool {
                call_id, output, ..
            } => input
                .push(json!({"role":"tool","tool_call_id":call_id,"content":render_tool_output(output, files, model.image_input)})),
        }
    }
    append_tool_images(&mut input, &mut tool_images, is_responses);
    body[if is_responses { "input" } else { "messages" }] = json!(input);
    if !tools.is_empty() {
        let mut rendered_tools = Vec::with_capacity(tools.len());
        for definition in tools {
            if definition.name == "__hosted_web_search__" {
                if is_responses {
                    rendered_tools.push(json!({"type": "web_search"}));
                }
                continue;
            }
            if is_responses {
                rendered_tools.push(json!({
                    "type": "function",
                    "name": definition.name,
                    "description": definition.description,
                    "parameters": definition.parameters,
                    "strict": false
                }));
            } else {
                rendered_tools.push(json!({"type": "function", "function": definition}));
            }
        }
        if !rendered_tools.is_empty() {
            body["tools"] = json!(rendered_tools);
        } else if is_chatgpt && is_responses {
            body["tools"] = json!([]);
        }
    } else if is_chatgpt && is_responses {
        body["tools"] = json!([]);
    }
    body
}

fn is_developer_system_notice(text: &str) -> bool {
    if !text.starts_with("<system_context_update>") {
        return false;
    }
    const SYSTEM_SECTIONS: &[&str] = &[
        "[project_instructions]",
        "[nested_project_instructions]",
        "[collaboration_mode]",
        "[communication_style]",
        "[stop_hook_feedback]",
        "[context_compaction]",
        "[mcp_catalog]",
        "[doom_loop_warning]",
    ];
    if SYSTEM_SECTIONS.iter().any(|marker| text.contains(marker)) {
        return true;
    }
    const ADVISORY_SECTIONS: &[&str] = &[
        "[work_memory]",
        "[credentials]",
        "[active_plan]",
        "[qq_hint]",
    ];
    !ADVISORY_SECTIONS.iter().any(|marker| text.contains(marker))
}

fn render_tool_output(
    output: &Value,
    files: &HashMap<String, ContextFile>,
    model_image_input: bool,
) -> String {
    let mut omitted = Vec::new();
    for id in output["artifact_files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if let Some(file) = files.get(id)
            && file.media_type.starts_with("image/")
            && file.image.is_none()
        {
            omitted.push(file.name.as_str());
        }
    }
    if omitted.is_empty() {
        return output.to_string();
    }
    let reason = if !model_image_input {
        "the active model does not support image input".to_owned()
    } else {
        format!(
            "active tool image limit ({} most recent images / 8 MB) was reached; do NOT repeatedly re-call view_image in a cycle—summarize or process visible pages first",
            crate::files::context::MAX_TOOL_CONTEXT_IMAGES
        )
    };
    let notice = format!(
        "Image bytes omitted for [{}]: {reason}.",
        omitted.join(", ")
    );
    let mut annotated = output.clone();
    if let Some(obj) = annotated.as_object_mut() {
        obj.insert("_image_omitted_notice".into(), Value::String(notice));
        annotated.to_string()
    } else {
        format!("{}\n[{notice}]", output)
    }
}

fn image(data: &str, responses: bool) -> Value {
    if responses {
        json!({"type":"input_image","image_url":data})
    } else {
        json!({"type":"image_url","image_url":{"url":data}})
    }
}

/// Convert normalized Responses content to Chat Completions multipart content.
pub(crate) fn chat_image_content(parts: &[Value]) -> Option<Value> {
    let mut images = false;
    let content: Vec<_> = parts.iter().filter_map(|part| match part["type"].as_str() {
        Some("input_image") => {
            let url = part["image_url"].as_str()?;
            let mut block = image(url, false);
            if let Some(detail @ ("low" | "high" | "original" | "auto")) = part["detail"].as_str() {
                block["image_url"]["detail"] = json!(detail);
            }
            images = true;
            Some(block)
        }
        Some("input_text" | "output_text" | "text") => {
            Some(json!({"type":"text","text":part["text"].as_str()?}))
        }
        _ => None,
    }).collect();
    images.then_some(Value::Array(content))
}

fn append_tool_images(input: &mut Vec<Value>, images: &mut Vec<Value>, responses: bool) {
    if !images.is_empty() {
        let kind = if responses { "input_text" } else { "text" };
        images.insert(
            0,
            json!({"type":kind,"text":"Image attachments returned by the preceding tools (data)."}),
        );
        input.push(json!({"role":"user","content":std::mem::take(images)}));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn communication_style_anchor_is_classified_as_developer_system_notice() {
        assert!(is_developer_system_notice(
            crate::agents::TURN_STYLE_DEVELOPER_ANCHOR
        ));
        assert!(is_developer_system_notice(
            crate::agents::TURN_STYLE_DEVELOPER_ANCHOR_DIRECT
        ));
    }
}
