//! Both Subwake engines render the same Chat-shaped intermediate history.
//! Translate it once, after attachment resolution and before encoding/retry.
use super::Wire;
use crate::error::{Fault, Result};
use reqwest::StatusCode;
use serde_json::{Value, json};
use std::collections::HashMap;

pub(super) fn http_error(wire: Wire, status: StatusCode) -> String {
    let provider = if wire == Wire::Anthropic {
        "Anthropic Messages"
    } else {
        "Gemini"
    };
    let hint = match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => "check the API key and model access",
        StatusCode::NOT_FOUND => "check the endpoint and model ID",
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            "check the model, message format and tool support"
        }
        StatusCode::PAYLOAD_TOO_LARGE => "model input is too large",
        _ => "model service rejected the request",
    };
    format!("{provider} HTTP {}: {hint}", status.as_u16())
}

fn text_part(claude: bool, text: &str) -> Value {
    if claude {
        json!({"type":"text","text":text})
    } else {
        json!({"text":text})
    }
}

fn image_part(claude: bool, url: &str) -> Result<Value> {
    let (mime, data) = url
        .strip_prefix("data:")
        .and_then(|u| u.split_once(";base64,"))
        .filter(|(mime, data)| {
            matches!(
                *mime,
                "image/png" | "image/jpeg" | "image/webp" | "image/gif"
            ) && !data.is_empty()
        })
        .ok_or_else(|| Fault::invalid("expected an inline PNG, JPEG, GIF or WebP image"))?;
    Ok(if claude {
        json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}})
    } else {
        json!({"inlineData":{"mimeType":mime,"data":data}})
    })
}

fn content(claude: bool, value: &Value) -> Result<Vec<Value>> {
    let mut parts = Vec::new();
    if let Some(text) = value.as_str().filter(|t| !t.trim().is_empty()) {
        parts.push(text_part(claude, text));
    }
    for item in value.as_array().into_iter().flatten() {
        if let Some(text) = item["text"].as_str() {
            if !text.trim().is_empty() {
                parts.push(text_part(claude, text));
            }
        } else if let Some(url) = item["image_url"]["url"].as_str() {
            parts.push(image_part(claude, url)?);
        } else {
            return Err(Fault::invalid(
                "unsupported message part for this model service",
            ));
        }
    }
    Ok(parts)
}

// Signatures are tied to the original response's part boundaries and order.
// Never restore an edited, redacted, cross-account or partially compacted turn.
fn signed_parts<'a>(m: &'a Value, binding: &str, calls: &[Value]) -> Option<&'a [Value]> {
    let replay = m.get("_subwake_gemini")?;
    if replay["wire"] != "gemini" || replay["binding"] != binding {
        return None;
    }
    let parts = replay["parts"].as_array()?;
    let ids = replay["call_ids"].as_array()?;
    if ids.len() != calls.len() {
        return None;
    }
    let mut index = 0;
    let mut text = String::new();
    for part in parts {
        if let Some(fc) = part.get("functionCall") {
            let call = calls.get(index)?;
            let args: Value = serde_json::from_str(call["function"]["arguments"].as_str()?).ok()?;
            if ids[index] != call["id"]
                || fc["name"] != call["function"]["name"]
                || fc
                    .get("args")
                    .map_or_else(|| args != json!({}), |actual| actual != &args)
                || fc.get("id").is_some_and(|id| id != &call["id"])
            {
                return None;
            }
            index += 1;
        }
        if part["thought"] != true {
            text.push_str(part["text"].as_str().unwrap_or_default());
        }
    }
    (index == calls.len() && text == m["content"].as_str()?).then_some(parts)
}

fn requires_tool_signature(model: &str) -> bool {
    model
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .strip_prefix("gemini-")
        .and_then(|version| version.split(['.', '-', '_']).next())
        .and_then(|major| major.parse::<u32>().ok())
        .is_some_and(|major| major >= 3)
}

struct ToolRef {
    historical: bool,
    order: usize,
    name: String,
    id: Option<String>,
}

// Use one user message for all results of a parallel call. Native endpoints
// require them to follow their assistant immediately, before any images/text.
fn append(history: &mut Vec<Value>, role: &str, key: &str, mut parts: Vec<Value>) {
    if parts.is_empty() {
        return;
    }
    if let Some(last) = history.last_mut().filter(|m| m["role"] == role)
        && let Some(existing) = last[key].as_array_mut()
    {
        existing.append(&mut parts);
        return;
    }
    let mut message = json!({"role":role});
    message[key] = Value::Array(parts);
    history.push(message);
}

pub(super) fn convert(wire: Wire, binding: &str, mut body: Value) -> Result<Value> {
    let claude = wire == Wire::Anthropic;
    let block_key = if claude { "content" } else { "parts" };
    let needs_signature =
        wire == Wire::Gemini && body["model"].as_str().is_some_and(requires_tool_signature);
    let mut system = Vec::new();
    let mut history = Vec::new();
    let mut pending: HashMap<String, ToolRef> = HashMap::new();
    let Value::Array(messages) = body["messages"].take() else {
        return Err(Fault::invalid("model request is missing its message list"));
    };
    for m in messages {
        let role = m["role"].as_str().unwrap_or_default();
        match role {
            "system" | "developer" => {
                for part in content(claude, &m["content"])? {
                    if let Some(text) = part["text"].as_str() {
                        system.push(text.to_owned());
                    }
                }
            }
            "user" => append(
                &mut history,
                "user",
                block_key,
                content(claude, &m["content"])?,
            ),
            "assistant" => {
                let calls = m["tool_calls"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or_default();
                let replay = if claude {
                    None
                } else {
                    signed_parts(&m, binding, calls)
                };
                // Gemini 3+ requires a signature on the first call of each
                // parallel batch. Redaction, compaction or a provider switch can
                // invalidate it. Retain the exchange as history without inventing
                // signatures, reviving private parts or reissuing these calls.
                let historical = needs_signature
                    && !calls.is_empty()
                    && !replay
                        .unwrap_or_default()
                        .iter()
                        .find(|p| p.get("functionCall").is_some())
                        .and_then(|p| p["thoughtSignature"].as_str())
                        .is_some_and(|s| !s.trim().is_empty());
                let replay = if historical { None } else { replay };
                let mut parts = match replay {
                    Some(parts) => parts.to_vec(),
                    None => content(claude, &m["content"])?,
                };
                let mut signed_calls = replay
                    .unwrap_or_default()
                    .iter()
                    .filter_map(|p| p.get("functionCall"));
                pending.clear();
                for (order, call) in calls.iter().enumerate() {
                    let id = call["id"]
                        .as_str()
                        .ok_or_else(|| Fault::invalid("history tool call is missing an ID"))?;
                    let f = &call["function"];
                    let name = f["name"]
                        .as_str()
                        .ok_or_else(|| Fault::invalid("history tool call is missing a name"))?;
                    let native_id = signed_calls
                        .next()
                        .and_then(|fc| fc["id"].as_str())
                        .map(str::to_owned);
                    pending.insert(
                        id.to_owned(),
                        ToolRef {
                            historical,
                            order,
                            name: name.to_owned(),
                            id: native_id,
                        },
                    );
                    if historical {
                        parts.push(text_part(
                            false,
                            &format!(
                                "Historical tool call #{} (arguments omitted): {}",
                                order + 1,
                                name
                            ),
                        ));
                        continue;
                    }
                    if replay.is_some() {
                        continue;
                    }
                    let args = f["arguments"]
                        .as_str()
                        .and_then(|s| serde_json::from_str::<Value>(s).ok())
                        .filter(Value::is_object)
                        .unwrap_or_else(|| json!({}));
                    parts.push(if claude {
                        json!({"type":"tool_use","id":id,"name":name,"input":args})
                    } else {
                        json!({"functionCall":{"name":name,"args":args}})
                    });
                }
                append(
                    &mut history,
                    if claude { "assistant" } else { "model" },
                    block_key,
                    parts,
                );
            }
            "tool" => {
                let id = m["tool_call_id"].as_str().unwrap_or_default();
                let Some(tool) = pending.remove(id) else {
                    // A truncated history can begin with an orphaned receipt.
                    // Keep this untrusted output out of the system instruction.
                    append(
                        &mut history,
                        "user",
                        block_key,
                        vec![text_part(
                            claude,
                            &format!(
                                "Historical tool output (data): {}",
                                m["content"].as_str().unwrap_or_default()
                            ),
                        )],
                    );
                    continue;
                };
                let result = if tool.historical {
                    text_part(
                        false,
                        &format!(
                            "Historical tool output #{} (data only): {}",
                            tool.order + 1,
                            json!({"name":tool.name,"output":m["content"]})
                        ),
                    )
                } else if claude {
                    json!({"type":"tool_result","tool_use_id":id,"content":m["content"]})
                } else {
                    let mut response = json!({"name":tool.name,"response":{"output":m["content"]}});
                    if let Some(id) = tool.id {
                        response["id"] = json!(id);
                    }
                    json!({"functionResponse":response})
                };
                // Parallel tools may complete out of order. Some Gemini versions
                // associate responses by position, and Anthropic requires results
                // to come before any text the user added during execution.
                let slot = tool.order.saturating_sub(
                    pending
                        .values()
                        .filter(|call| call.order < tool.order)
                        .count(),
                );
                if let Some(parts) = history
                    .last_mut()
                    .filter(|m| m["role"] == "user")
                    .and_then(|m| m[block_key].as_array_mut())
                {
                    parts.insert(slot.min(parts.len()), result);
                } else {
                    append(&mut history, "user", block_key, vec![result]);
                }
            }
            _ => return Err(Fault::invalid("unknown model message role")),
        }
    }
    let mut out = if claude {
        json!({"model":body["model"],"max_tokens":4096,"stream":body["stream"]==true})
    } else {
        json!({})
    };
    out[if claude { "messages" } else { "contents" }] = Value::Array(history);
    if !system.is_empty() {
        let text = system.join("\n\n");
        if claude {
            out["system"] = json!(text);
        } else {
            out["systemInstruction"] = json!({"parts":[{"text":text}]});
        }
    }
    let definitions = body["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| t["type"] == "function")
        .map(|t| {
            let f = &t["function"];
            let mut tool = json!({"name":f["name"],"description":f["description"]});
            tool[if claude {
                "input_schema"
            } else {
                "parametersJsonSchema"
            }] = f["parameters"].clone();
            tool
        })
        .collect::<Vec<_>>();
    if !definitions.is_empty() {
        out["tools"] = if claude {
            Value::Array(definitions)
        } else {
            json!([{"functionDeclarations":definitions}])
        };
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codex_mode::{
        context::CodexContextState, truncate::TruncationPolicy, turn::build_codex_request_json,
    };
    use crate::provider::{self, ContextFile, Definition, Prompt, RegistryReply, registry::Model};
    use crate::types::{Item, Message};
    use axum::{
        Json, Router,
        http::{HeaderMap, Uri, header::CONTENT_TYPE},
        response::IntoResponse,
    };
    use std::future::ready;

    fn model(wire: Wire, url: &str, stream: bool) -> RegistryReply {
        RegistryReply {
            model: Model {
                id:"native".into(), key_epoch:"k1".into(), encrypted_key:false,service_id:None,
                spec:serde_json::from_value(json!({
                    "name":"Native","model":"demo","url":url,"wire":wire,"stream":stream,"image_input":true
                })).unwrap(),
            },
            secret:Some("local-test-key".into()),chatgpt:None
        }
    }

    #[test]
    fn codex_history_replays_signed_calls_only_for_intact_gemini_binding() -> anyhow::Result<()> {
        let selected = model(Wire::Gemini, "https://fixture.example", true);
        let binding = provider::model_binding(&selected)?;
        let original = json!([
            {"text":"Looking up"},
            {"functionCall":{"id":"first","name":"query","args":{"q":"local"}},"thoughtSignature":"opaque"},
            {"functionCall":{"name":"check"}}
        ]);
        let reply = provider::gemini::json_result(
            &json!({"candidates":[
                {"content":{"parts":original},"finishReason":"STOP"}
            ]}),
            &binding,
        )?;
        let rows = vec![
            Item::User {
                text: "test".into(),
                files: vec![],
                injected_prefix: None,
            },
            Item::Assistant {
                text: reply.text,
                calls: reply.calls.clone(),
                provider_items: reply.provider_items,
            },
            Item::Tool {
                call_id: "first".into(),
                name: "query".into(),
                output: json!({"answer":1}),
            },
            Item::Tool {
                call_id: reply.calls[1].id.clone(),
                name: "check".into(),
                output: json!({"answer":2}),
            },
        ]
        .into_iter()
        .enumerate()
        .map(|(i, item)| Message {
            seq: i as i64 + 1,
            chat_id: "chat".into(),
            run_id: None,
            created_at: 0,
            item,
        })
        .collect::<Vec<_>>();
        let mut state = CodexContextState::new("chat".into(), "system".into());
        state.sync_from_store_messages(
            &rows,
            &HashMap::new(),
            &binding,
            TruncationPolicy::default(),
        );
        let raw = build_codex_request_json(
            &selected,
            None,
            None,
            None,
            state.build_wire_input(false),
            vec![],
            true,
        );
        let mut raw = raw;
        raw["model"] = json!("gemini-3.1-pro");
        let body = convert(Wire::Gemini, &binding, raw.clone())?;
        assert_eq!(body["contents"][1]["parts"], original);
        let results = &body["contents"][2]["parts"];
        assert_eq!(results[0]["functionResponse"]["id"], "first");
        assert_eq!(results[1]["functionResponse"]["name"], "check");
        assert!(results[1]["functionResponse"].get("id").is_none());
        assert!(!body.to_string().contains("_subwake"));
        assert!(
            !convert(Wire::Gemini, "changed-key", raw.clone())?
                .to_string()
                .contains("opaque")
        );
        let mut edited = raw;
        edited["messages"][2]["tool_calls"][0]["function"]["arguments"] = json!("{}");
        assert!(
            !convert(Wire::Gemini, &binding, edited)?
                .to_string()
                .contains("opaque")
        );
        Ok(())
    }

    #[test]
    fn unsigned_gemini_batches_use_ordered_text_history_without_private_parts() -> anyhow::Result<()>
    {
        let mut raw = json!({
            "model":"models/gemini-3.1-flash","messages":[
                {"role":"user","content":"test"},
                {"role":"assistant","content":"Working","tool_calls":[
                    {"id":"a","function":{"name":"first","arguments":"{}"}},
                    {"id":"b","function":{"name":"second","arguments":"{}"}}
                ]},
                {"role":"tool","tool_call_id":"b","content":"answer B"},
                {"role":"user","content":"follow up"},
                {"role":"tool","tool_call_id":"a","content":"answer A"}
            ]
        });
        let body = convert(Wire::Gemini, "account", raw.clone())?;
        let turns = &body["contents"];
        assert_eq!(turns[1]["role"], "model");
        assert_eq!(turns[1]["parts"][0]["text"], "Working");
        assert!(
            turns[1]["parts"][1]["text"]
                .as_str()
                .unwrap()
                .contains("first")
        );
        assert_eq!(turns[2]["role"], "user");
        assert!(
            turns[2]["parts"][0]["text"]
                .as_str()
                .unwrap()
                .contains("answer A")
        );
        assert!(
            turns[2]["parts"][1]["text"]
                .as_str()
                .unwrap()
                .contains("answer B")
        );
        assert_eq!(turns[2]["parts"][2]["text"], "follow up");
        assert!(!body.to_string().contains("functionCall"));
        assert!(!body.to_string().contains("functionResponse"));
        raw["model"] = json!("gemini-4-test");
        raw["messages"][1]["_subwake_gemini"] = json!({
            "wire":"gemini","binding":"account","call_ids":["a","b"],"parts":[
                {"text":"Working"},
                {"functionCall":{"name":"first"}},
                {"functionCall":{"name":"second"},"thoughtSignature":"private"}
            ]
        });
        // A signature on the second parallel call cannot replace the first.
        assert_eq!(convert(Wire::Gemini, "account", raw.clone())?, body);
        raw["messages"][1]["_subwake_gemini"]["parts"][1] = json!({
            "functionCall":{"name":"first","args":{"value":"private"}},"thoughtSignature":"opaque"
        });
        assert_eq!(convert(Wire::Gemini, "account", raw.clone())?, body);
        raw["model"] = json!("gemini-2.5-pro");
        let legacy = convert(Wire::Gemini, "account", raw)?;
        assert_eq!(
            legacy["contents"][1]["parts"][1]["functionCall"]["name"],
            "first"
        );
        assert_eq!(
            legacy["contents"][2]["parts"][0]["functionResponse"]["name"],
            "first"
        );
        assert!(!legacy.to_string().contains("private"));
        Ok(())
    }

    #[test]
    fn interrupted_anthropic_turn_pairs_real_and_aborted_results() -> anyhow::Result<()> {
        let selected = model(Wire::Anthropic, "https://fixture.example", false);
        let items = vec![
            json!({"type":"message","role":"user","content":"test"}),
            json!({"type":"function_call","call_id":"a","name":"first","arguments":"{}"}),
            json!({"type":"function_call","call_id":"b","name":"second","arguments":"{}"}),
            json!({"type":"custom_tool_call","call_id":"c","name":"apply_patch","input":"x"}),
            json!({"type":"function_call_output","call_id":"a","output":"answer A"}),
        ];
        let normalized =
            crate::codex_mode::context::normalize_history_for_prompt(&items, "thread", false);
        let raw = build_codex_request_json(&selected, None, None, None, normalized, vec![], true);
        let body = convert(Wire::Anthropic, "account", raw)?;
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[1]["content"].as_array().unwrap().len(), 3);
        assert_eq!(
            messages[2]["content"],
            json!([
                {"type":"tool_result","tool_use_id":"a","content":"answer A"},
                {"type":"tool_result","tool_use_id":"b","content":"aborted"},
                {"type":"tool_result","tool_use_id":"c","content":"aborted"}
            ])
        );
        Ok(())
    }

    #[test]
    fn anthropic_parallel_results_remain_adjacent_and_unprivileged() -> anyhow::Result<()> {
        let body = convert(
            Wire::Anthropic,
            "fixture",
            json!({
            "model":"demo","stream":true,"messages":[
                {"role":"system","content":"system"},
                {"role":"user","content":"test"},
                {"role":"assistant","content":"","tool_calls":[
                    {"id":"a","function":{"name":"first","arguments":"{}"}},
                    {"id":"b","function":{"name":"second","arguments":"{\"n\":2}"}}
                ]},
                {"role":"tool","tool_call_id":"b","content":"answer B"},
                {"role":"user","content":"follow up"},
                {"role":"tool","tool_call_id":"a","content":"answer A"}
            ]}),
        )?;
        assert_eq!(body["messages"][1]["content"][1]["input"]["n"], 2);
        assert_eq!(
            body["messages"][2]["content"],
            json!([
                {"type":"tool_result","tool_use_id":"a","content":"answer A"},
                {"type":"tool_result","tool_use_id":"b","content":"answer B"},
                {"type":"text","text":"follow up"}
            ])
        );
        assert_eq!(body["system"], "system");
        Ok(())
    }

    #[tokio::test]
    async fn native_http_headers_routes_body_and_stream() -> anyhow::Result<()> {
        for (wire, stream, expected_path) in [
            (Wire::Anthropic, true, "/v1/messages"),
            (Wire::Anthropic, false, "/v1/messages"),
            (
                Wire::Gemini,
                true,
                "/v1beta/models/demo:streamGenerateContent?alt=sse",
            ),
            (Wire::Gemini, false, "/v1beta/models/demo:generateContent"),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
            let selected = model(wire, &format!("http://{}", listener.local_addr()?), stream);
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let router=Router::new().fallback(move |uri:Uri,headers:HeaderMap,Json(input):Json<Value>|{
                let _=tx.send((uri,headers,input));
                async move {
                    let text=json!({"type":"text","text":"ok"});
                    let gemini=json!({"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]});
                    if !stream {
                        return Json(if wire==Wire::Anthropic {
                            json!({"content":[text],"stop_reason":"end_turn"})
                        } else {gemini}).into_response();
                    }
                    let events=if wire==Wire::Anthropic {
                        vec![
                            json!({"type":"message_start","message":{"content":[]}}),
                            json!({"type":"content_block_start","index":0,"content_block":text}),
                            json!({"type":"content_block_stop","index":0}),
                            json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}),
                            json!({"type":"message_stop"}),
                        ]
                    } else {vec![gemini]};
                    let data=events.iter().map(|e|format!("data: {e}\n\n")).collect::<String>();
                    ([(CONTENT_TYPE,"text/event-stream")],data).into_response()
                }
            });
            let server = tokio::spawn(async move { axum::serve(listener, router).await });
            let mut deltas = String::new();
            let input = Item::User {
                text: "test".into(),
                injected_prefix: None,
                files: vec!["img".into()],
            };
            let file = ContextFile {
                name: "screen.png".into(),
                media_type: "image/png".into(),
                image: Some("data:image/png;base64,YQ==".into()),
                source_task: None,
                same_image_as: None,
            };
            let prompt = Prompt {
                effort: None,
                service_tier: None,
                cache_key: None,
                turn_id: None,
                instructions: "system",
                history: &[input],
                files: &HashMap::from([("img".into(), file)]),
                tools: &[Definition {
                    name: "check".into(),
                    description: "Check".into(),
                    parameters: json!({"type":"object","properties":{}}),
                }],
            };
            let result = provider::generate(&reqwest::Client::new(), &selected, prompt, |d| {
                deltas.push_str(&d);
                ready(Ok(()))
            })
            .await;
            server.abort();
            let reply = result?;
            assert_eq!(reply.text, "ok");
            assert_eq!(reply.streamed, stream);
            assert_eq!(deltas, if stream { "ok" } else { "" });
            let (uri, headers, body) = rx.try_recv()?;
            assert_eq!(uri.to_string(), expected_path);
            assert!(!headers.contains_key("authorization"));
            assert!(!body.to_string().contains("local-test-key"));
            assert!(body.get("stream_options").is_none());
            if wire == Wire::Anthropic {
                assert_eq!(headers["x-api-key"], "local-test-key");
                assert_eq!(headers["anthropic-version"], "2023-06-01");
                assert_eq!(body["messages"][0]["content"][1]["source"]["data"], "YQ==");
                assert_eq!(body["tools"][0]["input_schema"]["type"], "object");
                assert_eq!(body["system"], "system");
            } else {
                assert_eq!(headers["x-goog-api-key"], "local-test-key");
                assert_eq!(
                    body["contents"][0]["parts"][1]["inlineData"]["data"],
                    "YQ=="
                );
                assert_eq!(body["tools"][0]["functionDeclarations"][0]["name"], "check");
                assert_eq!(body["systemInstruction"]["parts"][0]["text"], "system");
                assert!(body.get("stream").is_none() && body.get("model").is_none());
            }
        }
        Ok(())
    }
}
