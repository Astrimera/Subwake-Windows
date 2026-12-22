use super::config::{
    ChatBinding, ChatBindingUpsert, ImportRequest, OutgoingDraft, QqBridgeConfig,
    QqBridgeConfigPatch, advance_binding_watermark, allowed_send_roots,
    allowed_send_roots_for_chat, apply_patch, claim_next_outgoing, clear_uncertain_outgoing,
    delete_chat_binding, enqueue_outgoing, ensure_top_watermark, find_chat_binding_by_user,
    finish_outgoing_sent, finish_outgoing_uncertain, has_any_chat_bindings, has_any_recipients,
    import_config_from_path, is_bridge_ready, list_bindable_chats, list_bindings_for_chat,
    list_chat_binding_views, list_chat_bindings, load_config, read_napcat_webui_url,
    recent_incoming, recent_outgoing, recover_inflight_outgoing, retry_uncertain_outgoing,
    save_imported_config, set_enabled, state_get, state_set, truncate_chars, uncertain_outgoing,
    upsert_chat_binding, write_napcat_onebot_config,
};
use super::crypto::verify_event_auth;
use super::media::{
    MAX_TEXT_CHUNK_CHARS, chunk_text, detect_image_ext, freeze_outbound_file, mirrored_reply_text,
    parse_incoming_message, safe_filename,
};
use super::napcat::{
    InstallProgress, LoginSessionSnapshot, WebUiClient, clear_cached_qrcode,
    download_and_install_runtime, effective_napcat_dir, ensure_loopback_webui_config,
    managed_runtime_dir, read_qr_data_url, read_webui_config, set_progress,
};
use super::onebot::{OneBotClient, ProbeSnapshot, is_onebot_port_listening};
use crate::engine::Service;
use crate::error::{Fault, Result};
use crate::store::{Store, emit};
use crate::types::{Input, Item, Message, digest, id, now};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::{Mutex, Notify};
use tokio_util::sync::CancellationToken;

#[cfg(test)]
mod native_tests;
mod reconnect;
use reconnect::{NativeLogin, NativeReconnect};

const EVENT_BODY_LIMIT: usize = 1024 * 1024;
const ATTACH_STORE_BUDGET: usize = 15 * 1024 * 1024;
const MAX_ATTACH_FILES_IN_RUN: usize = 12;
const HISTORY_RECONCILE_INTERVAL: Duration = Duration::from_secs(15);
const PROBE_REFRESH_INTERVAL: Duration = Duration::from_secs(8);

#[derive(Clone)]
pub(crate) struct QqBridge {
    inner: Arc<Inner>,
}

struct Inner {
    client: OneBotClient,
    webui: WebUiClient,
    wake: Arc<Notify>,
    drain_lock: Mutex<()>,
    inbox_wake: Notify,
    login_apply_lock: Mutex<()>,
    install_progress: Arc<Mutex<InstallProgress>>,
    login_session: Arc<Mutex<LoginSessionSnapshot>>,
    state: Mutex<RuntimeState>,
}

#[derive(Default)]
struct RuntimeState {
    reconnect: NativeReconnect,
    running: bool,
    bound_port: Option<u16>,
    last_error: Option<String>,
    last_probe: Option<ProbeSnapshot>,
    napcat_pid: Option<u32>,
    server_cancel: Option<CancellationToken>,
    server_task: Option<tokio::task::JoinHandle<()>>,
    login_cancel: Option<CancellationToken>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NapcatTarget {
    qq_account: String,
    napcat_dir: String,
    updated_at: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlRequest {
    pub action: String,
    pub password: Option<String>,
    pub path: Option<String>,
    pub user_id: Option<String>,
    pub chat_id: Option<String>,
    pub text: Option<String>,
    pub outgoing_id: Option<String>,
    #[serde(default)]
    pub overwrite: bool,
    #[serde(default)]
    pub fresh: bool,
    expected_napcat_target: Option<NapcatTarget>,
}

impl ControlRequest {
    fn check_napcat_target(&self, cfg: &QqBridgeConfig) -> Result<()> {
        if self.expected_napcat_target.as_ref().is_some_and(|target| {
            target.qq_account != cfg.qq_account
                || target.napcat_dir != cfg.napcat_dir
                || target.updated_at != cfg.updated_at
        }) {
            return Err(Fault::conflict("NapCat 配置已更改，请刷新并核对目标后重试"));
        }
        Ok(())
    }
}

enum IncomingRoute {
    Top,
    BoundChat(ChatBinding),
}

impl IncomingRoute {
    fn chat_id(&self) -> &str {
        match self {
            Self::Top => "top",
            Self::BoundChat(b) => &b.chat_id,
        }
    }
}

async fn resolve_incoming_route(
    store: &Store,
    cfg: &QqBridgeConfig,
    qq_user: &str,
) -> Result<Option<IncomingRoute>> {
    if cfg.allowed_users.iter().any(|u| u == qq_user) {
        return Ok(Some(IncomingRoute::Top));
    }
    if let Some(binding) = find_chat_binding_by_user(store, qq_user).await? {
        return Ok(Some(IncomingRoute::BoundChat(binding)));
    }
    Ok(None)
}

impl QqBridge {
    pub(crate) fn new() -> Result<Self> {
        Ok(Self {
            inner: Arc::new(Inner {
                client: OneBotClient::new()?,
                webui: WebUiClient::new()?,
                wake: Arc::new(Notify::new()),
                drain_lock: Mutex::new(()),
                inbox_wake: Notify::new(),
                login_apply_lock: Mutex::new(()),
                install_progress: Arc::new(Mutex::new(InstallProgress::default())),
                login_session: Arc::new(Mutex::new(LoginSessionSnapshot::default())),
                state: Mutex::new(RuntimeState::default()),
            }),
        })
    }

    pub(crate) fn outbox_dir(store: &Store) -> PathBuf {
        store.root.join("qq-bridge").join("outbox")
    }

    pub(crate) fn spool_dir(store: &Store) -> PathBuf {
        store.root.join("qq-bridge").join("spool")
    }

    pub(crate) fn inbox_dir(store: &Store, qq_user: &str) -> PathBuf {
        store
            .root
            .join("qq-bridge")
            .join("inbox")
            .join(safe_filename(qq_user, "user"))
    }

    pub(crate) async fn shutdown(&self) {
        self.inner.client.native.stop().await;
        let (cancel, task, login_cancel) = {
            let mut st = self.inner.state.lock().await;
            st.running = false;
            st.bound_port = None;
            (
                st.server_cancel.take(),
                st.server_task.take(),
                st.login_cancel.take(),
            )
        };
        if let Some(lc) = login_cancel {
            lc.cancel();
        }
        if let Some(cancel) = cancel {
            cancel.cancel();
        }
        if let Some(task) = task {
            let _ = tokio::time::timeout(Duration::from_secs(3), task).await;
        }
    }

    pub(crate) async fn status(&self, store: &Store) -> Result<Value> {
        let cfg = load_config(store).await?;
        let chat_bindings = list_chat_binding_views(store, None).await?;
        let bindable_chats = list_bindable_chats(store).await?;
        let ready = (!cfg.allowed_users.is_empty() || chat_bindings.iter().any(|binding| !binding.archived)
            || super::groups::has_active(store, &cfg.qq_account).await?)
            && !cfg.event_secret.is_empty();
        let incoming = recent_incoming(store, 20).await?;
        let outgoing = recent_outgoing(store, 20).await?;
        let uncertain = uncertain_outgoing(store).await?;
        let watermark = state_get(store, "top_watermark_seq").await?;
        let last_active_user = state_get(store, "last_active_qq_user").await?;
        let effective_runtime = effective_napcat_dir(store, &cfg);
        let webui_url = effective_runtime
            .as_deref()
            .and_then(|p| read_napcat_webui_url(&p.to_string_lossy()))
            .or_else(|| read_napcat_webui_url(&cfg.napcat_dir));
        let onebot_port_listening = is_onebot_port_listening(&cfg.onebot_url).await;
        let install_progress = self.inner.install_progress.lock().await.clone();
        let login_session = self.inner.login_session.lock().await.clone();

        let (running, bound_port, last_error, last_probe, napcat_pid) = {
            let st = self.inner.state.lock().await;
            (
                st.running,
                st.bound_port,
                st.last_error.clone(),
                st.last_probe.clone(),
                st.napcat_pid,
            )
        };

        let effective_port = bound_port.unwrap_or(cfg.listen_port);
        Ok(json!({
            "id": super::ID,
            "transport": if self.inner.client.native.selected() { "native_sdk" } else { "onebot_legacy" },
            "checks_napcat_target": true,
            "config": cfg.view(),
            "chat_bindings": chat_bindings,
            "bindable_chats": bindable_chats,
            "ready": ready,
            "running": running,
            "bound_port": bound_port,
            "event_endpoint": format!("http://127.0.0.1:{effective_port}/events"),
            "last_error": last_error,
            "probe": last_probe,
            "onebot_port_listening": onebot_port_listening,
            "napcat_pid": napcat_pid,
            "napcat_webui_url": webui_url,
            "runtime_installed": self.inner.client.native.active().await || effective_runtime.is_some(),
            "managed_runtime_dir": managed_runtime_dir(store).to_string_lossy(),
            "install_progress": install_progress,
            "login_session": login_session,
            "outbox_dir": Self::outbox_dir(store).to_string_lossy(),
            "top_watermark_seq": watermark,
            "last_active_user": last_active_user,
            "counts": {
                "incoming": incoming.len(),
                "outgoing": outgoing.len(),
                "uncertain": uncertain.len(),
                "bindings": chat_bindings.len(),
            },
            "recent_incoming": incoming,
            "recent_outgoing": outgoing,
            "uncertain_outgoing": uncertain,
        }))
    }

    pub(crate) async fn list_bindings(
        &self,
        store: &Store,
        chat_id: Option<&str>,
    ) -> Result<Value> {
        let bindings = list_chat_binding_views(store, chat_id).await?;
        let bindable_chats = list_bindable_chats(store).await?;
        Ok(json!({
            "chat_bindings": bindings,
            "bindable_chats": bindable_chats,
        }))
    }

    pub(crate) async fn upsert_binding(
        &self,
        service: Arc<Service>,
        req: ChatBindingUpsert,
    ) -> Result<Value> {
        let _login_apply = self.inner.login_apply_lock.lock().await;
        let (was_running, already_online) = {
            let st = self.inner.state.lock().await;
            (
                st.running,
                st.last_probe
                    .as_ref()
                    .is_some_and(|p| p.reachable && p.online),
            )
        };
        let binding = upsert_chat_binding(&service.store, req).await?;
        let mut cfg = load_config(&service.store).await?;
        let ready = is_bridge_ready(&service.store, &cfg).await?;
        if !cfg.enabled && already_online && ready {
            cfg = set_enabled(&service.store, true).await?;
        }
        if cfg.enabled && ready && (was_running || cfg.auto_start || already_online) && !was_running {
            if self.wants_native(&service.store).await {
                let _ = self.start_native_login(service.clone(), NativeLogin::Resume).await;
            }
            if let Err(err) = self.start_listener(service.clone()).await {
                self.set_last_error(Some(err.message.clone())).await;
            }
        }
        self.inner.wake.notify_waiters();
        let mut status = self.status(&service.store).await?;
        if let Some(obj) = status.as_object_mut() {
            obj.insert("binding".into(), serde_json::to_value(binding)?);
        }
        Ok(status)
    }

    pub(crate) async fn remove_binding(
        &self,
        service: Arc<Service>,
        qq_user: &str,
        expected_chat_id: Option<&str>,
    ) -> Result<Value> {
        let _login_apply = self.inner.login_apply_lock.lock().await;
        let removed = delete_chat_binding(&service.store, qq_user, expected_chat_id).await?;
        self.inner.wake.notify_waiters();
        let mut status = self.status(&service.store).await?;
        if let Some(obj) = status.as_object_mut() {
            obj.insert("removed".into(), json!(removed));
        }
        Ok(status)
    }

    pub(crate) async fn update_config(
        &self,
        service: Arc<Service>,
        patch: QqBridgeConfigPatch,
    ) -> Result<Value> {
        let explicit_disabled = patch.enabled == Some(false);
        // Stop an in-flight native transfer before waiting for configuration or
        // delivery locks. Repeat under the gate to order against a concurrent start.
        if explicit_disabled && self.inner.client.native.selected() {
            self.cancel_active_login().await;
            self.inner.client.native.stop().await;
        }
        let _login_apply = self.inner.login_apply_lock.lock().await;
        let explicit_legacy = patch.onebot_url.as_deref().is_some_and(|url| {
            !url.trim().is_empty() && url.trim_end_matches('/') != super::config::DEFAULT_ONEBOT_URL
        });
        let (was_running, already_online) = {
            let st = self.inner.state.lock().await;
            (
                st.running,
                st.last_probe
                    .as_ref()
                    .is_some_and(|p| p.reachable && p.online),
            )
        };
        let mut cfg = apply_patch(&service.store, patch).await?;
        if explicit_disabled && self.inner.client.native.selected() {
            self.cancel_active_login().await;
            self.inner.client.native.stop().await;
            self.inner.login_session.lock().await.phase = "idle".into();
            self.inner.state.lock().await.last_probe = None;
        }
        if explicit_legacy {
            state_set(&service.store, "transport", "onebot_legacy").await?;
            if self.inner.client.native.selected() {
                self.cancel_active_login().await;
                self.inner.client.native.use_legacy().await;
            }
        }
        // If bot QQ is already logged in and user just saved a valid recipient, auto-enable seamlessly!
        let ready = is_bridge_ready(&service.store, &cfg).await?;
        if !explicit_disabled && !cfg.enabled && already_online && ready {
            cfg = set_enabled(&service.store, true).await?;
        }
        if cfg.enabled && ready {
            if was_running || cfg.auto_start || already_online {
                if self.wants_native(&service.store).await {
                    self.start_native_login(service.clone(), NativeLogin::Resume).await?;
                }
                if let Err(err) = self.start_listener(service.clone()).await {
                    self.set_last_error(Some(err.message.clone())).await;
                }
            }
        } else if !cfg.enabled && was_running {
            self.stop_listener(&service.store).await?;
        }
        self.inner.wake.notify_waiters();
        self.status(&service.store).await
    }

    pub(crate) async fn import_config(
        &self,
        service: Arc<Service>,
        req: ImportRequest,
    ) -> Result<Value> {
        let _login_apply = self.inner.login_apply_lock.lock().await;
        let chosen = req
            .path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| Fault::invalid("请选择要导入的配置目录或 JSON 文件"))?;
        let mut imported = tokio::task::spawn_blocking(move || import_config_from_path(&chosen))
            .await
            .map_err(Fault::internal)??;
        let saved = save_imported_config(&service.store, &mut imported).await?;
        state_set(&service.store, "transport", "onebot_legacy").await?;
        self.cancel_active_login().await;
        self.inner.client.native.use_legacy().await;
        if saved.enabled && is_bridge_ready(&service.store, &saved).await? {
            if let Err(err) = self.start_listener(service.clone()).await {
                self.set_last_error(Some(err.message.clone())).await;
            }
        }
        let probe = self
            .inner
            .client
            .probe(&saved.onebot_url, &saved.onebot_token)
            .await;
        self.inner.state.lock().await.last_probe = Some(probe);
        self.inner.wake.notify_waiters();
        let mut status = self.status(&service.store).await?;
        if let Some(obj) = status.as_object_mut() {
            obj.insert(
                "imported_from".into(),
                json!(imported.source.to_string_lossy()),
            );
        }
        Ok(status)
    }

    pub(crate) async fn control(
        &self,
        service: Arc<Service>,
        req: ControlRequest,
    ) -> Result<Value> {
        match req.action.as_str() {
            "send_file" | "send_image" => {
                let path = req
                    .path
                    .as_deref()
                    .ok_or_else(|| Fault::invalid("缺少附件路径"))?;
                self.proactive_send_media_for_chat(
                    &service.store,
                    req.chat_id.as_deref().unwrap_or("top"),
                    None,
                    if req.action == "send_image" {
                        "image"
                    } else {
                        "file"
                    },
                    req.user_id.as_deref(),
                    path,
                    req.text.as_deref(),
                )
                .await
            }
            "login_password" => {
                if !cfg!(windows) {
                    return Err(Fault::invalid("原生 QQ 登录目前支持 Windows"));
                }
                let uin = req
                    .user_id
                    .ok_or_else(|| Fault::invalid("缺少登录 QQ 号"))?;
                let password = req.password.ok_or_else(|| Fault::invalid("缺少登录密码"))?;
                let login_cancel = CancellationToken::new();
                {
                    let _login_apply = self.inner.login_apply_lock.lock().await;
                    let snapshot = self.inner.client.native.snapshot().await;
                    if !req.fresh && snapshot["phase"] == "logged_in" {
                        if snapshot["uin"].as_str() == Some(uin.as_str()) {
                            return Ok(
                                json!({"ok":true,"login_result":{"accepted":true,"code":"0"}}),
                            );
                        }
                        return Err(Fault::conflict("切换 QQ 账号需要重新登录（fresh=true）"));
                    }
                    state_set(&service.store, "transport", "native_sdk").await?;
                    self.cancel_active_login().await;
                    self.inner.state.lock().await.login_cancel = Some(login_cancel.clone());
                    self.inner.login_session.lock().await.active = true;
                    if req.fresh || matches!(snapshot["phase"].as_str(), Some("offline" | "error"))
                    {
                        self.inner.client.native.stop().await;
                    }
                }
                let operation = async {
                    self.inner.client.native.start(service.clone()).await?;
                    self.inner
                        .client
                        .native
                        .call("login_password", json!({"uin":uin,"password":password}))
                        .await
                };
                match operation.await {
                    Ok(result) => Ok(json!({"ok":result["accepted"],"login_result":result})),
                    Err(error) => {
                        if !login_cancel.is_cancelled() {
                            self.fail_login_session(&error.message).await;
                        }
                        Err(error)
                    }
                }
            }
            "start" => {
                let _login_apply = self.inner.login_apply_lock.lock().await;
                let mut cfg = load_config(&service.store).await?;
                if !has_any_recipients(&service.store, &cfg).await? {
                    return Err(Fault::invalid(
                        "启动前请先配置至少一个 QQ 接收对象",
                    ));
                }
                if !cfg.enabled {
                    cfg = set_enabled(&service.store, true).await?;
                }
                if self.wants_native(&service.store).await {
                    self.start_native_login(service.clone(), NativeLogin::Resume).await?;
                    self.start_listener(service.clone()).await?;
                    return self.status(&service.store).await;
                }
                if cfg.auto_launch_napcat {
                    let _ = self.launch_napcat_if_needed(&service.store, &cfg).await;
                }
                self.start_listener(service.clone()).await?;
                let probe = self
                    .inner
                    .client
                    .probe(&cfg.onebot_url, &cfg.onebot_token)
                    .await;
                self.inner.state.lock().await.last_probe = Some(probe);
                self.inner.wake.notify_waiters();
                self.status(&service.store).await
            }
            "stop" => {
                self.cancel_active_login().await;
                self.inner.client.native.stop().await;
                let _login_apply = self.inner.login_apply_lock.lock().await;
                self.inner.client.native.stop().await;
                self.cancel_active_login().await;
                self.inner.login_session.lock().await.phase = "idle".into();
                self.inner.state.lock().await.last_probe = None;
                if load_config(&service.store).await?.enabled {
                    set_enabled(&service.store, false).await?;
                }
                self.stop_listener(&service.store).await?;
                self.status(&service.store).await
            }
            "check" => {
                let cfg = load_config(&service.store).await?;
                let probe = self
                    .inner
                    .client
                    .probe(&cfg.onebot_url, &cfg.onebot_token)
                    .await;
                self.inner.state.lock().await.last_probe = Some(probe.clone());
                let mut status = self.status(&service.store).await?;
                if let Some(obj) = status.as_object_mut() {
                    obj.insert("check_result".into(), serde_json::to_value(probe)?);
                }
                Ok(status)
            }
            "start_napcat" => {
                let _login_apply = self.inner.login_apply_lock.lock().await;
                let cfg = load_config(&service.store).await?;
                req.check_napcat_target(&cfg)?;
                if self.wants_native(&service.store).await {
                    self.start_native_login(service.clone(), NativeLogin::Resume).await?;
                    return self.status(&service.store).await;
                }
                let launch = self.launch_napcat_if_needed(&service.store, &cfg).await?;
                let mut status = self.status(&service.store).await?;
                if let Some(obj) = status.as_object_mut() {
                    obj.insert("napcat_launch".into(), launch);
                }
                Ok(status)
            }
            "prepare_login" => {
                let _login_apply = self.inner.login_apply_lock.lock().await;
                self.start_zero_config_login(service.clone(), req.fresh)
                    .await?;
                self.status(&service.store).await
            }
            "refresh_qr" => {
                self.refresh_active_qr(&service.store).await?;
                self.status(&service.store).await
            }
            "cancel_login" => {
                let _login_apply = self.inner.login_apply_lock.lock().await;
                self.cancel_active_login().await;
                if self.inner.client.native.selected()
                    && self.inner.client.native.snapshot().await["phase"] != "logged_in"
                {
                    self.inner.client.native.stop().await;
                }
                self.status(&service.store).await
            }
            "send_test" => {
                let delivery = service.store.qq_delivery_lock.lock().await;
                let cfg = load_config(&service.store).await?;
                let (target, default_text) = self
                    .resolve_test_target(
                        &service.store,
                        &cfg,
                        req.user_id.as_deref(),
                        req.chat_id.as_deref(),
                    )
                    .await?;
                let text = req
                    .text
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&default_text);
                let msg_id = self
                    .inner
                    .client
                    .send_private_text(&cfg.onebot_url, &cfg.onebot_token, &target, text)
                    .await?;
                drop(delivery);
                let probe = self
                    .inner
                    .client
                    .probe(&cfg.onebot_url, &cfg.onebot_token)
                    .await;
                self.inner.state.lock().await.last_probe = Some(probe);
                let mut status = self.status(&service.store).await?;
                if let Some(obj) = status.as_object_mut() {
                    obj.insert(
                        "test_result".into(),
                        json!({"ok": true, "user_id": target, "message_id": msg_id}),
                    );
                }
                Ok(status)
            }
            "retry_uncertain" => {
                let count =
                    retry_uncertain_outgoing(&service.store, req.outgoing_id.as_deref()).await?;
                let cfg = load_config(&service.store).await?;
                if cfg.enabled {
                    let _ = self.drain_outgoing_queue(&service.store).await;
                }
                self.inner.wake.notify_waiters();
                let mut status = self.status(&service.store).await?;
                if let Some(obj) = status.as_object_mut() {
                    obj.insert("retried".into(), json!(count));
                }
                Ok(status)
            }
            "clear_uncertain" => {
                let count =
                    clear_uncertain_outgoing(&service.store, req.outgoing_id.as_deref()).await?;
                let mut status = self.status(&service.store).await?;
                if let Some(obj) = status.as_object_mut() {
                    obj.insert("cleared".into(), json!(count));
                }
                Ok(status)
            }
            "generate_napcat_config" => {
                let _login_apply = self.inner.login_apply_lock.lock().await;
                let mut cfg = load_config(&service.store).await?;
                req.check_napcat_target(&cfg)?;
                self.resolve_event_port(&mut cfg).await;
                let overwrite = req.overwrite;
                let written = tokio::task::spawn_blocking(move || {
                    write_napcat_onebot_config(&cfg, overwrite)
                })
                .await
                .map_err(Fault::internal)??;
                let mut status = self.status(&service.store).await?;
                if let Some(obj) = status.as_object_mut() {
                    obj.insert(
                        "generated_config".into(),
                        json!({"path": written.to_string_lossy()}),
                    );
                }
                Ok(status)
            }
            _ => Err(Fault::invalid(
                "action 仅支持 start, stop, check, start_napcat, prepare_login, login_password, refresh_qr, cancel_login, send_test, send_file, send_image, retry_uncertain, clear_uncertain, generate_napcat_config",
            )),
        }
    }

    pub(crate) async fn run_loop(self, service: Arc<Service>) {
        tokio::join!(
            self.clone().run_bridge_loop(service.clone()),
            super::groups::run(service.clone(), self.inner.client.clone()),
            run_inbox(service)
        );
    }

    async fn run_bridge_loop(self, service: Arc<Service>) {
        let _ = std::fs::create_dir_all(Self::outbox_dir(&service.store));
        let _ = std::fs::create_dir_all(Self::spool_dir(&service.store));
        if let Err(err) = recover_inflight_outgoing(&service.store).await {
            tracing::warn!(%err, "qq-bridge could not recover inflight outgoing rows");
        }

        {
            let _login_apply = self.inner.login_apply_lock.lock().await;
            if self.wants_native(&service.store).await {
                self.inner.client.native.select();
            }
            if let Ok(cfg) = load_config(&service.store).await
                && cfg.enabled
                && cfg.auto_start
                && is_bridge_ready(&service.store, &cfg).await.unwrap_or(false)
            {
                if self.wants_native(&service.store).await {
                    if let Err(err) = self.start_native_login(service.clone(), NativeLogin::Resume).await {
                        self.set_last_error(Some(err.message)).await;
                    }
                } else if cfg.auto_launch_napcat {
                    if let Err(err) = self.launch_napcat_if_needed(&service.store, &cfg).await {
                        tracing::warn!(%err, "qq-bridge auto-launch NapCat failed");
                    }
                }
                if let Err(err) = self.start_listener(service.clone()).await {
                    tracing::warn!(%err, "qq-bridge auto-start listener failed");
                    self.set_last_error(Some(err.message)).await;
                }
            }
        }

        let mut last_reconcile = Instant::now() - HISTORY_RECONCILE_INTERVAL;
        let mut last_probe_tick = Instant::now() - PROBE_REFRESH_INTERVAL;

        while !service.shutdown.is_cancelled() {
            if let Ok(cfg) = load_config(&service.store).await {
                if (!cfg.qq_account.is_empty() || cfg.enabled)
                    && last_probe_tick.elapsed() >= PROBE_REFRESH_INTERVAL
                {
                    last_probe_tick = Instant::now();
                    if self.inner.client.native.selected()
                        || is_onebot_port_listening(&cfg.onebot_url).await
                    {
                        let snap = self
                            .inner
                            .client
                            .probe(&cfg.onebot_url, &cfg.onebot_token)
                            .await;
                        self.inner.state.lock().await.last_probe = Some(snap);
                    } else {
                        let mut st = self.inner.state.lock().await;
                        if st
                            .last_probe
                            .as_ref()
                            .is_some_and(|p| p.reachable || p.online)
                        {
                            st.last_probe = None;
                        }
                    }
                }
                if cfg.enabled {
                    if let Err(err) = self.reconnect_if_due(service.clone()).await {
                        tracing::warn!(%err, "native QQ reconnect failed");
                    }
                    if let Err(err) = self.collect_top_replies(&service.store, &cfg).await {
                        tracing::warn!(%err, "qq-bridge collect_top_replies failed");
                    }
                    if let Err(err) = self.collect_bound_chat_replies(&service.store, &cfg).await {
                        tracing::warn!(%err, "qq-bridge collect_bound_chat_replies failed");
                    }
                    let has_bindings = has_any_chat_bindings(&service.store).await.unwrap_or(false);
                    if (cfg.forward_approvals || has_bindings)
                        && let Err(err) = self.collect_pending_approvals(&service.store, &cfg).await
                    {
                        tracing::warn!(%err, "qq-bridge collect_pending_approvals failed");
                    }
                    if let Err(err) = self.collect_agent_notices(&service.store, &cfg).await {
                        tracing::warn!(%err, "qq-bridge collect_agent_notices failed");
                    }
                    if let Err(err) = self.drain_outgoing_queue(&service.store).await {
                        tracing::warn!(%err, "qq-bridge drain_outgoing_queue failed");
                    }
                    let is_running = self.inner.state.lock().await.running;
                    if is_running
                        && (!cfg.allowed_users.is_empty() || has_bindings)
                        && last_reconcile.elapsed() >= HISTORY_RECONCILE_INTERVAL
                    {
                        last_reconcile = Instant::now();
                        if let Err(err) = self.reconcile_history(service.clone(), &cfg).await {
                            tracing::debug!(%err, "qq-bridge history reconciliation skipped");
                        }
                    }
                }
            }

            tokio::select! {
                _ = service.shutdown.cancelled() => break,
                _ = service.store.changed.notified() => {},
                _ = self.inner.wake.notified() => {},
                _ = tokio::time::sleep(Duration::from_millis(500)) => {},
            }
        }

        self.shutdown().await;
    }

    // Resolve only in a local copy. The user's stored preference stays automatic.
    async fn resolve_event_port(&self, cfg: &mut QqBridgeConfig) {
        if cfg.listen_port == 0 {
            let state = self.inner.state.lock().await;
            if state.running && state.server_task.as_ref().is_some_and(|task| !task.is_finished()) {
                cfg.listen_port = state.bound_port.unwrap_or_default();
            }
        }
    }

    pub(super) async fn listening(&self) -> bool {
        self.inner.state.lock().await.running
    }

    pub(crate) async fn start_listener(&self, service: Arc<Service>) -> Result<()> {
        let cfg = load_config(&service.store).await?;
        if !has_any_recipients(&service.store, &cfg).await? {
            return Err(Fault::invalid(
                "启动前请先配置至少一个 QQ 接收对象",
            ));
        }
        if !self.inner.client.native.selected() && cfg.event_secret.trim().is_empty() {
            return Err(Fault::invalid(
                "启动前请先配置或生成事件签名密钥 (event_secret)",
            ));
        }

        ensure_top_watermark(&service.store).await?;
        if !self.inner.client.native.selected() {
            // The webhook reads current settings for every event. Editing a
            // whitelist or binding should not break the existing callback URL.
            let state = self.inner.state.lock().await;
            if state.running
                && state.bound_port.is_some_and(|port| cfg.listen_port == 0 || port == cfg.listen_port)
                && state.server_task.as_ref().is_some_and(|task| !task.is_finished())
            {
                return Ok(());
            }
        }
        self.stop_listener(&service.store).await?;

        if self.inner.client.native.selected() {
            let mut state = self.inner.state.lock().await;
            state.running = true;
            state.bound_port = None;
            state.last_error = None;
            return Ok(());
        }

        // Prefer the previously assigned local port on restart so a generated
        // OneBot callback keeps working. An occupied port still falls back to 0.
        let preferred = if cfg.listen_port == 0 {
            state_get(&service.store, "auto_event_port")
                .await?
                .and_then(|value| value.parse::<u16>().ok())
                .filter(|port| *port >= 1024)
        } else {
            None
        };
        let bind = match preferred {
            Some(port) => match TcpListener::bind(("127.0.0.1", port)).await {
                Ok(listener) => Ok(listener),
                Err(_) => TcpListener::bind(("127.0.0.1", 0)).await,
            },
            None => TcpListener::bind(("127.0.0.1", cfg.listen_port)).await,
        };
        let listener = bind.map_err(|e| {
            Fault::conflict(format!(
                "无法监听本地事件端口 127.0.0.1:{} ({e})，请检查是否已有其他桥接进程占用该端口",
                cfg.listen_port
            ))
        })?;
        let bound_port = listener.local_addr().map_err(Fault::internal)?.port();
        if cfg.listen_port == 0 && preferred != Some(bound_port) {
            state_set(&service.store, "auto_event_port", &bound_port.to_string()).await?;
        }
        let cancel = CancellationToken::new();
        let server_cancel = cancel.clone();

        let app = Router::new()
            .route(
                "/events",
                post(handle_event_http).layer(DefaultBodyLimit::max(EVENT_BODY_LIMIT)),
            )
            .route("/health", get(handle_event_health))
            .with_state(service.clone());

        let task = tokio::spawn(async move {
            let serve_result = axum::serve(listener, app)
                .with_graceful_shutdown(server_cancel.cancelled_owned())
                .await;
            if let Err(err) = serve_result {
                tracing::error!(%err, "qq-bridge event listener stopped with error");
            }
        });

        {
            let mut st = self.inner.state.lock().await;
            st.running = true;
            st.bound_port = Some(bound_port);
            st.last_error = None;
            st.server_cancel = Some(cancel);
            st.server_task = Some(task);
        }

        let mut tx = service.store.write().await?;
        emit(
            &mut tx,
            "qq_bridge.changed",
            json!({"reason":"started","port":bound_port}),
        )
        .await?;
        service.store.commit(tx).await?;
        Ok(())
    }

    pub(crate) async fn stop_listener(&self, store: &Store) -> Result<()> {
        let (was_running, cancel, task) = {
            let mut st = self.inner.state.lock().await;
            let was = st.running;
            st.running = false;
            st.bound_port = None;
            (was, st.server_cancel.take(), st.server_task.take())
        };
        if let Some(cancel) = cancel {
            cancel.cancel();
        }
        if let Some(task) = task {
            let _ = tokio::time::timeout(Duration::from_secs(3), task).await;
        }
        if was_running {
            let mut tx = store.write().await?;
            emit(&mut tx, "qq_bridge.changed", json!({"reason":"stopped"})).await?;
            store.commit(tx).await?;
        }
        Ok(())
    }

    async fn set_last_error(&self, err: Option<String>) {
        self.inner.state.lock().await.last_error = err;
    }

    async fn cancel_active_login(&self) {
        {
            let mut state = self.inner.state.lock().await;
            state.reconnect = NativeReconnect::default();
            if let Some(cancel) = state.login_cancel.take() {
                cancel.cancel();
            }
        }
        let mut sess = self.inner.login_session.lock().await;
        sess.active = false;
        sess.phase = "idle".into();
        sess.qr_data_url = None;
        sess.error = None;
    }

    async fn wants_native(&self, store: &Store) -> bool {
        cfg!(windows)
            && state_get(store, "transport")
                .await
                .ok()
                .flatten()
                .as_deref()
                != Some("onebot_legacy")
    }

    async fn start_native_login(&self, service: Arc<Service>, mode: NativeLogin) -> Result<()> {
        state_set(&service.store, "transport", "native_sdk").await?;
        self.inner.client.native.select();
        if mode != NativeLogin::Scan && self.inner.client.native.snapshot().await["phase"] == "logged_in" {
            return Ok(());
        }
        let cancel = CancellationToken::new();
        {
            let mut state = self.inner.state.lock().await;
            if let Some(previous) = state.login_cancel.replace(cancel.clone()) {
                previous.cancel();
            }
            match mode {
                NativeLogin::Resume => state.reconnect.arm(),
                NativeLogin::Scan => state.reconnect = NativeReconnect::default(),
                NativeLogin::Reconnect => {}
            }
        }
        {
            let mut session = self.inner.login_session.lock().await;
            session.active = true;
            session.phase = "starting".into();
            session.error = None;
            session.qr_data_url = None;
        }
        let bridge = self.clone();
        tokio::spawn(async move {
            let operation = async {
                let phase = bridge.inner.client.native.snapshot().await["phase"]
                    .as_str()
                    .unwrap_or("idle")
                    .to_owned();
                if mode == NativeLogin::Reconnect && phase == "logged_in" {
                    return Ok(());
                }
                if mode != NativeLogin::Resume || matches!(phase.as_str(), "offline" | "error") {
                    bridge.inner.client.native.stop().await;
                }
                bridge.inner.client.native.start(service.clone()).await?;
                if bridge.inner.client.native.snapshot().await["phase"] == "logged_in" {
                    return Ok::<_, Fault>(());
                }
                let cfg = load_config(&service.store).await?;
                if mode != NativeLogin::Scan && !cfg.qq_account.is_empty() {
                    let result = bridge
                        .inner
                        .client
                        .native
                        .call("login_quick", json!({"uin":cfg.qq_account}))
                        .await;
                    // The SDK may deliver the authenticated identity before the request returns.
                    let snapshot = bridge.inner.client.native.snapshot().await;
                    if snapshot["uin"].as_str() == Some(cfg.qq_account.as_str())
                        && matches!(snapshot["phase"].as_str(), Some("initializing" | "logged_in"))
                    {
                        return Ok(());
                    }
                    let quick = result?;
                    if quick["available"] == true && quick["accepted"] == true {
                        // Some SDK logins acknowledge the request but never deliver an identity.
                        // The session has its own readiness timeout once initialization starts.
                        tokio::time::sleep(Duration::from_secs(90)).await;
                        if bridge.inner.client.native.snapshot().await["phase"] == "connecting" {
                            return Err(Fault::upstream("QQ 快速登录确认超时"));
                        }
                        return Ok(());
                    }
                }
                {
                    let mut state = bridge.inner.state.lock().await;
                    if cancel.is_cancelled() {
                        return Ok(());
                    }
                    state.reconnect = NativeReconnect::default();
                }
                if mode == NativeLogin::Reconnect {
                    return Err(Fault::conflict("QQ 已保存的登录状态不可用，请在 QQ 桥接面板重新登录"));
                }
                bridge
                    .inner
                    .client
                    .native
                    .call("login_qr", json!({}))
                    .await?;
                Ok(())
            };
            tokio::select! {
                biased;
                _ = cancel.cancelled() => {},
                _ = service.shutdown.cancelled() => {},
                result = operation => if let Err(error) = result {
                    let _apply = bridge.inner.login_apply_lock.lock().await;
                    if !cancel.is_cancelled() && !service.shutdown.is_cancelled() {
                        bridge.fail_login_session(&error.message).await;
                        let mut state = bridge.inner.state.lock().await;
                        state.last_error = Some(error.message);
                        state.reconnect.schedule(Instant::now());
                    }
                },
            }
        });
        Ok(())
    }

    async fn start_zero_config_login(&self, service: Arc<Service>, fresh: bool) -> Result<()> {
        if cfg!(windows) {
            let mode = if fresh { NativeLogin::Scan } else { NativeLogin::Resume };
            return self.start_native_login(service, mode).await;
        }
        // Cancel any previous login watcher before starting a fresh one.
        if let Some(prev) = self.inner.state.lock().await.login_cancel.take() {
            prev.cancel();
        }
        let cancel = CancellationToken::new();
        self.inner.state.lock().await.login_cancel = Some(cancel.clone());

        let has_runtime = {
            let cfg = load_config(&service.store).await?;
            effective_napcat_dir(&service.store, &cfg).is_some()
        };

        {
            let mut sess = self.inner.login_session.lock().await;
            sess.active = true;
            sess.phase = if has_runtime {
                "starting".into()
            } else {
                "installing".into()
            };
            sess.qr_data_url = None;
            sess.qr_updated_at = None;
            sess.error = None;
        }
        if !has_runtime {
            set_progress(
                &self.inner.install_progress,
                true,
                "resolving",
                0,
                0,
                "正在准备首次下载 QQ 登录组件…",
                None,
            )
            .await;
        }

        let bridge = self.clone();
        tokio::spawn(async move {
            bridge.run_login_orchestration(service, fresh, cancel).await;
        });
        Ok(())
    }

    async fn run_login_orchestration(
        self,
        service: Arc<Service>,
        fresh: bool,
        cancel: CancellationToken,
    ) {
        let store = &service.store;
        let Ok(mut cfg) = load_config(store).await else {
            self.fail_login_session("读取配置失败").await;
            return;
        };

        // Ensure encrypted secrets exist upfront so OneBot config can be synced seamlessly.
        if cfg.onebot_token.trim().is_empty() || cfg.event_secret.trim().is_empty() {
            if let Ok(updated) = apply_patch(
                store,
                QqBridgeConfigPatch {
                    auto_start: Some(cfg.auto_start),
                    regenerate_secrets: true,
                    ..Default::default()
                },
            )
            .await
            {
                cfg = updated;
            }
        }

        // Step 1: Ensure standalone NapCat runtime exists (auto-download if missing).
        let runtime_dir = match effective_napcat_dir(store, &cfg) {
            Some(dir) => dir,
            None => {
                match download_and_install_runtime(store, self.inner.install_progress.clone()).await
                {
                    Ok(dir) => {
                        set_progress(
                            &self.inner.install_progress,
                            false,
                            "done",
                            0,
                            0,
                            "QQ 登录组件已就绪",
                            None,
                        )
                        .await;
                        dir
                    }
                    Err(err) => {
                        set_progress(
                            &self.inner.install_progress,
                            false,
                            "error",
                            0,
                            0,
                            "下载 QQ 登录组件失败",
                            Some(err.message.clone()),
                        )
                        .await;
                        self.fail_login_session(&err.message).await;
                        return;
                    }
                }
            }
        };

        if cancel.is_cancelled() || service.shutdown.is_cancelled() {
            return;
        }

        // Persist detected/installed runtime dir & auto_launch_napcat if not yet set.
        if cfg.napcat_dir.trim().is_empty() {
            if let Ok(updated) = apply_patch(
                store,
                QqBridgeConfigPatch {
                    napcat_dir: Some(runtime_dir.to_string_lossy().into_owned()),
                    auto_launch_napcat: Some(true),
                    ..Default::default()
                },
            )
            .await
            {
                cfg = updated;
            }
        }

        // Ensure loopback-only webui.json exists before launch.
        let webui = match ensure_loopback_webui_config(&runtime_dir) {
            Ok(w) => w,
            Err(err) => {
                self.fail_login_session(&format!("初始化本地登录配置失败：{}", err.message))
                    .await;
                return;
            }
        };

        // Pre-write onebot11_<qq>.json non-destructively if bot QQ is already known.
        if !cfg.qq_account.trim().is_empty() {
            let mut cfg_clone = cfg.clone();
            self.resolve_event_port(&mut cfg_clone).await;
            let _ =
                tokio::task::spawn_blocking(move || write_napcat_onebot_config(&cfg_clone, false))
                    .await;
        }

        {
            let mut sess = self.inner.login_session.lock().await;
            sess.phase = "starting".into();
            sess.error = None;
        }

        // If user asked for a fresh switch/re-login, stop our managed NapCat instance first.
        if fresh {
            let old_pid = self.inner.state.lock().await.napcat_pid.take();
            if let Some(pid) = old_pid {
                terminate_pid(pid);
                tokio::time::sleep(Duration::from_millis(600)).await;
            }
        }

        // Check if NapCat WebUI is already alive.
        let webui_alive = is_onebot_port_listening(&webui.base_url()).await;
        let launch_time = std::time::SystemTime::now();
        if !webui_alive {
            clear_cached_qrcode(&runtime_dir);
            // Only pass quick-login qq_account when NOT requesting a fresh QR scan and qq_account is non-empty.
            let quick_uin =
                (!fresh && !cfg.qq_account.trim().is_empty()).then_some(cfg.qq_account.trim());
            if let Err(err) = self.spawn_napcat_dir(&runtime_dir, quick_uin).await {
                self.fail_login_session(&err.message).await;
                return;
            }
        }

        // Step 2: Poll NapCat WebUI + cache/qrcode.png for up to 3 minutes.
        let deadline = Instant::now() + Duration::from_secs(180);
        let mut cached_cred: Option<String> = None;

        while Instant::now() < deadline {
            if cancel.is_cancelled() || service.shutdown.is_cancelled() {
                return;
            }

            let active_webui = read_webui_config(&runtime_dir).unwrap_or_else(|| webui.clone());
            if cached_cred.is_none()
                && let Ok(cred) = self.inner.webui.authenticate(&active_webui).await
            {
                cached_cred = Some(cred);
            }

            if let Some(cred) = cached_cred.as_deref() {
                match self
                    .inner
                    .webui
                    .check_login_status(&active_webui, cred)
                    .await
                {
                    Ok(st) => {
                        if st.is_login {
                            self.finalize_logged_in_qq(&service, &runtime_dir, &active_webui, cred)
                                .await;
                            return;
                        }
                        let qr =
                            read_qr_data_url(&runtime_dir, (!webui_alive).then_some(launch_time))
                                .or_else(|| read_qr_data_url(&runtime_dir, None));
                        let mut sess = self.inner.login_session.lock().await;
                        sess.phase = if st.qr_login_accepted || st.login_phase == "qrcode_scanned" {
                            "qrcode_scanned".into()
                        } else if st.login_phase == "initializing" {
                            "initializing".into()
                        } else if qr.is_some() || st.login_phase == "waiting_qrcode" {
                            "waiting_qrcode".into()
                        } else {
                            "generating_qrcode".into()
                        };
                        if let Some((data_url, ts)) = qr {
                            sess.qr_data_url = Some(data_url);
                            sess.qr_updated_at = Some(ts);
                        }
                        if !st.login_error.trim().is_empty() {
                            sess.error = Some(st.login_error);
                        }
                    }
                    Err(_) => {
                        cached_cred = None;
                    }
                }
            } else if let Some((data_url, ts)) = read_qr_data_url(&runtime_dir, Some(launch_time)) {
                let mut sess = self.inner.login_session.lock().await;
                sess.phase = "waiting_qrcode".into();
                sess.qr_data_url = Some(data_url);
                sess.qr_updated_at = Some(ts);
            }

            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = service.shutdown.cancelled() => return,
                _ = tokio::time::sleep(Duration::from_millis(800)) => {},
            }
        }

        self.fail_login_session("等待扫码超时，请重新点击「扫码登录小号」")
            .await;
    }

    async fn finalize_logged_in_qq(
        &self,
        service: &Arc<Service>,
        runtime_dir: &Path,
        webui: &super::napcat::WebUiConfig,
        cred: &str,
    ) {
        let store = &service.store;
        let info = self.inner.webui.get_login_info(webui, cred).await.ok();
        let Ok(mut cfg) = load_config(store).await else {
            return;
        };

        let uin = info
            .as_ref()
            .map(|i| i.uin.clone())
            .filter(|u| !u.is_empty())
            .unwrap_or_else(|| cfg.qq_account.clone());
        let nick = info
            .as_ref()
            .map(|i| i.nick.clone())
            .filter(|n| !n.is_empty());

        // Auto-save detected bot QQ account and runtime dir.
        if !uin.is_empty() {
            if let Ok(updated) = apply_patch(
                store,
                QqBridgeConfigPatch {
                    qq_account: Some(uin.clone()),
                    napcat_dir: Some(runtime_dir.to_string_lossy().into_owned()),
                    auto_launch_napcat: Some(true),
                    ..Default::default()
                },
            )
            .await
            {
                cfg = updated;
            }
        }

        // Update cached online probe immediately.
        self.inner.state.lock().await.last_probe = Some(ProbeSnapshot {
            checked_at: now(),
            reachable: true,
            online: true,
            good: true,
            login_user_id: (!uin.is_empty()).then_some(uin.clone()),
            login_nickname: nick.clone(),
            error: None,
        });

        // If user already configured whitelist or project chat bindings, auto-enable and start seamlessly!
        if has_any_recipients(store, &cfg).await.unwrap_or(false) {
            if !cfg.enabled {
                let _ = set_enabled(store, true).await;
            }
            let _ = self.start_listener(service.clone()).await;
        }

        // Dynamic callbacks cannot be published until the listener has bound.
        if !uin.is_empty() {
            self.resolve_event_port(&mut cfg).await;
            let is_managed = runtime_dir == managed_runtime_dir(store);
            let cfg_clone = cfg.clone();
            let _ = tokio::task::spawn_blocking(move || {
                write_napcat_onebot_config(&cfg_clone, is_managed)
            })
            .await;
            let _ = self.inner.webui.push_ob11_config(webui, cred, &cfg).await;
        }

        {
            let mut sess = self.inner.login_session.lock().await;
            sess.active = false;
            sess.phase = "logged_in".into();
            sess.qr_data_url = None;
            sess.uin = (!uin.is_empty()).then_some(uin);
            sess.nickname = nick;
            sess.error = None;
        }
        self.inner.wake.notify_waiters();
    }

    async fn fail_login_session(&self, message: &str) {
        let mut sess = self.inner.login_session.lock().await;
        sess.active = false;
        sess.phase = "error".into();
        sess.error = Some(message.to_owned());
    }

    async fn refresh_active_qr(&self, store: &Store) -> Result<()> {
        if self.inner.client.native.selected() {
            self.inner.client.native.call("login_qr", json!({})).await?;
            return Ok(());
        }
        let cfg = load_config(store).await?;
        let dir = effective_napcat_dir(store, &cfg)
            .ok_or_else(|| Fault::invalid("QQ 登录组件尚未就绪，请先点击「扫码登录小号」"))?;
        let webui = read_webui_config(&dir)
            .ok_or_else(|| Fault::invalid("登录服务尚未启动，请先点击「扫码登录小号」"))?;
        let cred = self.inner.webui.authenticate(&webui).await?;
        clear_cached_qrcode(&dir);
        let _ = self.inner.webui.refresh_qrcode(&webui, &cred).await?;
        tokio::time::sleep(Duration::from_millis(600)).await;
        if let Some((data_url, ts)) = read_qr_data_url(&dir, None) {
            let mut sess = self.inner.login_session.lock().await;
            sess.phase = "waiting_qrcode".into();
            sess.qr_data_url = Some(data_url);
            sess.qr_updated_at = Some(ts);
            sess.error = None;
        }
        Ok(())
    }

    async fn spawn_napcat_dir(&self, dir: &Path, quick_uin: Option<&str>) -> Result<u32> {
        let node_exe = dir.join(if cfg!(windows) { "node.exe" } else { "node" });
        let index_js = dir.join("index.js");
        if !node_exe.is_file() || !index_js.is_file() {
            return Err(Fault::invalid(format!(
                "NapCat 目录缺少 node.exe 或 index.js: {}",
                dir.display()
            )));
        }
        let mut cmd = std::process::Command::new(&node_exe);
        cmd.arg("index.js");
        if let Some(uin) = quick_uin
            && !uin.trim().is_empty()
        {
            cmd.arg(uin.trim());
        }
        cmd.current_dir(dir)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            const DETACHED_PROCESS: u32 = 0x0000_0008;
            cmd.creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS);
        }
        let child = cmd
            .spawn()
            .map_err(|e| Fault::internal(format!("启动 NapCat 失败: {e}")))?;
        let pid = child.id();
        self.inner.state.lock().await.napcat_pid = Some(pid);
        Ok(pid)
    }

    async fn launch_napcat_if_needed(&self, store: &Store, cfg: &QqBridgeConfig) -> Result<Value> {
        if is_onebot_port_listening(&cfg.onebot_url).await {
            return Ok(json!({
                "ok": true,
                "already_running": true,
                "message": "检测到 OneBot 端口已在监听，已直接复用现有 NapCat 实例"
            }));
        }
        let dir = effective_napcat_dir(store, cfg).ok_or_else(|| {
            Fault::invalid("尚未安装或配置 NapCat 目录，请点击「扫码登录小号」自动安装")
        })?;
        let quick_uin = (!cfg.qq_account.trim().is_empty()).then_some(cfg.qq_account.trim());
        let pid = self.spawn_napcat_dir(&dir, quick_uin).await?;
        Ok(json!({
            "ok": true,
            "already_running": false,
            "pid": pid,
            "message": "已拉起 NapCat"
        }))
    }

    pub(crate) async fn resolve_target_user(
        &self,
        store: &Store,
        cfg: &QqBridgeConfig,
        explicit: Option<&str>,
    ) -> Result<String> {
        if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
            if !cfg.allowed_users.iter().any(|u| u == raw) {
                return Err(Fault::invalid(format!(
                    "安全限制：目标 QQ {raw} 不在白名单 allowed_users 中"
                )));
            }
            return Ok(raw.to_owned());
        }
        if let Some(last) = state_get(store, "last_active_qq_user").await?
            && cfg.allowed_users.iter().any(|u| u == &last)
        {
            return Ok(last);
        }
        cfg.allowed_users
            .first()
            .cloned()
            .ok_or_else(|| Fault::invalid("尚未配置白名单 QQ 号 (allowed_users)"))
    }

    pub(crate) async fn resolve_target_user_for_chat(
        &self,
        store: &Store,
        cfg: &QqBridgeConfig,
        chat_id: &str,
        run_id: Option<&str>,
        explicit: Option<&str>,
    ) -> Result<String> {
        if chat_id == "top" {
            return self.resolve_target_user(store, cfg, explicit).await;
        }
        let bindings = list_bindings_for_chat(store, chat_id).await?;
        if bindings.is_empty() {
            return Err(Fault::invalid("当前项目对话尚未链接任何 QQ 号"));
        }
        if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
            if !bindings.iter().any(|b| b.qq_user == raw) {
                return Err(Fault::invalid(format!(
                    "安全限制：目标 QQ {raw} 未链接到当前项目对话"
                )));
            }
            return Ok(raw.to_owned());
        }
        if let Some(rid) = run_id
            && let Some(user) = state_get(store, &format!("run_target:{rid}")).await?
            && bindings.iter().any(|b| b.qq_user == user)
        {
            return Ok(user);
        }
        Ok(bindings[0].qq_user.clone())
    }

    async fn resolve_test_target(
        &self,
        store: &Store,
        cfg: &QqBridgeConfig,
        explicit_user: Option<&str>,
        explicit_chat: Option<&str>,
    ) -> Result<(String, String)> {
        let top_msg =
            "【Subwake QQ 总控桥接】连接测试成功！现在可以直接在这里给总控发消息。".to_owned();
        if let Some(raw) = explicit_user.map(str::trim).filter(|s| !s.is_empty()) {
            if cfg.allowed_users.iter().any(|u| u == raw) {
                return Ok((raw.to_owned(), top_msg));
            }
            if let Some(binding) = find_chat_binding_by_user(store, raw).await? {
                let title = chat_display_name(store, &binding.chat_id).await;
                return Ok((
                    binding.qq_user,
                    format!(
                        "【Subwake QQ 项目桥接】连接测试成功！现在可以直接在这里与「{title}」对话。"
                    ),
                ));
            }
            return Err(Fault::invalid(format!(
                "安全限制：目标 QQ {raw} 不在总控白名单或项目对话链接列表中"
            )));
        }
        if let Some(cid) = explicit_chat
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "top")
        {
            let bindings = list_bindings_for_chat(store, cid).await?;
            let Some(first) = bindings.first() else {
                return Err(Fault::invalid("当前项目对话尚未链接 QQ 号"));
            };
            let title = chat_display_name(store, cid).await;
            return Ok((
                first.qq_user.clone(),
                format!(
                    "【Subwake QQ 项目桥接】连接测试成功！现在可以直接在这里与「{title}」对话。"
                ),
            ));
        }
        if !cfg.allowed_users.is_empty() {
            let user = self.resolve_target_user(store, cfg, None).await?;
            return Ok((user, top_msg));
        }
        let bindings = list_chat_bindings(store).await?;
        if let Some(first) = bindings.first() {
            let title = chat_display_name(store, &first.chat_id).await;
            return Ok((
                first.qq_user.clone(),
                format!(
                    "【Subwake QQ 项目桥接】连接测试成功！现在可以直接在这里与「{title}」对话。"
                ),
            ));
        }
        Err(Fault::invalid("尚未配置总控白名单或项目经理 QQ 链接"))
    }

    pub(crate) async fn proactive_send_text_for_chat(
        &self,
        store: &Store,
        chat_id: &str,
        run_id: Option<&str>,
        user_id: Option<&str>,
        text: &str,
    ) -> Result<Value> {
        if let Some(id) = run_id
            && store.local_delivery_only(id).await?
        {
            return Err(Fault::conflict("该次跟进仅在本机交付"));
        }
        let cfg = load_config(store).await?;
        if !cfg.enabled {
            return Err(Fault::conflict("QQ 桥接尚未启用"));
        }
        let target = self
            .resolve_target_user_for_chat(store, &cfg, chat_id, run_id, user_id)
            .await?;
        let chunks = chunk_text(text, MAX_TEXT_CHUNK_CHARS);
        if chunks.is_empty() {
            return Err(Fault::invalid("消息内容不能为空"));
        }
        let batch = id();
        let drafts: Vec<OutgoingDraft> = chunks
            .into_iter()
            .enumerate()
            .map(|(idx, part)| OutgoingDraft {
                dedup_key: format!("tool:{batch}:text:{idx}"),
                qq_user: target.clone(),
                kind: "text".into(),
                text_content: Some(part),
                file_path: None,
                display_name: None,
                source_seq: None,
                target_chat_id: Some(chat_id.to_owned()),
            })
            .collect();
        let count = enqueue_outgoing(store, drafts).await?;
        if count == 0 {
            return Err(Fault::conflict("收件人已被移出白名单或已解除绑定"));
        }
        let delivered = self.drain_outgoing_queue(store).await?;
        Ok(json!({
            "ok": true,
            "user_id": target,
            "chat_id": chat_id,
            "queued_parts": count,
            "sent_now": delivered.sent,
            "uncertain_now": delivered.uncertain
        }))
    }

    pub(crate) async fn proactive_send_media_for_chat(
        &self,
        store: &Store,
        chat_id: &str,
        run_id: Option<&str>,
        kind: &str,
        user_id: Option<&str>,
        raw_path: &str,
        caption: Option<&str>,
    ) -> Result<Value> {
        if let Some(id) = run_id
            && store.local_delivery_only(id).await?
        {
            return Err(Fault::conflict("该次跟进仅在本机交付"));
        }
        let cfg = load_config(store).await?;
        if !cfg.enabled {
            return Err(Fault::conflict("QQ 桥接尚未启用"));
        }
        let target = self
            .resolve_target_user_for_chat(store, &cfg, chat_id, run_id, user_id)
            .await?;
        let allowed_roots = if chat_id == "top" {
            allowed_send_roots(store, &cfg).await?
        } else {
            allowed_send_roots_for_chat(store, &cfg, chat_id).await?
        };
        let spool_dir = Self::spool_dir(store);
        let path_buf = PathBuf::from(raw_path.trim());
        let kind_owned = kind.to_owned();
        let spooled = tokio::task::spawn_blocking(move || {
            freeze_outbound_file(&path_buf, &kind_owned, &allowed_roots, &spool_dir)
        })
        .await
        .map_err(Fault::internal)??;

        let batch = id();
        let mut drafts = Vec::new();
        if let Some(cap) = caption.map(str::trim).filter(|s| !s.is_empty()) {
            for (idx, part) in chunk_text(cap, MAX_TEXT_CHUNK_CHARS)
                .into_iter()
                .enumerate()
            {
                drafts.push(OutgoingDraft {
                    dedup_key: format!("tool:{batch}:cap:{idx}"),
                    qq_user: target.clone(),
                    kind: "text".into(),
                    text_content: Some(part),
                    file_path: None,
                    display_name: None,
                    source_seq: None,
                    target_chat_id: Some(chat_id.to_owned()),
                });
            }
        }
        drafts.push(OutgoingDraft {
            dedup_key: format!("tool:{batch}:media"),
            qq_user: target.clone(),
            kind: spooled.kind.clone(),
            text_content: None,
            file_path: Some(spooled.spool_path.to_string_lossy().into_owned()),
            display_name: Some(spooled.display_name.clone()),
            source_seq: None,
            target_chat_id: Some(chat_id.to_owned()),
        });
        if enqueue_outgoing(store, drafts).await? == 0 {
            return Err(Fault::conflict("收件人已被移出白名单或已解除绑定"));
        }
        let delivered = self.drain_outgoing_queue(store).await?;
        Ok(json!({
            "ok": true,
            "user_id": target,
            "chat_id": chat_id,
            "kind": spooled.kind,
            "name": spooled.display_name,
            "sent_now": delivered.sent,
            "uncertain_now": delivered.uncertain
        }))
    }

    async fn collect_top_replies(&self, store: &Store, cfg: &QqBridgeConfig) -> Result<()> {
        if cfg.allowed_users.is_empty() {
            return Ok(());
        }
        let watermark = ensure_top_watermark(store).await?;
        let messages: Vec<Message> = sqlx::query_as(
            "SELECT * FROM messages WHERE chat_id = 'top' AND seq > ? ORDER BY seq ASC LIMIT 50",
        )
        .bind(watermark)
        .fetch_all(&store.pool)
        .await?;
        if messages.is_empty() {
            return Ok(());
        }

        let mut last_seq = watermark;
        for msg in messages {
            if let Some(rid) = msg.run_id.as_deref() {
                let run_meta: Option<(String, i64, Option<String>)> =
                    sqlx::query_as("SELECT state, silent, wakeup_cause FROM runs WHERE id = ?")
                        .bind(rid)
                        .fetch_optional(&store.pool)
                        .await?;
                if let Some((state, silent, wakeup_cause)) = run_meta {
                    if silent != 0 || store.local_delivery_only(rid).await? {
                        last_seq = msg.seq;
                        continue;
                    }
                    if crate::store::responsibilities::is_scheduled_wakeup_cause(
                        wakeup_cause.as_deref(),
                    ) && !matches!(
                        state.as_str(),
                        "succeeded"
                            | "failed"
                            | "cancelled"
                            | "waiting_approval"
                            | "waiting_workers"
                            | "needs_recovery"
                    ) {
                        // Wait until the active scheduled step yields or finishes so silent heartbeats never leak intermediate text.
                        break;
                    }
                }
            }
            last_seq = msg.seq;
            let Item::Assistant { text, .. } = msg.item else {
                continue;
            };
            if text.trim().is_empty() || crate::store::responsibilities::is_silent_reply(&text) {
                continue;
            }
            if !cfg.sync_all_replies
                && !self
                    .should_forward_when_selective(store, msg.run_id.as_deref())
                    .await?
            {
                continue;
            }
            let target_user = self
                .target_for_run(store, cfg, msg.run_id.as_deref())
                .await?;
            let Some(qq_user) = target_user else {
                continue;
            };

            // Reply text has no tool approval. Only explicit qq_bridge calls may spool a file.
            let drafts: Vec<_> = chunk_text(&mirrored_reply_text(&text), MAX_TEXT_CHUNK_CHARS)
                .into_iter()
                .enumerate()
                .map(|(idx, chunk)| OutgoingDraft {
                    dedup_key: format!("top_msg:{}:part:{idx}", msg.seq),
                    qq_user: qq_user.clone(),
                    kind: "text".into(),
                    text_content: Some(chunk),
                    file_path: None,
                    display_name: None,
                    source_seq: Some(msg.seq),
                    target_chat_id: Some("top".into()),
                })
                .collect();
            if !drafts.is_empty() {
                enqueue_outgoing(store, drafts).await?;
            }
        }

        if last_seq > watermark {
            state_set(store, "top_watermark_seq", &last_seq.to_string()).await?;
        }
        Ok(())
    }

    async fn collect_bound_chat_replies(&self, store: &Store, _cfg: &QqBridgeConfig) -> Result<()> {
        let bindings = list_chat_bindings(store).await?;
        if bindings.is_empty() {
            return Ok(());
        }
        for binding in bindings {
            let messages: Vec<Message> = sqlx::query_as(
                "SELECT m.* FROM messages m WHERE m.chat_id = ? AND m.seq > ?
                   AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id=m.run_id
                                   AND r.request_key LIKE 'wechat:%')
                 ORDER BY m.seq ASC LIMIT 50",
            )
            .bind(&binding.chat_id)
            .bind(binding.watermark_seq)
            .fetch_all(&store.pool)
            .await?;
            if messages.is_empty() {
                continue;
            }
            let mut last_seq = binding.watermark_seq;
            for msg in messages {
                if let Some(rid) = msg.run_id.as_deref() {
                    let run_meta: Option<(String, i64, Option<String>)> = sqlx::query_as(
                        "SELECT state, silent, wakeup_cause FROM runs WHERE id = ?",
                    )
                    .bind(rid)
                    .fetch_optional(&store.pool)
                    .await?;
                    if let Some((state, silent, wakeup_cause)) = run_meta {
                        if silent != 0 || store.local_delivery_only(rid).await? {
                            last_seq = msg.seq;
                            continue;
                        }
                        if crate::store::responsibilities::is_scheduled_wakeup_cause(
                            wakeup_cause.as_deref(),
                        ) && !matches!(
                            state.as_str(),
                            "succeeded"
                                | "failed"
                                | "cancelled"
                                | "waiting_approval"
                                | "waiting_workers"
                                | "needs_recovery"
                        ) {
                            break;
                        }
                    }
                }
                last_seq = msg.seq;
                let Item::Assistant { text, .. } = msg.item else {
                    continue;
                };
                if text.trim().is_empty() || crate::store::responsibilities::is_silent_reply(&text) {
                    continue;
                }
                let run_target = match msg.run_id.as_deref() {
                    Some(rid) => state_get(store, &format!("run_target:{rid}")).await?,
                    None => None,
                };
                let should_send = match run_target.as_deref() {
                    Some(u) => u == binding.qq_user,
                    None => binding.sync_all_replies,
                };
                if !should_send {
                    continue;
                }
                let drafts: Vec<_> = chunk_text(&mirrored_reply_text(&text), MAX_TEXT_CHUNK_CHARS)
                    .into_iter()
                    .enumerate()
                    .map(|(idx, chunk)| OutgoingDraft {
                        dedup_key: format!(
                            "chat_msg:{}:{}:{}:part:{idx}",
                            binding.chat_id, binding.qq_user, msg.seq
                        ),
                        qq_user: binding.qq_user.clone(),
                        kind: "text".into(),
                        text_content: Some(chunk),
                        file_path: None,
                        display_name: None,
                        source_seq: Some(msg.seq),
                        target_chat_id: Some(binding.chat_id.clone()),
                    })
                    .collect();
                if !drafts.is_empty() {
                    enqueue_outgoing(store, drafts).await?;
                }
            }
            if last_seq > binding.watermark_seq {
                advance_binding_watermark(store, &binding.qq_user, &binding.chat_id, last_seq)
                    .await?;
            }
        }
        Ok(())
    }

    async fn should_forward_when_selective(
        &self,
        store: &Store,
        run_id: Option<&str>,
    ) -> Result<bool> {
        let Some(rid) = run_id else {
            return Ok(false);
        };
        if state_get(store, &format!("run_target:{rid}"))
            .await?
            .is_some()
        {
            return Ok(true);
        }
        let req_key: Option<String> =
            sqlx::query_scalar("SELECT request_key FROM runs WHERE id = ?")
                .bind(rid)
                .fetch_optional(&store.pool)
                .await?;
        if req_key.as_deref().is_some_and(|k| k.starts_with("qq:")) {
            return Ok(true);
        }
        let has_system_input: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM inputs WHERE run_id = ? AND user_authored = 0)",
        )
        .bind(rid)
        .fetch_one(&store.pool)
        .await?;
        Ok(has_system_input)
    }

    async fn target_for_run(
        &self,
        store: &Store,
        cfg: &QqBridgeConfig,
        run_id: Option<&str>,
    ) -> Result<Option<String>> {
        if let Some(rid) = run_id
            && let Some(user) = state_get(store, &format!("run_target:{rid}")).await?
        {
            return Ok(cfg.allowed_users.contains(&user).then_some(user));
        }
        if let Some(last) = state_get(store, "last_active_qq_user").await?
            && cfg.allowed_users.iter().any(|u| u == &last)
        {
            return Ok(Some(last));
        }
        Ok(cfg.allowed_users.first().cloned())
    }

    async fn collect_pending_approvals(&self, store: &Store, cfg: &QqBridgeConfig) -> Result<()> {
        let bindings = list_chat_bindings(store).await?;
        if cfg.allowed_users.is_empty() && bindings.is_empty() {
            return Ok(());
        }
        let pending = store.approvals(true).await?;
        for entry in pending {
            let Some(approval_id) = entry.get("id").and_then(Value::as_str) else {
                continue;
            };
            let card_key = format!("approval_card:{approval_id}");
            let enqueued: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM qq_bridge_outgoing WHERE dedup_key=?)",
            )
            .bind(&card_key)
            .fetch_one(&store.pool)
            .await?;
            if enqueued {
                continue;
            }
            let run_id = entry.get("run_id").and_then(Value::as_str);
            if let Some(id) = run_id
                && store.local_delivery_only(id).await?
            {
                continue;
            }
            let detail = entry.get("detail").unwrap_or(&Value::Null);
            let kind = detail
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("permission");
            let run_chat: Option<(String, String)> = if let Some(rid) = run_id {
                sqlx::query_as(
                    "SELECT r.chat_id, c.title FROM runs r JOIN chats c ON c.id = r.chat_id WHERE r.id = ?",
                )
                .bind(rid)
                .fetch_optional(&store.pool)
                .await?
            } else {
                None
            };
            let run_chat_id = run_chat
                .as_ref()
                .map(|(cid, _)| cid.as_str())
                .unwrap_or("top");
            let run_target = if let Some(rid) = run_id {
                state_get(store, &format!("run_target:{rid}")).await?
            } else {
                None
            };

            let (qq_user, target_chat_scope, show_chat_context) = if run_chat_id != "top" {
                let matched_binding = run_target.as_deref().and_then(|u| {
                    bindings
                        .iter()
                        .find(|b| b.chat_id == run_chat_id && b.qq_user == u)
                });
                if kind == "question"
                    && let Some(b) = matched_binding
                {
                    (b.qq_user.clone(), b.chat_id.clone(), false)
                } else if kind == "permission"
                    && let Some(b) = matched_binding
                    && b.forward_approvals
                {
                    (b.qq_user.clone(), b.chat_id.clone(), false)
                } else if cfg.forward_approvals && !cfg.allowed_users.is_empty() {
                    let Some(owner) = self.target_for_run(store, cfg, run_id).await? else {
                        continue;
                    };
                    (owner, "top".to_owned(), true)
                } else {
                    continue;
                }
            } else if cfg.forward_approvals && !cfg.allowed_users.is_empty() {
                let Some(owner) = self.target_for_run(store, cfg, run_id).await? else {
                    continue;
                };
                (owner, "top".to_owned(), false)
            } else {
                continue;
            };

            let short_id = &approval_id[..approval_id.len().min(8)];

            let card = if kind == "question" {
                let title = detail
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let about = detail
                    .get("about")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let question = detail
                    .get("text")
                    .or_else(|| detail.get("question"))
                    .and_then(Value::as_str)
                    .unwrap_or("需要你的确认或补充信息。");
                let recommend = detail
                    .get("recommend")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let options: Vec<&str> = detail
                    .get("options")
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                    .unwrap_or_default();

                let mut msg = match title {
                    Some(t) => format!("【Subwake 询问 · {t}】\n"),
                    None => "【Subwake 询问】\n".to_owned(),
                };
                if show_chat_context
                    && let Some((_, chat_title)) = &run_chat
                {
                    msg.push_str(&format!("对话：{chat_title}\n"));
                }
                if let Some(ab) = about {
                    msg.push_str(&format!("关联：{ab}\n"));
                }
                msg.push_str(question);
                if !options.is_empty() {
                    msg.push_str("\n\n可选方案：");
                    for (idx, opt) in options.iter().enumerate() {
                        let rec = if recommend.is_some_and(|r| r.eq_ignore_ascii_case(opt)) {
                            " ★推荐"
                        } else {
                            ""
                        };
                        msg.push_str(&format!("\n{}. {opt}{rec}", idx + 1));
                    }
                    msg.push_str(&format!(
                        "\n\n编号：{short_id}\n可直接回复序号（如 1）或自定义回答（或「/answer {short_id} 你的回答」）。"
                    ));
                } else {
                    msg.push_str(&format!(
                        "\n\n编号：{short_id}\n请直接回复你的回答（或回复「/answer {short_id} 你的回答」）。"
                    ));
                }
                msg
            } else {
                let tool = detail
                    .get("tool_name")
                    .or_else(|| detail.get("tool"))
                    .and_then(Value::as_str)
                    .unwrap_or("工具调用");
                let summary = detail
                    .get("summary")
                    .or_else(|| detail.get("command"))
                    .or_else(|| detail.get("path"))
                    .and_then(Value::as_str)
                    .map(|s| truncate_chars(s, 220))
                    .unwrap_or_else(|| truncate_chars(&detail.to_string(), 220));
                let chat_line = if show_chat_context
                    && let Some((_, chat_title)) = &run_chat
                {
                    format!("对话：{chat_title}\n")
                } else {
                    String::new()
                };
                if kind == "usage_pause" {
                    format!(
                        "【Subwake 用量保护】\n{chat_line}{summary}\n\n回复「/approve {short_id}」继续任务，回复「/deny {short_id}」停止任务。"
                    )
                } else {
                    format!(
                        "【Subwake 审批请求】\n{}工具：{}\n详情：{}\n\n编号：{}\n回复「同意」或「/approve {}」批准；回复「拒绝」或「/deny {}」拒绝。",
                        chat_line, tool, summary, short_id, short_id, short_id
                    )
                }
            };

            enqueue_outgoing(
                store,
                vec![OutgoingDraft {
                    dedup_key: card_key,
                    qq_user,
                    kind: "text".into(),
                    text_content: Some(card),
                    file_path: None,
                    display_name: None,
                    source_seq: None,
                    target_chat_id: Some(target_chat_scope),
                }],
            )
            .await?;
        }
        Ok(())
    }

    async fn collect_agent_notices(&self, store: &Store, cfg: &QqBridgeConfig) -> Result<()> {
        if cfg.allowed_users.is_empty() {
            return Ok(());
        }
        let notices = store.notices(true, 20).await?;
        for notice in notices {
            if notice.kind != "notice" {
                continue;
            }
            if let Some(id) = &notice.run_id
                && store.local_delivery_only(id).await?
            {
                continue;
            }
            let state_key = format!("notified_notice:{}:{}", notice.id, notice.updated_at);
            if state_get(store, &state_key).await?.is_some() {
                continue;
            }
            let Some(qq_user) = self
                .target_for_run(store, cfg, notice.run_id.as_deref())
                .await?
            else {
                continue;
            };
            let mut body = format!("【Subwake 重要提醒 · {}】\n{}", notice.title, notice.text);
            if let Some(about) = notice.about.as_deref().filter(|s| !s.is_empty()) {
                body.push_str(&format!("\n关联：{about}"));
            }
            state_set(store, &state_key, "1").await?;
            enqueue_outgoing(
                store,
                vec![OutgoingDraft {
                    dedup_key: format!("agent_notice:{}:{}", notice.id, notice.updated_at),
                    qq_user,
                    kind: "text".into(),
                    text_content: Some(body),
                    file_path: None,
                    display_name: None,
                    source_seq: None,
                    target_chat_id: Some("top".into()),
                }],
            )
            .await?;
        }
        Ok(())
    }

    pub(crate) async fn drain_outgoing_queue(&self, store: &Store) -> Result<DrainSummary> {
        let _guard = self.inner.drain_lock.lock().await;
        let mut summary = DrainSummary::default();
        for _ in 0..32 {
            // Order each actual send against configuration changes, including revocation.
            let _delivery = store.qq_delivery_lock.lock().await;
            let cfg = load_config(store).await?;
            if !cfg.enabled {
                break;
            }
            if self.inner.client.native.selected() {
                let snapshot = self.inner.client.native.snapshot().await;
                if snapshot["phase"] != "logged_in"
                    || (!cfg.qq_account.is_empty()
                        && snapshot["uin"].as_str() != Some(cfg.qq_account.as_str()))
                {
                    break;
                }
            }
            let Some(item) = claim_next_outgoing(store).await? else {
                break;
            };
            let send_result = match item.kind.as_str() {
                "text" => {
                    let text = item.text_content.as_deref().unwrap_or("");
                    self.inner
                        .client
                        .send_private_text(&cfg.onebot_url, &cfg.onebot_token, &item.qq_user, text)
                        .await
                }
                "image" => {
                    let path = Path::new(item.file_path.as_deref().unwrap_or(""));
                    self.inner
                        .client
                        .send_private_image(&cfg.onebot_url, &cfg.onebot_token, &item.qq_user, path)
                        .await
                }
                "file" => {
                    let path = Path::new(item.file_path.as_deref().unwrap_or(""));
                    let name = item.display_name.as_deref().unwrap_or("attachment");
                    self.inner
                        .client
                        .upload_private_file(
                            &cfg.onebot_url,
                            &cfg.onebot_token,
                            &item.qq_user,
                            path,
                            name,
                        )
                        .await
                }
                other => Err(Fault::invalid(format!("unknown outgoing kind: {other}"))),
            };

            match send_result {
                Ok(remote_id) => {
                    finish_outgoing_sent(store, &item.id, remote_id.as_deref()).await?;
                    summary.sent += 1;
                }
                Err(err) => {
                    finish_outgoing_uncertain(store, &item.id, &err.message).await?;
                    summary.uncertain += 1;
                    // Stop draining immediately if OneBot is unreachable so queued items wait safely.
                    break;
                }
            }
        }
        Ok(summary)
    }

    async fn reconcile_history(&self, service: Arc<Service>, cfg: &QqBridgeConfig) -> Result<()> {
        let now_secs = now() / 1000;
        let mut users: Vec<String> = cfg.allowed_users.clone();
        for binding in list_chat_bindings(&service.store).await? {
            if !users.iter().any(|u| u == &binding.qq_user) {
                users.push(binding.qq_user);
            }
        }
        for qq_user in &users {
            let key = format!("recovery_since:{qq_user}");
            let since: i64 = match state_get(&service.store, &key).await? {
                Some(v) => v.parse::<i64>().unwrap_or(now_secs - 5),
                None => {
                    // First start: anchor at now - 5s so we never replay old historical chats.
                    state_set(&service.store, &key, &(now_secs - 5).to_string()).await?;
                    now_secs - 5
                }
            };
            let Ok(mut messages) = self
                .inner
                .client
                .get_friend_msg_history(&cfg.onebot_url, &cfg.onebot_token, qq_user, 40)
                .await
            else {
                continue;
            };
            messages.sort_by_key(|event| event.get("time").and_then(Value::as_i64).unwrap_or(0));
            let mut max_seen = since;
            for mut event in messages {
                let msg_time = event.get("time").and_then(Value::as_i64).unwrap_or(0);
                if msg_time < since {
                    let Some(mid) = json_id(event.get("message_id")) else {
                        continue;
                    };
                    if !super::inbox::is_pending_legacy(&service.store, qq_user, &mid).await? {
                        continue;
                    }
                }
                if msg_time > max_seen {
                    max_seen = msg_time;
                }
                if let Some(obj) = event.as_object_mut() {
                    obj.entry("post_type".to_owned())
                        .or_insert_with(|| json!("message"));
                    obj.entry("message_type".to_owned())
                        .or_insert_with(|| json!("private"));
                    if !cfg.qq_account.is_empty() {
                        obj.entry("self_id".to_owned())
                            .or_insert_with(|| json!(cfg.qq_account));
                    }
                }
                ingest_onebot_event(&service, cfg, event).await?;
            }
            if max_seen > since {
                state_set(&service.store, &key, &max_seen.to_string()).await?;
            }
        }
        Ok(())
    }
}

#[derive(Default)]
pub(crate) struct DrainSummary {
    pub sent: usize,
    pub uncertain: usize,
}

async fn handle_event_health() -> Json<Value> {
    Json(json!({"ok": true, "plugin": super::ID}))
}

async fn handle_event_http(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    let Ok(cfg) = load_config(&service.store).await else {
        return StatusCode::INTERNAL_SERVER_ERROR;
    };
    if !cfg.enabled {
        return StatusCode::SERVICE_UNAVAILABLE;
    }
    let sig = headers.get("x-signature").and_then(|v| v.to_str().ok());
    let auth = headers.get("authorization").and_then(|v| v.to_str().ok());
    if !verify_event_auth(&cfg.event_secret, &body, sig, auth) {
        return StatusCode::FORBIDDEN;
    }
    let Ok(event) = serde_json::from_slice::<Value>(&body) else {
        return StatusCode::BAD_REQUEST;
    };
    if let Err(err) = ingest_onebot_event(&service, &cfg, event).await {
        tracing::warn!(%err, "qq-bridge failed to ingest OneBot event");
        return StatusCode::INTERNAL_SERVER_ERROR;
    }
    StatusCode::NO_CONTENT
}

pub(super) async fn native_state_changed(service: &Arc<Service>, state: &Value, generation: u64) {
    let _login_apply = service.qq_bridge.inner.login_apply_lock.lock().await;
    if !service
        .qq_bridge
        .inner
        .client
        .native
        .matches_generation(generation)
    {
        return;
    }
    let phase = state["phase"].as_str().unwrap_or("error");
    let was_logging_in;
    {
        let mut session = service.qq_bridge.inner.login_session.lock().await;
        was_logging_in = session.active;
        session.phase = phase.to_owned();
        session.active = !matches!(phase, "logged_in" | "error" | "offline" | "idle");
        session.error = state["error"].as_str().map(str::to_owned);
        session.uin = state["uin"].as_str().map(str::to_owned);
        session.qr_data_url = state["qr_data_url"].as_str().map(str::to_owned);
        if session.qr_data_url.is_some() {
            session.qr_updated_at = Some(now());
        }
    }
    {
        let mut runtime = service.qq_bridge.inner.state.lock().await;
        if runtime.login_cancel.as_ref().is_some_and(|token| !token.is_cancelled()) {
            runtime.reconnect.observe(phase, state["error"].as_str(), Instant::now());
        }
        runtime.last_error = state["error"].as_str().map(str::to_owned);
        runtime.last_probe = Some(ProbeSnapshot {
            checked_at: now(),
            reachable: !matches!(phase, "error" | "idle"),
            online: phase == "logged_in",
            good: phase == "logged_in",
            login_user_id: state["uin"].as_str().map(str::to_owned),
            login_nickname: None,
            error: state["error"].as_str().map(str::to_owned),
        });
    }
    if phase == "logged_in" && was_logging_in {
        if !service
            .qq_bridge
            .inner
            .client
            .native
            .matches_generation(generation)
        {
            return;
        }
        if !service
            .qq_bridge
            .inner
            .state
            .lock()
            .await
            .login_cancel
            .as_ref()
            .is_some_and(|cancel| !cancel.is_cancelled())
        {
            return;
        }
        if let Some(uin) = state["uin"].as_str() {
            if let Ok(mut cfg) = load_config(&service.store).await {
                // Group subscriptions are specific to the freshly signed-in bot.
                cfg.qq_account = uin.to_owned();
                let has_recipients = has_any_recipients(&service.store, &cfg)
                    .await
                    .unwrap_or(!cfg.allowed_users.is_empty());
                let saved = apply_patch(
                    &service.store,
                    QqBridgeConfigPatch {
                        enabled: Some(has_recipients),
                        qq_account: Some(uin.to_owned()),
                        regenerate_secrets: cfg.onebot_token.is_empty()
                            || cfg.event_secret.is_empty(),
                        ..Default::default()
                    },
                )
                .await;
                if let Err(error) = saved {
                    service.qq_bridge.fail_login_session(&error.message).await;
                } else if has_recipients {
                    if let Err(error) = service.qq_bridge.start_listener(service.clone()).await {
                        service.qq_bridge.set_last_error(Some(error.message)).await;
                    }
                }
            }
        }
    }
    service.qq_bridge.inner.wake.notify_one();
    let mut tx = match service.store.pool.begin().await {
        Ok(tx) => tx,
        Err(_) => return,
    };
    if emit(
        &mut tx,
        "qq_bridge.changed",
        json!({"reason":"native_state","phase":phase}),
    )
    .await
    .is_ok()
    {
        let _ = service.store.commit(tx).await;
    }
}

pub(super) async fn ingest_onebot_event(
    service: &Service,
    cfg: &QqBridgeConfig,
    event: Value,
) -> Result<()> {
    let post_type = event.get("post_type").and_then(Value::as_str).unwrap_or("");
    let message_type = event
        .get("message_type")
        .and_then(Value::as_str)
        .unwrap_or("");
    if post_type == "message" && message_type == "group" {
        return super::groups::ingest(&service.store, cfg, &event).await;
    }
    if post_type != "message" || message_type != "private" {
        return Ok(());
    }

    let user_id = json_id(event.get("user_id")).unwrap_or_default();
    let self_id = json_id(event.get("self_id")).unwrap_or_default();
    if user_id.is_empty() || user_id == self_id {
        return Ok(());
    }
    if !cfg.qq_account.is_empty() && !self_id.is_empty() && self_id != cfg.qq_account {
        return Ok(());
    }
    let Some(route) = resolve_incoming_route(&service.store, cfg, &user_id).await? else {
        return Ok(());
    };

    let message_id = json_id(event.get("message_id"));
    let parsed = parse_incoming_message(&event, &self_id);
    if parsed.text.is_empty() && parsed.media.is_empty() {
        return Ok(());
    }

    let dedup_key = if let Some(mid) = &message_id {
        format!("msg:{user_id}:{mid}")
    } else {
        let ts = event.get("time").and_then(Value::as_i64).unwrap_or(0);
        let raw_hash = digest(event.to_string().as_bytes());
        format!("hash:{user_id}:{ts}:{}", &raw_hash[..24])
    };

    let preview = if !parsed.text.is_empty() {
        parsed.text.clone()
    } else {
        format!("[{} 个附件]", parsed.media.len())
    };
    let attachments_json = serde_json::to_string(&parsed.media)?;

    super::inbox::record(
        &service.store,
        &dedup_key,
        &user_id,
        route.chat_id(),
        message_id.as_deref(),
        &preview,
        &attachments_json,
        &event,
    )
    .await?;
    service.qq_bridge.inner.inbox_wake.notify_one();
    Ok(())
}

async fn run_inbox(service: Arc<Service>) {
    loop {
        // Cancel any unfinished intake cleanly. Its receipt stays pending on disk.
        let result = tokio::select! {
            _ = service.shutdown.cancelled() => return,
            result = drain_inbox(&service) => result,
        };
        match result {
            Ok(true) => continue,
            Err(err) => tracing::warn!(%err, "qq-bridge will retry pending incoming messages"),
            Ok(false) => {}
        }
        tokio::select! {
            _ = service.shutdown.cancelled() => return,
            _ = service.qq_bridge.inner.inbox_wake.notified() => {},
            _ = tokio::time::sleep(Duration::from_secs(1)) => {},
        }
    }
}

async fn drain_inbox(service: &Arc<Service>) -> Result<bool> {
    let pending = super::inbox::pending(&service.store).await?;
    let mut drained = false;
    for (key, user, raw) in pending {
        let cfg = load_config(&service.store).await?;
        if !cfg.enabled {
            return Ok(false);
        }
        let event: Value = serde_json::from_str(&raw)?;
        let account = json_id(event.get("self_id")).unwrap_or_default();
        let route = resolve_incoming_route(&service.store, &cfg, &user).await?;
        if route.is_none()
            || (!cfg.qq_account.is_empty() && !account.is_empty() && cfg.qq_account != account)
        {
            super::inbox::finish_reply(
                &service.store,
                &key,
                &user,
                "top",
                "chat",
                "revoked",
                None,
                None,
            )
            .await?;
        } else {
            let route = route.unwrap();
            let parsed = parse_incoming_message(&event, &account);
            let nick = event
                .pointer("/sender/card")
                .or_else(|| event.pointer("/sender/nickname"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            process_incoming_message(service, &cfg, &route, &key, &user, &account, nick, parsed)
                .await?;
        }
        drained = true;
    }
    Ok(drained)
}

async fn process_incoming_message(
    service: &Arc<Service>,
    cfg: &QqBridgeConfig,
    route: &IncomingRoute,
    dedup_key: &str,
    qq_user: &str,
    account: &str,
    sender_nick: Option<String>,
    parsed: super::media::ParsedIncomingMessage,
) -> Result<()> {
    let store = &service.store;
    let target_chat_id = route.chat_id();

    if parsed.media.is_empty()
        && let Some((action, reply)) =
            try_handle_command_or_approval(service, cfg, route, qq_user, &parsed, dedup_key).await?
    {
        super::inbox::finish_reply(
            store,
            dedup_key,
            qq_user,
            target_chat_id,
            &action,
            "handled",
            None,
            reply,
        )
        .await?;
        service.qq_bridge.inner.wake.notify_one();
        return Ok(());
    }

    // 2. Download attachments safely (into inbox/ + native Subwake files for multimodal input).
    let mut attached_file_ids: Vec<String> = Vec::new();
    let mut attached_bytes = 0usize;
    let mut disk_only_paths: Vec<String> = Vec::new();
    let mut media_notes: Vec<String> = Vec::new();

    let inbox_dir = QqBridge::inbox_dir(store, qq_user);
    let dedup_prefix = &digest(dedup_key.as_bytes())[..10];

    for (idx, item) in parsed
        .media
        .iter()
        .take(cfg.max_attachments as usize)
        .enumerate()
    {
        let inline_budget = if attached_file_ids.len() < MAX_ATTACH_FILES_IN_RUN {
            ATTACH_STORE_BUDGET.saturating_sub(attached_bytes)
        } else {
            0
        };
        match receive_attachment(
            store, &service.qq_bridge.inner.client, cfg, item,
            &inbox_dir, &format!("{dedup_prefix}_{idx}"), inline_budget,
        ).await {
            Ok(InboxAttachment { name, disk_path, inline }) => {
                if let Some(bytes) = inline {
                    match store
                        .store_file(target_chat_id, None, name.clone(), None, bytes)
                        .await
                    {
                        Ok(stored) => {
                            attached_bytes += stored.bytes as usize;
                            attached_file_ids.push(stored.id);
                        }
                        Err(err) => {
                            disk_only_paths.push(disk_path.to_string_lossy().into_owned());
                            media_notes.push(format!(
                                "附件 {name} 已保存到磁盘（未能内联: {}）",
                                err.message
                            ));
                        }
                    }
                } else {
                    disk_only_paths.push(disk_path.to_string_lossy().into_owned());
                }
            }
            Err(err) => {
                media_notes.push(format!("无法获取 QQ {} 附件: {}", item.kind, err.message));
            }
        }
    }

    // 3. Build natural prompt text identifying the QQ sender clearly.
    let sender_label = match route {
        IncomingRoute::Top => match sender_nick {
            Some(nick) => format!("{nick}({qq_user})"),
            None => qq_user.to_owned(),
        },
        IncomingRoute::BoundChat(binding) => {
            let display = if !binding.label.trim().is_empty() {
                binding.label.trim().to_owned()
            } else if let Some(nick) = sender_nick {
                nick
            } else {
                String::new()
            };
            if display.is_empty() {
                format!("联系人 {qq_user}")
            } else {
                format!("联系人 {display}({qq_user})")
            }
        }
    };
    let mut prompt_text = if parsed.text.is_empty() {
        format!("[QQ {sender_label}] 发送了附件，请查看并回复。")
    } else {
        format!("[QQ {sender_label}] {}", parsed.text)
    };
    if !disk_only_paths.is_empty() {
        prompt_text.push_str("\n\n[QQ 本地附件路径]\n");
        for path in disk_only_paths {
            prompt_text.push_str(&format!("- {path}\n"));
        }
    }
    if !media_notes.is_empty() {
        prompt_text.push_str("\n\n[QQ 附件提示]\n");
        for note in media_notes {
            prompt_text.push_str(&format!("- {note}\n"));
        }
    }

    let input = Input {
        text: prompt_text,
        files: attached_file_ids,
        injected_prefix: None,
    };
    match super::inbox::submit(store, dedup_key, qq_user, target_chat_id, account, input).await {
        // Retain receipts for storage failures. Invalid or unserviceable submissions get a
        // durable failure receipt and a matching QQ reply in the same transaction.
        Err(err) if err.code != "internal" => {
            let reply = if target_chat_id == "top" {
                format!("Subwake 总控未能接收此消息：{}", err.message)
            } else {
                format!("当前项目对话未能接收此消息：{}", err.message)
            };
            super::inbox::finish_reply(
                store,
                dedup_key,
                qq_user,
                target_chat_id,
                "chat",
                "failed",
                Some(&err.message),
                Some(reply),
            )
            .await
        }
        result => result,
    }
}

async fn chat_display_name(store: &Store, chat_id: &str) -> String {
    let row: Option<(String, Option<String>)> = sqlx::query_as(
        "SELECT c.title, p.title FROM chats c LEFT JOIN projects p ON p.id = c.project_id WHERE c.id = ?",
    )
    .bind(chat_id)
    .fetch_optional(&store.pool)
    .await
    .ok()
    .flatten();
    match row {
        Some((title, Some(project))) if !project.trim().is_empty() && title != project => {
            format!("{project} · {title}")
        }
        Some((title, _)) if !title.trim().is_empty() => title,
        _ => "项目经理对话".to_owned(),
    }
}

async fn try_handle_command_or_approval(
    service: &Arc<Service>,
    _cfg: &QqBridgeConfig,
    route: &IncomingRoute,
    qq_user: &str,
    parsed: &super::media::ParsedIncomingMessage,
    dedup_key: &str,
) -> Result<Option<(String, Option<String>)>> {
    let trimmed = parsed.command_text.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let lower = parsed.text.trim().to_ascii_lowercase();
    let target_chat_id = route.chat_id();

    // Slash commands
    if matches!(lower.as_str(), "/help" | "/qq-help") {
        let help = match route {
            IncomingRoute::Top => {
                "【Subwake QQ 总控指令】\n\
                 - 直接发文字/图片/文件：对话总控并同步处理\n\
                 - /status：查看总控当前运行与待审批状态\n\
                 - /cancel：取消总控正在执行的回合\n\
                 - 同意 / 拒绝（或 /approve /deny）：处理待审批请求\n\
                 - /answer <编号> <回答>：回答指定待确认问题"
                    .to_owned()
            }
            IncomingRoute::BoundChat(binding) => {
                let title = chat_display_name(&service.store, &binding.chat_id).await;
                let mut text = format!(
                    "【Subwake 项目经理对话 · {title}】\n\
                     - 直接发文字/图片/文件：与当前项目经理对话\n\
                     - /status：查看当前项目对话的运行状态\n\
                     - /cancel：取消当前项目对话正在执行的回合\n\
                     - /answer <编号> <回答>：回答项目经理的待确认问题"
                );
                if binding.forward_approvals {
                    text.push_str("\n- 同意 / 拒绝（或 /approve /deny）：处理当前项目待审批请求");
                }
                text
            }
        };
        return Ok(Some(("command".into(), Some(help))));
    }

    if matches!(lower.as_str(), "/status" | "/qq-status") {
        let pending_approvals =
            super::approval_cards::pending_count(&service.store, qq_user, target_chat_id).await?;
        let msg = match route {
            IncomingRoute::Top => {
                let active_count: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM runs WHERE state IN ('queued','running','waiting_workers','waiting_approval')",
                )
                .fetch_one(&service.store.pool)
                .await
                .unwrap_or(0);
                let top_state: Option<String> = sqlx::query_scalar(
                    "SELECT state FROM runs WHERE chat_id = 'top' ORDER BY seq DESC LIMIT 1",
                )
                .fetch_optional(&service.store.pool)
                .await
                .ok()
                .flatten();
                let name = service
                    .store
                    .coordinator_name()
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or_else(|| "Subwake 总控".into());
                format!(
                    "【{name} 状态】\n总控最近回合：{}\n全部活跃运行：{active_count}\n待处理审批/询问：{pending_approvals}",
                    top_state.as_deref().unwrap_or("空闲")
                )
            }
            IncomingRoute::BoundChat(binding) => {
                let title = chat_display_name(&service.store, &binding.chat_id).await;
                let chat_state: Option<String> = sqlx::query_scalar(
                    "SELECT state FROM runs WHERE chat_id = ? ORDER BY seq DESC LIMIT 1",
                )
                .bind(&binding.chat_id)
                .fetch_optional(&service.store.pool)
                .await
                .ok()
                .flatten();
                format!(
                    "【{title} 状态】\n最近回合：{}\n待处理确认：{pending_approvals}",
                    chat_state.as_deref().unwrap_or("空闲")
                )
            }
        };
        return Ok(Some(("command".into(), Some(msg))));
    }

    if matches!(lower.as_str(), "/cancel" | "/stop") {
        let run_id = super::approval_cards::cancel_target(
            &service.store,
            qq_user,
            target_chat_id,
            dedup_key,
            parsed.sent_at_upper_ms,
        )
        .await?;
        let reply = if let Some(id) = run_id {
            service.cancel(&id).await?;
            if target_chat_id == "top" {
                "已请求取消总控当前正在执行的回合。"
            } else {
                "已请求取消当前项目对话正在执行的回合。"
            }
        } else if target_chat_id == "top" {
            "当前总控没有正在执行的回合。"
        } else {
            "当前项目对话没有正在执行的回合。"
        };
        return Ok(Some(("command".into(), Some(reply.into()))));
    }

    super::approval_cards::handle(
        &service.store,
        qq_user,
        target_chat_id,
        trimmed,
        &parsed.reply_ids,
        dedup_key,
        parsed.sent_at_upper_ms,
    )
    .await
}

struct InboxAttachment {
    name: String,
    disk_path: PathBuf,
    inline: Option<Vec<u8>>,
}

// Keep partial downloads private, and never advertise a path until the
// entire file is on disk. Only the model-facing copy has a byte budget.
async fn receive_attachment(
    store: &Store,
    client: &OneBotClient,
    cfg: &QqBridgeConfig,
    item: &super::media::IncomingSegmentMedia,
    inbox: &Path,
    prefix: &str,
    inline_budget: usize,
) -> Result<InboxAttachment> {
    tokio::fs::create_dir_all(inbox).await.map_err(Fault::internal)?;
    let staging = tempfile::NamedTempFile::new_in(inbox).map_err(Fault::internal)?;
    let (handle, temporary) = staging.into_parts();
    let mut destination = tokio::fs::File::from_std(handle);
    let raw_name = fetch_incoming_media(store, client, cfg, item, &mut destination).await?;
    let file = destination.into_std().await;
    let is_image = item.kind == "image";
    let prefix = prefix.to_owned();
    tokio::task::spawn_blocking(move || {
        finish_attachment(tempfile::NamedTempFile::from_parts(file, temporary),
            &prefix, &raw_name, is_image, inline_budget)
    }).await.map_err(Fault::internal)?
}

fn finish_attachment(
    mut staging: tempfile::NamedTempFile,
    prefix: &str,
    raw_name: &str,
    image: bool,
    inline_budget: usize,
) -> Result<InboxAttachment> {
    use std::io::{Read, Seek};
    let size = staging.as_file().metadata().map_err(Fault::internal)?.len();
    let inline = size > 0 && size <= inline_budget as u64;
    let read = if inline { size } else if image { size.min(16) } else { 0 };
    let mut bytes = vec![0; read as usize];
    if read > 0 {
        staging.rewind().map_err(Fault::internal)?;
        staging.read_exact(&mut bytes).map_err(Fault::internal)?;
    }
    let mut name = safe_filename(raw_name, if image { "qq_image.png" } else { "qq_file.bin" });
    if image && let Some(ext) = detect_image_ext(&bytes)
        && !name.to_ascii_lowercase().ends_with(&format!(".{ext}"))
    {
        let stem = Path::new(&name).file_stem().and_then(|s| s.to_str()).unwrap_or("qq_image");
        name = format!("{stem}.{ext}");
    }
    let disk_path = staging.path().with_file_name(format!("{prefix}_{name}"));
    staging.persist(&disk_path).map_err(|e| Fault::internal(e.error))?;
    Ok(InboxAttachment { name, disk_path, inline: inline.then_some(bytes) })
}

async fn fetch_incoming_media(
    store: &Store,
    client: &OneBotClient,
    cfg: &QqBridgeConfig,
    item: &super::media::IncomingSegmentMedia,
    destination: &mut tokio::fs::File,
) -> Result<String> {
    let mut local_path: Option<String> = None;
    let mut fallback_url: Option<String> = item.url.clone();
    let mut resolved_name = item
        .name
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| item.file.clone());

    if !item.file.is_empty() {
        if item.kind == "image" {
            if let Ok((local, url)) = client
                .get_image_file(&cfg.onebot_url, &cfg.onebot_token, &item.file)
                .await
            {
                local_path = local;
                if url.is_some() {
                    fallback_url = url;
                }
            }
        } else if let Ok((local, url, name)) = client
            .get_file_path(&cfg.onebot_url, &cfg.onebot_token, &item.file)
            .await
        {
            local_path = local;
            if url.is_some() {
                fallback_url = url;
            }
            if let Some(n) = name {
                resolved_name = n;
            }
        }
    }

    if let Some(local) = local_path {
        let path = Path::new(&local);
        let mut roots = vec![store.root.join("qq-bridge/onebot/downloads")];
        if client.native.selected() {
            roots = vec![store.root.join("qq-bridge/native/account/downloads")];
        } else {
            if let Some(dir) = effective_napcat_dir(store, cfg) {
                roots.push(dir.join("napcat/cache"));
            }
            if let Some(dir) = std::env::var_os("SUBWAKE_ONEBOT_DOWNLOAD_DIR")
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
            {
                roots.push(dir);
            }
        }
        for root in roots {
            let Ok(source) = open_incoming_local_file(&root, path) else {
                continue;
            };
            use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
            let expected = source.metadata().map_err(Fault::internal)?.len();
            let source = tokio::fs::File::from_std(source);
            let mut reader = BufReader::with_capacity(256 * 1024, source.take(expected));
            let copied = tokio::io::copy_buf(&mut reader, destination).await.map_err(Fault::internal)?;
            destination.flush().await.map_err(Fault::internal)?;
            if copied != expected {
                return Err(Fault::upstream("QQ 本地附件复制不完整"));
            }
            if resolved_name.is_empty()
                && let Some(n) = path.file_name().and_then(|s| s.to_str())
            {
                resolved_name = n.to_owned();
            }
            return Ok(resolved_name);
        }
    }

    if let Some(url) = fallback_url {
        client.download_media_to(&url, destination).await?;
        return Ok(resolved_name);
    }

    Err(Fault::missing("OneBot 未返回可用本地路径或下载链接"))
}

fn open_incoming_local_file(root: &Path, path: &Path) -> Result<std::fs::File> {
    #[cfg(windows)]
    {
        use std::path::Component;
        if !root.is_absolute() || !path.is_absolute() {
            return Err(Fault::invalid("QQ attachment path must be absolute"));
        }
        let root = incoming_windows_root_name(root, false)?;
        let short = incoming_windows_root_name(&root, true).unwrap_or_else(|_| root.clone());
        let roots: Vec<_> = root.components().collect();
        let aliases: Vec<_> = short.components().collect();
        let parts: Vec<_> = dunce::simplified(path).components().collect();
        if roots.len() != aliases.len() || parts.len() <= roots.len() {
            return Err(Fault::invalid(
                "QQ attachment leaves its registered directory",
            ));
        }
        let same = |first: Component<'_>, second: Component<'_>| {
            first.as_os_str() == second.as_os_str()
                || first
                    .as_os_str()
                    .to_str()
                    .zip(second.as_os_str().to_str())
                    .is_some_and(|(first, second)| first.eq_ignore_ascii_case(second))
        };
        for index in 0..roots.len() {
            if !same(parts[index], roots[index]) && !same(parts[index], aliases[index]) {
                return Err(Fault::invalid(
                    "QQ attachment leaves its registered directory",
                ));
            }
        }
        let mut selected = root.clone();
        for part in &parts[roots.len()..] {
            let Component::Normal(name) = part else {
                return Err(Fault::invalid("invalid QQ attachment directory component"));
            };
            selected.push(name);
        }
        crate::files::workspace::open_scoped(&root, &selected)
    }
    #[cfg(not(windows))]
    {
        crate::files::workspace::open_scoped(root, path)
    }
}

#[cfg(windows)]
fn incoming_windows_root_name(path: &Path, short: bool) -> Result<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Storage::FileSystem::{GetLongPathNameW, GetShortPathNameW};
    let mut input: Vec<u16> = dunce::simplified(path).as_os_str().encode_wide().collect();
    if input.contains(&0) {
        return Err(Fault::invalid("invalid QQ attachment root"));
    }
    input.push(0);
    let mut output = vec![0u16; 32768];
    let size = unsafe {
        if short {
            GetShortPathNameW(input.as_ptr(), output.as_mut_ptr(), output.len() as u32)
        } else {
            GetLongPathNameW(input.as_ptr(), output.as_mut_ptr(), output.len() as u32)
        }
    } as usize;
    if size == 0 || size >= output.len() {
        return Err(Fault::invalid("QQ attachment root cannot be normalized"));
    }
    let expanded = PathBuf::from(OsString::from_wide(&output[..size]));
    Ok(dunce::simplified(&expanded).to_path_buf())
}

#[cfg(all(test, windows))]
mod local_media_tests {
    use super::*;

    #[test]
    fn local_media_accepts_long_and_short_registered_root_aliases() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let downloads = temp.path().join("trusted incoming downloads");
        std::fs::create_dir(&downloads)?;
        let long = dunce::canonicalize(&downloads)?;
        let short = incoming_windows_root_name(&long, true)?;
        std::fs::write(long.join("capture.png"), b"fixture")?;
        for registered in [&long, &short] {
            for returned in [&long, &short, &downloads] {
                let file = open_incoming_local_file(registered, &returned.join("capture.png"))?;
                assert_eq!(std::io::read_to_string(file)?, "fixture");
            }
        }
        Ok(())
    }

    #[test]
    fn local_media_rejects_outside_paths_directories_and_traversal()
    -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let base = dunce::canonicalize(temp.path())?;
        let root = base.join("downloads");
        let neighbor = base.join("downloads-neighbor");
        std::fs::create_dir(&root)?;
        std::fs::create_dir(&neighbor)?;
        std::fs::write(root.join("capture.png"), b"fixture")?;
        std::fs::write(neighbor.join("capture.png"), b"outside")?;
        assert!(open_incoming_local_file(&root, &neighbor.join("capture.png")).is_err());
        assert!(
            open_incoming_local_file(&root, &root.join("../downloads-neighbor/capture.png"))
                .is_err()
        );
        assert!(open_incoming_local_file(&root, &root).is_err());
        assert!(
            open_incoming_local_file(
                &root,
                Path::new(r"\\unapproved.invalid\share\capture.png"),
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn local_media_rejects_reparse_roots_children_and_files() -> anyhow::Result<()> {
        use std::os::windows::fs::{symlink_dir, symlink_file};
        let temp = tempfile::tempdir()?;
        let base = dunce::canonicalize(temp.path())?;
        let root = base.join("downloads");
        let outside = base.join("outside");
        std::fs::create_dir(&root)?;
        std::fs::create_dir(&outside)?;
        std::fs::write(outside.join("capture.png"), b"outside")?;
        let linked_root = base.join("linked-root");
        if symlink_dir(&outside, &linked_root).is_err() {
            eprintln!(
                "Windows symlink privilege unavailable; reparse-specific fixture not exercised"
            );
            return Ok(());
        }
        assert!(
            open_incoming_local_file(&linked_root, &linked_root.join("capture.png")).is_err()
        );
        symlink_dir(&outside, root.join("linked-child"))?;
        assert!(
            open_incoming_local_file(&root, &root.join("linked-child/capture.png")).is_err()
        );
        symlink_file(outside.join("capture.png"), root.join("linked.png"))?;
        assert!(open_incoming_local_file(&root, &root.join("linked.png")).is_err());
        Ok(())
    }
}

pub(super) fn json_id(val: Option<&Value>) -> Option<String> {
    match val? {
        Value::String(s) => Some(s.trim().to_owned()).filter(|s| !s.is_empty()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn terminate_pid(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
    }
}
