use super::config::{
    ImportRequest, OutgoingDraft, QqBridgeConfig, QqBridgeConfigPatch, allowed_send_roots,
    apply_patch, claim_next_outgoing, clear_uncertain_outgoing, enqueue_outgoing,
    ensure_top_watermark, finish_outgoing_sent, finish_outgoing_uncertain,
    import_config_from_path, load_config, read_napcat_webui_url, recent_incoming, recent_outgoing,
    record_incoming_if_new, recover_inflight_outgoing, retry_uncertain_outgoing, save_config,
    state_get, state_set, truncate_chars, uncertain_outgoing, update_incoming_outcome,
    write_napcat_onebot_config,
};
use super::crypto::verify_event_auth;
use super::media::{
    MAX_TEXT_CHUNK_CHARS, chunk_text, dedup_directives, detect_image_ext,
    extract_outbound_directives, freeze_outbound_file, parse_incoming_message, safe_filename,
};
use super::napcat::{
    InstallProgress, LoginSessionSnapshot, WebUiClient, clear_cached_qrcode,
    download_and_install_runtime, effective_napcat_dir, ensure_loopback_webui_config,
    managed_runtime_dir, read_qr_data_url, read_webui_config, set_progress,
};
use super::onebot::{OneBotClient, ProbeSnapshot, is_onebot_port_listening};
use crate::engine::Service;
use crate::error::{Fault, Result};
use crate::store::{Store, Submission, emit};
use crate::types::{Input, Item, Message, Run, digest, id, now};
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
    install_progress: Arc<Mutex<InstallProgress>>,
    login_session: Arc<Mutex<LoginSessionSnapshot>>,
    state: Mutex<RuntimeState>,
}

#[derive(Default)]
struct RuntimeState {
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
pub struct ControlRequest {
    pub action: String,
    pub user_id: Option<String>,
    pub text: Option<String>,
    pub outgoing_id: Option<String>,
    #[serde(default)]
    pub overwrite: bool,
    #[serde(default)]
    pub fresh: bool,
}

impl QqBridge {
    pub(crate) fn new() -> Result<Self> {
        Ok(Self {
            inner: Arc::new(Inner {
                client: OneBotClient::new()?,
                webui: WebUiClient::new()?,
                wake: Arc::new(Notify::new()),
                drain_lock: Mutex::new(()),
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
            "config": cfg.view(),
            "ready": cfg.is_ready_to_start(),
            "running": running,
            "bound_port": bound_port,
            "event_endpoint": format!("http://127.0.0.1:{effective_port}/events"),
            "last_error": last_error,
            "probe": last_probe,
            "onebot_port_listening": onebot_port_listening,
            "napcat_pid": napcat_pid,
            "napcat_webui_url": webui_url,
            "runtime_installed": effective_runtime.is_some(),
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
            },
            "recent_incoming": incoming,
            "recent_outgoing": outgoing,
            "uncertain_outgoing": uncertain,
        }))
    }

    pub(crate) async fn update_config(
        &self,
        service: Arc<Service>,
        patch: QqBridgeConfigPatch,
    ) -> Result<Value> {
        let explicit_disabled = patch.enabled == Some(false);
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
        // If bot QQ is already logged in and user just saved a valid whitelist, auto-enable seamlessly!
        if !explicit_disabled && !cfg.enabled && already_online && cfg.is_ready_to_start() {
            cfg.enabled = true;
            cfg = save_config(&service.store, &cfg).await?;
        }
        if cfg.enabled && cfg.is_ready_to_start() {
            if was_running || cfg.auto_start || already_online {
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
        let chosen = req
            .path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| Fault::invalid("请选择要导入的配置目录或 JSON 文件"))?;
        let (mut cfg, source_file) =
            tokio::task::spawn_blocking(move || import_config_from_path(&chosen))
                .await
                .map_err(Fault::internal)??;
        // Preserve already-configured allowed_users if importing a NapCat onebot11_<qq>.json that lacks them.
        if cfg.allowed_users.is_empty()
            && let Ok(existing) = load_config(&service.store).await
            && !existing.allowed_users.is_empty()
        {
            cfg.allowed_users = existing.allowed_users;
        }
        let saved = save_config(&service.store, &cfg).await?;
        if saved.enabled && saved.is_ready_to_start() {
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
                json!(source_file.to_string_lossy()),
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
            "start" => {
                let mut cfg = load_config(&service.store).await?;
                if !cfg.enabled {
                    cfg.enabled = true;
                    cfg = save_config(&service.store, &cfg).await?;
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
                let mut cfg = load_config(&service.store).await?;
                if cfg.enabled {
                    cfg.enabled = false;
                    save_config(&service.store, &cfg).await?;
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
                let cfg = load_config(&service.store).await?;
                let launch = self.launch_napcat_if_needed(&service.store, &cfg).await?;
                let mut status = self.status(&service.store).await?;
                if let Some(obj) = status.as_object_mut() {
                    obj.insert("napcat_launch".into(), launch);
                }
                Ok(status)
            }
            "prepare_login" => {
                self.start_zero_config_login(service.clone(), req.fresh)
                    .await?;
                self.status(&service.store).await
            }
            "refresh_qr" => {
                self.refresh_active_qr(&service.store).await?;
                self.status(&service.store).await
            }
            "cancel_login" => {
                self.cancel_active_login().await;
                self.status(&service.store).await
            }
            "send_test" => {
                let cfg = load_config(&service.store).await?;
                let target = self
                    .resolve_target_user(&service.store, &cfg, req.user_id.as_deref())
                    .await?;
                let text = req
                    .text
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("【Subwake QQ 总控桥接】连接测试成功！现在可以直接在这里给总控发消息。");
                let msg_id = self
                    .inner
                    .client
                    .send_private_text(&cfg.onebot_url, &cfg.onebot_token, &target, text)
                    .await?;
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
                    let _ = self.drain_outgoing_queue(&service.store, &cfg).await;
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
                let cfg = load_config(&service.store).await?;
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
                "action 仅支持 start, stop, check, start_napcat, prepare_login, refresh_qr, cancel_login, send_test, retry_uncertain, clear_uncertain, generate_napcat_config",
            )),
        }
    }

    pub(crate) async fn run_loop(self, service: Arc<Service>) {
        let _ = std::fs::create_dir_all(Self::outbox_dir(&service.store));
        let _ = std::fs::create_dir_all(Self::spool_dir(&service.store));
        if let Err(err) = recover_inflight_outgoing(&service.store).await {
            tracing::warn!(%err, "qq-bridge could not recover inflight outgoing rows");
        }

        if let Ok(cfg) = load_config(&service.store).await
            && cfg.enabled
            && cfg.auto_start
            && cfg.is_ready_to_start()
        {
            if cfg.auto_launch_napcat {
                if let Err(err) = self.launch_napcat_if_needed(&service.store, &cfg).await {
                    tracing::warn!(%err, "qq-bridge auto-launch NapCat failed");
                }
            }
            if let Err(err) = self.start_listener(service.clone()).await {
                tracing::warn!(%err, "qq-bridge auto-start listener failed");
                self.set_last_error(Some(err.message)).await;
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
                    if is_onebot_port_listening(&cfg.onebot_url).await {
                        let snap = self
                            .inner
                            .client
                            .probe(&cfg.onebot_url, &cfg.onebot_token)
                            .await;
                        self.inner.state.lock().await.last_probe = Some(snap);
                    } else {
                        let mut st = self.inner.state.lock().await;
                        if st.last_probe.as_ref().is_some_and(|p| p.reachable || p.online) {
                            st.last_probe = None;
                        }
                    }
                }
                if cfg.enabled {
                    if let Err(err) = self.collect_top_replies(&service.store, &cfg).await {
                        tracing::warn!(%err, "qq-bridge collect_top_replies failed");
                    }
                    if cfg.forward_approvals
                        && let Err(err) = self.collect_pending_approvals(&service.store, &cfg).await
                    {
                        tracing::warn!(%err, "qq-bridge collect_pending_approvals failed");
                    }
                    if let Err(err) = self.collect_agent_notices(&service.store, &cfg).await {
                        tracing::warn!(%err, "qq-bridge collect_agent_notices failed");
                    }
                    if let Err(err) = self.drain_outgoing_queue(&service.store, &cfg).await {
                        tracing::warn!(%err, "qq-bridge drain_outgoing_queue failed");
                    }
                    let is_running = self.inner.state.lock().await.running;
                    if is_running
                        && !cfg.allowed_users.is_empty()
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

    pub(crate) async fn start_listener(&self, service: Arc<Service>) -> Result<()> {
        let cfg = load_config(&service.store).await?;
        if cfg.allowed_users.is_empty() {
            return Err(Fault::invalid("启动前请至少配置一个白名单 QQ 号 (allowed_users)"));
        }
        if cfg.event_secret.trim().is_empty() {
            return Err(Fault::invalid("启动前请先配置或生成事件签名密钥 (event_secret)"));
        }

        ensure_top_watermark(&service.store).await?;
        self.stop_listener(&service.store).await?;

        let listener = TcpListener::bind(("127.0.0.1", cfg.listen_port))
            .await
            .map_err(|e| {
                Fault::conflict(format!(
                    "无法监听本地事件端口 127.0.0.1:{} ({e})，请检查是否已有其他桥接进程占用该端口",
                    cfg.listen_port
                ))
            })?;
        let bound_port = listener.local_addr().map_err(Fault::internal)?.port();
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
        if let Some(cancel) = self.inner.state.lock().await.login_cancel.take() {
            cancel.cancel();
        }
        let mut sess = self.inner.login_session.lock().await;
        sess.active = false;
        sess.phase = "idle".into();
        sess.qr_data_url = None;
        sess.error = None;
    }

    async fn start_zero_config_login(&self, service: Arc<Service>, fresh: bool) -> Result<()> {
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
            let cfg_clone = cfg.clone();
            let _ = tokio::task::spawn_blocking(move || {
                write_napcat_onebot_config(&cfg_clone, false)
            })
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
            let quick_uin = (!fresh && !cfg.qq_account.trim().is_empty())
                .then_some(cfg.qq_account.trim());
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
                match self.inner.webui.check_login_status(&active_webui, cred).await {
                    Ok(st) => {
                        if st.is_login {
                            self.finalize_logged_in_qq(&service, &runtime_dir, &active_webui, cred)
                                .await;
                            return;
                        }
                        let qr = read_qr_data_url(&runtime_dir, (!webui_alive).then_some(launch_time))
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
            } else if let Some((data_url, ts)) =
                read_qr_data_url(&runtime_dir, Some(launch_time))
            {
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
            // Write onebot11_<uin>.json AND live-push to running NapCat so OneBot starts immediately!
            let is_managed = runtime_dir == managed_runtime_dir(store);
            let cfg_clone = cfg.clone();
            let _ = tokio::task::spawn_blocking(move || {
                write_napcat_onebot_config(&cfg_clone, is_managed)
            })
            .await;
            let _ = self.inner.webui.push_ob11_config(webui, cred, &cfg).await;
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

        // If user already configured whitelist, auto-enable and start the bridge seamlessly!
        if !cfg.allowed_users.is_empty() {
            if !cfg.enabled {
                cfg.enabled = true;
                let _ = save_config(store, &cfg).await;
            }
            let _ = self.start_listener(service.clone()).await;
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
        let dir = effective_napcat_dir(store, cfg)
            .ok_or_else(|| Fault::invalid("尚未安装或配置 NapCat 目录，请点击「扫码登录小号」自动安装"))?;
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

    pub(crate) async fn proactive_send_text(
        &self,
        store: &Store,
        user_id: Option<&str>,
        text: &str,
    ) -> Result<Value> {
        let cfg = load_config(store).await?;
        if !cfg.enabled {
            return Err(Fault::conflict("QQ 总控桥接尚未启用"));
        }
        let target = self.resolve_target_user(store, &cfg, user_id).await?;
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
            })
            .collect();
        let count = drafts.len();
        enqueue_outgoing(store, drafts).await?;
        let delivered = self.drain_outgoing_queue(store, &cfg).await?;
        Ok(json!({
            "ok": true,
            "user_id": target,
            "queued_parts": count,
            "sent_now": delivered.sent,
            "uncertain_now": delivered.uncertain
        }))
    }

    pub(crate) async fn proactive_send_media(
        &self,
        store: &Store,
        kind: &str,
        user_id: Option<&str>,
        raw_path: &str,
        caption: Option<&str>,
    ) -> Result<Value> {
        let cfg = load_config(store).await?;
        if !cfg.enabled {
            return Err(Fault::conflict("QQ 总控桥接尚未启用"));
        }
        let target = self.resolve_target_user(store, &cfg, user_id).await?;
        let allowed_roots = allowed_send_roots(store, &cfg).await?;
        let spool_dir = Self::spool_dir(store);
        let max_bytes = (cfg.max_attachment_mb.clamp(1, 200) as u64) * 1024 * 1024;
        let path_buf = PathBuf::from(raw_path.trim());
        let kind_owned = kind.to_owned();
        let spooled = tokio::task::spawn_blocking(move || {
            freeze_outbound_file(&path_buf, &kind_owned, &allowed_roots, &spool_dir, max_bytes)
        })
        .await
        .map_err(Fault::internal)??;

        let batch = id();
        let mut drafts = Vec::new();
        if let Some(cap) = caption.map(str::trim).filter(|s| !s.is_empty()) {
            for (idx, part) in chunk_text(cap, MAX_TEXT_CHUNK_CHARS).into_iter().enumerate() {
                drafts.push(OutgoingDraft {
                    dedup_key: format!("tool:{batch}:cap:{idx}"),
                    qq_user: target.clone(),
                    kind: "text".into(),
                    text_content: Some(part),
                    file_path: None,
                    display_name: None,
                    source_seq: None,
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
        });
        enqueue_outgoing(store, drafts).await?;
        let delivered = self.drain_outgoing_queue(store, &cfg).await?;
        Ok(json!({
            "ok": true,
            "user_id": target,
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

        let allowed_roots = allowed_send_roots(store, cfg).await?;
        let spool_dir = Self::spool_dir(store);
        let max_bytes = (cfg.max_attachment_mb.clamp(1, 200) as u64) * 1024 * 1024;

        let mut last_seq = watermark;
        for msg in messages {
            if let Some(rid) = msg.run_id.as_deref() {
                let run_meta: Option<(String, i64, Option<String>)> = sqlx::query_as(
                    "SELECT state, silent, wakeup_cause FROM runs WHERE id = ?",
                )
                .bind(rid)
                .fetch_optional(&store.pool)
                .await?;
                if let Some((state, silent, wakeup_cause)) = run_meta {
                    if silent != 0 {
                        last_seq = msg.seq;
                        continue;
                    }
                    if crate::store::responsibilities::is_scheduled_wakeup_cause(
                        wakeup_cause.as_deref(),
                    ) && !matches!(
                        state.as_str(),
                        "succeeded" | "failed" | "cancelled" | "waiting_approval"
                    ) {
                        // Wait until scheduled run finishes so silent heartbeats never leak intermediate text.
                        break;
                    }
                }
            }
            last_seq = msg.seq;
            let Item::Assistant { text, .. } = msg.item else {
                continue;
            };
            if text.trim().is_empty()
                || crate::store::responsibilities::is_silent_reply(&text)
            {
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

            let (cleaned_text, raw_directives) = extract_outbound_directives(&text);
            let directives = dedup_directives(raw_directives);

            let mut drafts = Vec::new();
            let mut warnings = Vec::new();
            let mut spooled_items = Vec::new();

            for directive in directives.into_iter().take(cfg.max_attachments as usize) {
                let src = PathBuf::from(&directive.path);
                let kind = directive.kind.clone();
                let roots = allowed_roots.clone();
                let spool = spool_dir.clone();
                let res = tokio::task::spawn_blocking(move || {
                    freeze_outbound_file(&src, &kind, &roots, &spool, max_bytes)
                })
                .await
                .map_err(Fault::internal)?;
                match res {
                    Ok(item) => spooled_items.push(item),
                    Err(err) => warnings.push(format!("(附件未发送: {})", err.message)),
                }
            }

            let final_text = if warnings.is_empty() {
                cleaned_text
            } else if cleaned_text.is_empty() {
                warnings.join("\n")
            } else {
                format!("{cleaned_text}\n\n{}", warnings.join("\n"))
            };

            let mut part_idx = 0usize;
            for chunk in chunk_text(&final_text, MAX_TEXT_CHUNK_CHARS) {
                drafts.push(OutgoingDraft {
                    dedup_key: format!("top_msg:{}:part:{part_idx}", msg.seq),
                    qq_user: qq_user.clone(),
                    kind: "text".into(),
                    text_content: Some(chunk),
                    file_path: None,
                    display_name: None,
                    source_seq: Some(msg.seq),
                });
                part_idx += 1;
            }
            for item in spooled_items {
                drafts.push(OutgoingDraft {
                    dedup_key: format!("top_msg:{}:part:{part_idx}", msg.seq),
                    qq_user: qq_user.clone(),
                    kind: item.kind,
                    text_content: None,
                    file_path: Some(item.spool_path.to_string_lossy().into_owned()),
                    display_name: Some(item.display_name),
                    source_seq: Some(msg.seq),
                });
                part_idx += 1;
            }
            if !drafts.is_empty() {
                enqueue_outgoing(store, drafts).await?;
            }
        }

        if last_seq > watermark {
            state_set(store, "top_watermark_seq", &last_seq.to_string()).await?;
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
            && cfg.allowed_users.iter().any(|u| u == &user)
        {
            return Ok(Some(user));
        }
        if let Some(last) = state_get(store, "last_active_qq_user").await?
            && cfg.allowed_users.iter().any(|u| u == &last)
        {
            return Ok(Some(last));
        }
        Ok(cfg.allowed_users.first().cloned())
    }

    async fn collect_pending_approvals(&self, store: &Store, cfg: &QqBridgeConfig) -> Result<()> {
        if cfg.allowed_users.is_empty() {
            return Ok(());
        }
        let pending = store.approvals(true).await?;
        for entry in pending {
            let Some(approval_id) = entry.get("id").and_then(Value::as_str) else {
                continue;
            };
            let state_key = format!("notified_approval:{approval_id}");
            if state_get(store, &state_key).await?.is_some() {
                continue;
            }
            let run_id = entry.get("run_id").and_then(Value::as_str);
            let Some(qq_user) = self.target_for_run(store, cfg, run_id).await? else {
                continue;
            };
            let detail = entry.get("detail").unwrap_or(&Value::Null);
            let kind = detail.get("kind").and_then(Value::as_str).unwrap_or("permission");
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
                    .unwrap_or("总控需要你的确认或补充信息。");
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
                format!(
                    "【Subwake 审批请求】\n工具：{}\n详情：{}\n\n编号：{}\n回复「同意」或「/approve {}」批准；回复「拒绝」或「/deny {}」拒绝。",
                    tool, summary, short_id, short_id, short_id
                )
            };

            state_set(store, &state_key, "1").await?;
            enqueue_outgoing(
                store,
                vec![OutgoingDraft {
                    dedup_key: format!("approval_card:{approval_id}"),
                    qq_user,
                    kind: "text".into(),
                    text_content: Some(card),
                    file_path: None,
                    display_name: None,
                    source_seq: None,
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
                }],
            )
            .await?;
        }
        Ok(())
    }

    pub(crate) async fn drain_outgoing_queue(
        &self,
        store: &Store,
        cfg: &QqBridgeConfig,
    ) -> Result<DrainSummary> {
        let _guard = self.inner.drain_lock.lock().await;
        let mut summary = DrainSummary::default();
        for _ in 0..32 {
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
                        .send_private_image(
                            &cfg.onebot_url,
                            &cfg.onebot_token,
                            &item.qq_user,
                            path,
                        )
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
        for qq_user in &cfg.allowed_users {
            let key = format!("recovery_since:{qq_user}");
            let since: i64 = match state_get(&service.store, &key).await? {
                Some(v) => v.parse::<i64>().unwrap_or(now_secs - 5),
                None => {
                    // First start: anchor at now - 5s so we never replay old historical chats.
                    state_set(&service.store, &key, &(now_secs - 5).to_string()).await?;
                    now_secs - 5
                }
            };
            let Ok(messages) = self
                .inner
                .client
                .get_friend_msg_history(&cfg.onebot_url, &cfg.onebot_token, qq_user, 40)
                .await
            else {
                continue;
            };
            let mut max_seen = since;
            for mut event in messages {
                let msg_time = event.get("time").and_then(Value::as_i64).unwrap_or(0);
                if msg_time <= since {
                    continue;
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
                let _ = ingest_onebot_event(service.clone(), cfg, event, true).await;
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
    let sig = headers
        .get("x-signature")
        .and_then(|v| v.to_str().ok());
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok());
    if !verify_event_auth(&cfg.event_secret, &body, sig, auth) {
        return StatusCode::FORBIDDEN;
    }
    let Ok(event) = serde_json::from_slice::<Value>(&body) else {
        return StatusCode::BAD_REQUEST;
    };
    if let Err(err) = ingest_onebot_event(service, &cfg, event, false).await {
        tracing::warn!(%err, "qq-bridge failed to ingest OneBot event");
    }
    StatusCode::NO_CONTENT
}

async fn ingest_onebot_event(
    service: Arc<Service>,
    cfg: &QqBridgeConfig,
    event: Value,
    inline: bool,
) -> Result<()> {
    let post_type = event.get("post_type").and_then(Value::as_str).unwrap_or("");
    let message_type = event
        .get("message_type")
        .and_then(Value::as_str)
        .unwrap_or("");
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
    if !cfg.allowed_users.iter().any(|allowed| allowed == &user_id) {
        return Ok(());
    }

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

    let inserted = record_incoming_if_new(
        &service.store,
        &dedup_key,
        &user_id,
        message_id.as_deref(),
        &preview,
        &attachments_json,
    )
    .await?;
    if !inserted {
        return Ok(());
    }

    // Advance recovery checkpoint for this user if message has a timestamp.
    if let Some(msg_time) = event.get("time").and_then(Value::as_i64)
        && msg_time > 0
    {
        let key = format!("recovery_since:{user_id}");
        let prev = state_get(&service.store, &key)
            .await?
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0);
        if msg_time > prev {
            let _ = state_set(&service.store, &key, &msg_time.to_string()).await;
        }
    }

    let sender_nick = event
        .pointer("/sender/card")
        .or_else(|| event.pointer("/sender/nickname"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let cfg_owned = cfg.clone();
    if inline {
        process_incoming_message(service, cfg_owned, dedup_key, user_id, sender_nick, parsed)
            .await;
    } else {
        tokio::spawn(async move {
            process_incoming_message(service, cfg_owned, dedup_key, user_id, sender_nick, parsed)
                .await;
        });
    }
    Ok(())
}

async fn process_incoming_message(
    service: Arc<Service>,
    cfg: QqBridgeConfig,
    dedup_key: String,
    qq_user: String,
    sender_nick: Option<String>,
    parsed: super::media::ParsedIncomingMessage,
) {
    let store = &service.store;
    let _ = state_set(store, "last_active_qq_user", &qq_user).await;

    // 1. Slash commands & pending approval/question shortcuts (when no media attached).
    if parsed.media.is_empty() {
        if let Some((action, reply)) = try_handle_command_or_approval(
            &service,
            &cfg,
            &qq_user,
            &parsed.text,
            &dedup_key,
        )
        .await
        {
            let _ = update_incoming_outcome(store, &dedup_key, &action, None, "handled", None).await;
            if let Some(reply_text) = reply {
                let _ = enqueue_outgoing(
                    store,
                    vec![OutgoingDraft {
                        dedup_key: format!("reply:{dedup_key}"),
                        qq_user: qq_user.clone(),
                        kind: "text".into(),
                        text_content: Some(reply_text),
                        file_path: None,
                        display_name: None,
                        source_seq: None,
                    }],
                )
                .await;
                service.qq_bridge.inner.wake.notify_waiters();
            }
            return;
        }
    }

    // 2. Download attachments safely (into inbox/ + native Subwake files for multimodal input).
    let mut attached_file_ids: Vec<String> = Vec::new();
    let mut attached_bytes = 0usize;
    let mut disk_only_paths: Vec<String> = Vec::new();
    let mut media_notes: Vec<String> = Vec::new();

    let max_bytes = (cfg.max_attachment_mb.clamp(1, 200) as usize) * 1024 * 1024;
    let inbox_dir = QqBridge::inbox_dir(store, &qq_user);
    let dedup_prefix = &digest(dedup_key.as_bytes())[..10];

    for (idx, item) in parsed
        .media
        .iter()
        .take(cfg.max_attachments as usize)
        .enumerate()
    {
        match fetch_incoming_media(&service.qq_bridge.inner.client, &cfg, item, max_bytes).await {
            Ok((bytes, raw_name)) => {
                let mut name = safe_filename(
                    &raw_name,
                    if item.kind == "image" {
                        "qq_image.png"
                    } else {
                        "qq_file.bin"
                    },
                );
                if item.kind == "image"
                    && let Some(ext) = detect_image_ext(&bytes)
                    && !name.to_ascii_lowercase().ends_with(&format!(".{ext}"))
                {
                    let stem = Path::new(&name)
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or("qq_image");
                    name = format!("{stem}.{ext}");
                }
                let _ = std::fs::create_dir_all(&inbox_dir);
                let disk_path = inbox_dir.join(format!("{dedup_prefix}_{idx}_{name}"));
                let _ = std::fs::write(&disk_path, &bytes);

                if attached_file_ids.len() < MAX_ATTACH_FILES_IN_RUN
                    && attached_bytes + bytes.len() <= ATTACH_STORE_BUDGET
                {
                    match store
                        .store_file("top", None, name.clone(), None, bytes)
                        .await
                    {
                        Ok(stored) => {
                            attached_bytes += stored.bytes as usize;
                            attached_file_ids.push(stored.id);
                        }
                        Err(err) => {
                            disk_only_paths.push(disk_path.to_string_lossy().into_owned());
                            media_notes.push(format!("附件 {name} 已保存到磁盘（未能内联: {}）", err.message));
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

    // 3. Build natural Coordinator prompt text.
    let sender_label = match sender_nick {
        Some(nick) => format!("{nick}({qq_user})"),
        None => qq_user.clone(),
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

    let request_id = format!("qq:{}", &digest(dedup_key.as_bytes())[..32]);
    let input = Input {
        text: prompt_text,
        files: attached_file_ids,
    };

    // 4. Steer active top run if possible; otherwise submit a new run on top.
    let active_run: Option<Run> = sqlx::query_as(
        "SELECT * FROM runs
         WHERE chat_id = 'top'
           AND state IN ('queued', 'running', 'waiting_workers')
           AND cancel_requested = 0
         ORDER BY seq DESC LIMIT 1",
    )
    .fetch_optional(&store.pool)
    .await
    .ok()
    .flatten();

    if let Some(active) = active_run {
        if let Ok(run) = store.steer(&active.id, &request_id, input.clone()).await {
            let _ = state_set(store, &format!("run_target:{}", run.id), &qq_user).await;
            let _ = update_incoming_outcome(
                store,
                &dedup_key,
                "steer",
                Some(&run.id),
                "submitted",
                None,
            )
            .await;
            return;
        }
    }

    let submission = Submission {
        request_id,
        input,
        model_id: None,
        effort: None,
        max_steps: None,
    };
    match store.submit("top", submission).await {
        Ok(run) => {
            let _ = state_set(store, &format!("run_target:{}", run.id), &qq_user).await;
            let _ = update_incoming_outcome(
                store,
                &dedup_key,
                "chat",
                Some(&run.id),
                "submitted",
                None,
            )
            .await;
        }
        Err(err) => {
            let _ = update_incoming_outcome(
                store,
                &dedup_key,
                "chat",
                None,
                "failed",
                Some(&err.message),
            )
            .await;
            let _ = enqueue_outgoing(
                store,
                vec![OutgoingDraft {
                    dedup_key: format!("err:{dedup_key}"),
                    qq_user,
                    kind: "text".into(),
                    text_content: Some(format!("Subwake 总控未能接收此消息：{}", err.message)),
                    file_path: None,
                    display_name: None,
                    source_seq: None,
                }],
            )
            .await;
            service.qq_bridge.inner.wake.notify_waiters();
        }
    }
}

async fn try_handle_command_or_approval(
    service: &Arc<Service>,
    cfg: &QqBridgeConfig,
    qq_user: &str,
    raw_text: &str,
    _dedup_key: &str,
) -> Option<(String, Option<String>)> {
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();

    // Slash commands
    if matches!(lower.as_str(), "/help" | "/qq-help") {
        return Some((
            "command".into(),
            Some(
                "【Subwake QQ 总控指令】\n\
                 - 直接发文字/图片/文件：对话总控并同步处理\n\
                 - /status：查看总控当前运行与待审批状态\n\
                 - /cancel：取消总控正在执行的回合\n\
                 - 同意 / 拒绝（或 /approve /deny）：处理待审批请求\n\
                 - /answer <编号> <回答>：回答指定待确认问题"
                    .into(),
            ),
        ));
    }

    if matches!(lower.as_str(), "/status" | "/qq-status") {
        let active_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM runs WHERE state IN ('queued','running','waiting_workers','waiting_approval')",
        )
        .fetch_one(&service.store.pool)
        .await
        .unwrap_or(0);
        let pending_approvals = service
            .store
            .approvals(true)
            .await
            .map(|v| v.len())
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
        return Some((
            "command".into(),
            Some(format!(
                "【{name} 状态】\n总控最近回合：{}\n全部活跃运行：{active_count}\n待处理审批/询问：{pending_approvals}",
                top_state.as_deref().unwrap_or("空闲")
            )),
        ));
    }

    if matches!(lower.as_str(), "/cancel" | "/stop") {
        let active: Option<Run> = sqlx::query_as(
            "SELECT * FROM runs
             WHERE chat_id = 'top'
               AND state IN ('queued','running','waiting_workers','waiting_approval')
               AND cancel_requested = 0
             ORDER BY seq DESC LIMIT 1",
        )
        .fetch_optional(&service.store.pool)
        .await
        .ok()
        .flatten();
        if let Some(run) = active {
            let reply = match service.cancel(&run.id).await {
                Ok(_) => "已请求取消总控当前正在执行的回合。".into(),
                Err(err) => format!("取消失败：{}", err.message),
            };
            return Some(("command".into(), Some(reply)));
        }
        return Some(("command".into(), Some("当前总控没有正在执行的回合。".into())));
    }

    if !cfg.forward_approvals {
        return None;
    }

    let pending = service.store.approvals(true).await.ok()?;
    if pending.is_empty() {
        return None;
    }

    // Explicit /approve [prefix] or /deny [prefix]
    if let Some(rest) = strip_cmd_prefix(trimmed, "/approve") {
        return Some(resolve_permission_via_qq(service, &pending, rest, true, qq_user).await);
    }
    if let Some(rest) = strip_cmd_prefix(trimmed, "/deny") {
        return Some(resolve_permission_via_qq(service, &pending, rest, false, qq_user).await);
    }

    // Explicit /answer <prefix> <answer>
    if let Some(rest) = strip_cmd_prefix(trimmed, "/answer") {
        let mut parts = rest.splitn(2, char::is_whitespace);
        let prefix = parts.next().unwrap_or("").trim();
        let answer_text = parts.next().unwrap_or("").trim();
        if prefix.is_empty() || answer_text.is_empty() {
            return Some((
                "question".into(),
                Some("用法：/answer <编号前缀> <你的回答>".into()),
            ));
        }
        let target = find_approval_by_kind_and_prefix(&pending, "question", Some(prefix));
        if let Some(entry) = target
            && let Some(aid) = entry.get("id").and_then(Value::as_str)
        {
            match service.store.answer(aid, answer_text).await {
                Ok(run) => {
                    let _ = state_set(
                        &service.store,
                        &format!("run_target:{}", run.id),
                        qq_user,
                    )
                    .await;
                    let short = &aid[..aid.len().min(8)];
                    return Some((
                        "question".into(),
                        Some(format!("已提交对询问 {short} 的回答，任务已继续。")),
                    ));
                }
                Err(err) => {
                    return Some((
                        "question".into(),
                        Some(format!("回答提交失败：{}", err.message)),
                    ));
                }
            }
        }
        return Some((
            "question".into(),
            Some(format!("未找到编号前缀为 {prefix} 的待回答询问。")),
        ));
    }

    // Natural short words for pending permission approval
    let is_yes = matches!(
        lower.as_str(),
        "同意" | "批准" | "允许" | "确认" | "通过" | "好的" | "ok" | "yes" | "y"
    );
    let is_no = matches!(
        lower.as_str(),
        "拒绝" | "不同意" | "不允许" | "否" | "no" | "n"
    );
    if is_yes || is_no {
        if find_approval_by_kind_and_prefix(&pending, "permission", None).is_some() {
            return Some(resolve_permission_via_qq(service, &pending, "", is_yes, qq_user).await);
        }
    }

    // Natural plain reply to a pending ask_user question on `top`
    if !trimmed.starts_with('/') {
        let top_question = pending.iter().find(|entry| {
            entry.get("chat_id").and_then(Value::as_str) == Some("top")
                && entry.pointer("/detail/kind").and_then(Value::as_str) == Some("question")
        });
        if let Some(entry) = top_question
            && let Some(aid) = entry.get("id").and_then(Value::as_str)
        {
            // Support quick numeric option selection ("1", "2", ...) for structured ask_user cards.
            let resolved_answer = trimmed
                .parse::<usize>()
                .ok()
                .filter(|&n| n >= 1)
                .and_then(|n| {
                    entry
                        .pointer("/detail/options")
                        .and_then(Value::as_array)
                        .and_then(|opts| opts.get(n - 1))
                        .and_then(Value::as_str)
                })
                .unwrap_or(trimmed);
            match service.store.answer(aid, resolved_answer).await {
                Ok(run) => {
                    let _ = state_set(
                        &service.store,
                        &format!("run_target:{}", run.id),
                        qq_user,
                    )
                    .await;
                    return Some(("question".into(), None));
                }
                Err(err) => {
                    return Some((
                        "question".into(),
                        Some(format!("回答提交失败：{}", err.message)),
                    ));
                }
            }
        }
    }

    None
}

async fn resolve_permission_via_qq(
    service: &Arc<Service>,
    pending: &[Value],
    prefix: &str,
    allow: bool,
    qq_user: &str,
) -> (String, Option<String>) {
    let prefix_opt = (!prefix.trim().is_empty()).then_some(prefix.trim());
    let Some(entry) = find_approval_by_kind_and_prefix(pending, "permission", prefix_opt) else {
        return (
            "approval".into(),
            Some("未找到匹配的待审批请求（可能已被处理）。".into()),
        );
    };
    let Some(aid) = entry.get("id").and_then(Value::as_str) else {
        return ("approval".into(), Some("审批记录异常。".into()));
    };
    let short = &aid[..aid.len().min(8)];
    match service.store.decide(aid, allow).await {
        Ok(run) => {
            let _ = state_set(&service.store, &format!("run_target:{}", run.id), qq_user).await;
            let verb = if allow {
                "已批准审批"
            } else {
                "已拒绝审批"
            };
            (
                "approval".into(),
                Some(format!("{verb} {short}，总控已继续处理。")),
            )
        }
        Err(err) => (
            "approval".into(),
            Some(format!("处理审批 {short} 失败：{}", err.message)),
        ),
    }
}

fn find_approval_by_kind_and_prefix<'a>(
    pending: &'a [Value],
    kind: &str,
    prefix: Option<&str>,
) -> Option<&'a Value> {
    pending.iter().find(|entry| {
        if entry.pointer("/detail/kind").and_then(Value::as_str) != Some(kind) {
            return false;
        }
        if let Some(p) = prefix {
            let p_lower = p.to_ascii_lowercase();
            entry
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id_val| id_val.to_ascii_lowercase().starts_with(&p_lower))
        } else {
            true
        }
    })
}

fn strip_cmd_prefix<'a>(text: &'a str, cmd: &str) -> Option<&'a str> {
    let lower = text.to_ascii_lowercase();
    if lower == cmd {
        return Some("");
    }
    if lower.starts_with(cmd) {
        let rest = &text[cmd.len()..];
        if rest.starts_with(char::is_whitespace) {
            return Some(rest.trim());
        }
    }
    None
}

async fn fetch_incoming_media(
    client: &OneBotClient,
    cfg: &QqBridgeConfig,
    item: &super::media::IncomingSegmentMedia,
    max_bytes: usize,
) -> Result<(Vec<u8>, String)> {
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
        if path.is_file() {
            let meta = std::fs::metadata(path).map_err(Fault::internal)?;
            if meta.len() as usize > max_bytes {
                return Err(Fault::invalid("QQ 附件体积超过上限"));
            }
            let bytes = std::fs::read(path).map_err(Fault::internal)?;
            if resolved_name.is_empty()
                && let Some(n) = path.file_name().and_then(|s| s.to_str())
            {
                resolved_name = n.to_owned();
            }
            return Ok((bytes, resolved_name));
        }
    }

    if let Some(url) = fallback_url {
        let bytes = client.download_media_bounded(&url, max_bytes).await?;
        return Ok((bytes, resolved_name));
    }

    Err(Fault::missing("OneBot 未返回可用本地路径或下载链接"))
}

fn json_id(val: Option<&Value>) -> Option<String> {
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
