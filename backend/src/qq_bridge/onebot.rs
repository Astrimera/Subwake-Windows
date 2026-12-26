use super::media::{path_to_file_uri, safe_filename};
use super::runtime::json_id;
use crate::error::{Fault, Result};
use futures::StreamExt;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

#[derive(Clone)]
pub(crate) struct OneBotClient {
    pub(crate) native: super::native::NativeClient,
    local: reqwest::Client,
}

// Page boundaries describe the transport response, including self-sent and
// unsupported messages that do not become private inbox events.
pub(super) struct HistoryPage {
    pub messages: Vec<Value>,
    pub count: usize,
    pub oldest: Option<i64>,
    pub cursor: Option<String>,
}

impl HistoryPage {
    pub(super) fn parse(mut data: Value, native: bool) -> Result<Self> {
        let Some(Value::Array(mut messages)) = data.get_mut("messages").map(Value::take) else {
            return Err(Fault::upstream("QQ 历史记录格式异常"));
        };
        let (time, seq) = if native { ("msgTime", "msgSeq") } else { ("time", "message_seq") };
        for event in &mut messages {
            let Some(timestamp) = json_id(event.get(time))
                .and_then(|v| v.parse::<i64>().ok())
                .filter(|t| *t > 0)
            else {
                return Err(Fault::upstream("QQ 历史记录缺少时间"));
            };
            event[time] = json!(timestamp);
        }
        messages.sort_by_key(|event| {
            let sequence = json_id(event.get(seq))
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or_default();
            (event[time].as_i64(), sequence)
        });
        let first = messages.first();
        let cursor = first.and_then(|event| {
            if native {
                json_id(event.get("msgId"))
            } else {
                json_id(event.get("message_seq"))
                    .filter(|v| v != "0")
                    .or_else(|| json_id(event.get("message_id")))
            }
        });
        Ok(Self {
            count: messages.len(),
            oldest: first.and_then(|event| event[time].as_i64()),
            cursor: cursor.filter(|v| v != "0" && v.len() <= 128),
            messages,
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct ProbeSnapshot {
    pub checked_at: i64,
    pub reachable: bool,
    pub online: bool,
    pub good: bool,
    pub login_user_id: Option<String>,
    pub login_nickname: Option<String>,
    pub error: Option<String>,
}

impl OneBotClient {
    pub(crate) fn new() -> Result<Self> {
        // Dedicated no_proxy client so system proxies (e.g. Clash/v2ray) never intercept 127.0.0.1!
        let local = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(25))
            .connect_timeout(Duration::from_secs(5))
            .build()
            .map_err(Fault::internal)?;
        Ok(Self { local, native: Default::default() })
    }

    pub(crate) async fn call_action(
        &self,
        base_url: &str,
        token: &str,
        action: &str,
        params: Value,
    ) -> Result<Value> {
        if self.native.selected() {
            return self.native.action(action, params).await;
        }
        let endpoint = format!("{}/{}", base_url.trim_end_matches('/'), action);
        let mut req = self.local.post(&endpoint).json(&params);
        if matches!(action, "upload_private_file" | "get_file" | "get_image")
            || (action == "send_private_msg" && params["message"][0]["type"] == "image")
        {
            req = req.timeout(Duration::from_secs(1800));
        }
        if !token.trim().is_empty() {
            req = req.header("Authorization", format!("Bearer {}", token.trim()));
        }
        let resp = req
            .send()
            .await
            .map_err(|e| Fault::upstream(format!("OneBot {action} 请求失败: {e}")))?;
        let status = resp.status();
        let body = resp
            .text()
            .await
            .map_err(|e| Fault::upstream(format!("读取 OneBot {action} 响应失败: {e}")))?;
        if !status.is_success() {
            return Err(Fault::upstream(format!(
                "OneBot {action} 返回 HTTP {}: {}",
                status.as_u16(),
                body.chars().take(240).collect::<String>()
            )));
        }
        let parsed: Value = serde_json::from_str(&body)
            .map_err(|e| Fault::upstream(format!("OneBot {action} 返回非法 JSON: {e}")))?;
        let retcode = parsed.get("retcode").and_then(Value::as_i64).unwrap_or(-1);
        let ob_status = parsed.get("status").and_then(Value::as_str).unwrap_or("");
        if retcode != 0 && !matches!(ob_status, "ok" | "async") {
            let msg = parsed
                .get("wording")
                .or_else(|| parsed.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("unknown OneBot error");
            return Err(Fault::upstream(format!(
                "OneBot {action} 失败 (retcode={retcode}): {msg}"
            )));
        }
        Ok(parsed.get("data").cloned().unwrap_or(Value::Null))
    }

    pub(crate) async fn probe(&self, base_url: &str, token: &str) -> ProbeSnapshot {
        let checked_at = crate::types::now();
        let login = self
            .call_action(base_url, token, "get_login_info", json!({}))
            .await;
        match login {
            Ok(login_data) => {
                let login_user_id = login_data.get("user_id").and_then(|v| match v {
                    Value::String(s) => Some(s.clone()),
                    Value::Number(n) => Some(n.to_string()),
                    _ => None,
                });
                let login_nickname = login_data
                    .get("nickname")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let (online, good) = match self
                    .call_action(base_url, token, "get_status", json!({}))
                    .await
                {
                    Ok(st) => (
                        st.get("online").and_then(Value::as_bool).unwrap_or(true),
                        st.get("good").and_then(Value::as_bool).unwrap_or(true),
                    ),
                    Err(_) => (true, true),
                };
                ProbeSnapshot {
                    checked_at,
                    reachable: true,
                    online,
                    good,
                    login_user_id,
                    login_nickname,
                    error: None,
                }
            }
            Err(err) => ProbeSnapshot {
                checked_at,
                reachable: false,
                online: false,
                good: false,
                login_user_id: None,
                login_nickname: None,
                error: Some(err.message),
            },
        }
    }

    pub(super) async fn get_friend_msg_history(
        &self,
        base_url: &str,
        token: &str,
        user_id: &str,
        count: i64,
        cursor: Option<&str>,
    ) -> Result<HistoryPage> {
        let count = count.clamp(1, 100);
        if self.native.selected() {
            return self.native.history(user_id, count, cursor).await;
        }
        let uid: i64 = user_id
            .parse()
            .map_err(|_| Fault::invalid("invalid QQ user_id"))?;
        let mut params = json!({"user_id":uid, "count":count});
        if let Some(cursor) = cursor {
            params["message_seq"] = json!(cursor);
        }
        let data = self
            .call_action(base_url, token, "get_friend_msg_history", params)
            .await?;
        HistoryPage::parse(data, false)
    }

    pub(crate) async fn get_image_file(
        &self,
        base_url: &str,
        token: &str,
        file: &str,
    ) -> Result<(Option<String>, Option<String>)> {
        let data = self
            .call_action(base_url, token, "get_image", json!({ "file": file }))
            .await?;
        let local = data
            .get("file")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let url = data
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        Ok((local, url))
    }

    pub(crate) async fn get_file_path(
        &self,
        base_url: &str,
        token: &str,
        file: &str,
    ) -> Result<(Option<String>, Option<String>, Option<String>)> {
        let data = self
            .call_action(
                base_url,
                token,
                "get_file",
                json!({ "file_id": file, "file": file }),
            )
            .await?;
        let local = data
            .get("file")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let url = data
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let name = data
            .get("file_name")
            .or_else(|| data.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        Ok((local, url, name))
    }

    pub(super) async fn send_group_text(
        &self,
        cfg: &super::config::QqBridgeConfig,
        group: &str,
        seq: i64,
        text: &str,
        native: bool,
    ) -> Result<Option<String>> {
        let data = if native {
            self.native.send_group_text(&cfg.qq_account, group, seq, text).await?
        } else {
            // Use a single text segment. A model-generated CQ code must
            // never turn into a mention, file upload or another action.
            let group_id: i64 = group.parse().map_err(|_| Fault::invalid("invalid QQ group"))?;
            self.call_action(&cfg.onebot_url, &cfg.onebot_token, "send_group_msg",
                json!({"group_id":group_id,"message":[{"type":"text","data":{"text":text}}]})).await?
        };
        Ok(extract_message_id(&data).filter(|id| !id.is_empty() && id != "0"))
    }

    pub(crate) async fn send_private_text(
        &self,
        base_url: &str,
        token: &str,
        user_id: &str,
        text: &str,
    ) -> Result<Option<String>> {
        let uid: i64 = user_id
            .parse()
            .map_err(|_| Fault::invalid("invalid QQ user_id"))?;
        let data = self
            .call_action(
                base_url,
                token,
                "send_private_msg",
                json!({
                    "user_id": uid,
                    "message": [
                        { "type": "text", "data": { "text": text } }
                    ]
                }),
            )
            .await?;
        Ok(extract_message_id(&data))
    }

    pub(crate) async fn send_private_image(
        &self,
        base_url: &str,
        token: &str,
        user_id: &str,
        path: &Path,
    ) -> Result<Option<String>> {
        let uid: i64 = user_id
            .parse()
            .map_err(|_| Fault::invalid("invalid QQ user_id"))?;
        let uri = path_to_file_uri(path);
        let data = self
            .call_action(
                base_url,
                token,
                "send_private_msg",
                json!({
                    "user_id": uid,
                    "message": [
                        { "type": "image", "data": { "file": uri } }
                    ]
                }),
            )
            .await?;
        Ok(extract_message_id(&data))
    }

    pub(crate) async fn upload_private_file(
        &self,
        base_url: &str,
        token: &str,
        user_id: &str,
        path: &Path,
        display_name: &str,
    ) -> Result<Option<String>> {
        let uid: i64 = user_id
            .parse()
            .map_err(|_| Fault::invalid("invalid QQ user_id"))?;
        let resolved = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let name = safe_filename(display_name, "attachment");
        let data = self
            .call_action(
                base_url,
                token,
                "upload_private_file",
                json!({
                    "user_id": uid,
                    "file": resolved.to_string_lossy(),
                    "name": name
                }),
            )
            .await?;
        Ok(extract_message_id(&data))
    }

    pub(crate) async fn download_media_to(
        &self,
        raw_url: &str,
        destination: &mut tokio::fs::File,
    ) -> Result<()> {
        let url = Url::parse(raw_url)
            .map_err(|_| Fault::invalid("QQ 附件下载链接格式无效"))?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(Fault::invalid("仅允许从 http/https 下载 QQ 附件"));
        }
        let mut target = url;
        let mut redirects = 0;
        let resp = loop {
            let (client, addresses) = crate::tools::web::public_destination(&target).await?;
            let resp = client.get(target.clone()).timeout(Duration::from_secs(1800)).send().await
                .map_err(|e| Fault::upstream(format!("QQ attachment download failed: {}", e.without_url())))?;
            if !resp.remote_addr().is_some_and(|peer| addresses.contains(&peer)) {
                return Err(Fault::invalid("QQ attachment destination changed"));
            }
            if !resp.status().is_redirection() { break resp; }
            if redirects == 3 { return Err(Fault::invalid("too many QQ attachment redirects")); }
            let location = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok())
                .ok_or_else(|| Fault::invalid("invalid attachment redirect"))?;
            target = target.join(location).map_err(|_| Fault::invalid("invalid attachment redirect"))?;
            redirects += 1;
        };
        if !resp.status().is_success() {
            return Err(Fault::upstream(format!(
                "下载 QQ 附件返回 HTTP {}",
                resp.status().as_u16()
            )));
        }
        write_response(resp, destination).await
    }
}

async fn write_response(resp: reqwest::Response, destination: &mut tokio::fs::File) -> Result<()> {
    use tokio::io::{AsyncWriteExt, BufWriter};
    let expected = resp.content_length();
    let mut written = 0u64;
    let mut out = BufWriter::with_capacity(256 * 1024, destination);
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = tokio::time::timeout(Duration::from_secs(60), stream.next())
        .await.map_err(|_| Fault::upstream("读取 QQ 附件流超时"))?
    {
        let chunk = chunk.map_err(|e| Fault::upstream(format!("读取 QQ 附件流失败: {}", e.without_url())))?;
        out.write_all(&chunk).await.map_err(Fault::internal)?;
        written += chunk.len() as u64;
    }
    out.flush().await.map_err(Fault::internal)?;
    if expected.is_some_and(|len| len != written) {
        return Err(Fault::upstream("QQ 附件下载不完整"));
    }
    Ok(())
}

#[tokio::test]
async fn media_stream_handles_unknown_length_and_propagates_read_errors() -> anyhow::Result<()> {
    use axum::body::Bytes;
    use futures::stream;
    use std::io;

    let response = |stream| {
        reqwest::Response::from(axum::http::Response::new(reqwest::Body::wrap_stream(stream)))
    };
    let chunk = Bytes::from(vec![42; 1024 * 1024]);
    let chunks: Vec<io::Result<Bytes>> = (0..201).map(|_| Ok(chunk.clone())).collect();
    let mut file = tokio::fs::File::from_std(tempfile::tempfile()?);
    write_response(response(stream::iter(chunks)), &mut file).await?;
    assert_eq!(file.metadata().await?.len(), 201 * 1024 * 1024);

    let interrupted = vec![Ok(chunk), Err(io::Error::other("interrupted"))];
    assert!(write_response(response(stream::iter(interrupted)), &mut file).await.is_err());
    Ok(())
}

pub(crate) async fn is_onebot_port_listening(onebot_url: &str) -> bool {
    let Ok(url) = Url::parse(onebot_url) else {
        return false;
    };
    let host = url.host_str().unwrap_or("127.0.0.1");
    let port = url.port_or_known_default().unwrap_or(13001);
    let addr = format!("{host}:{port}");
    matches!(
        tokio::time::timeout(Duration::from_millis(500), tokio::net::TcpStream::connect(&addr))
            .await,
        Ok(Ok(_))
    )
}

fn extract_message_id(data: &Value) -> Option<String> {
    data.get("message_id")
        .or_else(|| data.get("file_id"))
        .and_then(|v| match v {
            Value::String(s) => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        })
}
