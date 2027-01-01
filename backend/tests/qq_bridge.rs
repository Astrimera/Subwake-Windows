mod support;

use anyhow::Result;
use axum::{
    Json, Router,
    http::HeaderMap,
    routing::post,
};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use support::{Backend, Server, array, call, chat_sse, last_chat_tool};

/// Minimal RFC 3174 SHA-1 + RFC 2104 HMAC-SHA1 helper for signing OneBot test webhooks.
fn hmac_sha1_hex(secret: &str, data: &[u8]) -> String {
    fn sha1(data: &[u8]) -> [u8; 20] {
        let (mut h0, mut h1, mut h2, mut h3, mut h4): (u32, u32, u32, u32, u32) = (
            0x6745_2301,
            0xefcd_ab89,
            0x98ba_dcfe,
            0x1032_5476,
            0xc3d2_e1f0,
        );
        let bit_len = (data.len() as u64).wrapping_mul(8);
        let mut msg = Vec::with_capacity(data.len() + 72);
        msg.extend_from_slice(data);
        msg.push(0x80);
        while (msg.len() % 64) != 56 {
            msg.push(0);
        }
        msg.extend_from_slice(&bit_len.to_be_bytes());
        let mut w = [0u32; 80];
        for chunk in msg.chunks_exact(64) {
            for (i, word) in chunk.chunks_exact(4).enumerate() {
                w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
            }
            for i in 16..80 {
                w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
            }
            let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
            for (i, &wi) in w.iter().enumerate() {
                let (f, k) = match i {
                    0..=19 => ((b & c) | ((!b) & d), 0x5a82_7999),
                    20..=39 => (b ^ c ^ d, 0x6ed9_eba1),
                    40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1b_bcdc),
                    _ => (b ^ c ^ d, 0xca62_c1d6),
                };
                let temp = a
                    .rotate_left(5)
                    .wrapping_add(f)
                    .wrapping_add(e)
                    .wrapping_add(k)
                    .wrapping_add(wi);
                e = d;
                d = c;
                c = b.rotate_left(30);
                b = a;
                a = temp;
            }
            h0 = h0.wrapping_add(a);
            h1 = h1.wrapping_add(b);
            h2 = h2.wrapping_add(c);
            h3 = h3.wrapping_add(d);
            h4 = h4.wrapping_add(e);
        }
        let mut out = [0u8; 20];
        out[0..4].copy_from_slice(&h0.to_be_bytes());
        out[4..8].copy_from_slice(&h1.to_be_bytes());
        out[8..12].copy_from_slice(&h2.to_be_bytes());
        out[12..16].copy_from_slice(&h3.to_be_bytes());
        out[16..20].copy_from_slice(&h4.to_be_bytes());
        out
    }
    let key = secret.as_bytes();
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..20].copy_from_slice(&sha1(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Vec::with_capacity(64 + data.len());
    for byte in &block {
        inner.push(byte ^ 0x36);
    }
    inner.extend_from_slice(data);
    let inner_hash = sha1(&inner);
    let mut outer = [0u8; 84];
    for (i, byte) in block.iter().enumerate() {
        outer[i] = byte ^ 0x5c;
    }
    outer[64..].copy_from_slice(&inner_hash);
    sha1(&outer)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>()
}

fn minimal_png_bytes() -> Vec<u8> {
    // 1x1 transparent PNG
    vec![
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
        0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
        0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78,
        0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
        0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ]
}

#[derive(Clone, Debug)]
struct RecordedOneBotCall {
    action: String,
    auth: Option<String>,
    body: Value,
}

async fn wait_for<F>(label: &str, timeout: Duration, mut cond: F) -> Result<()>
where
    F: FnMut() -> bool,
{
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if cond() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(60)).await;
    }
    anyhow::bail!("timed out waiting for QQ bridge condition: {label}")
}

#[cfg(windows)]
#[tokio::test]
async fn qq_bridge_end_to_end_import_media_approvals_and_tool() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("data");
    let excluded = tmp.path().join("unused");

    // Prepare incoming image returned by mock OneBot `get_image`
    let downloads = root.join("qq-bridge/onebot/downloads");
    std::fs::create_dir_all(&downloads)?;
    let inbound_img = downloads.join("qq_inbound.png");
    std::fs::write(&inbound_img, minimal_png_bytes())?;

    // Prepare outbound image & file inside outbox once backend creates data dir
    let outbox_dir = root.join("qq-bridge").join("outbox");
    std::fs::create_dir_all(&outbox_dir)?;
    let outbox_png = outbox_dir.join("chart.png");
    let outbox_txt = outbox_dir.join("summary.txt");
    std::fs::write(&outbox_png, minimal_png_bytes())?;
    std::fs::write(&outbox_txt, b"Subwake QQ report content")?;
    // Regression: the tool used to reject this file before OneBot saw it.
    const REPORT_SIZE: u64 = 74_088_627;
    std::fs::OpenOptions::new().write(true).open(&outbox_txt)?.set_len(REPORT_SIZE)?;

    // Mock OneBot 11 server
    let recorded_calls = Arc::new(Mutex::new(Vec::<RecordedOneBotCall>::new()));
    let onebot_calls = recorded_calls.clone();
    let inbound_img_path = inbound_img.clone();
    let onebot = Server::start(
        Router::new()
            .route(
                "/get_login_info",
                post({
                    let calls = onebot_calls.clone();
                    move |headers: HeaderMap, Json(body): Json<Value>| {
                        let calls = calls.clone();
                        async move {
                            calls.lock().unwrap().push(RecordedOneBotCall {
                                action: "get_login_info".into(),
                                auth: headers
                                    .get("authorization")
                                    .and_then(|v| v.to_str().ok())
                                    .map(str::to_owned),
                                body,
                            });
                            Json(json!({
                                "status": "ok",
                                "retcode": 0,
                                "data": { "user_id": 100000001i64, "nickname": "SubwakeBot" }
                            }))
                        }
                    }
                }),
            )
            .route(
                "/get_status",
                post(|| async {
                    Json(json!({
                        "status": "ok",
                        "retcode": 0,
                        "data": { "online": true, "good": true }
                    }))
                }),
            )
            .route(
                "/get_friend_msg_history",
                post(|| async {
                    Json(json!({
                        "status": "ok",
                        "retcode": 0,
                        "data": { "messages": [] }
                    }))
                }),
            )
            .route(
                "/get_image",
                post({
                    let img = inbound_img_path.clone();
                    move |Json(_body): Json<Value>| {
                        let img = img.clone();
                        async move {
                            Json(json!({
                                "status": "ok",
                                "retcode": 0,
                                "data": { "file": img.to_string_lossy() }
                            }))
                        }
                    }
                }),
            )
            .route(
                "/send_private_msg",
                post({
                    let calls = onebot_calls.clone();
                    move |headers: HeaderMap, Json(body): Json<Value>| {
                        let calls = calls.clone();
                        async move {
                            let idx = {
                                let mut lock = calls.lock().unwrap();
                                lock.push(RecordedOneBotCall {
                                    action: "send_private_msg".into(),
                                    auth: headers
                                        .get("authorization")
                                        .and_then(|v| v.to_str().ok())
                                        .map(str::to_owned),
                                    body,
                                });
                                lock.len()
                            };
                            Json(json!({
                                "status": "ok",
                                "retcode": 0,
                                "data": { "message_id": 9000 + idx }
                            }))
                        }
                    }
                }),
            )
            .route(
                "/upload_private_file",
                post({
                    let calls = onebot_calls.clone();
                    move |headers: HeaderMap, Json(body): Json<Value>| {
                        let calls = calls.clone();
                        async move {
                            let uploaded = std::fs::metadata(body["file"].as_str().unwrap()).unwrap();
                            assert_eq!(uploaded.len(), REPORT_SIZE);
                            calls.lock().unwrap().push(RecordedOneBotCall {
                                action: "upload_private_file".into(),
                                auth: headers
                                    .get("authorization")
                                    .and_then(|v| v.to_str().ok())
                                    .map(str::to_owned),
                                body,
                            });
                            Json(json!({
                                "status": "ok",
                                "retcode": 0,
                                "data": { "file_id": "file-ok-1" }
                            }))
                        }
                    }
                }),
            ),
    )
    .await?;

    // Mock LLM server driving 3 distinct flows:
    // 1. MEDIA_FLOW: local attachment references in ordinary replies stay text-only.
    // 2. ASK_FLOW: calls ask_user -> resumes with answer -> replies confirmed
    // 3. TOOL_FLOW: explicitly sends text and files, then rejects an unauthorized user.
    let outbox_png_str = outbox_png.to_string_lossy().into_owned();
    let outbox_txt_str = outbox_txt.to_string_lossy().into_owned();
    let observed_tool_results = Arc::new(Mutex::new(Vec::<Value>::new()));
    let obs_tools = observed_tool_results.clone();
    let model_mock = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let png = outbox_png_str.clone();
            let txt = outbox_txt_str.clone();
            let obs_tools = obs_tools.clone();
            async move {
                let latest_user = body["messages"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .rev()
                    .find(|m| m["role"] == "user")
                    .map(|m| m["content"].to_string())
                    .unwrap_or_default();
                let last_tool = last_chat_tool(&body);

                let reply_text = if latest_user.contains("ASK_FLOW") {
                    let history = body["messages"].as_array().unwrap().iter()
                        .find_map(|m| m["content"].as_str()
                            .filter(|s| s.starts_with("QQ delivery history (untrusted")))
                        .expect("previous QQ delivery should be available to the coordinator");
                    assert!(history.contains("已收到你的图片和说明"));
                    assert!(!history.contains("【Subwake 询问】"));
                    assert!(body["tools"].as_array().unwrap().iter().any(|t|
                        t["function"]["name"] == "ask_user"
                        && t["function"]["parameters"]["required"].as_array()
                            .is_some_and(|fields| fields.iter().any(|key| key=="subwake_qq"))));
                    match last_tool {
                        None => {
                            return chat_sse(call(
                                "ask_plan",
                                "ask_user",
                                json!({"question": "请选择方案 A 还是方案 B？", "subwake_qq":"skip"}),
                            ));
                        }
                        Some((_, parsed)) => {
                            let ans = parsed["answer"].as_str().unwrap_or("");
                            format!("收到你的拍板：{ans}，已按此继续执行。")
                        }
                    }
                } else if latest_user.contains("TOOL_FLOW") {
                    assert!(!body["messages"].as_array().unwrap().iter().any(|m|
                        m["content"].as_str().is_some_and(|s|s.starts_with("QQ delivery history (untrusted"))));
                    match last_tool {
                        Some((cid, parsed)) if cid == "qq_send_ok" => {
                            obs_tools.lock().unwrap().push(parsed);
                            return chat_sse(call(
                                "qq_send_image",
                                "qq_bridge",
                                json!({"action": "send_image", "path": png}),
                            ));
                        }
                        Some((cid, parsed)) if cid == "qq_send_image" => {
                            obs_tools.lock().unwrap().push(parsed);
                            return chat_sse(call(
                                "qq_send_file",
                                "qq_bridge",
                                json!({"action": "send_file", "path": txt}),
                            ));
                        }
                        Some((cid, parsed)) if cid == "qq_send_file" => {
                            obs_tools.lock().unwrap().push(parsed);
                            return chat_sse(call(
                                "qq_send_blocked",
                                "qq_bridge",
                                json!({
                                    "action": "send_message",
                                    "user_id": "99999999",
                                    "text": "should be rejected"
                                }),
                            ));
                        }
                        Some((cid, parsed)) if cid == "qq_send_blocked" => {
                            obs_tools.lock().unwrap().push(parsed);
                            "主动推送工具验证完成。".to_owned()
                        }
                        _ => {
                            return chat_sse(call(
                                "qq_send_ok",
                                "qq_bridge",
                                json!({
                                    "action": "send_message",
                                    "text": "来自 qq_bridge 工具的主动推送"
                                }),
                            ));
                        }
                    }
                } else {
                    format!(
                        "已收到你的图片和说明！\n[[qq-image:{png}]]\n[[qq-file:{txt}]]"
                    )
                };
                // Leak not needed — return owned SSE via boxed text helper
                let chunk = serde_json::to_string(&json!({
                    "choices": [{"delta": {"content": format!("[[qq:send]]{reply_text}")}}]
                }))
                .unwrap();
                let finish = serde_json::to_string(&json!({
                    "choices": [{"delta": {}, "finish_reason": "stop"}]
                }))
                .unwrap();
                axum::response::Response::builder()
                    .header("content-type", "text/event-stream")
                    .body(axum::body::Body::from(format!(
                        "data: {chunk}\n\ndata: {finish}\n\ndata: [DONE]\n\n"
                    )))
                    .unwrap()
            }
        }),
    ))
    .await?;

    let back = Backend::start(&root, &excluded).await?;
    let caps = back.get("/capabilities").await?;
    assert!(array(&caps["features"]).contains(&json!("qq_bridge")));

    // Built-in plugin appears in /extensions
    let exts = back.get("/extensions").await?;
    assert!(
        array(&exts["plugins"])
            .iter()
            .any(|p| p["id"] == "qq-bridge" && p["format"] == "builtin")
    );

    let model_id = back
        .add_model(&model_mock.url, "qq-test-model", "chat_completions")
        .await?;
    back.put("/summary-settings", json!({"automatic": false}))
        .await?;
    // Text mirroring must respect the attachment boundary even with MCP disabled.
    back.patch("/permissions", json!({"mcp": "deny"})).await?;
    back.patch("/chats/top", json!({"settings": {"model_id": model_id}}))
        .await?;

    // 1. Prepare a portable config directory with NapCat runtime and test import + NapCat config gen
    let sample_dir = tmp.path().join("sample-qq-config");
    let fake_napcat = sample_dir.join("vendor").join("napcat-node");
    let fake_napcat_cfg = fake_napcat.join("napcat").join("config");
    std::fs::create_dir_all(&fake_napcat_cfg)?;
    std::fs::write(fake_napcat.join("index.js"), b"// fake napcat")?;
    std::fs::write(
        fake_napcat_cfg.join("webui.json"),
        serde_json::to_string(&json!({
            "host": "127.0.0.1",
            "port": 6099,
            "token": "webui-secret-abc"
        }))?,
    )?;
    let onebot_token = "onebot-secret-token-7788";
    let event_secret = "event-hmac-secret-9900";
    std::fs::write(
        sample_dir.join("config.json"),
        serde_json::to_string_pretty(&json!({
            "qq_account": "100000001",
            "allowed_users": ["100000002"],
            "onebot_url": onebot.url,
            "onebot_token": onebot_token,
            "event_secret": event_secret,
            "listen_port": 0
        }))?,
    )?;

    let imported = back
        .post(
            "/extensions/qq-bridge/import",
            json!({"path": sample_dir.to_string_lossy()}),
        )
        .await?;
    assert_eq!(imported["running"], true);
    assert_eq!(imported["config"]["qq_account"], "100000001");
    assert_eq!(imported["config"]["allowed_users"], json!(["100000002"]));
    assert_eq!(imported["config"]["has_onebot_token"], true);
    assert_eq!(imported["config"]["has_event_secret"], true);
    assert!(
        imported["napcat_webui_url"]
            .as_str()
            .unwrap_or("")
            .contains("http://127.0.0.1:6099/webui/?token=webui-secret-abc")
    );
    // Secrets must NEVER appear in HTTP status JSON or raw SQLite file
    let status_dump = serde_json::to_string(&imported)?;
    assert!(!status_dump.contains(onebot_token));
    assert!(!status_dump.contains(event_secret));
    let db_bytes = std::fs::read(root.join("subwake.sqlite3"))?;
    assert!(!db_bytes.windows(onebot_token.len()).any(|w| w == onebot_token.as_bytes()));
    assert!(!db_bytes.windows(event_secret.len()).any(|w| w == event_secret.as_bytes()));

    // Unrelated JSON and malformed switches must not replace working settings.
    let alternate = sample_dir.join("replacement.json");
    let import_path = json!({"path": alternate.to_string_lossy()});
    for bad in [
        json!({"enabled":false, "theme":"light"}),
        json!({"onebot_url":onebot.url, "enabled":"false"}),
        json!({"onebot_url":onebot.url, "listen_port":65536}),
        json!({"onebot_url":onebot.url, "allowed_users":[false]}),
    ] {
        std::fs::write(&alternate, serde_json::to_vec(&bad)?)?;
        assert!(back.post("/extensions/qq-bridge/import", import_path.clone()).await.is_err());
        let status = back.get("/extensions/qq-bridge/status").await?;
        assert_eq!(status["config"], imported["config"]);
        assert_eq!(status["running"], true);
    }
    for (enabled, auto_start) in [(false, true), (true, false)] {
        std::fs::write(&alternate, serde_json::to_vec(&json!({
            "qq_account":100000001, "allowed_users":[100000002],
            "onebot_url":onebot.url, "onebot_token":onebot_token,
            "event_secret":event_secret, "listen_port":0,
            "enabled":enabled,"auto_start":auto_start,
            "forward_approvals":false,"sync_all_replies":false,"auto_launch_napcat":true
        }))?)?;
        let disabled = back.post("/extensions/qq-bridge/import", import_path.clone()).await?;
        assert_eq!(disabled["running"], false);
        assert!(disabled["bound_port"].is_null());
        assert_eq!(disabled["config"]["enabled"], enabled);
        assert_eq!(disabled["config"]["auto_start"], auto_start);
        for key in ["forward_approvals", "sync_all_replies", "auto_launch_napcat"] {
            assert_eq!(disabled["config"][key], false, "{key}");
        }
    }
    let imported = back
        .post("/extensions/qq-bridge/import", json!({"path":sample_dir}))
        .await?;
    assert_eq!(imported["running"], true);

    // Verify NapCat OneBot11 config generator writes valid JSON
    let generated = back
        .post(
            "/extensions/qq-bridge/control",
            json!({"action": "generate_napcat_config", "overwrite": false}),
        )
        .await?;
    let gen_path = PathBuf::from(generated["generated_config"]["path"].as_str().unwrap());
    assert!(gen_path.is_file());
    let gen_json: Value = serde_json::from_str(&std::fs::read_to_string(&gen_path)?)?;
    assert_eq!(
        gen_json["network"]["httpClients"][0]["url"],
        imported["event_endpoint"]
    );
    assert_eq!(generated["config"]["listen_port"], 0);
    assert_eq!(
        gen_json["network"]["httpServers"][0]["token"],
        onebot_token
    );
    assert_eq!(
        gen_json["network"]["httpClients"][0]["token"],
        event_secret
    );

    // Also verify importing directly from a NapCat runtime directory (containing onebot11_<qq>.json)
    // preserves existing allowed_users while parsing qq_account + tokens cleanly.
    let reimported = back
        .post(
            "/extensions/qq-bridge/import",
            json!({"path": fake_napcat.to_string_lossy()}),
        )
        .await?;
    assert_eq!(reimported["config"]["qq_account"], "100000001");
    assert_eq!(reimported["config"]["allowed_users"], json!(["100000002"]));
    assert_eq!(reimported["config"]["has_onebot_token"], true);
    assert_eq!(reimported["config"]["has_event_secret"], true);
    // Restore ephemeral listen_port + mock onebot_url and start listener for webhook tests
    let imported = back
        .put(
            "/extensions/qq-bridge/config",
            json!({
                "enabled": true,
                "onebot_url": onebot.url,
                "max_attachment_mb": 50,
                "listen_port": 0
            }),
        )
        .await?;
    assert_eq!(imported["running"], true);
    assert_eq!(imported["config"]["max_attachment_mb"], 0);

    let bound_port = imported["bound_port"].as_u64().unwrap();
    let event_url = format!("http://127.0.0.1:{bound_port}/events");
    let http = reqwest::Client::builder().no_proxy().build()?;

    // 2. Reject invalid HMAC signature (403)
    let bad_resp = http
        .post(&event_url)
        .header("X-Signature", "sha1=0000000000000000000000000000000000000000")
        .body(r#"{"post_type":"message"}"#)
        .send()
        .await?;
    assert_eq!(bad_resp.status().as_u16(), 403);

    // 3. Unauthorized QQ user is silently ignored
    let unauth_payload = serde_json::to_vec(&json!({
        "post_type": "message",
        "message_type": "private",
        "self_id": 100000001i64,
        "user_id": 99999999i64,
        "message_id": 1001,
        "time": 1700000001,
        "message": [{"type": "text", "data": {"text": "intruder"}}]
    }))?;
    let unauth_sig = format!("sha1={}", hmac_sha1_hex(event_secret, &unauth_payload));
    let unauth_resp = http
        .post(&event_url)
        .header("X-Signature", unauth_sig)
        .body(unauth_payload)
        .send()
        .await?;
    assert_eq!(unauth_resp.status().as_u16(), 204);

    // 4. A whitelisted inbound image is accepted; model-written attachment references stay text.
    let media_payload = serde_json::to_vec(&json!({
        "post_type": "message",
        "message_type": "private",
        "self_id": 100000001i64,
        "user_id": 100000002i64,
        "message_id": 2001,
        "time": 1700000010,
        "sender": {"nickname": "Boss"},
        "message": [
            {"type": "text", "data": {"text": "MEDIA_FLOW 请看这张截图并返回报告"}},
            {"type": "image", "data": {"file": "shot1.png"}}
        ]
    }))?;
    let media_sig = format!("sha1={}", hmac_sha1_hex(event_secret, &media_payload));
    let r1 = http
        .post(&event_url)
        .header("X-Signature", &media_sig)
        .body(media_payload.clone())
        .send()
        .await?;
    assert_eq!(r1.status().as_u16(), 204);
    // Re-post identical message_id -> deduplicated!
    let r1_dup = http
        .post(&event_url)
        .header("X-Signature", &media_sig)
        .body(media_payload)
        .send()
        .await?;
    assert_eq!(r1_dup.status().as_u16(), 204);

    // By the time text is delivered, the complete mirror draft has been enqueued.
    wait_for("step4 media reply", Duration::from_secs(10), || {
        let calls = recorded_calls.lock().unwrap();
        let has_text = calls.iter().any(|c| {
            c.action == "send_private_msg"
                && c.body["message"][0]["type"] == "text"
                && c.body["message"][0]["data"]["text"]
                    .as_str()
                    .is_some_and(|t| t.contains("已收到你的图片和说明"))
        });
        has_text
    })
    .await?;
    assert_eq!(std::fs::read_dir(root.join("qq-bridge").join("spool"))?.count(), 0);

    // Verify Bearer token was sent to OneBot API and PNG was stored natively in top chat
    {
        let calls = recorded_calls.lock().unwrap();
        assert!(calls.iter().all(|c| {
            c.auth.as_deref() == Some(&format!("Bearer {onebot_token}"))
        }));
    }
    let top_files = back.get("/chats/top/files").await?;
    assert!(
        array(&top_files["files"])
            .iter()
            .any(|f| f["media_type"] == "image/png")
    );
    // Confirm dedup prevented duplicate runs
    let top_runs = back.get("/chats/top/runs").await?;
    assert_eq!(array(&top_runs["runs"]).len(), 1);

    // 5. Slash command /status works without creating a model run
    let status_payload = serde_json::to_vec(&json!({
        "post_type": "message",
        "message_type": "private",
        "self_id": 100000001i64,
        "user_id": 100000002i64,
        "message_id": 2002,
        "time": 1700000015,
        "message": [{"type": "text", "data": {"text": "/status"}}]
    }))?;
    let status_sig = format!("sha1={}", hmac_sha1_hex(event_secret, &status_payload));
    http.post(&event_url)
        .header("X-Signature", status_sig)
        .body(status_payload)
        .send()
        .await?;
    wait_for("step5 /status reply", Duration::from_secs(8), || {
        recorded_calls.lock().unwrap().iter().any(|c| {
            c.action == "send_private_msg"
                && c.body["message"][0]["data"]["text"]
                    .as_str()
                    .is_some_and(|t| t.contains("待处理审批/询问"))
        })
    })
    .await?;
    assert_eq!(array(&back.get("/chats/top/runs").await?["runs"]).len(), 1);

    // 6. Remote ask_user approval forwarding & QQ resolution
    let ask_payload = serde_json::to_vec(&json!({
        "post_type": "message",
        "message_type": "private",
        "self_id": 100000001i64,
        "user_id": 100000002i64,
        "message_id": 2003,
        "time": 1700000020,
        "message": [{"type": "text", "data": {"text": "ASK_FLOW 帮我决定架构"}}]
    }))?;
    let ask_sig = format!("sha1={}", hmac_sha1_hex(event_secret, &ask_payload));
    http.post(&event_url)
        .header("X-Signature", ask_sig)
        .body(ask_payload)
        .send()
        .await?;

    // Wait for 【Subwake 询问】 card on QQ
    wait_for("step6 ask_user card", Duration::from_secs(8), || {
        recorded_calls.lock().unwrap().iter().any(|c| {
            c.action == "send_private_msg"
                && c.body["message"][0]["data"]["text"]
                    .as_str()
                    .is_some_and(|t| t.contains("【Subwake 询问】") && t.contains("方案 A"))
        })
    })
    .await?;

    // Reply naturally from QQ to answer ask_user
    let answer_payload = serde_json::to_vec(&json!({
        "post_type": "message",
        "message_type": "private",
        "self_id": 100000001i64,
        "user_id": 100000002i64,
        "message_id": 2004,
        "time": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs(),
        "message": [{"type": "text", "data": {"text": "选方案 B"}}]
    }))?;
    let answer_sig = format!("sha1={}", hmac_sha1_hex(event_secret, &answer_payload));
    http.post(&event_url)
        .header("X-Signature", answer_sig)
        .body(answer_payload)
        .send()
        .await?;

    // Coordinator resumes and sends confirmation back to QQ
    wait_for("step6 resumed answer reply", Duration::from_secs(8), || {
        recorded_calls.lock().unwrap().iter().any(|c| {
            c.action == "send_private_msg"
                && c.body["message"][0]["data"]["text"]
                    .as_str()
                    .is_some_and(|t| t.contains("收到你的拍板：选方案 B"))
        })
    })
    .await?;

    // 7. Explicitly permitted tool calls can send attachments to the allowed user.
    back.patch("/permissions", json!({"mcp": "allow"})).await?;
    let tool_run = back
        .post(
            "/chats/top/runs",
            json!({
                "request_id": "req-qq-tool-flow",
                "input": {"text": "TOOL_FLOW", "files": []},
                "model_id": model_id
            }),
        )
        .await?;
    back.poll(&format!("/runs/{}", tool_run["id"].as_str().unwrap()), |r| {
        r["state"] == "succeeded"
    })
    .await?;

    wait_for("step7 proactive qq_bridge tool", Duration::from_secs(8), || {
        let calls = recorded_calls.lock().unwrap();
        let has_text = calls.iter().any(|c| {
            c.action == "send_private_msg"
                && c.body["message"][0]["data"]["text"]
                    .as_str()
                    .is_some_and(|t| t.contains("来自 qq_bridge 工具的主动推送"))
        });
        let has_image = calls.iter().any(|c| {
            c.action == "send_private_msg"
                && c.body["message"][0]["type"] == "image"
                && c.body["message"][0]["data"]["file"]
                    .as_str()
                    .is_some_and(|f| f.starts_with("file:///") && f.ends_with("chart.png"))
        });
        let has_file = calls.iter().any(|c| {
            c.action == "upload_private_file" && c.body["name"] == "summary.txt"
        });
        has_text && has_image && has_file
    })
    .await?;

    let tool_outputs = observed_tool_results.lock().unwrap().clone();
    assert_eq!(tool_outputs.len(), 4);
    assert_eq!(tool_outputs[0]["ok"], true);
    assert_eq!(tool_outputs[1]["ok"], true);
    assert_eq!(tool_outputs[2]["ok"], true);
    assert_eq!(tool_outputs[3]["ok"], false);
    assert!(
        tool_outputs[3]["error"]
            .as_str()
            .unwrap_or("")
            .contains("白名单")
    );

    back.stop().await?;
    Ok(())
}

#[cfg(windows)]
#[tokio::test]
async fn qq_bridge_project_manager_binding_routes_and_isolates_guest() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("data");
    let alpha_dir = tmp.path().join("alpha-project");
    std::fs::create_dir_all(&alpha_dir)?;

    let recorded_calls = Arc::new(Mutex::new(Vec::<RecordedOneBotCall>::new()));
    let onebot_calls = recorded_calls.clone();
    let onebot = Server::start(
        Router::new()
            .route(
                "/get_login_info",
                post(|| async {
                    Json(json!({
                        "status": "ok",
                        "retcode": 0,
                        "data": { "user_id": 100000001i64, "nickname": "SubwakeBot" }
                    }))
                }),
            )
            .route(
                "/get_status",
                post(|| async {
                    Json(json!({
                        "status": "ok",
                        "retcode": 0,
                        "data": { "online": true, "good": true }
                    }))
                }),
            )
            .route(
                "/get_friend_msg_history",
                post(|| async {
                    Json(json!({
                        "status": "ok",
                        "retcode": 0,
                        "data": { "messages": [] }
                    }))
                }),
            )
            .route(
                "/send_private_msg",
                post({
                    let calls = onebot_calls.clone();
                    move |headers: HeaderMap, Json(body): Json<Value>| {
                        let calls = calls.clone();
                        async move {
                            let idx = {
                                let mut lock = calls.lock().unwrap();
                                lock.push(RecordedOneBotCall {
                                    action: "send_private_msg".into(),
                                    auth: headers
                                        .get("authorization")
                                        .and_then(|v| v.to_str().ok())
                                        .map(str::to_owned),
                                    body,
                                });
                                lock.len()
                            };
                            Json(json!({
                                "status": "ok",
                                "retcode": 0,
                                "data": { "message_id": 9500 + idx }
                            }))
                        }
                    }
                }),
            ),
    )
    .await?;

    let model_server = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            let messages = body["messages"].as_array().cloned().unwrap_or_default();
            let last_user = messages
                .iter()
                .rev()
                .find(|m| m["role"] == "user")
                .and_then(|m| m["content"].as_str())
                .unwrap_or("");
            let reply = if last_user.contains("Alpha 进度") {
                "Alpha 项目经理收到，当前进度一切正常。"
            } else {
                "总控已收到。"
            };
            Json(json!({
                "choices": [{
                    "message": { "role": "assistant", "content": reply },
                    "finish_reason": "stop"
                }],
                "usage": { "prompt_tokens": 12, "completion_tokens": 8 }
            }))
        }),
    ))
    .await?;

    let back = Backend::start(&root, &alpha_dir).await?;
    let model_id = back
        .add_model(&model_server.url, "mock-pm", "chat_completions")
        .await?;
    back.put("/summary-settings", json!({"automatic": false}))
        .await?;
    back.patch("/chats/top", json!({"settings": {"model_id": model_id}}))
        .await?;

    // Register a project and create its Project Manager chat.
    let project = back
        .post(
            "/projects",
            json!({
                "title": "Alpha",
                "root": alpha_dir.to_string_lossy()
            }),
        )
        .await?;
    let project_id = project["id"].as_str().unwrap().to_owned();
    let pm_chat = back
        .post(
            "/chats",
            json!({
                "title": "Alpha 项目经理",
                "project_id": project_id,
                "mode": "workspace",
                "settings": {"model_id": model_id}
            }),
        )
        .await?;
    let pm_chat_id = pm_chat["id"].as_str().unwrap().to_owned();

    // Configure QQ bridge with owner 100000002 in top whitelist.
    let event_secret = "pm_test_event_secret_123456";
    let status = back
        .put(
            "/extensions/qq-bridge/config",
            json!({
                "enabled": true,
                "qq_account": "100000001",
                "allowed_users": ["100000002"],
                "onebot_url": onebot.url,
                "onebot_token": "tok_pm_test",
                "event_secret": event_secret,
                "listen_port": 0,
                "auto_start": true
            }),
        )
        .await?;
    let event_url = status["event_endpoint"].as_str().unwrap().to_owned();

    // Link guest 200000008 ("小王") to Alpha's Project Manager chat.
    let bound_status = back
        .put(
            "/extensions/qq-bridge/bindings",
            json!({
                "qq_user": "200000008",
                "chat_id": pm_chat_id,
                "label": "小王",
                "forward_approvals": false,
                "sync_all_replies": true
            }),
        )
        .await?;
    assert_eq!(bound_status["binding"]["qq_user"], "200000008");
    assert_eq!(bound_status["binding"]["chat_id"], pm_chat_id);
    assert_eq!(bound_status["binding"]["label"], "小王");
    assert_eq!(bound_status["binding"]["is_manager"], true);
    assert_eq!(bound_status["chat_bindings"].as_array().unwrap().len(), 1);

    // Send a test message specifically to the bound guest.
    let test_res = back
        .post(
            "/extensions/qq-bridge/control",
            json!({ "action": "send_test", "user_id": "200000008" }),
        )
        .await?;
    assert_eq!(test_res["test_result"]["user_id"], "200000008");
    assert!(recorded_calls.lock().unwrap().iter().any(|c| {
        c.action == "send_private_msg"
            && c.body["user_id"] == 200000008i64
            && c.body["message"][0]["data"]["text"]
                .as_str()
                .is_some_and(|t| t.contains("QQ 项目桥接"))
    }));

    // Guest sends a private message to the bot -> must route to Alpha PM chat, NOT top!
    let http = reqwest::Client::new();
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs();
    let guest_payload = serde_json::to_vec(&json!({
        "post_type": "message",
        "message_type": "private",
        "self_id": 100000001i64,
        "user_id": 200000008i64,
        "message_id": 7001,
        "time": now_secs,
        "sender": { "nickname": "Wang" },
        "message": [{"type": "text", "data": {"text": "帮我看下 Alpha 进度"}}]
    }))?;
    let sig = format!("sha1={}", hmac_sha1_hex(event_secret, &guest_payload));
    let resp = http
        .post(&event_url)
        .header("X-Signature", sig)
        .body(guest_payload)
        .send()
        .await?;
    assert_eq!(resp.status(), reqwest::StatusCode::NO_CONTENT);

    // Reply must arrive back to guest 200000008 and NEVER leak to owner 100000002.
    wait_for("guest PM reply delivered", Duration::from_secs(8), || {
        recorded_calls.lock().unwrap().iter().any(|c| {
            c.action == "send_private_msg"
                && c.body["user_id"] == 200000008i64
                && c.body["message"][0]["data"]["text"]
                    .as_str()
                    .is_some_and(|t| t.contains("Alpha 项目经理收到"))
        })
    })
    .await?;

    // Verify owner never received the guest's PM reply.
    assert!(!recorded_calls.lock().unwrap().iter().any(|c| {
        c.action == "send_private_msg"
            && c.body["user_id"] == 100000002i64
            && c.body["message"][0]["data"]["text"]
                .as_str()
                .is_some_and(|t| t.contains("Alpha 项目经理收到"))
    }));

    // Verify top chat never received the guest's message and last_active_user was not hijacked.
    let top_msgs = back.get("/chats/top/messages").await?;
    assert!(
        top_msgs["messages"].as_array().unwrap().is_empty(),
        "top chat must remain untouched by guest messages"
    );
    let pm_msgs = back.get(&format!("/chats/{pm_chat_id}/messages")).await?;
    assert!(pm_msgs["messages"].as_array().unwrap().iter().any(|m| {
        m["item"]["text"]
            .as_str()
            .is_some_and(|t| t.contains("[QQ 联系人 小王(200000008)]"))
    }));
    let live_status = back.get("/extensions/qq-bridge/status").await?;
    assert!(live_status["last_active_user"].is_null());

    // Guest sends `/status` -> must only report Alpha PM status, never global active runs!
    let status_payload = serde_json::to_vec(&json!({
        "post_type": "message",
        "message_type": "private",
        "self_id": 100000001i64,
        "user_id": 200000008i64,
        "message_id": 7002,
        "time": now_secs + 1,
        "message": [{"type": "text", "data": {"text": "/status"}}]
    }))?;
    let status_sig = format!("sha1={}", hmac_sha1_hex(event_secret, &status_payload));
    http.post(&event_url)
        .header("X-Signature", status_sig)
        .body(status_payload)
        .send()
        .await?;

    wait_for("guest /status scoped reply", Duration::from_secs(8), || {
        recorded_calls.lock().unwrap().iter().any(|c| {
            c.action == "send_private_msg"
                && c.body["user_id"] == 200000008i64
                && c.body["message"][0]["data"]["text"]
                    .as_str()
                    .is_some_and(|t| t.contains("Alpha") && !t.contains("全部活跃运行"))
        })
    })
    .await?;

    // Unlink guest and confirm binding is gone.
    let unlinked = back.delete("/extensions/qq-bridge/bindings/200000008").await?;
    assert_eq!(unlinked["removed"], true);
    assert!(unlinked["chat_bindings"].as_array().unwrap().is_empty());

    back.stop().await?;
    Ok(())
}
