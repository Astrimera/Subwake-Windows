mod catalog_version;

use super::{
    model_config::{ModelAuth, ModelSpec, Wire},
    registry::{Model, delete_model_record, select_models},
    secret, stream,
};
use crate::error::{Fault, Result};
use crate::store::{Store, emit};
use crate::types::{id, nonempty, now};
use axum::{
    Router,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{Html, IntoResponse},
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

pub const DEFAULT_ISSUER: &str = "https://auth.openai.com";
pub const DEFAULT_API_BASE: &str = "https://chatgpt.com/backend-api";
pub const CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
pub const ORIGINATOR: &str = "codex_cli_rs";
pub const OAUTH_SCOPES: &str =
    "openid profile email offline_access api.connectors.read api.connectors.invoke";
const PREFERRED_CALLBACK_PORT: u16 = 1455;
const FALLBACK_CALLBACK_PORT: u16 = 1457;
const LOGIN_TTL_MS: i64 = 10 * 60 * 1000;
const REFRESH_LEAD_SECS: i64 = 300;
const MAX_AUTH_FILE_BYTES: usize = 2 * 1024 * 1024;
const AUTH_CLAIM_KEY: &str = "https://api.openai.com/auth";
const PROFILE_CLAIM_KEY: &str = "https://api.openai.com/profile";

fn loopback_override(env_name: &str) -> Option<String> {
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
    loopback_override("SUBWAKE_TEST_CHATGPT_API_BASE").unwrap_or_else(|| DEFAULT_API_BASE.to_owned())
}

pub fn codex_responses_base() -> String {
    format!("{}/codex", api_base().trim_end_matches('/'))
}

#[derive(Clone, Deserialize, Serialize)]
pub struct StoredTokens {
    pub access_token: String,
    pub refresh_token: String,
    #[serde(default)]
    pub id_token: Option<String>,
    pub account_id: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub plan_type: Option<String>,
    #[serde(default)]
    pub user_id: Option<String>,
    pub expires_at: i64,
    #[serde(default = "default_issuer_string")]
    pub issuer: String,
    #[serde(default = "default_client_id_string")]
    pub client_id: String,
}

fn default_issuer_string() -> String {
    issuer_base()
}

fn default_client_id_string() -> String {
    CLIENT_ID.to_owned()
}

#[derive(Clone, Debug, Serialize)]
pub struct ChatgptAccountSummary {
    pub id: String,
    pub account_id: String,
    pub email: Option<String>,
    pub plan_type: Option<String>,
    pub source: String,
    pub expires_at: i64,
    pub updated_at: i64,
    pub is_active: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct QuotaWindow {
    pub used_percent: f64,
    pub window_minutes: Option<i64>,
    pub resets_at: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CreditsInfo {
    pub has_credits: bool,
    pub unlimited: bool,
    pub balance: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AdditionalRateLimit {
    pub limit_id: String,
    pub limit_name: Option<String>,
    pub primary: Option<QuotaWindow>,
    pub secondary: Option<QuotaWindow>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ChatgptQuota {
    pub plan_type: Option<String>,
    pub ordinary_usage_allowed: Option<bool>,
    pub limit_reached: Option<bool>,
    pub primary: Option<QuotaWindow>,
    pub secondary: Option<QuotaWindow>,
    pub credits: Option<CreditsInfo>,
    #[serde(default)]
    pub additional_rate_limits: Vec<AdditionalRateLimit>,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct LoginStart {
    pub authorization_url: String,
    pub expires_at: i64,
    pub callback_port: u16,
}

#[derive(Clone)]
pub struct ChatgptAccess {
    pub row_id: String,
    pub access_token: String,
    pub account_id: String,
    pub client_version: String,
}

#[derive(Clone)]
struct PendingLogin {
    exchanging: bool,
    state: String,
    verifier: String,
    redirect_uri: String,
    issuer: String,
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

    pub async fn start_login(&self, store: Store, client: Client) -> Result<LoginStart> {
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
        tokio::time::sleep(Duration::from_millis(40)).await;

        let listener = bind_callback_listener().await?;
        let callback_port = listener.local_addr().map_err(Fault::internal)?.port();
        let redirect_uri = format!("http://127.0.0.1:{callback_port}/auth/callback");
        let issuer = issuer_base();
        let state = format!("{}{}", id(), id());
        let verifier = format!("{}{}", id(), id());
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let expires_at = now() + LOGIN_TTL_MS;

        let mut auth_url = Url::parse(&format!("{}/oauth/authorize", issuer.trim_end_matches('/')))
            .map_err(|_| Fault::internal("invalid ChatGPT OAuth authorize URL"))?;
        auth_url
            .query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", CLIENT_ID)
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("scope", OAUTH_SCOPES)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", &state)
            .append_pair("id_token_add_organizations", "true")
            .append_pair("codex_cli_simplified_flow", "true")
            .append_pair("originator", ORIGINATOR);

        let cancel = CancellationToken::new();
        {
            let mut tx = store.write().await?;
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
            state: state.clone(),
            verifier,
            redirect_uri,
            issuer,
            expires_at,
            cancel: cancel.clone(),
        });
        drop(slot);

        let callback_state = CallbackState {
            broker: self.clone(),
            store: store.clone(),
            client,
            expected_state: state,
            cancel: cancel.clone(),
        };
        let app = Router::new()
            .route("/auth/callback", get(handle_oauth_callback))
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
            authorization_url: auth_url.into(),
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

async fn bind_callback_listener() -> Result<TcpListener> {
    if let Ok(raw) = std::env::var("SUBWAKE_TEST_CHATGPT_CALLBACK_PORT")
        && let Ok(port) = raw.trim().parse::<u16>()
    {
        return TcpListener::bind(("127.0.0.1", port))
            .await
            .map_err(|_| Fault::conflict("failed to bind test ChatGPT OAuth callback port"));
    }
    for port in [PREFERRED_CALLBACK_PORT, FALLBACK_CALLBACK_PORT] {
        for attempt in 0..3u32 {
            match TcpListener::bind(("127.0.0.1", port)).await {
                Ok(listener) => return Ok(listener),
                Err(_) if attempt < 2 => {
                    tokio::time::sleep(Duration::from_millis(120)).await;
                }
                Err(_) => break,
            }
        }
    }
    Err(Fault::conflict(
        "ports 1455 and 1457 are busy; close other ChatGPT/Codex login windows and retry",
    ))
}

#[derive(Clone)]
struct CallbackState {
    broker: Broker,
    store: Store,
    client: Client,
    expected_state: String,
    cancel: CancellationToken,
}

#[derive(Deserialize)]
struct OAuthCallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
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

    if let Some(err_code) = query.error {
        let desc = query.error_description.unwrap_or_else(|| err_code.clone());
        if query
            .state
            .as_deref()
            .is_some_and(|s| bool::from(s.as_bytes().ct_eq(ctx.expected_state.as_bytes())))
        {
            let _ = ctx
                .broker
                .cancel_matching_login(&ctx.store, Some(&ctx.expected_state))
                .await;
            ctx.cancel.cancel();
        }
        return (
            StatusCode::BAD_REQUEST,
            headers,
            Html(callback_html(
                false,
                "ChatGPT 登录未完成",
                &format!(
                    "授权被取消或拒绝（{}）。请返回 Subwake 重试。",
                    escape_html(&desc)
                ),
            )),
        );
    }

    let (Some(code), Some(state)) = (query.code, query.state) else {
        return (
            StatusCode::BAD_REQUEST,
            headers,
            Html(callback_html(
                false,
                "缺少授权参数",
                "回调地址缺少 code 或 state，请返回 Subwake 重新发起登录。",
            )),
        );
    };

    let pending = match ctx.broker.claim_pending(&state).await {
        Ok(p) => p,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                headers,
                Html(callback_html(
                    false,
                    "登录会话无效或已过期",
                    &escape_html(&err.message),
                )),
            );
        }
    };

    let finish_result = async {
        let tokens = exchange_authorization_code(
            &ctx.client,
            &pending.issuer,
            &pending.redirect_uri,
            &pending.verifier,
            &code,
        )
        .await?;
        {
            let mut slot = ctx.broker.pending.lock().await;
            if !slot.as_ref().is_some_and(|p| {
                p.state == pending.state && !p.cancel.is_cancelled() && p.expires_at > now()
            }) {
                return Err(Fault::conflict("sign-in was cancelled or superseded"));
            }
            ctx.store.save_chatgpt_tokens(tokens, "oauth").await?;
            *slot = None;
        }
        let _ = ctx.store.sync_chatgpt_models(&ctx.client).await;
        let _ = ctx.store.refresh_chatgpt_quota(&ctx.client).await;
        Ok::<(), Fault>(())
    }
    .await;

    {
        let mut slot = ctx.broker.pending.lock().await;
        if slot.as_ref().is_some_and(|p| p.state == pending.state) {
            *slot = None;
        }
    }
    let cancel_after = pending.cancel;
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        cancel_after.cancel();
    });

    match finish_result {
        Ok(()) => (
            StatusCode::OK,
            headers,
            Html(callback_html(
                true,
                "ChatGPT 订阅已连接",
                "Subwake 已完成登录并同步订阅模型与额度。现在可以关闭此标签页并返回 Subwake。",
            )),
        ),
        Err(err) => {
            tracing::warn!(code = err.code, "ChatGPT OAuth token exchange failed");
            (
                StatusCode::BAD_REQUEST,
                headers,
                Html(callback_html(
                    false,
                    "ChatGPT 令牌交换失败",
                    &format!("{}。请返回 Subwake 重试。", escape_html(&err.message)),
                )),
            )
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

#[derive(Deserialize)]
struct TokenExchangeReply {
    access_token: String,
    refresh_token: Option<String>,
    id_token: Option<String>,
}

async fn exchange_authorization_code(
    client: &Client,
    issuer: &str,
    redirect_uri: &str,
    verifier: &str,
    code: &str,
) -> Result<StoredTokens> {
    let token_url = format!("{}/oauth/token", issuer.trim_end_matches('/'));
    let parsed_url = Url::parse(&token_url).ok();
    let base_client = parsed_url
        .as_ref()
        .and_then(|u| super::effective_client(client, u).ok());
    let mut response = None;
    let mut last_err = None;
    for attempt in 1..=2u32 {
        let retry_client = if attempt > 1 {
            parsed_url
                .as_ref()
                .and_then(|u| super::build_fresh_retry_client(u, false))
        } else {
            None
        };
        let active_client = retry_client
            .as_ref()
            .or(base_client.as_ref())
            .unwrap_or(client);
        match active_client
            .post(&token_url)
            .timeout(Duration::from_secs(30))
            .form(&[
                ("grant_type", "authorization_code"),
                ("client_id", CLIENT_ID),
                ("code", code),
                ("redirect_uri", redirect_uri),
                ("code_verifier", verifier),
            ])
            .send()
            .await
        {
            Ok(resp) => {
                response = Some(resp);
                break;
            }
            Err(err) => {
                last_err = Some(err);
            }
        }
    }
    let response = match response {
        Some(resp) => resp,
        None => {
            let cause = last_err
                .as_ref()
                .map(super::describe_transport_cause)
                .unwrap_or_default();
            let msg = if cause.is_empty() {
                "failed to reach OpenAI OAuth token endpoint".to_owned()
            } else {
                format!("failed to reach OpenAI OAuth token endpoint ({cause})")
            };
            return Err(Fault::upstream_transport(msg));
        }
    };

    if !response.status().is_success() {
        return Err(Fault::upstream(format!(
            "OpenAI OAuth token exchange returned HTTP {}",
            response.status().as_u16()
        )));
    }
    let body = stream::json_response(response).await?;
    let parsed: TokenExchangeReply = serde_json::from_value(body)
        .map_err(|_| Fault::upstream("OpenAI OAuth returned an invalid token payload"))?;
    let refresh_token = parsed
        .refresh_token
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| Fault::upstream("OpenAI OAuth response omitted refresh_token"))?;
    build_stored_tokens(
        parsed.access_token,
        refresh_token,
        parsed.id_token,
        None,
        issuer.to_owned(),
        CLIENT_ID.to_owned(),
    )
}

pub fn parse_jwt_payload(jwt: &str) -> Result<Value> {
    let mut parts = jwt.trim().split('.');
    let _header = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Fault::invalid("invalid JWT format"))?;
    let payload_b64 = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Fault::invalid("invalid JWT payload"))?;
    let _sig = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Fault::invalid("invalid JWT signature"))?;
    if parts.next().is_some() {
        return Err(Fault::invalid("invalid JWT segment count"));
    }
    let trimmed = payload_b64.trim_end_matches('=');
    let bytes = URL_SAFE_NO_PAD
        .decode(trimmed)
        .map_err(|_| Fault::invalid("invalid base64url JWT payload"))?;
    let value: Value =
        serde_json::from_slice(&bytes).map_err(|_| Fault::invalid("invalid JWT JSON payload"))?;
    if !value.is_object() {
        return Err(Fault::invalid("JWT payload must be a JSON object"));
    }
    Ok(value)
}

fn non_empty_str(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn build_stored_tokens(
    access_token: String,
    refresh_token: String,
    id_token: Option<String>,
    explicit_account_id: Option<String>,
    issuer: String,
    client_id: String,
) -> Result<StoredTokens> {
    nonempty(&access_token, 16_384, "access token")?;
    nonempty(&refresh_token, 16_384, "refresh token")?;

    let access_claims = parse_jwt_payload(&access_token).ok();
    let id_claims = id_token
        .as_deref()
        .and_then(|raw| parse_jwt_payload(raw).ok());

    let id_auth = id_claims.as_ref().and_then(|v| v.get(AUTH_CLAIM_KEY));
    let access_auth = access_claims.as_ref().and_then(|v| v.get(AUTH_CLAIM_KEY));
    let id_profile = id_claims.as_ref().and_then(|v| v.get(PROFILE_CLAIM_KEY));
    let access_profile = access_claims
        .as_ref()
        .and_then(|v| v.get(PROFILE_CLAIM_KEY));

    let account_id = explicit_account_id
        .filter(|s| !s.trim().is_empty())
        .or_else(|| non_empty_str(id_auth.and_then(|a| a.get("chatgpt_account_id"))))
        .or_else(|| non_empty_str(access_auth.and_then(|a| a.get("chatgpt_account_id"))))
        .ok_or_else(|| Fault::invalid("ChatGPT credential is missing chatgpt_account_id"))?;

    let email = non_empty_str(id_claims.as_ref().and_then(|v| v.get("email")))
        .or_else(|| non_empty_str(id_profile.and_then(|p| p.get("email"))))
        .or_else(|| non_empty_str(access_profile.and_then(|p| p.get("email"))))
        .or_else(|| non_empty_str(access_claims.as_ref().and_then(|v| v.get("email"))));

    let plan_type = non_empty_str(id_auth.and_then(|a| a.get("chatgpt_plan_type")))
        .or_else(|| non_empty_str(access_auth.and_then(|a| a.get("chatgpt_plan_type"))))
        .map(|s| s.to_ascii_lowercase());

    let user_id = non_empty_str(id_auth.and_then(|a| a.get("chatgpt_user_id")))
        .or_else(|| non_empty_str(access_auth.and_then(|a| a.get("chatgpt_user_id"))))
        .or_else(|| non_empty_str(id_claims.as_ref().and_then(|v| v.get("sub"))))
        .or_else(|| non_empty_str(access_claims.as_ref().and_then(|v| v.get("sub"))));

    let now_secs = now() / 1000;
    let expires_at = access_claims
        .as_ref()
        .and_then(|v| v.get("exp"))
        .and_then(Value::as_i64)
        .filter(|&exp| exp > 0)
        .unwrap_or(now_secs + 3600);

    Ok(StoredTokens {
        access_token,
        refresh_token,
        id_token,
        account_id,
        email,
        plan_type,
        user_id,
        expires_at,
        issuer,
        client_id,
    })
}

pub fn detect_codex_auth_path() -> Option<PathBuf> {
    if let Ok(codex_home) = std::env::var("CODEX_HOME") {
        let trimmed = codex_home.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed).join("auth.json"));
        }
    }
    let home = std::env::var("USERPROFILE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var("HOME").ok().filter(|s| !s.trim().is_empty()))?;
    Some(PathBuf::from(home).join(".codex").join("auth.json"))
}

fn parse_codex_auth_file(path: &Path) -> Result<StoredTokens> {
    let meta = std::fs::metadata(path).map_err(|_| Fault::missing("Codex auth.json file"))?;
    if !meta.is_file() {
        return Err(Fault::invalid("selected Codex auth path is not a file"));
    }
    if meta.len() as usize > MAX_AUTH_FILE_BYTES {
        return Err(Fault::invalid("Codex auth.json exceeds 2 MiB size limit"));
    }
    let raw = std::fs::read(path).map_err(|_| Fault::invalid("failed to read Codex auth.json"))?;
    let text = std::str::from_utf8(raw.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&raw))
        .map_err(|_| Fault::invalid("Codex auth.json is not valid UTF-8"))?;
    let doc: Value = serde_json::from_str(text)
        .map_err(|_| Fault::invalid("Codex auth.json is not valid JSON"))?;

    if let Some(mode) = doc.get("auth_mode").and_then(Value::as_str)
        && !mode.eq_ignore_ascii_case("chatgpt")
    {
        return Err(Fault::invalid(format!(
            "Codex auth.json uses auth_mode '{mode}', not ChatGPT subscription OAuth"
        )));
    }
    let tokens = doc
        .get("tokens")
        .and_then(Value::as_object)
        .ok_or_else(|| Fault::invalid("Codex auth.json does not contain ChatGPT OAuth tokens"))?;

    let access_token = non_empty_str(tokens.get("access_token"))
        .ok_or_else(|| Fault::invalid("Codex auth.json is missing tokens.access_token"))?;
    let refresh_token = non_empty_str(tokens.get("refresh_token"))
        .ok_or_else(|| Fault::invalid("Codex auth.json is missing tokens.refresh_token"))?;
    let id_token = non_empty_str(tokens.get("id_token"));
    let explicit_account_id = non_empty_str(tokens.get("account_id"));

    let provenance = tokens.get("oauth_provenance").and_then(Value::as_object);
    let issuer = non_empty_str(provenance.and_then(|p| p.get("issuer")))
        .filter(|s| {
            s.eq_ignore_ascii_case(DEFAULT_ISSUER)
                || loopback_override("SUBWAKE_TEST_CHATGPT_ISSUER").as_deref() == Some(s.as_str())
        })
        .unwrap_or_else(issuer_base);
    let client_id = non_empty_str(provenance.and_then(|p| p.get("client_id")))
        .unwrap_or_else(|| CLIENT_ID.to_owned());

    build_stored_tokens(
        access_token,
        refresh_token,
        id_token,
        explicit_account_id,
        issuer,
        client_id,
    )
}

pub fn probe_codex_auth_available() -> (bool, Option<String>) {
    let Some(path) = detect_codex_auth_path() else {
        return (false, None);
    };
    let path_str = path.to_string_lossy().into_owned();
    let available = std::fs::metadata(&path).is_ok_and(|file| {
        file.is_file() && file.len() > 0 && file.len() <= MAX_AUTH_FILE_BYTES as u64
    });
    (available, Some(path_str))
}

pub fn apply_chatgpt_headers(
    builder: reqwest::RequestBuilder,
    access: &ChatgptAccess,
    accept_sse: bool,
) -> reqwest::RequestBuilder {
    builder
        .bearer_auth(&access.access_token)
        .header("ChatGPT-Account-ID", &access.account_id)
        .header("originator", ORIGINATOR)
        .header(
            reqwest::header::USER_AGENT,
            format!("{ORIGINATOR}/{}", access.client_version),
        )
        .header(
            reqwest::header::ACCEPT,
            if accept_sse {
                "text/event-stream"
            } else {
                "application/json"
            },
        )
}

pub fn parse_rate_limit_headers(
    headers: &HeaderMap,
    existing_plan: Option<String>,
) -> Option<ChatgptQuota> {
    let primary = parse_header_window(headers, "x-codex-primary");
    let secondary = parse_header_window(headers, "x-codex-secondary");
    let credits = parse_header_credits(headers);
    if primary.is_none() && secondary.is_none() && credits.is_none() {
        return None;
    }
    let plan_type = header_str(headers, "x-codex-plan-type")
        .map(|s| s.to_ascii_lowercase())
        .or(existing_plan);
    Some(ChatgptQuota {
        plan_type,
        ordinary_usage_allowed: None,
        limit_reached: None,
        primary,
        secondary,
        credits,
        additional_rate_limits: Vec::new(),
        updated_at: now(),
    })
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn parse_header_window(headers: &HeaderMap, prefix: &str) -> Option<QuotaWindow> {
    let used_percent = header_str(headers, &format!("{prefix}-used-percent"))?
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())?;
    let window_minutes = header_str(headers, &format!("{prefix}-window-minutes"))
        .and_then(|s| s.parse::<i64>().ok());
    let resets_at =
        header_str(headers, &format!("{prefix}-reset-at")).and_then(|s| s.parse::<i64>().ok());
    Some(QuotaWindow {
        used_percent,
        window_minutes,
        resets_at,
    })
}

fn parse_header_credits(headers: &HeaderMap) -> Option<CreditsInfo> {
    let has_credits =
        header_str(headers, "x-codex-credits-has-credits").and_then(|s| s.parse::<bool>().ok())?;
    let unlimited = header_str(headers, "x-codex-credits-unlimited")
        .and_then(|s| s.parse::<bool>().ok())
        .unwrap_or(false);
    let balance = header_str(headers, "x-codex-credits-balance").map(str::to_owned);
    Some(CreditsInfo {
        has_credits,
        unlimited,
        balance,
    })
}

fn parse_usage_window(val: Option<&Value>) -> Option<QuotaWindow> {
    let obj = val.and_then(Value::as_object)?;
    let used_percent = obj.get("used_percent").and_then(Value::as_f64)?;
    let window_minutes = obj
        .get("limit_window_seconds")
        .and_then(Value::as_i64)
        .map(|secs| (secs + 59) / 60)
        .or_else(|| obj.get("window_minutes").and_then(Value::as_i64));
    let resets_at = obj
        .get("reset_at")
        .and_then(Value::as_i64)
        .or_else(|| obj.get("resets_at").and_then(Value::as_i64));
    Some(QuotaWindow {
        used_percent,
        window_minutes,
        resets_at,
    })
}

fn parse_usage_payload(body: &Value) -> ChatgptQuota {
    let plan_type = non_empty_str(body.get("plan_type")).map(|s| s.to_ascii_lowercase());
    let rl = body.get("rate_limit").and_then(Value::as_object);
    let ordinary_usage_allowed = rl.and_then(|r| r.get("allowed")).and_then(Value::as_bool);
    let limit_reached = rl
        .and_then(|r| r.get("limit_reached"))
        .and_then(Value::as_bool);
    let primary = parse_usage_window(rl.and_then(|r| r.get("primary_window")));
    let secondary = parse_usage_window(rl.and_then(|r| r.get("secondary_window")));

    let credits = body
        .get("credits")
        .and_then(Value::as_object)
        .map(|c| CreditsInfo {
            has_credits: c
                .get("has_credits")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            unlimited: c.get("unlimited").and_then(Value::as_bool).unwrap_or(false),
            balance: c.get("balance").and_then(|v| {
                v.as_str()
                    .map(str::to_owned)
                    .or_else(|| v.as_f64().map(|n| format!("{n:.2}")))
            }),
        });

    let mut additional_rate_limits = Vec::new();
    if let Some(list) = body.get("additional_rate_limits").and_then(Value::as_array) {
        for item in list {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let limit_id = non_empty_str(obj.get("metered_feature"))
                .or_else(|| non_empty_str(obj.get("limit_name")))
                .unwrap_or_else(|| "additional".to_owned());
            let limit_name = non_empty_str(obj.get("limit_name"));
            let inner = obj.get("rate_limit").and_then(Value::as_object);
            let p = parse_usage_window(inner.and_then(|r| r.get("primary_window")));
            let s = parse_usage_window(inner.and_then(|r| r.get("secondary_window")));
            if p.is_some() || s.is_some() {
                additional_rate_limits.push(AdditionalRateLimit {
                    limit_id,
                    limit_name,
                    primary: p,
                    secondary: s,
                });
            }
        }
    }

    ChatgptQuota {
        plan_type,
        ordinary_usage_allowed,
        limit_reached,
        primary,
        secondary,
        credits,
        additional_rate_limits,
        updated_at: now(),
    }
}

fn fallback_chatgpt_models(base_url: &str) -> Vec<ModelSpec> {
    let presets: &[(&str, &str, usize, &[&str])] = &[
        (
            "GPT-5.4",
            "gpt-5.4",
            272_000,
            &["low", "medium", "high", "xhigh"],
        ),
        (
            "GPT-5.3 Codex",
            "gpt-5.3-codex",
            272_000,
            &["low", "medium", "high", "xhigh"],
        ),
        (
            "GPT-5.4 Mini",
            "gpt-5.4-mini",
            272_000,
            &["low", "medium", "high"],
        ),
    ];
    presets
        .iter()
        .map(|(name, slug, ctx, efforts)| ModelSpec {
            name: (*name).to_owned(),
            model: (*slug).to_owned(),
            url: base_url.to_owned(),
            wire: Wire::Responses,
            auth: ModelAuth::Chatgpt,
            context_tokens: *ctx,
            context_policy: None,
            efforts: efforts.iter().map(|s| (*s).to_owned()).collect(),
            service_tiers: vec![super::model_config::ServiceTierOption {
                id: "priority".to_owned(),
                name: "Fast".to_owned(),
                description: None,
            }],
            image_input: true,
            input_price: Some(0.0),
            output_price: Some(0.0),
            api_key_env: None,
            stream: true,
            verbosity: None,
            truncation_bytes: None,
            truncation_tokens: None,
            auto_compact_tokens: None,
            default_reasoning_level: None,
            supports_search_tool: None,
            base_instructions: None,
            persistent_instructions: None,
            collaboration_mode_default: None,
        })
        .collect()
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
        if let Some(vis) = obj.get("visibility").and_then(Value::as_str)
            && matches!(vis.to_ascii_lowercase().as_str(), "hide" | "hidden")
        {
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
        if efforts.is_empty() {
            efforts = vec!["low".into(), "medium".into(), "high".into()];
        }
        let image_input = obj
            .get("input_modalities")
            .and_then(Value::as_array)
            .map(|mods| {
                mods.iter()
                    .filter_map(Value::as_str)
                    .any(|m| m.eq_ignore_ascii_case("image"))
            })
            .unwrap_or(true);

        let mut service_tiers = Vec::new();
        if let Some(tiers) = obj.get("service_tiers").and_then(Value::as_array) {
            for tier in tiers {
                let Some(tid) = non_empty_str(tier.get("id")) else {
                    continue;
                };
                let norm_id = tid.to_ascii_lowercase();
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
        if service_tiers.is_empty()
            && let Some(speed_tiers) = obj.get("additional_speed_tiers").and_then(Value::as_array)
        {
            for raw in speed_tiers.iter().filter_map(Value::as_str) {
                let norm = raw.trim().to_ascii_lowercase();
                let mapped = match norm.as_str() {
                    "fast" | "priority" => Some(("priority", "Fast")),
                    "ultrafast" => Some(("ultrafast", "Ultrafast")),
                    _ => None,
                };
                if let Some((tid, tname)) = mapped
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
        let default_reasoning_level = non_empty_str(item.get("default_reasoning_level"))
            .filter(|s| s.len() <= 32);
        let supports_search_tool = item.get("supports_search_tool").and_then(Value::as_bool);

        let spec = ModelSpec {
            name,
            model: slug,
            url: base_url.to_owned(),
            wire: Wire::Responses,
            auth: ModelAuth::Chatgpt,
            context_tokens,
            context_policy: Some(super::model_config::ContextPolicy::from_catalog(item, context_tokens)),
            efforts,
            service_tiers,
            image_input,
            input_price: Some(0.0),
            output_price: Some(0.0),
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
        };
        if spec.validate().is_ok() {
            specs.push(spec);
        }
    }
    specs
}

type AccountRow = (
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
    Vec<u8>,
    i64,
    Option<String>,
    Option<i64>,
    i64,
    bool,
);

impl Store {
    async fn load_chatgpt_row(&self) -> Result<Option<AccountRow>> {
        let row: Option<AccountRow> = sqlx::query_as(
            "SELECT id,account_id,email,plan_type,user_id,source,tokens,expires_at,quota,quota_updated_at,updated_at,is_active
             FROM chatgpt_accounts ORDER BY is_active DESC, updated_at DESC, id DESC LIMIT 1",
        )
        .fetch_optional(&self.pool)
        .await?;
        Ok(row)
    }

    async fn load_chatgpt_row_by_id(&self, row_id: &str) -> Result<Option<AccountRow>> {
        let row: Option<AccountRow> = sqlx::query_as(
            "SELECT id,account_id,email,plan_type,user_id,source,tokens,expires_at,quota,quota_updated_at,updated_at,is_active
             FROM chatgpt_accounts WHERE id=?",
        )
        .bind(row_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row)
    }

    async fn load_all_chatgpt_rows(&self) -> Result<Vec<AccountRow>> {
        let rows: Vec<AccountRow> = sqlx::query_as(
            "SELECT id,account_id,email,plan_type,user_id,source,tokens,expires_at,quota,quota_updated_at,updated_at,is_active
             FROM chatgpt_accounts ORDER BY is_active DESC, updated_at DESC, id DESC",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    pub async fn chatgpt_status(&self, broker: &Broker) -> Result<Value> {
        let rows = self.load_all_chatgpt_rows().await?;
        let pending_expires_at = broker.pending_expires_at().await;
        let (codex_import_available, codex_auth_path) = probe_codex_auth_available();
        let model_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM models WHERE json_extract(spec,'$.auth')='chatgpt'
               AND id NOT IN (SELECT model_id FROM unavailable_subscription_models)",
        )
        .fetch_one(&self.pool)
        .await?;

        if !rows.is_empty() {
            let mut accounts_json = Vec::with_capacity(rows.len());
            let mut active_account = None;
            let mut active_quota = None;
            for (idx, row) in rows.into_iter().enumerate() {
                let (
                    row_id,
                    account_id,
                    email,
                    plan_type,
                    _user_id,
                    source,
                    _tokens,
                    expires_at,
                    quota_json,
                    _quota_updated_at,
                    updated_at,
                    row_is_active,
                ) = row;
                let is_active = idx == 0 || row_is_active;
                let quota: Option<ChatgptQuota> = quota_json
                    .as_deref()
                    .and_then(|raw| serde_json::from_str(raw).ok());
                let summary = ChatgptAccountSummary {
                    id: row_id,
                    account_id,
                    email,
                    plan_type,
                    source,
                    expires_at,
                    updated_at,
                    is_active: idx == 0,
                };
                if idx == 0 {
                    active_account = Some(summary.clone());
                    active_quota = quota.clone();
                }
                accounts_json.push(json!({
                    "id": summary.id,
                    "account_id": summary.account_id,
                    "email": summary.email,
                    "plan_type": summary.plan_type,
                    "source": summary.source,
                    "expires_at": summary.expires_at,
                    "updated_at": summary.updated_at,
                    "is_active": is_active && idx == 0,
                    "quota": quota,
                }));
            }
            let active_id = active_account.as_ref().map(|a| a.id.clone());
            Ok(json!({
                "connected": true,
                "status": "connected",
                "account": active_account,
                "active_account_id": active_id,
                "accounts": accounts_json,
                "pending_login": pending_expires_at.map(|exp| json!({"expires_at": exp})),
                "quota": active_quota,
                "codex_import_available": codex_import_available,
                "codex_auth_path": codex_auth_path,
                "model_count": model_count,
            }))
        } else {
            let status = if pending_expires_at.is_some() {
                "pending"
            } else {
                "disconnected"
            };
            Ok(json!({
                "connected": false,
                "status": status,
                "account": null,
                "active_account_id": null,
                "accounts": [],
                "pending_login": pending_expires_at.map(|exp| json!({"expires_at": exp})),
                "quota": null,
                "codex_import_available": codex_import_available,
                "codex_auth_path": codex_auth_path,
                "model_count": model_count,
            }))
        }
    }

    async fn save_chatgpt_tokens_inner(
        &self,
        tokens: StoredTokens,
        source: &str,
        keep_active: bool,
    ) -> Result<(ChatgptAccountSummary, bool, usize)> {
        let encrypted = secret::protect(&serde_json::to_string(&tokens)?)?;
        let ts = now();
        let mut tx = self.write().await?;
        let prior: Option<String> = sqlx::query_scalar(
            "SELECT id FROM chatgpt_accounts ORDER BY is_active DESC, updated_at DESC, id DESC LIMIT 1",
        )
        .fetch_optional(&mut *tx)
        .await?;
        // Upsert by account identity so additional ChatGPT accounts coexist instead of wiping prior ones.
        let existing_rows: Vec<(String, Option<String>)> =
            sqlx::query_as("SELECT id, email FROM chatgpt_accounts WHERE account_id=?")
                .bind(&tokens.account_id)
                .fetch_all(&mut *tx)
                .await?;
        let matching_ids: Vec<String> = existing_rows
            .into_iter()
            .filter(|(_, existing_email)| match (existing_email.as_deref(), tokens.email.as_deref()) {
                (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
                (None, None) => true,
                _ => tokens.account_id != "default",
            })
            .map(|(rid, _)| rid)
            .collect();
        let updated_existing = !matching_ids.is_empty();
        // Adding a second profile must not briefly route an in-flight turn to
        // it. Decide inside this transaction, including replacement of the
        // current row by a fresh generation for the same account.
        let replaces_active = prior.as_ref().is_some_and(|id| matching_ids.contains(id));
        let activate = !keep_active || prior.is_none() || replaces_active;
        if activate && !replaces_active {
            sqlx::query(
                "UPDATE models SET key_epoch=? WHERE json_extract(spec,'$.auth')='chatgpt'",
            )
            .bind(id())
            .execute(&mut *tx)
            .await?;
        }
        for old_id in &matching_ids {
            sqlx::query("DELETE FROM chatgpt_accounts WHERE id=?")
                .bind(old_id)
                .execute(&mut *tx)
                .await?;
        }

        // A new login/import gets its own generation row_id, even when refreshing the same account.
        let row_id = id();
        let active_id = prior.as_deref().filter(|_| !activate).unwrap_or(&row_id);
        sqlx::query("UPDATE chatgpt_accounts SET is_active=(id=?) WHERE is_active<>(id=?)")
            .bind(active_id)
            .bind(active_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "INSERT INTO chatgpt_accounts
            (id,account_id,email,plan_type,user_id,source,tokens,expires_at,created_at,updated_at,is_active)
            VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(&row_id)
        .bind(&tokens.account_id)
        .bind(&tokens.email)
        .bind(&tokens.plan_type)
        .bind(&tokens.user_id)
        .bind(source)
        .bind(&encrypted)
        .bind(tokens.expires_at)
        .bind(ts)
        .bind(ts)
        .bind(activate)
        .execute(&mut *tx)
        .await?;

        let total_accounts: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM chatgpt_accounts")
            .fetch_one(&mut *tx)
            .await?;

        emit(
            &mut tx,
            "auth.chatgpt_changed",
            json!({
                "status": "connected",
                "active_account_id": active_id,
                "is_active": activate,
                "account_id": tokens.account_id,
                "email": tokens.email,
                "plan_type": tokens.plan_type,
                "source": source,
                "account_count": total_accounts,
            }),
        )
        .await?;
        self.commit(tx).await?;

        Ok((
            ChatgptAccountSummary {
                id: row_id,
                account_id: tokens.account_id,
                email: tokens.email,
                plan_type: tokens.plan_type,
                source: source.to_owned(),
                expires_at: tokens.expires_at,
                updated_at: ts,
                is_active: activate,
            },
            updated_existing,
            total_accounts as usize,
        ))
    }

    pub async fn save_chatgpt_tokens(
        &self,
        tokens: StoredTokens,
        source: &str,
    ) -> Result<ChatgptAccountSummary> {
        let (summary, _, _) = self.save_chatgpt_tokens_inner(tokens, source, false).await?;
        Ok(summary)
    }

    pub async fn chatgpt_access_token(
        &self,
        client: &Client,
        rejected: Option<&ChatgptAccess>,
    ) -> Result<ChatgptAccess> {
        self.chatgpt_access_token_for(client, None, rejected).await
    }

    /// Switches active ChatGPT account to another connected account when the current account
    /// hits HTTP 429 rate-limit / quota exhaustion. Never downgrades a paid account (pro/plus/team/enterprise)
    /// to a `free` account whose Codex model entitlements would reject Pro/Plus models.
    #[cfg(test)]
    pub async fn try_failover_chatgpt_account(
        &self,
        failed_row_id: &str,
    ) -> Result<Option<ChatgptAccountSummary>> {
        let mut excluded = std::collections::HashSet::new();
        excluded.insert(failed_row_id.to_owned());
        self.failover_chatgpt_account_inner(failed_row_id, &excluded, false)
            .await
    }

    /// Switches active ChatGPT account to another connected account not yet tried during
    /// this request (used when multiple accounts are connected and more than one hits HTTP 429).
    pub async fn try_failover_chatgpt_account_excluding(
        &self,
        failed_row_id: &str,
        excluded_row_ids: &std::collections::HashSet<String>,
    ) -> Result<Option<ChatgptAccountSummary>> {
        self.failover_chatgpt_account_inner(failed_row_id, excluded_row_ids, false)
            .await
    }

    /// Switches away from a ChatGPT account (typically `free`) that rejected the requested Codex model
    /// to any available paid ChatGPT account.
    pub async fn try_failover_to_paid_chatgpt_account(
        &self,
        failed_row_id: &str,
    ) -> Result<Option<ChatgptAccountSummary>> {
        let mut excluded = std::collections::HashSet::new();
        excluded.insert(failed_row_id.to_owned());
        self.failover_chatgpt_account_inner(failed_row_id, &excluded, true)
            .await
    }

    async fn failover_chatgpt_account_inner(
        &self,
        failed_row_id: &str,
        excluded_row_ids: &std::collections::HashSet<String>,
        require_paid: bool,
    ) -> Result<Option<ChatgptAccountSummary>> {
        let mut tx = self.write().await?;
        let failed_plan: Option<String> = sqlx::query_scalar(
            "SELECT plan_type FROM chatgpt_accounts WHERE id = ?",
        )
        .bind(failed_row_id)
        .fetch_optional(&mut *tx)
        .await?
        .flatten();
        let failed_is_paid = failed_plan
            .as_deref()
            .map(str::trim)
            .is_some_and(|p| !p.is_empty() && !p.eq_ignore_ascii_case("free"));
        let must_be_paid = require_paid || failed_is_paid;
        let candidates: Vec<AccountRow> = sqlx::query_as(
            "SELECT id,account_id,email,plan_type,user_id,source,tokens,expires_at,quota,quota_updated_at,updated_at,is_active
             FROM chatgpt_accounts
             WHERE id <> ?
               AND (? = 0 OR (trim(COALESCE(plan_type, '')) <> '' AND lower(trim(COALESCE(plan_type, ''))) <> 'free'))
             ORDER BY
               CASE WHEN lower(trim(COALESCE(plan_type, ''))) = 'free' THEN 1 ELSE 0 END ASC,
               COALESCE(json_extract(quota, '$.limit_reached'), 0) ASC,
               updated_at DESC,
               id DESC",
        )
        .bind(failed_row_id)
        .bind(i64::from(must_be_paid))
        .fetch_all(&mut *tx)
        .await?;
        let candidate = candidates
            .into_iter()
            .find(|row| !excluded_row_ids.contains(&row.0));
        let Some((
            row_id,
            account_id,
            email,
            plan_type,
            _user_id,
            source,
            _tokens,
            expires_at,
            _quota,
            _quota_updated_at,
            _updated_at,
            _is_active,
        )) = candidate
        else {
            return Ok(None);
        };
        let ts = now();
        sqlx::query("UPDATE chatgpt_accounts SET is_active=0")
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE chatgpt_accounts SET is_active=1, updated_at=? WHERE id=?")
            .bind(ts)
            .bind(&row_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE models SET key_epoch=? WHERE json_extract(spec,'$.auth')='chatgpt'")
            .bind(id())
            .execute(&mut *tx)
            .await?;
        emit(
            &mut tx,
            "auth.chatgpt_changed",
            json!({
                "status": "connected",
                "active_account_id": row_id,
                "account_id": account_id,
                "email": email,
                "plan_type": plan_type,
                "failover_from": failed_row_id,
            }),
        )
        .await?;
        self.commit(tx).await?;
        Ok(Some(ChatgptAccountSummary {
            id: row_id,
            account_id,
            email,
            plan_type,
            source,
            expires_at,
            updated_at: ts,
            is_active: true,
        }))
    }

    async fn chatgpt_access_token_for(
        &self,
        client: &Client,
        target_row_id: Option<&str>,
        rejected: Option<&ChatgptAccess>,
    ) -> Result<ChatgptAccess> {
        // Always serialize ChatGPT token reads/refreshes under a single lock so
        // `target_row_id = None` and `Some(active_id)` cannot race on refresh-token rotation.
        let lock = self.oauth_lock("chatgpt").await;
        let _serial = lock.lock().await;

        let loaded = match target_row_id {
            Some(rid) => self.load_chatgpt_row_by_id(rid).await?,
            None => self.load_chatgpt_row().await?,
        };
        let Some((row_id, _account_id, _email, _plan, _uid, _source, blob, _exp, _q, _qu, _upd, _act)) =
            loaded
        else {
            return Err(if target_row_id.is_some() {
                Fault::missing("ChatGPT account")
            } else {
                Fault::invalid(
                    "ChatGPT subscription is not connected; sign in or import from Codex first",
                )
            });
        };

        if rejected.is_some_and(|prior| prior.row_id != row_id) {
            return Err(Fault::conflict(
                "subscription account changed during request",
            ));
        }
        let client_version = catalog_version::last_good(self).await?;
        let raw = secret::unprotect(&blob)?;
        let stored: StoredTokens = serde_json::from_str(&raw)
            .map_err(|_| Fault::invalid("stored ChatGPT credential is corrupted"))?;

        let now_secs = now() / 1000;
        let needs_refresh = stored.expires_at <= now_secs + REFRESH_LEAD_SECS
            || rejected.is_some_and(|bad| bad.access_token == stored.access_token);

        if !needs_refresh {
            return Ok(ChatgptAccess {
                row_id,
                client_version,
                access_token: stored.access_token,
                account_id: stored.account_id,
            });
        }

        let token_url = format!("{}/oauth/token", stored.issuer.trim_end_matches('/'));
        let reason = if rejected.is_some() {
            "unauthorized_recovery"
        } else {
            "proactive_expiry"
        };
        let payload = json!({
            "client_id": stored.client_id,
            "grant_type": "refresh_token",
            "refresh_token": stored.refresh_token,
            "refresh_reason": reason,
        });
        let parsed_token_url = Url::parse(&token_url).ok();
        let base_refresh_client = parsed_token_url
            .as_ref()
            .and_then(|url| super::effective_client(client, url).ok());
        let mut refresh_response = None;
        let mut last_refresh_error: Option<Fault> = None;
        for refresh_attempt in 1..=3u32 {
            let fresh_client = if refresh_attempt > 1 {
                parsed_token_url
                    .as_ref()
                    .and_then(|url| super::build_fresh_retry_client(url, refresh_attempt >= 3))
            } else {
                None
            };
            let active_client = fresh_client
                .as_ref()
                .or(base_refresh_client.as_ref())
                .unwrap_or(client);
            match active_client
                .post(&token_url)
                .timeout(Duration::from_secs(30))
                .json(&payload)
                .send()
                .await
            {
                Ok(resp)
                    if resp.status().is_server_error()
                        || resp.status() == reqwest::StatusCode::REQUEST_TIMEOUT
                        || resp.status() == reqwest::StatusCode::TOO_MANY_REQUESTS =>
                {
                    let code = resp.status().as_u16();
                    last_refresh_error = Some(Fault::upstream_transport(format!(
                        "ChatGPT token refresh temporarily failed (HTTP {code})"
                    )));
                    if refresh_attempt < 3 {
                        let delay_ms = if cfg!(test) {
                            40 * u64::from(refresh_attempt)
                        } else {
                            600 * u64::from(refresh_attempt)
                        };
                        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                        continue;
                    }
                    refresh_response = Some(resp);
                    break;
                }
                Ok(resp) => {
                    refresh_response = Some(resp);
                    break;
                }
                Err(err) => {
                    let cause = super::describe_transport_cause(&err);
                    let detail = if cause.is_empty() {
                        "failed to reach OpenAI OAuth token refresh endpoint".to_owned()
                    } else {
                        format!("failed to reach OpenAI OAuth token refresh endpoint ({cause})")
                    };
                    last_refresh_error = Some(Fault::upstream_transport(detail));
                    if refresh_attempt < 3 {
                        let delay_ms = if cfg!(test) {
                            40 * u64::from(refresh_attempt)
                        } else {
                            600 * u64::from(refresh_attempt)
                        };
                        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                        continue;
                    }
                }
            }
        }

        let response = match refresh_response {
            Some(resp) => resp,
            None => {
                if rejected.is_none() && stored.expires_at > now_secs {
                    return Ok(ChatgptAccess {
                        row_id,
                        client_version,
                        access_token: stored.access_token,
                        account_id: stored.account_id,
                    });
                }
                return Err(last_refresh_error.unwrap_or_else(|| {
                    Fault::upstream_transport("failed to reach OpenAI OAuth token refresh endpoint")
                }));
            }
        };

        if !response.status().is_success() {
            if rejected.is_none() && stored.expires_at > now_secs {
                // Proactive refresh temporarily failed while existing access token is still valid.
                return Ok(ChatgptAccess {
                    row_id,
                    client_version,
                    access_token: stored.access_token,
                    account_id: stored.account_id,
                });
            }
            if response.status().is_server_error()
                || response.status() == reqwest::StatusCode::REQUEST_TIMEOUT
                || response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS
            {
                return Err(Fault::upstream_transport(format!(
                    "ChatGPT token refresh temporarily failed (HTTP {})",
                    response.status().as_u16()
                )));
            }
            return Err(Fault::upstream(format!(
                "ChatGPT token refresh failed (HTTP {}); please sign in again or re-import from Codex",
                response.status().as_u16()
            )));
        }

        let body = stream::json_response(response).await?;
        let reply: TokenExchangeReply = serde_json::from_value(body)
            .map_err(|_| Fault::upstream("OpenAI OAuth refresh returned an invalid payload"))?;
        let updated = build_stored_tokens(
            reply.access_token,
            reply
                .refresh_token
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(stored.refresh_token),
            reply.id_token.or(stored.id_token),
            Some(stored.account_id),
            stored.issuer,
            stored.client_id,
        )?;
        let encrypted = secret::protect(&serde_json::to_string(&updated)?)?;
        let mut tx = self.write().await?;
        let changed = sqlx::query(
            "UPDATE chatgpt_accounts SET tokens=?,expires_at=?,email=?,plan_type=?,updated_at=?
            WHERE id=? AND tokens=?",
        )
        .bind(encrypted)
        .bind(updated.expires_at)
        .bind(&updated.email)
        .bind(&updated.plan_type)
        .bind(now())
        .bind(&row_id)
        .bind(&blob)
        .execute(&mut *tx)
        .await?;
        if changed.rows_affected() != 1 {
            return Err(Fault::conflict(
                "subscription account changed during refresh",
            ));
        }
        emit(
            &mut tx,
            "auth.chatgpt_changed",
            json!({"status":"connected"}),
        )
        .await?;
        self.commit(tx).await?;
        Ok(ChatgptAccess {
            row_id,
            client_version,
            access_token: updated.access_token,
            account_id: updated.account_id,
        })
    }

    pub async fn import_codex_chatgpt_auth(
        &self,
        client: &Client,
        broker: &Broker,
        custom_path: Option<PathBuf>,
        sync_models: bool,
        keep_active: bool,
    ) -> Result<Value> {
        if !cfg!(windows) {
            return Err(Fault::invalid(
                "ChatGPT credential storage requires Windows DPAPI",
            ));
        }
        let target_path = match custom_path {
            Some(p) => {
                if !p.is_absolute() {
                    return Err(Fault::invalid(
                        "provide an absolute path to Codex auth.json",
                    ));
                }
                p
            }
            None => detect_codex_auth_path().ok_or_else(|| {
                Fault::missing("Codex auth.json (no USERPROFILE or CODEX_HOME found)")
            })?,
        };
        let path_for_read = target_path.clone();
        let tokens = tokio::task::spawn_blocking(move || parse_codex_auth_file(&path_for_read))
            .await
            .map_err(Fault::internal)??;
        let (account, updated_existing, account_count) = {
            let mut slot = broker.pending.lock().await;
            if let Some(active) = slot.take() {
                active.cancel.cancel();
            }
            self.save_chatgpt_tokens_inner(tokens, "codex_import", keep_active)
                .await?
        };

        let models_synced = if sync_models && account.is_active {
            match self.sync_chatgpt_models(client).await {
                Ok(res) => res["synced_count"].as_u64().unwrap_or(0),
                Err(err) => {
                    tracing::warn!(%err, "ChatGPT model sync after Codex import failed; using fallback");
                    self.upsert_chatgpt_model_specs(
                        &account.id,
                        fallback_chatgpt_models(&codex_responses_base()),
                        None,
                    )
                    .await
                    .map(|m| m.len() as u64)
                    .unwrap_or(0)
                }
            }
        } else {
            0
        };

        let quota = self
            .refresh_chatgpt_quota_for(client, Some(&account.id))
            .await
            .ok();

        Ok(json!({
            "account": account,
            "updated_existing": updated_existing,
            "account_count": account_count,
            "source_path": target_path.to_string_lossy(),
            "models_synced": models_synced,
            "quota": quota,
        }))
    }

    pub async fn activate_chatgpt_account(
        &self,
        client: &Client,
        row_id: &str,
    ) -> Result<Value> {
        let mut tx = self.write().await?;
        let target: Option<(String, Option<String>, bool)> = sqlx::query_as(
            "SELECT account_id, email, is_active FROM chatgpt_accounts WHERE id=?",
        )
        .bind(row_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((account_id, email, was_active)) = target else {
            return Err(Fault::missing("ChatGPT account"));
        };
        let ts = now();
        sqlx::query(
            "UPDATE chatgpt_accounts
             SET is_active = CASE WHEN id=? THEN 1 ELSE 0 END,
                 updated_at = CASE WHEN id=? THEN ? ELSE updated_at END",
        )
        .bind(row_id)
        .bind(row_id)
        .bind(ts)
        .execute(&mut *tx)
        .await?;
        if !was_active {
            sqlx::query(
                "UPDATE models SET key_epoch=? WHERE json_extract(spec,'$.auth')='chatgpt'",
            )
            .bind(id())
            .execute(&mut *tx)
            .await?;
        }
        emit(
            &mut tx,
            "auth.chatgpt_changed",
            json!({
                "status": "connected",
                "active_account_id": row_id,
                "account_id": account_id,
                "email": email,
            }),
        )
        .await?;
        self.commit(tx).await?;

        let models_synced = self
            .sync_chatgpt_models(client)
            .await
            .ok()
            .and_then(|res| res["synced_count"].as_u64())
            .unwrap_or(0);
        let quota = self.refresh_chatgpt_quota_for(client, Some(row_id)).await.ok();

        Ok(json!({
            "ok": true,
            "active_account_id": row_id,
            "account_id": account_id,
            "email": email,
            "models_synced": models_synced,
            "quota": quota,
        }))
    }

    pub async fn remove_chatgpt_account(&self, row_id: &str) -> Result<Value> {
        let mut tx = self.write().await?;
        let target: Option<bool> =
            sqlx::query_scalar("SELECT is_active FROM chatgpt_accounts WHERE id=?")
                .bind(row_id)
                .fetch_optional(&mut *tx)
                .await?;
        let Some(was_active) = target else {
            return Err(Fault::missing("ChatGPT account"));
        };
        sqlx::query("DELETE FROM chatgpt_accounts WHERE id=?")
            .bind(row_id)
            .execute(&mut *tx)
            .await?;

        let next_active: Option<String> = sqlx::query_scalar(
            "SELECT id FROM chatgpt_accounts ORDER BY is_active DESC, updated_at DESC, id DESC LIMIT 1",
        )
        .fetch_optional(&mut *tx)
        .await?;

        if let Some(next_id) = next_active {
            sqlx::query(
                "UPDATE chatgpt_accounts SET is_active = CASE WHEN id=? THEN 1 ELSE 0 END",
            )
            .bind(&next_id)
            .execute(&mut *tx)
            .await?;
            if was_active {
                sqlx::query(
                    "UPDATE models SET key_epoch=? WHERE json_extract(spec,'$.auth')='chatgpt'",
                )
                .bind(id())
                .execute(&mut *tx)
                .await?;
            }
            emit(
                &mut tx,
                "auth.chatgpt_changed",
                json!({"status":"connected","active_account_id":next_id}),
            )
            .await?;
            self.commit(tx).await?;
            Ok(json!({"ok":true,"connected":true,"active_account_id":next_id}))
        } else {
            let chatgpt_model_ids: Vec<String> = sqlx::query_scalar(
                "SELECT id FROM models WHERE json_extract(spec,'$.auth')='chatgpt'",
            )
            .fetch_all(&mut *tx)
            .await?;
            for mid in chatgpt_model_ids {
                delete_model_record(&mut tx, &mid).await?;
            }
            emit(
                &mut tx,
                "auth.chatgpt_changed",
                json!({"status":"disconnected"}),
            )
            .await?;
            self.commit(tx).await?;
            Ok(json!({"ok":true,"connected":false,"active_account_id":null}))
        }
    }

    pub(crate) async fn has_chatgpt_account(&self) -> Result<bool> {
        Ok(sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM chatgpt_accounts WHERE is_active=1)")
            .fetch_one(&self.pool)
            .await?)
    }

    pub async fn sync_chatgpt_models(&self, client: &Client) -> Result<Value> {
        let lock = self.operation_lock("chatgpt-model-sync").await;
        let _sync = lock.lock().await;
        let mut access = self.chatgpt_access_token(client, None).await?;
        let previous = access.client_version.clone();
        let latest = catalog_version::latest(client, &previous).await;
        let mut specs = self.fetch_chatgpt_catalog(client, &mut access, &latest).await?;
        if specs.is_empty() && latest != previous {
            specs = self.fetch_chatgpt_catalog(client, &mut access, &previous).await?;
        }
        if specs.is_empty() {
            return Err(Fault::upstream("ChatGPT returned no usable models for this client version"));
        }
        let synced = self
            .upsert_chatgpt_model_specs(&access.row_id, specs, Some(&access.client_version))
            .await?;
        Ok(json!({
            "models": synced,
            "synced_count": synced.len(),
            "client_version": access.client_version,
        }))
    }

    async fn fetch_chatgpt_catalog(
        &self,
        client: &Client,
        access: &mut ChatgptAccess,
        version: &str,
    ) -> Result<Vec<ModelSpec>> {
        let base_url = codex_responses_base();
        let models_url = format!("{base_url}/models?client_version={version}");
        access.client_version = version.to_owned();
        let mut response = send_chatgpt_get_with_proxy_retry(
            client,
            &models_url,
            access,
            "ChatGPT model catalog is unreachable",
        )
        .await?;

        if response.status().as_u16() == 401 {
            *access = self.chatgpt_access_token(client, Some(access)).await?;
            access.client_version = version.to_owned();
            response = send_chatgpt_get_with_proxy_retry(
                client,
                &models_url,
                access,
                "ChatGPT model catalog is unreachable",
            )
            .await?;
        }

        // A newly published CLI can briefly precede support in the model catalog.
        if matches!(response.status().as_u16(), 400 | 422) {
            return Ok(Vec::new());
        }
        if !response.status().is_success() {
            return Err(Fault::upstream(format!(
                "ChatGPT model catalog returned HTTP {}",
                response.status().as_u16()
            )));
        }

        let body = stream::json_response(response).await?;
        Ok(parse_chatgpt_models_catalog(&body, &base_url))
    }

    async fn upsert_chatgpt_model_specs(
        &self,
        account: &str,
        specs: Vec<ModelSpec>,
        version: Option<&str>,
    ) -> Result<Vec<Model>> {
        let mut tx = self.write().await?;
        let current: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM chatgpt_accounts WHERE id=? AND is_active=1)")
                .bind(account)
                .fetch_one(&mut *tx)
                .await?;
        if !current {
            return Err(Fault::conflict(
                "subscription account changed during model sync",
            ));
        }
        let existing: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, json_extract(spec,'$.model') FROM models WHERE json_extract(spec,'$.auth')='chatgpt'",
        )
        .fetch_all(&mut *tx)
        .await?;

        if let Some(version) = version {
            sqlx::query("INSERT INTO preferences(key,value) VALUES(?,?)
                         ON CONFLICT(key) DO UPDATE SET value=excluded.value")
                .bind(catalog_version::KEY)
                .bind(version)
                .execute(&mut *tx)
                .await?;
        } else if !existing.is_empty() {
            // Offline import presets are for an empty profile only.
            return Ok(select_models(&mut tx).await?.into_iter()
                .filter(|m| m.spec.auth == ModelAuth::Chatgpt).collect());
        }

        let mut kept_ids = BTreeSet::new();
        let mut availability_changed = false;
        let ts = now();
        for mut spec in specs {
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
                let spec_json = serde_json::to_string(&spec)?;
                let change = sqlx::query("UPDATE models SET spec=? WHERE id=? AND spec<>?")
                    .bind(&spec_json)
                    .bind(existing_id)
                    .bind(&spec_json)
                    .execute(&mut *tx)
                    .await?;
                kept_ids.insert(existing_id.clone());
                let restored = sqlx::query("DELETE FROM unavailable_subscription_models WHERE model_id=?")
                    .bind(existing_id)
                    .execute(&mut *tx)
                    .await?
                    .rows_affected() > 0;
                availability_changed |= restored;
                if change.rows_affected() > 0 || restored {
                    emit(&mut tx, "model.saved", json!({"id": existing_id, "available":true})).await?;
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
                kept_ids.insert(new_id.clone());
                emit(&mut tx, "model.saved", json!({"id": new_id})).await?;
            }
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
                emit(&mut tx, "model.saved", json!({"id": existing_id, "available":false})).await?;
            }
        }
        if availability_changed {
            emit(&mut tx, "responsibility.changed", json!({"models_changed":true})).await?;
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

    pub async fn refresh_chatgpt_quota(&self, client: &Client) -> Result<ChatgptQuota> {
        self.refresh_chatgpt_quota_for(client, None).await
    }

    pub async fn refresh_chatgpt_quota_for(
        &self,
        client: &Client,
        target_row_id: Option<&str>,
    ) -> Result<ChatgptQuota> {
        let row: String = match target_row_id {
            Some(id) => id.to_owned(),
            None => sqlx::query_scalar("SELECT id FROM chatgpt_accounts WHERE is_active=1 LIMIT 1")
                .fetch_optional(&self.pool).await?.ok_or_else(|| Fault::conflict("请先连接 ChatGPT 账号。"))?,
        };
        let start = now();
        let lock = self.operation_lock(&format!("account-quota:{row}")).await;
        let _guard = lock.lock().await;
        if let Some(value) = sqlx::query_scalar::<_, String>(
            "SELECT quota FROM chatgpt_accounts WHERE id=? AND quota IS NOT NULL AND quota_updated_at>=?")
            .bind(&row).bind(start).fetch_optional(&self.pool).await?
            && let Ok(quota) = serde_json::from_str::<ChatgptQuota>(&value) {
            return Ok(quota);
        }
        let target_row_id = Some(row.as_str());
        let usage_url = format!("{}/wham/usage", api_base().trim_end_matches('/'));
        let mut access = self
            .chatgpt_access_token_for(client, target_row_id, None)
            .await?;
        let mut response = send_chatgpt_get_with_proxy_retry(
            client,
            &usage_url,
            &access,
            "ChatGPT usage endpoint is unreachable",
        )
        .await?;

        if response.status().as_u16() == 401 {
            access = self
                .chatgpt_access_token_for(client, target_row_id, Some(&access))
                .await?;
            response = send_chatgpt_get_with_proxy_retry(
                client,
                &usage_url,
                &access,
                "ChatGPT usage endpoint is unreachable",
            )
            .await?;
        }

        if !response.status().is_success() {
            return Err(Fault::upstream(format!(
                "ChatGPT usage endpoint returned HTTP {}",
                response.status().as_u16()
            )));
        }

        let body = stream::json_response(response).await?;
        let quota = parse_usage_payload(&body);
        self.save_chatgpt_quota(&access.row_id, &quota).await?;
        Ok(quota)
    }

    pub async fn save_chatgpt_quota(&self, row_id: &str, quota: &ChatgptQuota) -> Result<()> {
        let serialized = serde_json::to_string(quota)?;
        let mut tx = self.write().await?;
        let update = sqlx::query(
            "UPDATE chatgpt_accounts
             SET quota=?,quota_updated_at=?,plan_type=COALESCE(?,plan_type)
             WHERE id=?",
        )
        .bind(&serialized)
        .bind(quota.updated_at)
        .bind(&quota.plan_type)
        .bind(row_id)
        .execute(&mut *tx)
        .await?;
        if update.rows_affected() == 0 {
            return Err(Fault::conflict(
                "subscription account changed during quota refresh",
            ));
        }
        emit(
            &mut tx,
            "auth.chatgpt_changed",
            json!({"status":"connected","quota_updated_at":quota.updated_at}),
        )
        .await?;
        self.commit(tx).await?;
        Ok(())
    }

    pub async fn record_chatgpt_header_quota(&self, row_id: &str, headers: &HeaderMap) {
        let existing_plan: Option<String> =
            sqlx::query_scalar("SELECT plan_type FROM chatgpt_accounts WHERE id=?")
                .bind(row_id)
                .fetch_optional(&self.pool)
                .await
                .ok()
                .flatten();
        let Some(mut parsed) = parse_rate_limit_headers(headers, existing_plan) else {
            return;
        };
        // Preserve additional_rate_limits or ordinary_usage_allowed if already cached
        if let Ok(Some(Some(existing_json))) =
            sqlx::query_scalar::<_, Option<String>>("SELECT quota FROM chatgpt_accounts WHERE id=?")
                .bind(row_id)
                .fetch_optional(&self.pool)
                .await
            && let Ok(prev) = serde_json::from_str::<ChatgptQuota>(&existing_json)
        {
            if parsed.primary.is_none() {
                parsed.primary = prev.primary;
            }
            if parsed.secondary.is_none() {
                parsed.secondary = prev.secondary;
            }
            if parsed.credits.is_none() {
                parsed.credits = prev.credits;
            }
            if parsed.additional_rate_limits.is_empty() {
                parsed.additional_rate_limits = prev.additional_rate_limits;
            }
        }
        let _ = self.save_chatgpt_quota(row_id, &parsed).await;
    }

    pub async fn disconnect_chatgpt(&self, broker: &Broker) -> Result<Value> {
        let mut pending = broker.pending.lock().await;
        if let Some(active) = pending.take() {
            active.cancel.cancel();
        }
        let mut tx = self.write().await?;
        sqlx::query("DELETE FROM chatgpt_accounts")
            .execute(&mut *tx)
            .await?;

        let chatgpt_model_ids: Vec<String> =
            sqlx::query_scalar("SELECT id FROM models WHERE json_extract(spec,'$.auth')='chatgpt'")
                .fetch_all(&mut *tx)
                .await?;

        for mid in chatgpt_model_ids {
            delete_model_record(&mut tx, &mid).await?;
        }

        emit(
            &mut tx,
            "auth.chatgpt_changed",
            json!({"status":"disconnected"}),
        )
        .await?;
        self.commit(tx).await?;
        Ok(json!({"ok":true}))
    }
}

async fn send_chatgpt_get_with_proxy_retry(
    client: &Client,
    url: &str,
    access: &ChatgptAccess,
    unreachable_label: &str,
) -> Result<reqwest::Response> {
    let parsed_url = Url::parse(url).ok();
    let base_client = parsed_url
        .as_ref()
        .and_then(|u| super::effective_client(client, u).ok());
    let mut last_err = None;
    for attempt in 1..=2u32 {
        let retry_client = if attempt > 1 {
            parsed_url
                .as_ref()
                .and_then(|u| super::build_fresh_retry_client(u, false))
        } else {
            None
        };
        let active_client = retry_client
            .as_ref()
            .or(base_client.as_ref())
            .unwrap_or(client);
        match apply_chatgpt_headers(
            active_client.get(url).timeout(Duration::from_secs(20)),
            access,
            false,
        )
        .send()
        .await
        {
            Ok(resp) => return Ok(resp),
            Err(err) => last_err = Some(err),
        }
    }
    let cause = last_err
        .as_ref()
        .map(super::describe_transport_cause)
        .unwrap_or_default();
    let msg = if cause.is_empty() {
        unreachable_label.to_owned()
    } else {
        format!("{unreachable_label} ({cause})")
    };
    Err(Fault::upstream_transport(msg))
}

#[cfg(all(test, windows))]
mod tests;
