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
                if text.starts_with("<system_context_update>") {
                    // Emit runtime context deltas with `developer` role (matching Codex
                    // WorldState fragments) so they never masquerade as user prompts.
                    let content = if is_chatgpt && is_responses {
                        json!([{"type":"input_text","text":text}])
                    } else {
                        json!(text)
                    };
                    input.push(json!({"role":"developer","content":content}));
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
                "type":"function_call_output","call_id":call_id,"output":output.to_string()})),
            Item::Tool {
                call_id, output, ..
            } => input
                .push(json!({"role":"tool","tool_call_id":call_id,"content":output.to_string()})),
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

fn image(data: &str, responses: bool) -> Value {
    if responses {
        json!({"type":"input_image","image_url":data})
    } else {
        json!({"type":"image_url","image_url":{"url":data}})
    }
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
