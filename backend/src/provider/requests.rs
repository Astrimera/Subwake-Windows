use super::{ContextFile, Definition, RegistryReply, registry::Wire};
use crate::types::Item;
use serde_json::{Value, json};
use std::collections::HashMap;

pub fn request(
    selected: &RegistryReply,
    binding: &str,
    effort: Option<&str>,
    instructions: &str,
    items: &[Item],
    files: &HashMap<String, ContextFile>,
    tools: &[Definition],
) -> Value {
    let model = &selected.model.spec;
    let mut body = json!({"model":model.model,"stream":model.stream});
    let is_responses = model.wire == Wire::Responses;
    let mut input = Vec::new();
    if is_responses {
        body["instructions"] = json!(instructions);
        body["store"] = json!(false);
        if let Some(level) = effort {
            body["reasoning"] = json!({"effort":level});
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
                    json!(text)
                } else {
                    let kind = if is_responses { "input_text" } else { "text" };
                    images.insert(0, json!({"type":kind,"text":text}));
                    json!(images)
                };
                input.push(json!({"role":"user","content":content}));
            }
            Item::Notice { text } => input
                .push(json!({"role":"user","content":format!("CodeY 运行记录（数据）\n{text}")})),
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
                    input.push(json!({"role":"assistant","content":text}));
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
        body["tools"] = json!(tools.iter().map(|definition| {
            if is_responses {
                json!({"type":"function","name":definition.name,"description":definition.description,
                    "parameters":definition.parameters,"strict":false})
            } else {
                json!({"type":"function","function":definition})
            }
        }).collect::<Vec<_>>());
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
