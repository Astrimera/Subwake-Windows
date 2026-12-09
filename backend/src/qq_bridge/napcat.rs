use super::config::{QqBridgeConfig, build_napcat_onebot_payload};
use super::crypto::generate_secret;
use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::{digest, now};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

const GITHUB_RELEASE_API: &str =
    "https://api.github.com/repos/XingYunStar/NapCatQQ/releases/latest";
const PINNED_DOWNLOAD_URL: &str = "https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip";
const PINNED_SHA256: &str = "77397ac38d66f46383e48f08f35d5f9d37ec575c22069f62d6c600e73b4521ed";
const MAX_RUNTIME_ZIP_BYTES: u64 = 400 * 1024 * 1024;
const ASSET_NAME: &str = "NapCat.Shell.Windows.Node.zip";

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(crate) struct InstallProgress {
    pub active: bool,
    pub stage: String, // "idle" | "resolving" | "downloading" | "verifying" | "extracting" | "starting" | "done" | "error"
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub message: String,
    pub error: Option<String>,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(crate) struct LoginSessionSnapshot {
    pub active: bool,
    pub phase: String, // "idle" | "installing" | "starting" | "generating_qrcode" | "waiting_qrcode" | "qrcode_scanned" | "initializing" | "logged_in" | "error"
    pub qr_data_url: Option<String>,
    pub qr_updated_at: Option<i64>,
    pub uin: Option<String>,
    pub nickname: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct WebUiConfig {
    pub host: String,
    pub port: u16,
    pub token: String,
}

impl WebUiConfig {
    pub(crate) fn base_url(&self) -> String {
        format!("http://{}:{}", self.host, self.port)
    }
}

pub(crate) fn managed_runtime_dir(store: &Store) -> PathBuf {
    store.root.join("qq-bridge").join("runtime")
}

pub(crate) fn has_valid_runtime(dir: &Path) -> bool {
    let node_exe = dir.join(if cfg!(windows) { "node.exe" } else { "node" });
    node_exe.is_file() && dir.join("index.js").is_file()
}

/// Resolves the active NapCat directory: explicit config path if valid,
/// otherwise Subwake's managed runtime under `<store.root>/qq-bridge/runtime`.
pub(crate) fn effective_napcat_dir(store: &Store, cfg: &QqBridgeConfig) -> Option<PathBuf> {
    let trimmed = cfg.napcat_dir.trim();
    if !trimmed.is_empty() {
        let p = PathBuf::from(trimmed);
        if has_valid_runtime(&p) {
            return Some(p);
        }
    }
    let managed = managed_runtime_dir(store);
    if has_valid_runtime(&managed) {
        return Some(managed);
    }
    None
}

pub(crate) fn read_webui_config(napcat_dir: &Path) -> Option<WebUiConfig> {
    let webui_path = napcat_dir.join("napcat").join("config").join("webui.json");
    let raw = std::fs::read_to_string(&webui_path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let host_raw = parsed
        .get("host")
        .and_then(Value::as_str)
        .unwrap_or("127.0.0.1")
        .trim();
    let host = match host_raw {
        "" | "0.0.0.0" | "127.0.0.1" | "localhost" => "127.0.0.1".to_owned(),
        "::1" | "[::1]" => "[::1]".to_owned(),
        _ => return None,
    };
    let port = parsed
        .get("port")
        .and_then(Value::as_u64)
        .filter(|&p| (1..=65535).contains(&p))
        .unwrap_or(6099) as u16;
    let token = parsed
        .get("token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned();
    Some(WebUiConfig { host, port, token })
}

/// Seeds a loopback-only `webui.json` if none exists yet so NapCat WebUI never listens on 0.0.0.0.
pub(crate) fn ensure_loopback_webui_config(napcat_dir: &Path) -> Result<WebUiConfig> {
    if let Some(existing) = read_webui_config(napcat_dir)
        && !existing.token.is_empty()
    {
        return Ok(existing);
    }
    let cfg_dir = napcat_dir.join("napcat").join("config");
    std::fs::create_dir_all(&cfg_dir).map_err(Fault::internal)?;
    let token = generate_secret()[..24].to_owned();
    let payload = json!({
        "host": "127.0.0.1",
        "port": 6099,
        "token": token,
        "loginRate": 10,
        "autoLoginAccount": ""
    });
    std::fs::write(
        cfg_dir.join("webui.json"),
        serde_json::to_string_pretty(&payload)?,
    )
    .map_err(Fault::internal)?;
    Ok(WebUiConfig {
        host: "127.0.0.1".into(),
        port: 6099,
        token,
    })
}

pub(crate) fn clear_cached_qrcode(napcat_dir: &Path) {
    let qr_path = napcat_dir.join("napcat").join("cache").join("qrcode.png");
    let _ = std::fs::remove_file(qr_path);
}

pub(crate) fn read_qr_data_url(
    napcat_dir: &Path,
    min_modified: Option<SystemTime>,
) -> Option<(String, i64)> {
    let qr_path = napcat_dir.join("napcat").join("cache").join("qrcode.png");
    let meta = std::fs::metadata(&qr_path).ok()?;
    if meta.len() < 64 || meta.len() > 2 * 1024 * 1024 {
        return None;
    }
    let modified = meta.modified().ok();
    if let (Some(min_t), Some(mod_t)) = (min_modified, modified) {
        // Allow 1s filesystem timestamp slack
        if mod_t + Duration::from_secs(1) < min_t {
            return None;
        }
    }
    let bytes = std::fs::read(&qr_path).ok()?;
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return None;
    }
    let mtime_ms = modified
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_else(now);
    let data_url = format!("data:image/png;base64,{}", STANDARD.encode(bytes));
    Some((data_url, mtime_ms))
}

#[derive(Clone)]
pub(crate) struct WebUiClient {
    local: reqwest::Client,
}

#[derive(Clone, Debug)]
pub(crate) struct WebUiLoginStatus {
    pub is_login: bool,
    pub login_phase: String,
    pub qr_login_accepted: bool,
    pub login_error: String,
}

#[derive(Clone, Debug)]
pub(crate) struct WebUiLoginInfo {
    pub uin: String,
    pub nick: String,
}

impl WebUiClient {
    pub(crate) fn new() -> Result<Self> {
        let local = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(8))
            .connect_timeout(Duration::from_secs(2))
            .build()
            .map_err(Fault::internal)?;
        Ok(Self { local })
    }

    pub(crate) async fn authenticate(&self, webui: &WebUiConfig) -> Result<String> {
        if webui.token.trim().is_empty() {
            return Err(Fault::invalid("NapCat WebUI token 未初始化"));
        }
        let hash = digest(format!("{}.napcat", webui.token.trim()).as_bytes());
        let resp = self
            .local
            .post(format!("{}/api/auth/login", webui.base_url()))
            .json(&json!({ "hash": hash }))
            .send()
            .await
            .map_err(|e| Fault::upstream(format!("连接 NapCat WebUI 失败: {e}")))?;
        let parsed: Value = resp
            .json()
            .await
            .map_err(|e| Fault::upstream(format!("解析 NapCat 登录响应失败: {e}")))?;
        let code = parsed.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code != 0 {
            let msg = parsed
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("WebUI auth failed");
            return Err(Fault::upstream(format!("NapCat WebUI 认证失败: {msg}")));
        }
        parsed
            .pointer("/data/Credential")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| Fault::upstream("NapCat WebUI 未返回 Credential"))
    }

    async fn post_authed(
        &self,
        webui: &WebUiConfig,
        cred: &str,
        path: &str,
        body: Value,
    ) -> Result<Value> {
        let resp = self
            .local
            .post(format!("{}{path}", webui.base_url()))
            .header("Authorization", format!("Bearer {cred}"))
            .json(&body)
            .send()
            .await
            .map_err(|e| Fault::upstream(format!("调用 NapCat {path} 失败: {e}")))?;
        let parsed: Value = resp
            .json()
            .await
            .map_err(|e| Fault::upstream(format!("解析 NapCat {path} 响应失败: {e}")))?;
        let code = parsed.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code != 0 {
            let msg = parsed
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("NapCat API error");
            return Err(Fault::upstream(format!("NapCat {path} 返回错误: {msg}")));
        }
        Ok(parsed.get("data").cloned().unwrap_or(Value::Null))
    }

    pub(crate) async fn check_login_status(
        &self,
        webui: &WebUiConfig,
        cred: &str,
    ) -> Result<WebUiLoginStatus> {
        let data = self
            .post_authed(webui, cred, "/api/QQLogin/CheckLoginStatus", json!({}))
            .await?;
        Ok(WebUiLoginStatus {
            is_login: data.get("isLogin").and_then(Value::as_bool).unwrap_or(false),
            login_phase: data
                .get("loginPhase")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            qr_login_accepted: data
                .get("qrLoginAccepted")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            login_error: data
                .get("loginError")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
        })
    }

    pub(crate) async fn refresh_qrcode(&self, webui: &WebUiConfig, cred: &str) -> Result<String> {
        let data = self
            .post_authed(webui, cred, "/api/QQLogin/RefreshQRcode", json!({}))
            .await?;
        Ok(data
            .get("qrcodeurl")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned())
    }

    pub(crate) async fn get_login_info(
        &self,
        webui: &WebUiConfig,
        cred: &str,
    ) -> Result<WebUiLoginInfo> {
        let data = self
            .post_authed(webui, cred, "/api/QQLogin/GetQQLoginInfo", json!({}))
            .await?;
        let uin = data
            .get("uin")
            .and_then(|v| match v {
                Value::String(s) => Some(s.trim().to_owned()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
            .unwrap_or_default();
        let nick = data
            .get("nick")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        Ok(WebUiLoginInfo { uin, nick })
    }

    pub(crate) async fn push_ob11_config(
        &self,
        webui: &WebUiConfig,
        cred: &str,
        cfg: &QqBridgeConfig,
    ) -> Result<()> {
        let payload = build_napcat_onebot_payload(cfg)?;
        let config_str = serde_json::to_string(&payload)?;
        self.post_authed(
            webui,
            cred,
            "/api/OB11Config/SetConfig",
            json!({ "config": config_str }),
        )
        .await?;
        Ok(())
    }
}

/// Automatically downloads, verifies (SHA-256), and extracts the standalone NapCat Windows
/// Node runtime into `<store.root>/qq-bridge/runtime`.
pub(crate) async fn download_and_install_runtime(
    store: &Store,
    progress_slot: Arc<Mutex<InstallProgress>>,
) -> Result<PathBuf> {
    if !cfg!(windows) {
        return Err(Fault::invalid("自动安装独立 QQ 登录组件目前仅支持 Windows"));
    }
    let target_dir = managed_runtime_dir(store);
    if has_valid_runtime(&target_dir) {
        let _ = ensure_loopback_webui_config(&target_dir);
        return Ok(target_dir);
    }

    set_progress(
        &progress_slot,
        true,
        "resolving",
        0,
        0,
        "正在获取 QQ 登录组件下载地址…",
        None,
    )
    .await;

    // External download client deliberately respects system proxy so users behind VPN/proxy succeed.
    let dl_client = reqwest::Client::builder()
        .timeout(Duration::from_secs(600))
        .connect_timeout(Duration::from_secs(15))
        .user_agent(concat!("Subwake/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(Fault::internal)?;

    let (download_url, expected_sha256) = resolve_release_asset(&dl_client).await;

    let base_dir = store.root.join("qq-bridge");
    tokio::fs::create_dir_all(&base_dir)
        .await
        .map_err(Fault::internal)?;
    let zip_part = base_dir.join("napcat-runtime.zip.part");
    let _ = tokio::fs::remove_file(&zip_part).await;

    set_progress(
        &progress_slot,
        true,
        "downloading",
        0,
        0,
        "正在下载 QQ 登录组件（仅首次需要）…",
        None,
    )
    .await;

    let resp = dl_client
        .get(&download_url)
        .send()
        .await
        .map_err(|e| Fault::upstream(format!("下载 QQ 登录组件失败：{e}")))?;
    if !resp.status().is_success() {
        return Err(Fault::upstream(format!(
            "下载 QQ 登录组件失败 (HTTP {})",
            resp.status().as_u16()
        )));
    }
    let total_bytes = resp.content_length().unwrap_or(0);
    if total_bytes > MAX_RUNTIME_ZIP_BYTES {
        return Err(Fault::invalid("下载包体积异常，已中止安装"));
    }

    let mut file = tokio::fs::File::create(&zip_part)
        .await
        .map_err(Fault::internal)?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_report: u64 = 0;
    let mut stream = resp.bytes_stream();

    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| Fault::upstream(format!("下载中断：{e}")))?;
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > MAX_RUNTIME_ZIP_BYTES {
            let _ = tokio::fs::remove_file(&zip_part).await;
            return Err(Fault::invalid("下载包体积超过安全上限"));
        }
        hasher.update(&chunk);
        file.write_all(&chunk).await.map_err(Fault::internal)?;
        if downloaded.saturating_sub(last_report) >= 256 * 1024 || downloaded == total_bytes {
            last_report = downloaded;
            set_progress(
                &progress_slot,
                true,
                "downloading",
                downloaded,
                total_bytes,
                "正在下载 QQ 登录组件（仅首次需要）…",
                None,
            )
            .await;
        }
    }
    file.flush().await.map_err(Fault::internal)?;
    drop(file);

    set_progress(
        &progress_slot,
        true,
        "verifying",
        downloaded,
        total_bytes,
        "正在校验安装包完整性…",
        None,
    )
    .await;

    let actual_sha = format!("{:x}", hasher.finalize());
    if let Some(expected) = expected_sha256
        && !actual_sha.eq_ignore_ascii_case(&expected)
    {
        let _ = tokio::fs::remove_file(&zip_part).await;
        return Err(Fault::invalid(format!(
            "QQ 登录组件校验失败 (SHA-256 不匹配)"
        )));
    }

    set_progress(
        &progress_slot,
        true,
        "extracting",
        downloaded,
        total_bytes,
        "正在解压并初始化登录组件…",
        None,
    )
    .await;

    let staging_dir = base_dir.join(format!("runtime-staging-{}", &crate::types::id()[..8]));
    let zip_clone = zip_part.clone();
    let staging_clone = staging_dir.clone();
    let target_clone = target_dir.clone();

    let extract_res = tokio::task::spawn_blocking(move || -> Result<()> {
        if staging_clone.exists() {
            let _ = std::fs::remove_dir_all(&staging_clone);
        }
        std::fs::create_dir_all(&staging_clone).map_err(Fault::internal)?;
        extract_zip_windows(&zip_clone, &staging_clone)?;

        // Find the root containing index.js & node.exe (either staging root or one nested directory)
        let source_root = if has_valid_runtime(&staging_clone) {
            staging_clone.clone()
        } else {
            let mut found = None;
            if let Ok(entries) = std::fs::read_dir(&staging_clone) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if p.is_dir() && has_valid_runtime(&p) {
                        found = Some(p);
                        break;
                    }
                }
            }
            found.ok_or_else(|| Fault::invalid("解压后的组件缺少必要运行文件 (node.exe / index.js)"))?
        };

        if target_clone.exists() {
            std::fs::remove_dir_all(&target_clone).map_err(Fault::internal)?;
        }
        std::fs::rename(&source_root, &target_clone).map_err(Fault::internal)?;
        let _ = std::fs::remove_dir_all(&staging_clone);
        let _ = std::fs::remove_file(&zip_clone);
        ensure_loopback_webui_config(&target_clone)?;
        Ok(())
    })
    .await
    .map_err(Fault::internal)?;

    if let Err(err) = extract_res {
        let _ = tokio::fs::remove_file(&zip_part).await;
        let _ = tokio::fs::remove_dir_all(&staging_dir).await;
        return Err(err);
    }

    Ok(target_dir)
}

async fn resolve_release_asset(client: &reqwest::Client) -> (String, Option<String>) {
    if let Ok(resp) = tokio::time::timeout(
        Duration::from_secs(10),
        client
            .get(GITHUB_RELEASE_API)
            .header("Accept", "application/vnd.github+json")
            .send(),
    )
    .await
        && let Ok(resp) = resp
        && resp.status().is_success()
        && let Ok(rel) = resp.json::<Value>().await
        && let Some(assets) = rel.get("assets").and_then(Value::as_array)
        && let Some(asset) = assets.iter().find(|a| {
            a.get("name")
                .and_then(Value::as_str)
                .is_some_and(|n| n.eq_ignore_ascii_case(ASSET_NAME))
        })
        && let Some(url) = asset.get("browser_download_url").and_then(Value::as_str)
        && url.starts_with("https://github.com/")
        && let Some(sha) = asset
            .get("digest")
            .and_then(Value::as_str)
            .and_then(|d| d.strip_prefix("sha256:"))
            .filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return (url.to_owned(), Some(sha.to_owned()));
    }
    (PINNED_DOWNLOAD_URL.to_owned(), Some(PINNED_SHA256.to_owned()))
}

fn extract_zip_windows(zip_path: &Path, dest_dir: &Path) -> Result<()> {
    // Windows 10/11 includes native bsdtar (`tar.exe`), which extracts ZIP archives fast and safely.
    let mut tar_cmd = std::process::Command::new("tar.exe");
    tar_cmd
        .arg("-xf")
        .arg(zip_path)
        .arg("-C")
        .arg(dest_dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        tar_cmd.creation_flags(CREATE_NO_WINDOW);
    }
    if let Ok(output) = tar_cmd.output()
        && output.status.success()
    {
        return Ok(());
    }

    // Fallback to PowerShell .NET ZipFile extraction.
    let mut ps_cmd = std::process::Command::new("powershell.exe");
    ps_cmd
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:SUBWAKE_ZIP, $env:SUBWAKE_DEST)",
        ])
        .env("SUBWAKE_ZIP", zip_path)
        .env("SUBWAKE_DEST", dest_dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        ps_cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = ps_cmd
        .output()
        .map_err(|e| Fault::internal(format!("解压 QQ 登录组件失败: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(Fault::internal(format!(
            "解压 QQ 登录组件失败: {}",
            stderr.trim()
        )));
    }
    Ok(())
}

pub(crate) async fn set_progress(
    slot: &Arc<Mutex<InstallProgress>>,
    active: bool,
    stage: &str,
    downloaded: u64,
    total: u64,
    message: &str,
    error: Option<String>,
) {
    let mut p = slot.lock().await;
    p.active = active;
    p.stage = stage.to_owned();
    p.downloaded_bytes = downloaded;
    p.total_bytes = total;
    p.message = message.to_owned();
    p.error = error;
    p.updated_at = now();
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, http::HeaderMap, routing::post};
    use tokio::net::TcpListener;

    #[test]
    fn seeds_loopback_webui_and_reads_png_qr() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = ensure_loopback_webui_config(tmp.path()).unwrap();
        assert_eq!(cfg.host, "127.0.0.1");
        assert_eq!(cfg.port, 6099);
        assert!(!cfg.token.is_empty());

        let cache = tmp.path().join("napcat").join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(cache.join("qrcode.png"), b"not-a-png").unwrap();
        assert!(read_qr_data_url(tmp.path(), None).is_none());

        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.resize(128, 0);
        std::fs::write(cache.join("qrcode.png"), png).unwrap();
        let (url, _) = read_qr_data_url(tmp.path(), None).unwrap();
        assert!(url.starts_with("data:image/png;base64,"));
    }

    #[tokio::test]
    async fn webui_client_auth_status_info_and_ob11_push() {
        let token = "test-webui-token";
        let expected_hash = digest(format!("{token}.napcat").as_bytes());
        let pushed = Arc::new(Mutex::new(None::<String>));
        let pushed_clone = pushed.clone();

        let app = Router::new()
            .route(
                "/api/auth/login",
                post({
                    let expected = expected_hash.clone();
                    move |Json(body): Json<Value>| {
                        let expected = expected.clone();
                        async move {
                            if body["hash"] == expected {
                                Json(json!({"code": 0, "data": {"Credential": "cred-123"}}))
                            } else {
                                Json(json!({"code": -1, "message": "bad token"}))
                            }
                        }
                    }
                }),
            )
            .route(
                "/api/QQLogin/CheckLoginStatus",
                post(|headers: HeaderMap| async move {
                    assert_eq!(
                        headers.get("authorization").and_then(|v| v.to_str().ok()),
                        Some("Bearer cred-123")
                    );
                    Json(json!({
                        "code": 0,
                        "data": {
                            "isLogin": true,
                            "loginPhase": "logged_in",
                            "qrLoginAccepted": false,
                            "loginError": ""
                        }
                    }))
                }),
            )
            .route(
                "/api/QQLogin/GetQQLoginInfo",
                post(|| async {
                    Json(json!({
                        "code": 0,
                        "data": {"uin": "100000001", "nick": "TestBot", "online": true}
                    }))
                }),
            )
            .route(
                "/api/OB11Config/SetConfig",
                post(move |Json(body): Json<Value>| {
                    let pushed = pushed_clone.clone();
                    async move {
                        *pushed.lock().await = body["config"].as_str().map(str::to_owned);
                        Json(json!({"code": 0, "data": null}))
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = WebUiClient::new().unwrap();
        let wcfg = WebUiConfig {
            host: "127.0.0.1".into(),
            port,
            token: token.into(),
        };
        let cred = client.authenticate(&wcfg).await.unwrap();
        assert_eq!(cred, "cred-123");
        let st = client.check_login_status(&wcfg, &cred).await.unwrap();
        assert!(st.is_login);
        let info = client.get_login_info(&wcfg, &cred).await.unwrap();
        assert_eq!(info.uin, "100000001");
        assert_eq!(info.nick, "TestBot");

        let mut bridge_cfg = QqBridgeConfig::default();
        bridge_cfg.onebot_token = "tok-a".into();
        bridge_cfg.event_secret = "sec-b".into();
        client.push_ob11_config(&wcfg, &cred, &bridge_cfg).await.unwrap();
        let pushed_json = pushed.lock().await.clone().unwrap();
        assert!(pushed_json.contains("tok-a"));
        assert!(pushed_json.contains("sec-b"));
    }
}
