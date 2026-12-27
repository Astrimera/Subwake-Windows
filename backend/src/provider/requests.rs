use super::{
    ContextFile, Definition, RegistryReply,
    registry::{ModelSpec, Wire, normalize_chatgpt_service_tier},
};
use crate::types::Item;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// Keep the two Chat Completions adapters in sync. The stream flag already
/// reflects this model's capability overrides.
pub(crate) fn chat_options(body: &mut Value, model: &ModelSpec, effort: Option<&str>) {
    if body["stream"] == true {
        body["stream_options"] = json!({"include_usage": true});
    }
    if let Some(level) = effort.or(model.default_reasoning_level.as_deref()) {
        body["reasoning_effort"] = json!(model.canonical_effort(level));
    }
}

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
        if is_chatgpt || is_official_openai {
            body["include"] = json!(["reasoning.encrypted_content"]);
        }
        if is_chatgpt {
            body["parallel_tool_calls"] = json!(true);
            body["tool_choice"] = json!("auto");
            if let Some(tier) = normalize_chatgpt_service_tier(service_tier, model) {
                body["service_tier"] = json!(tier);
            }
        }
        let effective_effort = effort.or(model.default_reasoning_level.as_deref());
        if let Some(level) = effective_effort {
            let mut reasoning = json!({"effort":crate::store::persistent::responses_effort(model.canonical_effort(level))});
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
        chat_options(&mut body, model, effort);
    }
    let mut tool_images = Vec::new();
    // The byte/count plan is per immutable attachment, not per mention.
    let mut inlined = HashSet::new();
    for item in items {
        if let Item::Tool { name, output, .. } = item {
            for id in output["artifact_files"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if model.image_input
                    && let Some(data) = files.get(id).filter(|f| f.available_to(name, output))
                        .and_then(|file| file.image.as_deref())
                    && inlined.insert(id)
                {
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
                injected_prefix,
            } => {
                let mut text = crate::store::prompt_injection::combine_user_prompt(
                    injected_prefix.as_deref(),
                    text,
                );
                let mut images = Vec::new();
                for id in attachments {
                    if let Some(file) = files.get(id).filter(|file| file.source_task.is_none()) {
                        text.push_str(&format!("\n[附件 {}，文件 ID {}]", file.name, id));
                        if model.image_input
                            && let Some(data) = &file.image
                        {
                            if inlined.insert(id.as_str()) {
                                images.push(image(data, is_responses));
                            }
                        } else if let Some(part) = super::multimodal::reference(id, file) {
                            if inlined.insert(id.as_str()) { images.push(part); }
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
                    Value::Array(images)
                };
                append_user_content(&mut input, content);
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
                if model.wire == Wire::Gemini
                    && let Some(raw) = super::gemini_replay(provider_items, binding)
                {
                    message["_subwake_gemini"] = raw.clone();
                }
                if let Some(value) = super::chat_reasoning(provider_items, binding) {
                    message["reasoning_content"] = json!(value);
                }
                input.push(message);
            }
            Item::Tool { call_id, name, output } => {
                let result = render_tool_output(name, output, files, model.image_input);
                input.push(if is_responses {
                    json!({"type":"function_call_output","call_id":call_id,"output":result})
                } else {
                    json!({"role":"tool","tool_call_id":call_id,"content":result})
                });
            }
        }
    }
    append_tool_images(&mut input, &mut tool_images, is_responses);
    body[if is_responses { "input" } else { "messages" }] = Value::Array(input);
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
            body["tools"] = Value::Array(rendered_tools);
        } else if is_chatgpt && is_responses {
            body["tools"] = json!([]);
        }
    } else if is_chatgpt && is_responses {
        body["tools"] = json!([]);
    }
    super::multimodal::finalize(model, effort.or(model.default_reasoning_level.as_deref()), &mut body);
    body
}

fn is_developer_system_notice(text: &str) -> bool {
    if !text.starts_with("<system_context_update>") {
        return false;
    }
    const SYSTEM_SECTIONS: &[&str] = &[
        "[project_instructions]",
        "[manual_developer_instructions]",
        "[manual_agents_md]",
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

impl ContextFile {
    fn available_to(&self, name: &str, output: &Value) -> bool {
        self.source_task.as_deref().is_none_or(|task| {
            name == "read_task_artifact" && output["task_id"].as_str() == Some(task)
        })
    }
}

fn render_tool_output(
    name: &str,
    output: &Value,
    files: &HashMap<String, ContextFile>,
    model_image_input: bool,
) -> String {
    let mut omitted = Vec::new();
    let mut identical = serde_json::Map::new();
    for id in output["artifact_files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if let Some(file) = files.get(id)
            && file.available_to(name, output)
            && file.media_type.starts_with("image/")
            && file.image.is_none()
        {
            if let Some(source) = file.same_image_as.as_deref().filter(|_| model_image_input) {
                identical.insert(id.to_owned(), Value::String(source.to_owned()));
            } else {
                omitted.push(file.name.as_str());
            }
        }
    }
    if omitted.is_empty() && identical.is_empty() {
        return output.to_string();
    }
    let mut annotated = output.clone();
    if !identical.is_empty() {
        annotated["_identical_to_attached_image"] = Value::Object(identical);
    }
    if omitted.is_empty() {
        return annotated.to_string();
    }
    let reason = if !model_image_input {
        "the active model does not support image input".to_owned()
    } else {
        format!(
            "outside the active batch (up to {} tool images / 8 MiB). Avoid repeatedly reopening images",
            crate::files::context::MAX_TOOL_CONTEXT_IMAGES
        )
    };
    let notice = format!(
        "Image bytes omitted for [{}]: {reason}.",
        omitted.join(", ")
    );
    annotated["_image_omitted_notice"] = Value::String(notice);
    annotated.to_string()
}

fn image(data: &str, responses: bool) -> Value {
    if responses {
        json!({"type":"input_image","image_url":data})
    } else {
        json!({"type":"image_url","image_url":{"url":data}})
    }
}

fn append_user_content(input: &mut Vec<Value>, content: Value) {
    // Move the potentially multi-megabyte data URLs instead of serializing
    // the whole image list into another identical Value.
    let mut message = json!({"role":"user"});
    message["content"] = content;
    input.push(message);
}

fn append_tool_images(input: &mut Vec<Value>, images: &mut Vec<Value>, responses: bool) {
    if !images.is_empty() {
        let kind = if responses { "input_text" } else { "text" };
        images.insert(
            0,
            json!({"type":kind,"text":"Image attachments returned by the preceding tools (data)."}),
        );
        append_user_content(input, Value::Array(std::mem::take(images)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_streaming_chat_keeps_explicit_effort_and_omits_usage_options() {
        let model = serde_json::from_value(json!({
            "name":"test","model":"gpt-test","wire":"chat_completions",
            "stream":false,"default_reasoning_level":"high"
        })).unwrap();
        let mut body = json!({"stream":false});
        chat_options(&mut body, &model, Some("ultra"));
        assert_eq!(body, json!({"stream":false,"reasoning_effort":"max"}));
    }

    #[test]
    fn task_attachment_metadata_cannot_move_to_an_unrelated_tool() {
        let files = HashMap::from([("f".into(), ContextFile {
            name: "task-image.png".into(), media_type: "image/png".into(),
            image: None, source_task: Some("delegated".into()), same_image_as: None,
        })]);
        let mut output = json!({"artifact_files":["f"],"task_id":"delegated"});
        let read = "read_task_artifact";
        assert!(render_tool_output(read, &output, &files, true).contains("task-image"));
        assert!(!render_tool_output("view_image", &output, &files, true).contains("task-image"));
        output["task_id"] = json!("other");
        assert!(!render_tool_output(read, &output, &files, true).contains("task-image"));
    }

    #[tokio::test]
    async fn capture_batches_preserve_the_serialized_request_prefix() -> anyhow::Result<()> {
        use crate::provider::registry::ModelAuth;
        use crate::types::Call;
        let dir = tempfile::tempdir()?;
        let store = crate::store::Store::open(dunce::canonicalize(dir.path())?).await?;
        let mut selected = RegistryReply {
            model: store
                .save_model(
                    None,
                    serde_json::from_value(json!({"spec":{
                        "name":"Screens","model":"test","url":"http://127.0.0.1:9/v1",
                        "wire":"responses", "image_input":true
                    }}))?,
                )
                .await?,
            secret: None,
            chatgpt: None,
        };
        let mut history = vec![Item::User {
            text: "inspect".into(),
            files: vec![],
            injected_prefix: None,
        }];
        let mut previous = [Vec::new(), Vec::new()];
        let mut captures = 0;
        let mut changes = vec![];
        for step in 1..=35 {
            let tool = if step % 2 == 0 {
                crate::browser::TOOL
            } else {
                crate::computer::TOOL
            };
            let id = format!("call-{step}");
            history.push(Item::Assistant {
                text: String::new(),
                calls: vec![Call {
                    id: id.clone(),
                    name: tool.into(),
                    arguments: "{}".into(),
                }],
                provider_items: vec![],
            });
            let mut output = json!({"ok":true, "step":step});
            let capture = step % 4 != 0;
            if capture {
                captures += 1;
                let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x02\0\0\0\x90\x77\x53\xde".to_vec();
                png.push(step);
                let file = store
                    .store_file("top", None, "shot.png".into(), None, png)
                    .await?;
                // Duplicate mentions must not multiply the selected image on the wire.
                output["artifact_files"] = json!([file.id, file.id, file.id]);
            }
            history.push(Item::Tool {
                call_id: id,
                name: tool.into(),
                output,
            });
            let files = store.context_files("top", &history, true).await?;
            if capture && matches!(captures, 13 | 24) {
                changes.push(captures);
                assert_eq!(files.values().filter(|f| f.image.is_some()).count(), 2);
            }
            for (i, (wire, auth, field)) in [
                (Wire::Responses, ModelAuth::Chatgpt, "input"),
                (Wire::ChatCompletions, ModelAuth::Api, "messages"),
            ]
            .into_iter()
            .enumerate()
            {
                selected.model.spec.wire = wire;
                selected.model.spec.auth = auth;
                let body = request(
                    &selected,
                    "fixture",
                    None,
                    None,
                    Some("stable"),
                    "inspect",
                    &history,
                    &files,
                    &[],
                );
                let input: Vec<_> = body[field]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(serde_json::to_vec)
                    .collect::<serde_json::Result<_>>()?;
                assert_eq!(
                    body[field].to_string().matches("data:image/").count(),
                    files.values().filter(|file| file.image.is_some()).count()
                );
                assert_eq!(
                    input.starts_with(&previous[i]),
                    !(capture && matches!(captures, 13 | 24)),
                    "unexpected prefix at step {step}, {field}"
                );
                previous[i] = input;
            }
        }
        assert_eq!(changes, [13, 24]);
        let files = store.context_files("top", &history, false).await?;
        assert!(files.values().all(|file| file.image.is_none()));
        Ok(())
    }

    #[test]
    fn system_context_update_is_classified_as_developer_system_notice() {
        assert!(is_developer_system_notice(
            "<system_context_update>\n[collaboration_mode]\nDefault\n</system_context_update>"
        ));
        assert!(!is_developer_system_notice(
            "<reference_context_update authority=\"advisory_only\">\nmemory\n</reference_context_update>"
        ));
    }
}
