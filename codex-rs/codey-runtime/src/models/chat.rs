use super::protect;
use super::stream::{INVALID_VERDICT, failed, frames, sse, validate_approval};
use crate::{items, str_field};
use anyhow::{Context, Result};
use bytes::Bytes;
use futures::{Stream, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::convert::Infallible;
use uuid::Uuid;

struct ToolDefinition {
    namespace: Option<String>,
    name: String,
    custom: bool,
}

pub(super) struct ToolMap(HashMap<String, ToolDefinition>);

impl ToolMap {
    pub(super) fn new() -> Self {
        Self(HashMap::new())
    }
    pub(super) fn clear(&mut self) {
        self.0.clear();
    }
}

pub(super) struct Reasoning {
    scope: String,
    prefix: &'static str,
}

impl Reasoning {
    pub(super) fn new(entry: &Value, deepseek: bool) -> Self {
        let scope = legacy_array(&["id", "url", "model", "credential"].map(|field| &entry[field]));
        Self {
            scope: format!("{:x}", Sha256::digest(scope)),
            prefix: if deepseek {
                "codey-deepseek:"
            } else {
                "codey-chat-reasoning:"
            },
        }
    }
    fn encode(&self, text: &str, has_text: bool) -> Result<String> {
        Ok(format!(
            "{}{}",
            self.prefix,
            protect(&json!([self.scope, text, has_text]).to_string(), false)?
        ))
    }
    fn decode(&self, value: &Value) -> Option<(String, bool)> {
        let encoded = value.as_str()?.strip_prefix(self.prefix)?;
        let data = protect(encoded, true).ok()?;
        let (scope, text, has_text): (String, String, bool) = serde_json::from_str(&data).ok()?;
        (scope == self.scope).then_some((text, has_text))
    }
}

fn legacy_array(values: &[&Value]) -> String {
    // Keep the serialized IDs and credential scopes compatible with existing chat histories.
    let values = values
        .iter()
        .map(|value| {
            value
                .to_string()
                .chars()
                .map(|c| {
                    if c.is_ascii() {
                        c.to_string()
                    } else {
                        c.encode_utf16(&mut [0; 2])
                            .iter()
                            .map(|point| format!("\\u{point:04x}"))
                            .collect()
                    }
                })
                .collect::<String>()
        })
        .collect::<Vec<_>>();
    format!("[{}]", values.join(", "))
}

fn function_name(namespace: &Value, name: &str) -> String {
    let allowed = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '-');
    if namespace.is_null()
        && (1..=64).contains(&name.len())
        && !name.starts_with("cy_")
        && name.chars().all(allowed)
    {
        return name.into();
    }
    let digest = format!(
        "{:x}",
        Sha256::digest(legacy_array(&[namespace, &json!(name)]))
    );
    let label = format!("{}_{name}", namespace.as_str().unwrap_or_default())
        .chars()
        .map(|c| if allowed(c) { c } else { '_' })
        .collect::<String>();
    let label: String = label.trim_matches('_').chars().take(47).collect();
    format!("cy_{label}_{}", &digest[..12])
}

fn tools(input: &[Value], map: &mut ToolMap, namespace: &Value, result: &mut Vec<Value>) {
    for tool in input {
        let kind = str_field(tool, "type");
        if kind == "namespace" {
            tools(items(&tool["tools"]), map, &tool["name"], result);
            continue;
        }
        if !matches!(kind, "function" | "custom") {
            continue;
        }
        let name = str_field(tool, "name");
        let exported = function_name(namespace, name);
        let parameters = if kind == "custom" {
            json!({"type":"object","properties":{"input":{"type":"string"}},"required":["input"],"additionalProperties":false})
        } else {
            tool.get("parameters")
                .cloned()
                .unwrap_or_else(|| json!({"type":"object","properties":{}}))
        };
        map.0.insert(
            exported.clone(),
            ToolDefinition {
                namespace: namespace.as_str().map(str::to_owned),
                name: name.into(),
                custom: kind == "custom",
            },
        );
        result.push(json!({"type":"function","function":{"name":exported,"description":str_field(tool,"description"),"parameters":parameters}}));
    }
}

fn content(content: &Value) -> Value {
    if content.is_string() {
        return content.clone();
    }
    let mut pieces = Vec::new();
    for item in items(content) {
        match str_field(item, "type") {
            "input_text" | "output_text" | "text" => {
                pieces.push(json!({"type":"text","text":str_field(item,"text")}))
            }
            "input_image" => {
                let mut image = json!({"url":item["image_url"]});
                if matches!(item["detail"].as_str(), Some("low" | "high" | "auto")) {
                    image["detail"] = item["detail"].clone();
                }
                pieces.push(json!({"type":"image_url","image_url":image}));
            }
            "input_audio" => {
                pieces.push(json!({"type":"input_audio","input_audio":item["input_audio"]}))
            }
            _ => {}
        }
    }
    if pieces.iter().all(|piece| piece["type"] == "text") {
        json!(
            pieces
                .iter()
                .map(|piece| str_field(piece, "text"))
                .collect::<Vec<_>>()
                .join("\n")
        )
    } else {
        json!(pieces)
    }
}

pub(super) fn request(body: &Value, reasoning: Option<&Reasoning>) -> Result<(Value, ToolMap)> {
    let mut map = ToolMap::new();
    let mut definitions = Vec::new();
    tools(
        items(&body["tools"]),
        &mut map,
        &Value::Null,
        &mut definitions,
    );
    let mut messages: Vec<Value> = Vec::new();
    let mut pending = HashSet::new();
    let mut tool_media = Vec::new();
    if let Some(instructions) = body["instructions"]
        .as_str()
        .filter(|text| !text.is_empty())
    {
        messages.push(json!({"role":"system","content":instructions}));
    }
    if let Some(input) = body["input"].as_str() {
        messages.push(json!({"role":"user","content":input}));
    }
    for item in items(&body["input"]) {
        let kind = item["type"].as_str().unwrap_or("message");
        match kind {
            "message" | "agent_message" => {
                let content = content(&item["content"]);
                if content.as_str().is_some_and(str::is_empty) {
                    continue;
                }
                let role = if kind == "agent_message" {
                    "user"
                } else {
                    item["role"].as_str().unwrap_or("user")
                };
                messages.push(
                    json!({"role":if role == "developer" {"system"} else {role},"content":content}),
                );
            }
            "reasoning" => {
                if let Some((text, has_text)) =
                    reasoning.and_then(|codec| codec.decode(&item["encrypted_content"]))
                {
                    if !has_text
                        || messages
                            .last()
                            .is_none_or(|message| message["role"] != "assistant")
                    {
                        messages.push(json!({"role":"assistant","content":null}));
                    }
                    messages.last_mut().expect("assistant message")["reasoning_content"] =
                        json!(text);
                }
            }
            "function_call" | "custom_tool_call" => {
                let name = function_name(&item["namespace"], str_field(item, "name"));
                let args = if kind == "function_call" {
                    item["arguments"].clone()
                } else {
                    json!(json!({"input":item["input"]}).to_string())
                };
                let id = str_field(item, "call_id");
                let call =
                    json!({"type":"function","id":id,"function":{"name":name,"arguments":args}});
                if messages.last().is_none_or(|last| {
                    last.get("tool_calls").is_none() && last.get("reasoning_content").is_none()
                }) {
                    messages.push(json!({"role":"assistant","content":null}));
                }
                let message = messages.last_mut().expect("assistant message");
                if !message["tool_calls"].is_array() {
                    message["tool_calls"] = json!([]);
                }
                message["tool_calls"]
                    .as_array_mut()
                    .expect("tool calls")
                    .push(call);
                pending.insert(id);
            }
            "function_call_output" | "custom_tool_call_output" => {
                let value = content(&item["output"]);
                let text = if let Some(parts) = value.as_array() {
                    tool_media.extend(parts.iter().filter(|part| part["type"] != "text").cloned());
                    parts
                        .iter()
                        .filter_map(|part| part["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n")
                } else {
                    value.as_str().unwrap_or_default().into()
                };
                let id = str_field(item, "call_id");
                if pending.remove(id) {
                    messages.push(json!({"role":"tool","tool_call_id":id,"content":text}));
                } else {
                    messages.push(
                        json!({"role":"user","content":format!("Prior tool output:\n{text}")}),
                    );
                }
                if !tool_media.is_empty() && pending.is_empty() {
                    messages.push(json!({"role":"user","content":std::mem::take(&mut tool_media)}));
                }
            }
            "additional_tools" => {
                let role = if matches!(str_field(item, "role"), "developer" | "system") {
                    "system"
                } else {
                    "user"
                };
                messages.push(
                    json!({"role":role,"content":format!("Tool documentation:\n{}",item["tools"])}),
                );
            }
            _ => {}
        }
    }
    let mut request = json!({"model":body["model"],"messages":messages,"stream":true});
    if !definitions.is_empty() {
        request["tools"] = json!(definitions);
        let choice = &body["tool_choice"];
        if choice.is_object() {
            let name = function_name(&choice["namespace"], str_field(choice, "name"));
            request["tool_choice"] = json!({"type":"function","function":{"name":name}});
        } else if !choice.is_null() && choice != "auto" {
            request["tool_choice"] = choice.clone();
        }
    }
    if let Some(effort) = body["reasoning"]
        .get("effort")
        .filter(|value| !value.is_null())
    {
        request["reasoning_effort"] = effort.clone();
    }
    if let Some(limit) = body.get("max_output_tokens") {
        request["max_completion_tokens"] = limit.clone();
    }
    let format = &body["text"]["format"];
    if format["type"] == "json_schema" {
        let mut definition = format
            .as_object()
            .context("Invalid structured output")?
            .clone();
        definition.remove("type");
        request["response_format"] = json!({"type":"json_schema","json_schema":definition});
    } else if format["type"] == "json_object" {
        request["response_format"] = format.clone();
    }
    Ok((request, map))
}

pub(super) fn text_only(request: &mut Value) {
    if let Some(fields) = request.as_object_mut() {
        fields.remove("tools");
        fields.remove("tool_choice");
    }
    let mut messages = vec![
        json!({"role":"system","content":"This endpoint supports text replies only. No tools are available for this request."}),
    ];
    messages.extend(items(&request["messages"]).iter().map(|message| {
        if let Some(calls) = message.get("tool_calls") {
            json!({"role":"assistant","content":format!("Prior tool calls:\n{calls}")})
        } else if message["role"] == "tool" {
            json!({"role":"user","content":format!("Prior tool result ({}):\n{}",str_field(message,"tool_call_id"),str_field(message,"content"))})
        } else { message.clone() }
    }));
    request["messages"] = json!(messages);
}

#[derive(Default)]
struct Call {
    id: String,
    name: String,
    arguments: String,
}

pub(super) fn responses(
    response: reqwest::Response,
    map: ToolMap,
    codec: Option<Reasoning>,
    approval: Option<Value>,
) -> impl Stream<Item = Result<Bytes, Infallible>> {
    async_stream::stream! {
        let response_id = json!(format!("resp_{}",Uuid::new_v4().simple()));
        let id = &response_id;
        let mut message = json!({"id":format!("msg_{}",Uuid::new_v4().simple()),"type":"message","role":"assistant","content":[]});
        let chunks = frames(response);
        futures::pin_mut!(chunks);
        let mut text = String::new();
        let mut reasoning = String::new();
        let mut usage = Value::Null;
        let mut finish = String::new();
        let mut calls: BTreeMap<u64,Call> = BTreeMap::new();
        yield Ok(sse(&json!({"type":"response.created","response":{"id":id}})));
        let mut error = "Chat Completions 响应格式无效或连接中断";
        'read: while let Some(chunk) = chunks.next().await {
            let Ok(chunk) = chunk else { finish.clear(); break; };
            if !chunk["error"].is_null() {
                finish.clear(); break;
            }
            if !chunk["usage"].is_null() { usage = chunk["usage"].clone(); }
            for choice in items(&chunk["choices"]) {
                if choice["index"].as_u64().unwrap_or_default() != 0 { continue; }
                let delta = choice.get("delta").filter(|value| !value.is_null()).unwrap_or(&choice["message"]);
                if codec.is_some() { reasoning.push_str(str_field(delta,"reasoning_content")); }
                if approval.is_some() && !delta["refusal"].is_null() && delta["refusal"] != "" {
                    error = INVALID_VERDICT;
                    finish.clear();
                    break 'read;
                }
                if let Some(segment) = delta["content"].as_str().filter(|text| !text.is_empty())
                    .or(delta["refusal"].as_str().filter(|text| !text.is_empty()))
                {
                    if approval.is_none() {
                        if text.is_empty() {
                            yield Ok(sse(&json!({"type":"response.output_item.added","output_index":0,"item":message})));
                        }
                        yield Ok(sse(&json!({"type":"response.output_text.delta","output_index":0,"content_index":0,
                            "item_id":message["id"],"delta":segment})));
                    }
                    text.push_str(segment);
                } else if !delta["content"].is_null() && !delta["content"].is_string() {
                    finish.clear(); break 'read;
                }
                for (index, fragment) in items(&delta["tool_calls"]).iter().enumerate() {
                    let call = calls.entry(fragment["index"].as_u64().unwrap_or(index as u64)).or_default();
                    if let Some(id) = fragment["id"].as_str() { call.id = id.into(); }
                    call.name.push_str(str_field(&fragment["function"],"name"));
                    call.arguments.push_str(str_field(&fragment["function"],"arguments"));
                }
                if let Some(cause) = choice["finish_reason"].as_str() { finish = cause.into(); }
            }
        }
        if finish.is_empty() { yield Ok(failed(id,error)); return; }
        if let Some(schema) = approval {
            match finish.as_str() {
                "length"|"content_filter" => text.clear(),
                "tool_calls" if !calls.is_empty() => text.clear(),
                "stop" if calls.is_empty() && validate_approval(&text,&schema).is_ok() => {},
                _ => { yield Ok(failed(id,INVALID_VERDICT)); return; }
            }
        }
        if !text.is_empty() {
            message["content"] = json!([{"type":"output_text","text":text}]);
            yield Ok(sse(&json!({"type":"response.output_item.done","output_index":0,"item":message})));
        }
        if finish == "content_filter" {
            if text.is_empty() {
                message["content"] = json!([{"type":"output_text","text":"服务方的内容筛选拦截了本次回复。请调整上下文后再试。"}]);
                yield Ok(sse(&json!({"type":"response.output_item.done","output_index":0,"item":message})));
            }
            yield Ok(sse(&json!({"type":"response.completed","response":{"id":id}})));
            return;
        }
        if finish == "length" {
            yield Ok(sse(&json!({"type":"response.incomplete","response":{"id":id,"incomplete_details":{"reason":"max_output_tokens"}}})));
            return;
        }
        let mut output = Vec::new();
        if !reasoning.is_empty() && let Some(codec) = codec {
            let Ok(encoded) = codec.encode(&reasoning,!text.is_empty()) else {
                yield Ok(failed(id,"无法保存模型的推理记录")); return;
            };
            output.push(json!({"id":format!("rs_{}",Uuid::new_v4().simple()),"type":"reasoning",
                "summary":[],"encrypted_content":encoded}));
        }
        for call in calls.into_values() {
            let Some(tool) = map.0.get(&call.name) else {
                yield Ok(failed(id,"Chat Completions 返回了未注册的工具名称")); return;
            };
            let call_id = if call.id.is_empty() {format!("call_{}",Uuid::new_v4().simple())} else {call.id};
            let mut item = json!({"type":if tool.custom {"custom_tool_call"} else {"function_call"},"name":tool.name,"call_id":call_id});
            if let Some(namespace) = &tool.namespace { item["namespace"] = json!(namespace); }
            if tool.custom {
                let arguments = serde_json::from_str::<Value>(&call.arguments).unwrap_or_default();
                let Some(input) = arguments["input"].as_str() else {
                    yield Ok(failed(id,"Chat Completions 工具输入格式无效")); return;
                };
                item["input"] = json!(input);
            } else {
                item["arguments"] = json!(call.arguments);
            }
            output.push(item);
        }
        for (index,item) in output.into_iter().enumerate() {
            yield Ok(sse(&json!({"type":"response.output_item.done","output_index":index+usize::from(!text.is_empty()),"item":item})));
        }
        let mut completed = json!({"id":id});
        if !usage.is_null() {
            completed["usage"] = json!({"input_tokens":usage["prompt_tokens"].as_u64().unwrap_or_default(),
                "output_tokens":usage["completion_tokens"].as_u64().unwrap_or_default(),
                "total_tokens":usage["total_tokens"].as_u64().unwrap_or_default()});
        }
        yield Ok(sse(&json!({"type":"response.completed","response":completed})));
    }
}
