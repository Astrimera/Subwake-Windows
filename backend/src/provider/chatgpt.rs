mod identity;
pub(super) mod plan;
mod session;
pub(super) use plan::{plan_error, prepare_plan_request};

use super::{
    model_config::{ModelAuth, ModelSpec, Wire},
    registry::{Model, select_models},
    secret,
};
use crate::error::{Fault, Result};
use crate::store::{Store, emit};
use crate::types::{id, nonempty, now};
use axum::{
    Router,
    extract::{Query, State},
    http::{StatusCode, header},
    response::{Html, IntoResponse},
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

pub const DEFAULT_ISSUER: &str = "https://auth.openai.com";
pub const DEFAULT_API_BASE: &str = identity::RESOURCE;
const LOGIN_TTL_MS: i64 = 10 * 60 * 1000;

fn loopback_override(env_name: &str) -> Option<String> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let raw = std::env::var(env_name).ok()?;
    let trimmed = raw.trim().trim_end_matches('/');
    let url = Url::parse(trimmed).ok()?;
    if url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
    {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

pub fn issuer_base() -> String {
    loopback_override("SUBWAKE_TEST_CHATGPT_ISSUER").unwrap_or_else(|| DEFAULT_ISSUER.to_owned())
}

pub fn api_base() -> String {
    loopback_override("SUBWAKE_TEST_CHATGPT_API_BASE")
        .unwrap_or_else(|| DEFAULT_API_BASE.to_owned())
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct LoginOptions {
    pub account_id: Option<String>,
    pub consent: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct LoginStart {
    pub authorization_url: String,
    pub expires_at: i64,
    pub callback_port: u16,
}

#[derive(Clone)]
pub struct ChatgptAccess {
    // Probes and background requests can run without a chat Store argument.
    pub(super) session_store: Store,
    // Only a run-bound request may offer a retry on account change.
    run_id: Option<String>,
    pub row_id: String,
    pub access_token: String,
    pub generation: String,
}

#[derive(Clone)]
struct PendingLogin {
    exchanging: bool,
    selection: String,
    state: String,
    verifier: String,
    redirect_uri: String,
    profile_id: String,
    client_id: Option<String>,
    nonce: String,
    expires_at: i64,
    cancel: CancellationToken,
}

#[derive(Clone)]
pub struct Broker {
    pending: Arc<Mutex<Option<PendingLogin>>>,
}

impl Default for Broker {
    fn default() -> Self {
        Self::new()
    }
}

impl Broker {
    pub fn new() -> Self {
        Self {
            pending: Arc::new(Mutex::new(None)),
        }
    }

    pub async fn pending_expires_at(&self) -> Option<i64> {
        let mut guard = self.pending.lock().await;
        if let Some(active) = guard.as_ref() {
            if active.expires_at > now() && !active.cancel.is_cancelled() {
                return Some(active.expires_at);
            }
            active.cancel.cancel();
            *guard = None;
        }
        None
    }

    pub async fn cancel_login(&self, store: &Store) -> Result<Value> {
        self.cancel_matching_login(store, None).await
    }

    async fn cancel_matching_login(&self, store: &Store, state: Option<&str>) -> Result<Value> {
        let had_pending = {
            let mut guard = self.pending.lock().await;
            if state.is_some_and(|expected| guard.as_ref().is_none_or(|p| p.state != expected)) {
                return Ok(json!({"ok":true}));
            }
            if let Some(active) = guard.take() {
                active.cancel.cancel();
                true
            } else {
                false
            }
        };
        if had_pending {
            let mut tx = store.write().await?;
            emit(
                &mut tx,
                "auth.chatgpt_changed",
                json!({"status":"disconnected","cancelled":true}),
            )
            .await?;
            store.commit(tx).await?;
        }
        Ok(json!({"ok":true}))
    }

    pub async fn start_login(
        &self,
        store: Store,
        client: Client,
        options: LoginOptions,
    ) -> Result<LoginStart> {
        if !cfg!(windows) {
            return Err(Fault::invalid(
                "ChatGPT credential storage requires Windows DPAPI",
            ));
        }
        // Cancel any previous pending login listener so callback port is released cleanly.
        let mut slot = self.pending.lock().await;
        if let Some(old) = slot.take() {
            old.cancel.cancel();
        }

        let sign_in = store.plan_login_target(options).await?;
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(Fault::internal)?;
        let nonce = format!("{}{}", id(), id());
        let callback_port = listener.local_addr().map_err(Fault::internal)?.port();
        let redirect_uri = format!("http://127.0.0.1:{callback_port}/auth/callback");
        let issuer = issuer_base();
        let state = format!("{}{}", id(), id());
        let verifier = format!("{}{}", id(), id());
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let expires_at = now() + LOGIN_TTL_MS;

        let mut auth_url = Url::parse(&format!("{issuer}/api/accounts/authorize"))
            .map_err(|_| Fault::internal("invalid ChatGPT authorization URL"))?;
        auth_url
            .query_pairs_mut()
            .append_pair(
                "client_id",
                sign_in.client_id.as_deref().unwrap_or(identity::NEW_CLIENT),
            )
            .append_pair("ext_agent_host_id", &sign_in.host)
            .append_pair("scope", identity::SCOPES)
            .append_pair("resource", identity::RESOURCE)
            .append_pair("nonce", &nonce)
            .append_pair("response_type", "code")
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", &state);
        if sign_in.client_id.is_none() {
            auth_url
                .query_pairs_mut()
                .append_pair("agent_name_hint", "Subwake");
        }
        if sign_in.consent {
            auth_url.query_pairs_mut().append_pair("prompt", "consent");
        }
        // Never pass ID token hints through IPC, the renderer, or command lines.
        // A one-time loopback hop keeps returning sign-in inside the system browser.
        let (launch_url, continuation) = if let Some(hint) = sign_in.hint {
            auth_url
                .query_pairs_mut()
                .append_pair("id_token_hint", &hint);
            let key = format!("{}{}", id(), id());
            (
                format!("http://127.0.0.1:{callback_port}/auth/continue?key={key}"),
                Some((key, auth_url.to_string())),
            )
        } else {
            (auth_url.to_string(), None)
        };

        let cancel = CancellationToken::new();
        {
            let mut tx = store.write().await?;
            session::require_selection(&mut tx, &sign_in.selection).await?;
            emit(
                &mut tx,
                "auth.chatgpt_changed",
                json!({"status":"pending","expires_at":expires_at}),
            )
            .await?;
            store.commit(tx).await?;
        }

        *slot = Some(PendingLogin {
            exchanging: false,
            selection: sign_in.selection,
            state: state.clone(),
            verifier,
            redirect_uri,
            profile_id: sign_in.id,
            client_id: sign_in.client_id,
            nonce,
            expires_at,
            cancel: cancel.clone(),
        });
        drop(slot);

        let callback_state = CallbackState {
            broker: self.clone(),
            store: store.clone(),
            client,
            expected_state: state,
            continuation: Arc::new(Mutex::new(continuation)),
        };
        let app = Router::new()
            .route("/auth/callback", get(handle_oauth_callback))
            .route("/auth/continue", get(continue_sign_in))
            .with_state(callback_state);

        let timeout_cancel = cancel.clone();
        let pending_ref = self.pending.clone();
        let store_for_expiry = store;
        tokio::spawn(async move {
            tokio::select! {
                _ = timeout_cancel.cancelled() => {},
                _ = tokio::time::sleep(Duration::from_millis(LOGIN_TTL_MS as u64)) => {
                    timeout_cancel.cancel();
                    let mut guard = pending_ref.lock().await;
                    if guard.as_ref().is_some_and(|p| p.cancel.is_cancelled()) {
                        *guard = None;
                    }
                    if let Ok(mut tx) = store_for_expiry.write().await {
                        let _ = emit(&mut tx, "auth.chatgpt_changed", json!({"status":"expired"})).await;
                        let _ = store_for_expiry.commit(tx).await;
                    }
                }
            }
        });

        tokio::spawn(async move {
            let server = axum::serve(listener, app).with_graceful_shutdown(async move {
                cancel.cancelled().await;
            });
            if let Err(err) = server.await {
                tracing::warn!(%err, "ChatGPT OAuth callback listener stopped with error");
            }
        });

        Ok(LoginStart {
            authorization_url: launch_url,
            expires_at,
            callback_port,
        })
    }

    async fn claim_pending(&self, supplied_state: &str) -> Result<PendingLogin> {
        let mut guard = self.pending.lock().await;
        let Some(active) = guard.as_mut() else {
            return Err(Fault::invalid("no active ChatGPT sign-in session"));
        };
        if active.expires_at <= now() {
            if let Some(expired) = guard.take() {
                expired.cancel.cancel();
            }
            return Err(Fault::invalid("ChatGPT sign-in session expired"));
        }
        if !bool::from(active.state.as_bytes().ct_eq(supplied_state.as_bytes())) {
            return Err(Fault::invalid("ChatGPT OAuth state mismatch"));
        }
        if active.exchanging {
            return Err(Fault::conflict("sign-in callback already received"));
        }
        active.exchanging = true;
        Ok(active.clone())
    }
}

#[derive(Clone)]
struct CallbackState {
    broker: Broker,
    store: Store,
    client: Client,
    expected_state: String,
    continuation: Arc<Mutex<Option<(String, String)>>>,
}

#[derive(Deserialize)]
struct ContinueQuery {
    key: String,
}

async fn continue_sign_in(
    State(ctx): State<CallbackState>,
    Query(query): Query<ContinueQuery>,
) -> axum::response::Response {
    let mut slot = ctx.continuation.lock().await;
    if !slot
        .as_ref()
        .is_some_and(|(key, _)| bool::from(key.as_bytes().ct_eq(query.key.as_bytes())))
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let (_, url) = slot.take().expect("validated sign-in redirect");
    (
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
        ],
        axum::response::Redirect::to(&url),
    )
        .into_response()
}

#[derive(Deserialize)]
struct OAuthCallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    client_id: Option<String>,
    iss: Option<String>,
}

fn registration_id(saved: Option<&str>, supplied: Option<&str>) -> Result<String> {
    if let Some(old) = saved {
        if supplied.is_some_and(|s| s != old) {
            return Err(Fault::invalid(
                "The returned registration does not match this profile.",
            ));
        }
        return Ok(old.to_owned());
    }
    supplied
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 256
                && *s != identity::NEW_CLIENT
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-._~".contains(&c))
        })
        .map(str::to_owned)
        .ok_or_else(|| Fault::invalid("ChatGPT did not issue a registration."))
}

async fn finish_login(
    ctx: &CallbackState,
    pending: &PendingLogin,
    query: OAuthCallbackQuery,
) -> Result<bool> {
    if query.error.is_some() || query.iss.as_ref().is_some_and(|s| s != &issuer_base()) {
        return Err(Fault::invalid("ChatGPT sign-in was not approved."));
    }
    let code = query
        .code
        .filter(|v| !v.is_empty())
        .ok_or_else(|| Fault::invalid("Missing authorization code"))?;
    let client_id = registration_id(pending.client_id.as_deref(), query.client_id.as_deref())?;
    ctx.store
        .remember_plan_registration(pending, &client_id)
        .await?;
    let verified = identity::exchange(&ctx.client, pending, &client_id, &code).await?;
    let allowed = verified.grant.permitted();
    let mut slot = ctx.broker.pending.lock().await;
    if slot.as_ref().is_none_or(|p| {
        p.state != pending.state || p.cancel.is_cancelled() || p.expires_at <= now()
    }) {
        return Err(Fault::conflict("Sign-in expired or was cancelled"));
    }
    ctx.store.save_plan_login(pending, verified).await?;
    *slot = None;
    Ok(allowed)
}

async fn handle_oauth_callback(
    State(ctx): State<CallbackState>,
    Query(query): Query<OAuthCallbackQuery>,
) -> impl IntoResponse {
    let headers = [
        (header::CACHE_CONTROL, "no-store"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    ];
    let failed = |message: &str| {
        (
            StatusCode::BAD_REQUEST,
            headers.clone(),
            Html(callback_html(false, "登录未完成", &escape_html(message))),
        )
    };
    let state = query.state.as_deref().unwrap_or_default();
    if !bool::from(state.as_bytes().ct_eq(ctx.expected_state.as_bytes())) {
        return failed("请返回 Subwake，重新发起登录。");
    }
    let Ok(pending) = ctx.broker.claim_pending(state).await else {
        return failed("本次登录已结束。");
    };
    let result = finish_login(&ctx, &pending, query).await;
    pending.cancel.cancel();
    match result {
        Ok(allowed) => {
            let detail = if allowed {
                let store = ctx.store.clone();
                let client = ctx.client.clone();
                tokio::spawn(async move {
                    if store.sync_chatgpt_models(&client).await.is_err() {
                        tracing::warn!(
                            "ChatGPT model sync after sign-in failed; retry in settings"
                        );
                    }
                });
                "已连接 ChatGPT 套餐。可以关闭此页，返回 Subwake。"
            } else {
                "已登录，尚未开启套餐用量。请返回 Subwake，在该账号旁选择启用套餐。"
            };
            (
                StatusCode::OK,
                headers,
                Html(callback_html(true, "登录成功", detail)),
            )
        }
        Err(err) => {
            let _ = ctx
                .broker
                .cancel_matching_login(&ctx.store, Some(&pending.state))
                .await;
            failed(&err.message)
        }
    }
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn callback_html(ok: bool, title: &str, detail: &str) -> String {
    let accent = if ok { "#10b981" } else { "#ef4444" };
    let badge = if ok { "✓" } else { "!" };
    format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"/><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"/><title>{title} · Subwake</title><style>body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0d1117;color:#e6edf3}}.card{{max-width:440px;padding:32px;border-radius:16px;background:#161b22;border:1px solid #30363d;text-align:center;box-shadow:0 16px 40px rgba(0,0,0,.4)}}.icon{{width:48px;height:48px;border-radius:999px;margin:0 auto 16px;display:flex;align-items:center;justify-content:center;font-size:24px;font-weight:700;background:{accent}22;color:{accent};border:1px solid {accent}55}}h1{{margin:0 0 10px;font-size:20px}}p{{margin:0;font-size:14px;line-height:1.6;color:#9da7b3}}</style></head><body><div class=\"card\"><div class=\"icon\">{badge}</div><h1>{title}</h1><p>{detail}</p></div></body></html>"
    )
}

fn non_empty_str(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn parse_chatgpt_models_catalog(body: &Value, base_url: &str) -> Vec<ModelSpec> {
    let Some(items) = body.get("models").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut specs = Vec::new();
    let mut seen = BTreeSet::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        if item["visibility"] != "list" {
            continue;
        }
        let Some(slug) = non_empty_str(obj.get("slug")) else {
            continue;
        };
        if nonempty(&slug, 256, "model slug").is_err() || !seen.insert(slug.clone()) {
            continue;
        }
        let name = non_empty_str(obj.get("display_name"))
            .filter(|n| nonempty(n, 128, "model display name").is_ok())
            .unwrap_or_else(|| slug.clone());
        let context_tokens = obj
            .get("context_window")
            .and_then(Value::as_u64)
            .map(|n| n as usize)
            .filter(|&n| (1_024..=10_000_000).contains(&n))
            .unwrap_or(272_000);
        let mut efforts = Vec::new();
        if let Some(levels) = obj
            .get("supported_reasoning_levels")
            .and_then(Value::as_array)
        {
            for lvl in levels {
                let maybe = lvl
                    .as_str()
                    .or_else(|| lvl.get("effort").and_then(Value::as_str));
                if let Some(effort) = maybe
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= 32)
                    && !efforts.iter().any(|e| e == effort)
                    && efforts.len() < 16
                {
                    efforts.push(effort.to_owned());
                }
            }
        }
        let image_input = obj
            .get("input_modalities")
            .and_then(Value::as_array)
            .map(|mods| {
                mods.iter()
                    .filter_map(Value::as_str)
                    .any(|m| m.eq_ignore_ascii_case("image"))
            })
            .unwrap_or(false);

        let mut service_tiers = Vec::new();
        if let Some(tiers) = obj.get("service_tiers").and_then(Value::as_array) {
            for tier in tiers {
                let Some(tid) = non_empty_str(tier.get("id").or(Some(tier))) else {
                    continue;
                };
                let norm_id = match tid.to_ascii_lowercase().as_str() {
                    "fast" => "priority".to_owned(),
                    "default" | "standard" => continue,
                    other => other.to_owned(),
                };
                if norm_id.len() > 32
                    || service_tiers.iter().any(
                        |existing: &super::model_config::ServiceTierOption| {
                            existing.id.eq_ignore_ascii_case(&norm_id)
                        },
                    )
                    || service_tiers.len() >= 8
                {
                    continue;
                }
                let tier_name = non_empty_str(tier.get("name"))
                    .filter(|n| nonempty(n, 64, "service tier name").is_ok())
                    .unwrap_or_else(|| norm_id.clone());
                let description = non_empty_str(tier.get("description")).filter(|d| d.len() <= 200);
                service_tiers.push(super::model_config::ServiceTierOption {
                    id: norm_id,
                    name: tier_name,
                    description,
                });
            }
        }
        // A catalog may advertise both named tiers and extra speed options.
        // Standard speed is the absence of a service_tier override.
        if let Some(speed_tiers) = obj.get("additional_speed_tiers").and_then(Value::as_array) {
            for raw in speed_tiers.iter().filter_map(Value::as_str) {
                let norm = raw.trim().to_ascii_lowercase();
                let mapped = match norm.as_str() {
                    "fast" | "priority" => Some(("priority", "Fast")),
                    "ultrafast" => Some(("ultrafast", "Ultrafast")),
                    _ => None,
                };
                if let Some((tid, tname)) = mapped
                    && service_tiers.len() < 8
                    && !service_tiers.iter().any(|existing| existing.id == tid)
                {
                    service_tiers.push(super::model_config::ServiceTierOption {
                        id: tid.to_owned(),
                        name: tname.to_owned(),
                        description: None,
                    });
                }
            }
        }

        let (truncation_bytes, truncation_tokens) = match item.get("truncation_policy") {
            Some(policy) => {
                let limit = policy
                    .get("limit")
                    .and_then(Value::as_u64)
                    .map(|n| n as usize)
                    .filter(|&n| n > 0);
                let mode = policy
                    .get("mode")
                    .and_then(Value::as_str)
                    .unwrap_or("bytes");
                if mode.eq_ignore_ascii_case("tokens") {
                    (None, limit)
                } else {
                    (limit, None)
                }
            }
            None => (None, None),
        };
        let model_messages = item.get("model_messages");
        let base_instructions = model_messages
            .and_then(|mm| non_empty_str(mm.get("instructions_template")))
            .or_else(|| non_empty_str(item.get("base_instructions")))
            .filter(|s| s.len() <= 256 * 1024);
        let persistent_instructions = model_messages
            .and_then(|mm| non_empty_str(mm.get("persistent_instructions")))
            .filter(|s| s.len() <= 256 * 1024);
        let collaboration_mode_default = model_messages
            .and_then(|mm| mm.get("collaboration_modes"))
            .and_then(|cm| non_empty_str(cm.get("default")))
            .filter(|s| s.len() <= 256 * 1024);
        let default_reasoning_level =
            non_empty_str(item.get("default_reasoning_level")).filter(|s| s.len() <= 32);
        let supports_search_tool = item.get("supports_search_tool").and_then(Value::as_bool);

        let mut spec = ModelSpec {
            name,
            model: slug,
            url: base_url.to_owned(),
            approved_http_url: None,
            wire: Wire::Responses,
            auth: ModelAuth::Chatgpt,
            context_tokens,
            context_policy: Some(super::model_config::ContextPolicy::from_catalog(
                item,
                context_tokens,
            )),
            efforts,
            service_tiers,
            image_input,
            audio_input: Some(false),
            video_input: Some(false),
            persistent_mode: None,
            input_price: None,
            output_price: None,
            api_key_env: None,
            stream: true,
            verbosity: item
                .get("default_verbosity")
                .and_then(Value::as_str)
                .map(str::to_owned),
            truncation_bytes,
            truncation_tokens,
            auto_compact_tokens: item
                .get("auto_compact_token_limit")
                .and_then(Value::as_u64)
                .map(|n| n as usize),
            default_reasoning_level,
            supports_search_tool,
            base_instructions,
            persistent_instructions,
            collaboration_mode_default,
            paused: false,
        };
        // Persistent is a Subwake scheduling mode. Never advertise a hosted
        // clock or a special reasoning level merely because Astra is listed.
        if spec.is_astra63() || spec.efforts.iter().any(|level| level == "persistent") {
            spec.persistent_mode = Some(super::model_config::PersistentMode::Local);
            if !spec.efforts.iter().any(|level| level == "persistent") && spec.efforts.len() < 16 {
                spec.efforts.push("persistent".into());
            }
        }
        if spec.validate().is_ok() {
            specs.push(spec);
        }
    }
    specs
}

impl Store {
    async fn upsert_chatgpt_model_specs(
        &self,
        access: &ChatgptAccess,
        specs: Vec<ModelSpec>,
        selection: Option<&str>,
    ) -> Result<Vec<Model>> {
        let mut tx = self.write().await?;
        if let Some(selection) = selection {
            session::require_selection(&mut tx, selection).await?;
        }
        let switch = selection.is_some();
        let current:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM chatgpt_plan_profiles
            WHERE id=? AND generation=? AND status='connected' AND limited=0 AND (is_active=1 OR ?))")
            .bind(&access.row_id).bind(&access.generation).bind(switch).fetch_one(&mut *tx).await?;
        if !current {
            return Err(Fault::conflict(
                "subscription account changed during model sync",
            ));
        }
        if switch {
            session::activate(self, &mut tx, &access.row_id).await?
        }
        sqlx::query("DELETE FROM chatgpt_plan_order")
            .execute(&mut *tx)
            .await?;
        let existing: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, json_extract(spec,'$.model') FROM models WHERE json_extract(spec,'$.auth')='chatgpt'",
        )
        .fetch_all(&mut *tx)
        .await?;

        let mut kept_ids = BTreeSet::new();
        let mut availability_changed = false;
        let ts = now();
        for (position, mut spec) in specs.into_iter().enumerate() {
            let catalog_id;
            if let Some((existing_id, _)) = existing.iter().find(|(_, slug)| slug == &spec.model) {
                // Resolve the saved mode against the new catalog, never trust stale maxima.
                let saved: Option<String> = sqlx::query_scalar(
                    "SELECT json_extract(spec,'$.context_policy.selection') FROM models WHERE id=?",
                )
                .bind(existing_id)
                .fetch_one(&mut *tx)
                .await?;
                if let Some(choice) = saved.and_then(|raw| serde_json::from_str(&raw).ok()) {
                    // A reduced upstream limit invalidates out-of-range custom choices.
                    if spec.select_context(choice).is_err() {
                        tracing::warn!(model = %spec.model, "Using new default context window");
                    }
                }
                if let Some(alias) =
                    sqlx::query_scalar::<_, String>("SELECT value FROM preferences WHERE key=?")
                        .bind(format!("subscription_model_name:{existing_id}"))
                        .fetch_optional(&mut *tx)
                        .await?
                {
                    spec.name = alias;
                }
                let saved_paused: i64 = sqlx::query_scalar(
                    "SELECT COALESCE(json_extract(spec,'$.paused'), 0) FROM models WHERE id=?",
                )
                .bind(existing_id)
                .fetch_one(&mut *tx)
                .await?;
                spec.paused = saved_paused != 0;
                let spec_json = serde_json::to_string(&spec)?;
                let change = sqlx::query("UPDATE models SET spec=? WHERE id=? AND spec<>?")
                    .bind(&spec_json)
                    .bind(existing_id)
                    .bind(&spec_json)
                    .execute(&mut *tx)
                    .await?;
                catalog_id = existing_id.clone();
                kept_ids.insert(existing_id.clone());
                let restored =
                    sqlx::query("DELETE FROM unavailable_subscription_models WHERE model_id=?")
                        .bind(existing_id)
                        .execute(&mut *tx)
                        .await?
                        .rows_affected()
                        > 0;
                availability_changed |= restored;
                if change.rows_affected() > 0 || restored {
                    emit(
                        &mut tx,
                        "model.saved",
                        json!({"id": existing_id, "available":true}),
                    )
                    .await?;
                }
            } else {
                let new_id = id();
                sqlx::query(
                    "INSERT INTO models(id,spec,secret,key_epoch,created_at,service_id)
                     VALUES(?,?,NULL,?,?,NULL)",
                )
                .bind(&new_id)
                .bind(serde_json::to_string(&spec)?)
                .bind(id())
                .bind(ts)
                .execute(&mut *tx)
                .await?;
                catalog_id = new_id.clone();
                kept_ids.insert(new_id.clone());
                emit(&mut tx, "model.saved", json!({"id": new_id})).await?;
            }
            sqlx::query("INSERT INTO chatgpt_plan_order(model_id,position) VALUES(?,?)")
                .bind(catalog_id)
                .bind(position as i64)
                .execute(&mut *tx)
                .await?;
        }

        for (existing_id, _) in &existing {
            if kept_ids.contains(existing_id) {
                continue;
            }
            let hidden = sqlx::query(
                "INSERT INTO unavailable_subscription_models(model_id,missing_since)
                 VALUES(?,?) ON CONFLICT(model_id) DO NOTHING",
            )
            .bind(existing_id)
            .bind(ts)
            .execute(&mut *tx)
            .await?;
            if hidden.rows_affected() > 0 {
                availability_changed = true;
                emit(
                    &mut tx,
                    "model.saved",
                    json!({"id": existing_id, "available":false}),
                )
                .await?;
            }
        }
        if availability_changed {
            emit(
                &mut tx,
                "responsibility.changed",
                json!({"models_changed":true}),
            )
            .await?;
        }

        emit(
            &mut tx,
            "auth.chatgpt_changed",
            json!({"status":"connected","model_count": kept_ids.len()}),
        )
        .await?;
        let all_models = select_models(&mut tx).await?;
        self.commit(tx).await?;
        Ok(all_models
            .into_iter()
            .filter(|m| m.spec.auth == ModelAuth::Chatgpt)
            .collect())
    }
}

#[cfg(test)]
mod tests;
