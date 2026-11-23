mod chat;
mod stream;

use crate::{atomic_json, items, key, read_json, str_field};
use anyhow::{Context, Result, bail, ensure};
use axum::body::Body;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use regex::Regex;
use reqwest::{Client, RequestBuilder, Url};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;
use tokio::sync::Mutex;
use uuid::Uuid;

pub(crate) const EFFORTS: &[&str] = &[
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];
const RESPONSES: &str = "responses";
const CHAT: &str = "chat_completions";

pub struct Models {
    path: PathBuf,
    writes: Mutex<()>,
    client: Client,
    loopback: Client,
}

#[derive(Debug)]
pub struct Upstream {
    pub status: StatusCode,
    detail: String,
}

impl std::fmt::Display for Upstream {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "自定义模型 API 返回 HTTP {}",
            self.status.as_u16()
        )?;
        if !self.detail.is_empty() {
            write!(formatter, "：{}", self.detail)?;
        }
        Ok(())
    }
}

impl std::error::Error for Upstream {}

impl Models {
    pub fn new(path: PathBuf) -> Result<Self> {
        std::fs::create_dir_all(path.parent().context("Missing model registry directory")?)?;
        let client = || {
            Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(15))
                .read_timeout(Duration::from_secs(300))
        };
        Ok(Self {
            path,
            writes: Mutex::new(()),
            client: client().build()?,
            loopback: client().no_proxy().build()?,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn read(&self) -> Result<Vec<Value>> {
        if !self.path.exists() {
            return Ok(Vec::new());
        }
        Ok(read_json(&self.path)?
            .as_array()
            .context("模型配置文件格式无效")?
            .clone())
    }

    pub fn list(&self) -> Result<Vec<Value>> {
        Ok(self.read()?.into_iter().map(public).collect())
    }

    pub fn details(&self, id: &str) -> Result<Value> {
        let entry = find(&self.read()?, id)?.clone();
        let api_key = protect(str_field(&entry, "credential"), true)?;
        let mut details = public(entry);
        details["api_key"] = json!(api_key);
        Ok(details)
    }

    pub async fn add(&self, body: &Value, connect: bool) -> Result<Value> {
        let (config, catalog, api_key) = configuration(body, connect)?;
        let model = str_field(&config, "model");
        let named = !model.is_empty();
        let mut candidates = Vec::new();
        if named {
            let entry = make_entry(config.clone(), model);
            if connect {
                self.probe(&entry, &api_key).await?;
            }
            candidates.push(entry);
        } else {
            let response = self
                .request(&catalog, &api_key)
                .timeout(Duration::from_secs(12))
                .send()
                .await
                .context("无法读取模型列表。请核对网络和 API 地址")?;
            let status = response.status();
            ensure!(
                status.is_success(),
                "自动获取模型失败（HTTP {}）。请核对 API 地址或填写模型 ID",
                status.as_u16()
            );
            let value = bounded_json(response, 4 * 1024 * 1024)
                .await
                .context("无法读取模型列表")?;
            let mut seen = std::collections::HashSet::new();
            for item in items(&value["data"]) {
                let model = str_field(item, "id");
                if model.is_empty()
                    || model.chars().count() > 240
                    || model.chars().any(|c| c.is_whitespace() || c.is_control())
                    || !seen.insert(model)
                {
                    continue;
                }
                let mut entry = make_entry(config.clone(), model);
                let title = str_field(item, "name").trim();
                entry["name"] = json!(if title.is_empty() {
                    model.to_owned()
                } else {
                    title.chars().take(120).collect()
                });
                if let Some(window) = item["context_window"]
                    .as_u64()
                    .filter(|window| (1024..=10_000_000).contains(window))
                {
                    entry["context_window"] = json!(window);
                }
                if item["input_modalities"].is_array() {
                    entry["vision"] = json!(
                        items(&item["input_modalities"])
                            .iter()
                            .any(|value| value == "image")
                    );
                }
                if item["effort"]["supported_levels"].is_array() {
                    entry["efforts"] = json!(efforts(&item["effort"]["supported_levels"], false)?);
                }
                candidates.push(entry);
            }
            ensure!(
                !candidates.is_empty(),
                "服务商未返回可识别的模型。可在高级设置中填写模型 ID"
            );
        }
        let _lock = self.writes.lock().await;
        let mut entries = self.read()?;
        candidates.retain(|entry| !entries.iter().any(|other| same_route(other, entry)));
        ensure!(!named || !candidates.is_empty(), "此 API 地址与模型已添加");
        if !candidates.is_empty() {
            let credential = protect(&api_key, false)?;
            for candidate in &candidates {
                let mut entry = candidate.clone();
                entry["credential"] = json!(credential);
                entries.push(entry);
            }
            atomic_json(&self.path, &json!(entries))?;
        }
        Ok(if named {
            candidates.remove(0)
        } else {
            json!(candidates)
        })
    }

    pub async fn update(&self, body: &Value) -> Result<Value> {
        let id = key(body, "id")?;
        let original = find(&self.read()?, &id)?.clone();
        let key_before = protect(str_field(&original, "credential"), true)?;
        let mut fields = original.as_object().context("模型格式无效")?.clone();
        fields.insert("api_key".into(), json!(key_before));
        fields.extend(body.as_object().context("模型格式无效")?.clone());
        let (config, _, api_key) = configuration(&Value::Object(fields), false)?;
        let changed = !same_route(&original, &config) || original["protocol"] != config["protocol"];
        if changed && !key_before.is_empty() && key_before == api_key {
            let new = Url::parse(str_field(&config, "url"))?;
            let old = Url::parse(str_field(&original, "url"))?;
            ensure!(
                new.origin() == old.origin(),
                "API 地址换了服务端，请填写该服务的 API Key，或清空以使用无需认证的接口"
            );
        }
        if changed || api_key != key_before {
            self.probe(&config, &api_key).await?;
        }
        let mut updated = original.as_object().context("模型格式无效")?.clone();
        updated.extend(config.as_object().context("模型格式无效")?.clone());
        if api_key != key_before {
            updated.insert("credential".into(), json!(protect(&api_key, false)?));
        }
        let updated = Value::Object(updated);
        let _lock = self.writes.lock().await;
        let mut entries = self.read()?;
        ensure!(
            find(&entries, &id)? == &original,
            "模型配置刚刚发生变化，请重新打开后修改"
        );
        ensure!(
            !entries
                .iter()
                .any(|entry| entry["id"] != id && same_route(entry, &updated)),
            "此 API 地址与模型已添加"
        );
        if original != updated {
            for entry in &mut entries {
                if entry["id"] == id {
                    *entry = updated.clone();
                }
            }
            atomic_json(&self.path, &json!(entries))?;
        }
        Ok(public(updated))
    }

    pub async fn remove(&self, id: &str) -> Result<Value> {
        let _lock = self.writes.lock().await;
        let mut entries = self.read()?;
        find(&entries, id)?;
        entries.retain(|entry| entry["id"] != id);
        atomic_json(&self.path, &json!(entries))?;
        Ok(json!({"ok":true}))
    }

    fn request(&self, url: &Url, key: &str) -> RequestBuilder {
        let client = if url.host_str().is_some_and(crate::local) {
            &self.loopback
        } else {
            &self.client
        };
        let request = client
            .get(url.clone())
            .header(header::ACCEPT, "application/json");
        if key.is_empty() {
            request
        } else {
            request.bearer_auth(key)
        }
    }

    fn post(&self, url: &Url, key: &str, payload: &Value, accept: &str) -> RequestBuilder {
        let client = if url.host_str().is_some_and(crate::local) {
            &self.loopback
        } else {
            &self.client
        };
        let request = client
            .post(url.clone())
            .header(header::ACCEPT, accept)
            .json(payload);
        if key.is_empty() {
            request
        } else {
            request.bearer_auth(key)
        }
    }

    async fn probe(&self, entry: &Value, api_key: &str) -> Result<()> {
        let chat = entry["protocol"] == CHAT;
        let mut body = json!({"model":entry["model"],"stream":false});
        if chat {
            body["messages"] = json!([{"role":"user","content":"Reply with OK."}]);
            body["max_tokens"] = json!(64);
        } else {
            body["input"] = json!("Reply with OK.");
            body["max_output_tokens"] = json!(64);
            body["store"] = json!(false);
        }
        let endpoint = Url::parse(str_field(entry, "url"))?;
        let result = self
            .post(&endpoint, api_key, &body, "application/json")
            .timeout(Duration::from_secs(12))
            .send()
            .await
            .map_err(|_| anyhow::anyhow!("API 连接测试失败。请核对网络、地址和协议"))?;
        let status = result.status();
        ensure!(
            status.is_success(),
            "API 连接测试失败（HTTP {}）。请核对模型 ID、地址、Key 和额度",
            status.as_u16()
        );
        let response = bounded_json(result, 1024 * 1024)
            .await
            .context("API 返回格式无效")?;
        ensure!(
            response["error"].is_null()
                && if chat {
                    !items(&response["choices"]).is_empty()
                } else {
                    response["id"].is_string()
                },
            "API 未返回所选协议的模型响应。请核对模型和协议"
        );
        Ok(())
    }

    pub async fn relay(&self, mut body: Value) -> Result<Response> {
        let requested = key(&body, "model")?;
        let entry = find(&self.read()?, &requested)?.clone();
        let key = protect(str_field(&entry, "credential"), true)?;
        let endpoint = Url::parse(str_field(&entry, "url"))?;
        let host = endpoint.host_str().unwrap_or_default();
        let is_chat = entry["protocol"] == CHAT;
        let approval = stream::approval_schema(&body).cloned();
        let deepseek = is_chat && host == "api.deepseek.com";
        let minimax = approval.is_some()
            && is_chat
            && matches!(host, "api.minimax.io" | "api.minimaxi.com")
            && str_field(&entry, "model")
                .to_ascii_lowercase()
                .starts_with("minimax-m3");
        let replay = deepseek
            || minimax
            || (approval.is_some()
                && is_chat
                && matches!(
                    host,
                    "api.moonshot.ai" | "api.moonshot.cn" | "api.kimi.ai" | "api.kimi.com"
                ));
        let reasoning = replay.then(|| chat::Reasoning::new(&entry, deepseek));
        body["model"] = entry["model"].clone();
        body["store"] = json!(false);
        if reasoning.is_none()
            && let Some(input) = body.get_mut("input").and_then(Value::as_array_mut)
        {
            input.retain(|part| part["type"] != "reasoning");
        }
        if let Some(include) = body.get_mut("include").and_then(Value::as_array_mut) {
            include.retain(|part| part != "reasoning.encrypted_content");
        }
        if items(&entry["efforts"]).is_empty() || entry["efforts"] == json!(["none"]) {
            body.as_object_mut()
                .context("请求格式无效")?
                .remove("reasoning");
        }
        let mut format = match (approval.is_some() && is_chat, host) {
            (true, "api.deepseek.com" | "api.z.ai") => "json_object",
            (true, "api.anthropic.com") if body["text"]["format"]["strict"] != true => "text",
            _ => "json_schema",
        };
        let mut mapping = chat::ToolMap::new();
        if is_chat {
            (body, mapping) = chat::request(&body, reasoning.as_ref())?;
        }
        if minimax {
            body["reasoning_split"] = json!(true);
        }
        if approval.is_some() && format != "json_schema" {
            stream::set_format(&mut body, format, is_chat);
        }
        let response = loop {
            let result = self
                .post(&endpoint, &key, &body, "text/event-stream")
                .send()
                .await
                .map_err(|_| Upstream {
                    status: StatusCode::BAD_GATEWAY,
                    detail: "无法连接上游".into(),
                })?;
            let status = result.status();
            if status.is_success() {
                break result;
            }
            let response = bounded_json(result, 16384).await.unwrap_or(Value::Null);
            let details = &response["error"];
            if approval.is_some()
                && format != "text"
                && stream::rejects_format(details, status, host)
            {
                format = if format == "json_schema" {
                    "json_object"
                } else {
                    "text"
                };
                stream::set_format(&mut body, format, is_chat);
            } else if is_chat
                && status == StatusCode::BAD_REQUEST
                && !items(&body["tools"]).is_empty()
                && matches!(body["tool_choice"].as_str(), None | Some("auto" | "none"))
                && details["code"] == "unsupported_parameter"
                && details["param"] == "tools"
            {
                chat::text_only(&mut body);
                mapping.clear();
            } else {
                return Err(Upstream {
                    status: if status.is_client_error() || status.is_server_error() {
                        status
                    } else {
                        StatusCode::BAD_GATEWAY
                    },
                    detail: redact(
                        details.as_str().unwrap_or(str_field(details, "message")),
                        &key,
                    ),
                }
                .into());
            }
        };
        if is_chat {
            return Ok((
                [(header::CONTENT_TYPE, "text/event-stream")],
                Body::from_stream(chat::responses(response, mapping, reasoning, approval)),
            )
                .into_response());
        }
        if let Some(schema) = approval {
            return Ok((
                [(header::CONTENT_TYPE, "text/event-stream")],
                Body::from_stream(stream::checked_responses(response, schema)),
            )
                .into_response());
        }
        let status = response.status();
        let content_type = response
            .headers()
            .get(header::CONTENT_TYPE)
            .cloned()
            .unwrap_or_else(|| header::HeaderValue::from_static("text/event-stream"));
        Ok((
            status,
            [(header::CONTENT_TYPE, content_type)],
            Body::from_stream(response.bytes_stream()),
        )
            .into_response())
    }
}

async fn bounded_json(mut response: reqwest::Response, limit: usize) -> Result<Value> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(bytes.len() + chunk.len() <= limit, "API 响应过大");
        bytes.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&bytes)?)
}

fn make_entry(mut config: Value, model: &str) -> Value {
    config["id"] = json!(format!("codey-custom-{}", Uuid::new_v4().simple()));
    config["model"] = json!(model);
    config
}

fn public(mut value: Value) -> Value {
    if let Some(fields) = value.as_object_mut() {
        fields.remove("credential");
    }
    value
}

fn find<'a>(entries: &'a [Value], id: &str) -> Result<&'a Value> {
    entries
        .iter()
        .find(|entry| entry["id"] == id)
        .context("自定义模型不存在")
}

fn same_route(a: &Value, b: &Value) -> bool {
    a["url"] == b["url"] && a["model"] == b["model"]
}

fn efforts(value: &Value, validate: bool) -> Result<Vec<&str>> {
    let mut result = Vec::new();
    for entry in items(value) {
        if let Some(level) = entry.as_str().filter(|level| EFFORTS.contains(level)) {
            if !result.contains(&level) {
                result.push(level);
            }
        } else if validate {
            bail!("思考等级格式无效");
        }
    }
    Ok(result)
}

fn configuration(body: &Value, discover: bool) -> Result<(Value, Url, String)> {
    let field = |name: &str, maximum: usize| -> Result<&str> {
        let value = body
            .get(name)
            .map_or(Some(""), Value::as_str)
            .with_context(|| format!("{name} 格式无效"))?;
        ensure!(
            value.chars().count() <= maximum && !value.chars().any(char::is_control),
            "{name} 格式无效"
        );
        Ok(value.trim())
    };
    let model = field("model", 240)?;
    let name = field("name", 120)?;
    let address = field("url", 2048)?;
    let api_key = field("api_key", 4096)?;
    ensure!(api_key.is_ascii(), "API Key 需要是 ASCII 文本");
    ensure!(discover || !model.is_empty(), "请填写模型 ID");
    let mut url = Url::parse(address).context("请填写有效的 HTTP(S) API 地址")?;
    ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && !address.chars().any(char::is_whitespace),
        "请填写有效的 HTTP(S) API 地址"
    );
    let path = url.path().trim_end_matches('/');
    let explicit = [(RESPONSES, "/responses"), (CHAT, "/chat/completions")]
        .into_iter()
        .find(|(_, suffix)| path.ends_with(suffix));
    let protocol = body["protocol"]
        .as_str()
        .filter(|protocol| !protocol.is_empty())
        .or_else(|| explicit.map(|(kind, _)| kind))
        .unwrap_or(RESPONSES);
    let suffix = match protocol {
        RESPONSES => "/responses",
        CHAT => "/chat/completions",
        _ => bail!("请选择支持的 API 协议"),
    };
    ensure!(
        explicit.is_none_or(|(kind, _)| kind == protocol),
        "API 地址和所选协议不一致"
    );
    let base = explicit.map_or(path, |(_, suffix)| &path[..path.len() - suffix.len()]);
    let model_path = format!("{base}{suffix}");
    let catalog_path = format!("{base}/models");
    url.set_path(&model_path);
    let mut catalog = url.clone();
    catalog.set_path(&catalog_path);
    let context = body
        .get("context_window")
        .map_or(Some(32768), Value::as_u64)
        .filter(|window| (1024..=10_000_000).contains(window))
        .context("上下文长度需要在 1,024 到 10,000,000 之间")?;
    ensure!(
        body.get("efforts").is_none_or(Value::is_array),
        "思考等级格式无效"
    );
    let mut config = json!({"model":model,"name":if name.is_empty(){model}else{name},"url":url.as_str(),"protocol":protocol,
        "context_window":context,"efforts":efforts(&body["efforts"],true)?,"vision":body["vision"] == true});
    for name in ["input_price", "output_price"] {
        if !body[name].is_null() {
            let price = body[name]
                .as_f64()
                .filter(|price| price.is_finite() && *price >= 0.0)
                .context("模型价格须为非负数字")?;
            config[name] = json!(price);
        } else {
            config[name] = Value::Null;
        }
    }
    Ok((config, catalog, api_key.into()))
}

fn redact(message: &str, key: &str) -> String {
    static SECRET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?i)\b(?:bearer\s+|sk-)[a-z0-9_./+=-]+|data:[^,\s]+,[^\s'"]+|[A-Za-z0-9_/+=-]{96,}"#,
        )
        .expect("redaction regex")
    });
    let content = if key.is_empty() {
        message.into()
    } else {
        message.replace(key, "[已隐藏]")
    };
    SECRET
        .replace_all(&content, "[已隐藏]")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(400)
        .collect()
}

#[cfg(windows)]
pub(super) fn protect(value: &str, decrypt: bool) -> Result<String> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    };
    if value.is_empty() {
        return Ok(String::new());
    }
    let mut bytes = if decrypt {
        STANDARD.decode(value)?
    } else {
        value.as_bytes().to_vec()
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len().try_into()?,
        pbData: bytes.as_mut_ptr(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // DPAPI allocates the returned buffer with LocalAlloc.
    let result = unsafe {
        if decrypt {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    bytes.fill(0);
    ensure!(
        result != 0 && !output.pbData.is_null(),
        "Windows 无法读取或保存受保护的数据"
    );
    let bytes = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) };
    let value = if decrypt {
        std::str::from_utf8(bytes).map(str::to_owned)
    } else {
        Ok(STANDARD.encode(bytes))
    };
    unsafe {
        LocalFree(output.pbData.cast());
    }
    Ok(value?)
}

#[cfg(not(windows))]
fn protect(value: &str, _decrypt: bool) -> Result<String> {
    ensure!(value.is_empty(), "受保护的 API Key 需要 Windows");
    Ok(String::new())
}
