use super::crypto::{generate_secret, protect_secret, unprotect_secret};
use super::media::percent_encode_query_value;
use crate::error::{Fault, Result};
use crate::store::{Store, emit};
use crate::types::{id, now};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

#[cfg(test)]
mod outgoing_tests;

pub(crate) const DEFAULT_ONEBOT_URL: &str = "http://127.0.0.1:13001";
pub(crate) const DEFAULT_LISTEN_PORT: u16 = 13002;
pub(crate) const DEFAULT_MAX_ATTACHMENTS: i64 = 10;
// Kept on the v1 wire and in the legacy SQLite column for older clients.
// Existing rows may still contain 50. File transfers no longer read it.
const UNLIMITED_ATTACHMENT_MB: i64 = 0;

#[derive(Clone, Debug)]
pub(crate) struct QqBridgeConfig {
    pub enabled: bool,
    pub auto_start: bool,
    pub auto_launch_napcat: bool,
    pub forward_approvals: bool,
    pub sync_all_replies: bool,
    pub qq_account: String,
    pub allowed_users: Vec<String>,
    pub onebot_url: String,
    pub listen_port: u16,
    pub napcat_dir: String,
    pub send_roots: Vec<String>,
    pub onebot_token: String,
    pub event_secret: String,
    pub max_attachments: i64,
    pub updated_at: i64,
}

impl Default for QqBridgeConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            auto_start: true,
            auto_launch_napcat: false,
            forward_approvals: true,
            sync_all_replies: false,
            qq_account: String::new(),
            allowed_users: Vec::new(),
            onebot_url: DEFAULT_ONEBOT_URL.into(),
            listen_port: DEFAULT_LISTEN_PORT,
            napcat_dir: String::new(),
            send_roots: Vec::new(),
            onebot_token: String::new(),
            event_secret: String::new(),
            max_attachments: DEFAULT_MAX_ATTACHMENTS,
            updated_at: 0,
        }
    }
}

impl QqBridgeConfig {
    pub(crate) fn view(&self) -> QqBridgeConfigView {
        QqBridgeConfigView {
            enabled: self.enabled,
            auto_start: self.auto_start,
            auto_launch_napcat: self.auto_launch_napcat,
            forward_approvals: self.forward_approvals,
            // Kept in the wire format for older desktop clients. Only
            // per-project bindings still offer full transcript forwarding.
            sync_all_replies: false,
            qq_account: self.qq_account.clone(),
            allowed_users: self.allowed_users.clone(),
            onebot_url: self.onebot_url.clone(),
            listen_port: self.listen_port,
            napcat_dir: self.napcat_dir.clone(),
            send_roots: self.send_roots.clone(),
            has_onebot_token: !self.onebot_token.is_empty(),
            has_event_secret: !self.event_secret.is_empty(),
            max_attachments: self.max_attachments,
            max_attachment_mb: UNLIMITED_ATTACHMENT_MB,
            updated_at: self.updated_at,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct QqBridgeConfigView {
    pub enabled: bool,
    pub auto_start: bool,
    pub auto_launch_napcat: bool,
    pub forward_approvals: bool,
    pub sync_all_replies: bool,
    pub qq_account: String,
    pub allowed_users: Vec<String>,
    pub onebot_url: String,
    pub listen_port: u16,
    pub napcat_dir: String,
    pub send_roots: Vec<String>,
    pub has_onebot_token: bool,
    pub has_event_secret: bool,
    pub max_attachments: i64,
    pub max_attachment_mb: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QqBridgeConfigPatch {
    pub enabled: Option<bool>,
    pub auto_start: Option<bool>,
    pub auto_launch_napcat: Option<bool>,
    pub forward_approvals: Option<bool>,
    pub sync_all_replies: Option<bool>,
    pub qq_account: Option<String>,
    pub allowed_users: Option<Vec<String>>,
    pub onebot_url: Option<String>,
    pub listen_port: Option<u16>,
    pub napcat_dir: Option<String>,
    pub send_roots: Option<Vec<String>>,
    pub onebot_token: Option<String>,
    pub event_secret: Option<String>,
    #[serde(default)]
    pub regenerate_secrets: bool,
    pub max_attachments: Option<i64>,
    #[serde(rename = "max_attachment_mb")]
    pub _legacy_attachment_limit: Option<i64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ImportRequest {
    pub path: Option<String>,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct IncomingRecord {
    pub dedup_key: String,
    pub qq_user: String,
    pub message_id: Option<String>,
    pub text_preview: String,
    pub attachments_json: String,
    pub action: String,
    pub run_id: Option<String>,
    pub status: String,
    pub error: Option<String>,
    pub created_at: i64,
    #[serde(default)]
    pub target_chat_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct OutgoingRecord {
    pub id: String,
    pub dedup_key: String,
    pub qq_user: String,
    pub kind: String,
    pub text_content: Option<String>,
    pub file_path: Option<String>,
    pub display_name: Option<String>,
    pub source_seq: Option<i64>,
    pub status: String,
    pub attempts: i64,
    pub remote_message_id: Option<String>,
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub target_chat_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct ChatBinding {
    pub qq_user: String,
    pub chat_id: String,
    pub label: String,
    pub forward_approvals: bool,
    pub sync_all_replies: bool,
    pub watermark_seq: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct ChatBindingView {
    pub qq_user: String,
    pub chat_id: String,
    pub chat_title: String,
    pub chat_kind: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub is_manager: bool,
    pub archived: bool,
    pub label: String,
    pub forward_approvals: bool,
    pub sync_all_replies: bool,
    pub watermark_seq: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct BindableChatView {
    pub chat_id: String,
    pub chat_title: String,
    pub chat_kind: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub is_manager: bool,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChatBindingUpsert {
    pub qq_user: String,
    pub chat_id: String,
    /// Compare against the binding the user actually saw when confirming a move.
    #[serde(default)]
    pub expected_chat_id: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub forward_approvals: Option<bool>,
    #[serde(default)]
    pub sync_all_replies: Option<bool>,
}

#[derive(sqlx::FromRow)]
struct ConfigRow {
    enabled: i64,
    auto_start: i64,
    auto_launch_napcat: i64,
    forward_approvals: i64,
    sync_all_replies: i64,
    qq_account: String,
    allowed_users: String,
    onebot_url: String,
    listen_port: i64,
    napcat_dir: String,
    send_roots: String,
    onebot_token_blob: Option<Vec<u8>>,
    event_secret_blob: Option<Vec<u8>>,
    max_attachments: i64,
    updated_at: i64,
}

pub(crate) fn validate_qq_id(raw: &str, field: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.len() < 5
        || trimmed.len() > 16
        || !trimmed.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(Fault::invalid(format!(
            "{field} 必须是 5-16 位纯数字 QQ 号"
        )));
    }
    Ok(trimmed.to_owned())
}

pub(crate) fn validate_loopback_onebot_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let url = Url::parse(trimmed)
        .map_err(|_| Fault::invalid("onebot_url 必须是合法的本地 HTTP 地址"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(Fault::invalid("onebot_url 仅支持 http 或 https"));
    }
    let host = url.host_str().unwrap_or("");
    if !matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]") {
        return Err(Fault::invalid(
            "安全限制：onebot_url 仅允许回环地址 (127.0.0.1 / localhost / ::1)",
        ));
    }
    Ok(trimmed.to_owned())
}

pub(crate) fn validate_listen_port(port: u16) -> Result<u16> {
    if port != 0 && port < 1024 {
        return Err(Fault::invalid("listen_port 必须在 1024-65535 之间"));
    }
    Ok(port)
}

pub(crate) fn normalize_allowed_users(users: &[String]) -> Result<Vec<String>> {
    let mut set = BTreeSet::new();
    let mut out = Vec::new();
    for raw in users {
        for part in raw.split([',', ';', '\n', ' ']) {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            let valid = validate_qq_id(trimmed, "allowed_users")?;
            if set.insert(valid.clone()) {
                out.push(valid);
            }
        }
    }
    if out.len() > 32 {
        return Err(Fault::invalid("最多支持配置 32 个白名单 QQ 号"));
    }
    Ok(out)
}

pub(crate) fn normalize_send_roots(roots: &[String]) -> Result<Vec<String>> {
    let mut set = BTreeSet::new();
    let mut out = Vec::new();
    for raw in roots {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let path = Path::new(trimmed);
        if !path.is_absolute() {
            return Err(Fault::invalid(format!(
                "send_roots 必须是绝对路径: {trimmed}"
            )));
        }
        let normalized = trimmed.to_owned();
        if set.insert(normalized.to_ascii_lowercase()) {
            out.push(normalized);
        }
    }
    if out.len() > 32 {
        return Err(Fault::invalid("最多支持配置 32 个允许外发目录"));
    }
    Ok(out)
}

pub(crate) async fn load_config(store: &Store) -> Result<QqBridgeConfig> {
    let row: Option<ConfigRow> =
        sqlx::query_as("SELECT * FROM qq_bridge_config WHERE id = 1")
            .fetch_optional(&store.pool)
            .await?;
    let Some(row) = row else {
        return Ok(QqBridgeConfig::default());
    };
    let allowed_users: Vec<String> =
        serde_json::from_str(&row.allowed_users).unwrap_or_default();
    let send_roots: Vec<String> = serde_json::from_str(&row.send_roots).unwrap_or_default();
    let onebot_token = match row.onebot_token_blob.as_deref() {
        Some(blob) if !blob.is_empty() => unprotect_secret(blob)?,
        _ => String::new(),
    };
    let event_secret = match row.event_secret_blob.as_deref() {
        Some(blob) if !blob.is_empty() => unprotect_secret(blob)?,
        _ => String::new(),
    };
    Ok(QqBridgeConfig {
        enabled: row.enabled != 0,
        auto_start: row.auto_start != 0,
        auto_launch_napcat: row.auto_launch_napcat != 0,
        forward_approvals: row.forward_approvals != 0,
        sync_all_replies: row.sync_all_replies != 0,
        qq_account: row.qq_account,
        allowed_users,
        onebot_url: row.onebot_url,
        listen_port: row.listen_port.clamp(0, 65535) as u16,
        napcat_dir: row.napcat_dir,
        send_roots,
        onebot_token,
        event_secret,
        max_attachments: row.max_attachments.clamp(1, 20),
        updated_at: row.updated_at,
    })
}

pub(crate) async fn save_imported_config(store: &Store, imported: &mut ImportedConfig) -> Result<QqBridgeConfig> {
    let _guard = store.qq_delivery_lock.lock().await;
    if imported.napcat_only {
        imported.config.allowed_users = load_config(store).await?.allowed_users;
    }
    write_config(store, &imported.config).await
}

// Callers hold the delivery lock from config read through commit.
async fn write_config(store: &Store, cfg: &QqBridgeConfig) -> Result<QqBridgeConfig> {
    if !cfg.qq_account.is_empty() {
        validate_qq_id(&cfg.qq_account, "qq_account")?;
    }
    let allowed_users = normalize_allowed_users(&cfg.allowed_users)?;
    let onebot_url = validate_loopback_onebot_url(&cfg.onebot_url)?;
    let listen_port = validate_listen_port(cfg.listen_port)?;
    let send_roots = normalize_send_roots(&cfg.send_roots)?;
    let napcat_dir = cfg.napcat_dir.trim().to_owned();
    if !napcat_dir.is_empty() && !Path::new(&napcat_dir).is_absolute() {
        return Err(Fault::invalid("napcat_dir 必须是绝对路径"));
    }

    let onebot_blob = if cfg.onebot_token.trim().is_empty() {
        None
    } else {
        Some(protect_secret(cfg.onebot_token.trim())?)
    };
    let event_blob = if cfg.event_secret.trim().is_empty() {
        None
    } else {
        Some(protect_secret(cfg.event_secret.trim())?)
    };
    let ts = now();
    let max_attachments = cfg.max_attachments.clamp(1, 20);

    let mut tx = store.write().await?;
    let route_changed: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM qq_bridge_config WHERE id=1 AND (qq_account!=? OR onebot_url!=?))",
    )
    .bind(cfg.qq_account.trim())
    .bind(&onebot_url)
    .fetch_one(&mut *tx)
    .await?;
    if !cfg.enabled || route_changed {
        super::groups::cancel(&mut tx, None).await?;
    }
    // A different bot may have the same contact. Never inherit its transcript.
    if route_changed {
        sqlx::query("INSERT INTO qq_bridge_state(key,value,updated_at)
                     VALUES('delivery_context_since',?1,?1)
                     ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
            .bind(ts).execute(&mut *tx).await?;
    }
    for user in &allowed_users {
        let conflict: Option<String> = sqlx::query_scalar(
            "SELECT c.title FROM qq_bridge_chat_bindings b
             JOIN chats c ON c.id = b.chat_id
             WHERE b.qq_user = ?",
        )
        .bind(user)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(title) = conflict {
            return Err(Fault::conflict(format!(
                "QQ 号 {user} 已链接到项目对话「{title}」，请先解除该绑定后再加入总控白名单"
            )));
        }
    }
    sqlx::query(
        "INSERT INTO qq_bridge_config (
            id, enabled, auto_start, auto_launch_napcat, forward_approvals, sync_all_replies,
            qq_account, allowed_users, onebot_url, listen_port, napcat_dir, send_roots,
            onebot_token_blob, event_secret_blob, max_attachments, max_attachment_mb, updated_at
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            enabled=excluded.enabled,
            auto_start=excluded.auto_start,
            auto_launch_napcat=excluded.auto_launch_napcat,
            forward_approvals=excluded.forward_approvals,
            sync_all_replies=excluded.sync_all_replies,
            qq_account=excluded.qq_account,
            allowed_users=excluded.allowed_users,
            onebot_url=excluded.onebot_url,
            listen_port=excluded.listen_port,
            napcat_dir=excluded.napcat_dir,
            send_roots=excluded.send_roots,
            onebot_token_blob=excluded.onebot_token_blob,
            event_secret_blob=excluded.event_secret_blob,
            max_attachments=excluded.max_attachments,
            max_attachment_mb=excluded.max_attachment_mb,
            updated_at=excluded.updated_at",
    )
    .bind(if cfg.enabled { 1 } else { 0 })
    .bind(if cfg.auto_start { 1 } else { 0 })
    .bind(if cfg.auto_launch_napcat { 1 } else { 0 })
    .bind(if cfg.forward_approvals { 1 } else { 0 })
    .bind(if cfg.sync_all_replies { 1 } else { 0 })
    .bind(cfg.qq_account.trim())
    .bind(serde_json::to_string(&allowed_users)?)
    .bind(&onebot_url)
    .bind(i64::from(listen_port))
    .bind(&napcat_dir)
    .bind(serde_json::to_string(&send_roots)?)
    .bind(onebot_blob)
    .bind(event_blob)
    .bind(max_attachments)
    .bind(UNLIMITED_ATTACHMENT_MB)
    .bind(ts)
    .execute(&mut *tx)
    .await?;
    super::inbox::revoke_unbound(&mut tx).await?;
    cancel_unauthorized_outgoing(&mut tx).await?;
    emit(&mut tx, "qq_bridge.changed", json!({"reason":"config"})).await?;
    store.commit(tx).await?;

    Ok(QqBridgeConfig {
        enabled: cfg.enabled,
        auto_start: cfg.auto_start,
        auto_launch_napcat: cfg.auto_launch_napcat,
        forward_approvals: cfg.forward_approvals,
        sync_all_replies: cfg.sync_all_replies,
        qq_account: cfg.qq_account.trim().to_owned(),
        allowed_users,
        onebot_url,
        listen_port,
        napcat_dir,
        send_roots,
        onebot_token: cfg.onebot_token.trim().to_owned(),
        event_secret: cfg.event_secret.trim().to_owned(),
        max_attachments,
        updated_at: ts,
    })
}

pub(crate) async fn apply_patch(
    store: &Store,
    patch: QqBridgeConfigPatch,
) -> Result<QqBridgeConfig> {
    let _guard = store.qq_delivery_lock.lock().await;
    let mut cfg = load_config(store).await?;
    if let Some(v) = patch.enabled {
        cfg.enabled = v;
    }
    if let Some(v) = patch.auto_start {
        cfg.auto_start = v;
    }
    if let Some(v) = patch.auto_launch_napcat {
        cfg.auto_launch_napcat = v;
    }
    if let Some(v) = patch.forward_approvals {
        cfg.forward_approvals = v;
    }
    if let Some(v) = patch.sync_all_replies {
        cfg.sync_all_replies = v;
    }
    if let Some(v) = patch.qq_account {
        cfg.qq_account = v.trim().to_owned();
    }
    if let Some(v) = patch.allowed_users {
        cfg.allowed_users = v;
    }
    if let Some(v) = patch.onebot_url {
        cfg.onebot_url = v;
    }
    if let Some(v) = patch.listen_port {
        cfg.listen_port = v;
    }
    if let Some(v) = patch.napcat_dir {
        cfg.napcat_dir = v;
    }
    if let Some(v) = patch.send_roots {
        cfg.send_roots = v;
    }
    if let Some(v) = patch.max_attachments {
        cfg.max_attachments = v;
    }
    if patch.regenerate_secrets {
        cfg.onebot_token = generate_secret();
        cfg.event_secret = generate_secret();
    } else {
        if let Some(token) = patch.onebot_token
            && !token.trim().is_empty()
        {
            cfg.onebot_token = token.trim().to_owned();
        }
        if let Some(secret) = patch.event_secret
            && !secret.trim().is_empty()
        {
            cfg.event_secret = secret.trim().to_owned();
        }
    }
    if cfg.event_secret.is_empty()
        && (cfg.enabled || !cfg.allowed_users.is_empty() || !cfg.qq_account.is_empty())
    {
        cfg.event_secret = generate_secret();
    }
    if cfg.onebot_token.is_empty()
        && (cfg.enabled || !cfg.allowed_users.is_empty() || !cfg.qq_account.is_empty())
    {
        cfg.onebot_token = generate_secret();
    }
    write_config(store, &cfg).await
}

pub(crate) async fn set_enabled(store: &Store, enabled: bool) -> Result<QqBridgeConfig> {
    apply_patch(store, QqBridgeConfigPatch { enabled: Some(enabled), ..Default::default() }).await
}

pub(crate) async fn state_get(store: &Store, key: &str) -> Result<Option<String>> {
    Ok(
        sqlx::query_scalar("SELECT value FROM qq_bridge_state WHERE key = ?")
            .bind(key)
            .fetch_optional(&store.pool)
            .await?,
    )
}

pub(crate) async fn state_set(store: &Store, key: &str, value: &str) -> Result<()> {
    let mut tx = store.write().await?;
    sqlx::query(
        "INSERT INTO qq_bridge_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(key)
    .bind(value)
    .bind(now())
    .execute(&mut *tx)
    .await?;
    store.commit(tx).await
}

pub(crate) async fn ensure_top_watermark(store: &Store) -> Result<i64> {
    if let Some(val) = state_get(store, "top_watermark_seq").await?
        && let Ok(seq) = val.parse::<i64>()
    {
        return Ok(seq);
    }
    let current_max: i64 =
        sqlx::query_scalar("SELECT COALESCE(MAX(seq), 0) FROM messages WHERE chat_id = 'top'")
            .fetch_one(&store.pool)
            .await?;
    state_set(store, "top_watermark_seq", &current_max.to_string()).await?;
    Ok(current_max)
}

pub(crate) async fn list_chat_bindings(store: &Store) -> Result<Vec<ChatBinding>> {
    Ok(sqlx::query_as(
        "SELECT b.qq_user, b.chat_id, b.label, b.forward_approvals, b.sync_all_replies,
                b.watermark_seq, b.created_at, b.updated_at
         FROM qq_bridge_chat_bindings b
         JOIN chats c ON c.id = b.chat_id
         WHERE c.archived = 0 AND c.kind != 'top' AND c.kind != 'agent' AND c.is_responsibility = 0
         ORDER BY b.created_at ASC, b.qq_user ASC",
    )
    .fetch_all(&store.pool)
    .await?)
}

pub(crate) async fn list_chat_binding_views(
    store: &Store,
    chat_id: Option<&str>,
) -> Result<Vec<ChatBindingView>> {
    Ok(sqlx::query_as(
        "SELECT b.qq_user, b.chat_id, c.title AS chat_title, c.kind AS chat_kind, c.archived,
                c.project_id, p.title AS project_name,
                CASE WHEN p.manager_chat_id = c.id THEN 1 ELSE 0 END AS is_manager,
                b.label, b.forward_approvals, b.sync_all_replies,
                b.watermark_seq, b.created_at, b.updated_at
         FROM qq_bridge_chat_bindings b
         JOIN chats c ON c.id = b.chat_id
         LEFT JOIN projects p ON p.id = c.project_id
         WHERE c.kind != 'top' AND c.kind != 'agent' AND c.is_responsibility = 0
           AND (? IS NULL OR b.chat_id = ?)
         ORDER BY is_manager DESC, b.created_at ASC, b.qq_user ASC",
    )
    .bind(chat_id)
    .bind(chat_id)
    .fetch_all(&store.pool)
    .await?)
}

pub(crate) async fn list_bindable_chats(store: &Store) -> Result<Vec<BindableChatView>> {
    Ok(sqlx::query_as(
        "SELECT c.id AS chat_id, c.title AS chat_title, c.kind AS chat_kind,
                c.project_id, p.title AS project_name,
                CASE WHEN p.manager_chat_id = c.id THEN 1 ELSE 0 END AS is_manager,
                c.updated_at
         FROM chats c
         LEFT JOIN projects p ON p.id = c.project_id
         WHERE c.archived = 0
           AND c.kind IN ('project', 'standalone')
           AND c.is_responsibility = 0
         ORDER BY is_manager DESC, (c.project_id IS NOT NULL) DESC, c.updated_at DESC
         LIMIT 100",
    )
    .fetch_all(&store.pool)
    .await?)
}

pub(crate) async fn find_chat_binding_by_user(
    store: &Store,
    qq_user: &str,
) -> Result<Option<ChatBinding>> {
    Ok(sqlx::query_as(
        "SELECT b.qq_user, b.chat_id, b.label, b.forward_approvals, b.sync_all_replies,
                b.watermark_seq, b.created_at, b.updated_at
         FROM qq_bridge_chat_bindings b
         JOIN chats c ON c.id = b.chat_id
         WHERE b.qq_user = ?
           AND c.archived = 0 AND c.kind != 'top' AND c.kind != 'agent' AND c.is_responsibility = 0",
    )
    .bind(qq_user)
    .fetch_optional(&store.pool)
    .await?)
}

pub(crate) async fn list_bindings_for_chat(
    store: &Store,
    chat_id: &str,
) -> Result<Vec<ChatBinding>> {
    if chat_id == "top" {
        return Ok(Vec::new());
    }
    Ok(sqlx::query_as(
        "SELECT b.qq_user, b.chat_id, b.label, b.forward_approvals, b.sync_all_replies,
                b.watermark_seq, b.created_at, b.updated_at
         FROM qq_bridge_chat_bindings b
         JOIN chats c ON c.id = b.chat_id
         WHERE b.chat_id = ?
           AND c.archived = 0 AND c.kind != 'top' AND c.kind != 'agent' AND c.is_responsibility = 0
         ORDER BY b.created_at ASC, b.qq_user ASC",
    )
    .bind(chat_id)
    .fetch_all(&store.pool)
    .await?)
}

pub(crate) async fn has_any_chat_bindings(store: &Store) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(
             SELECT 1 FROM qq_bridge_chat_bindings b
             JOIN chats c ON c.id = b.chat_id
             WHERE c.archived = 0 AND c.kind != 'top' AND c.kind != 'agent' AND c.is_responsibility = 0
         )",
    )
    .fetch_one(&store.pool)
    .await?)
}

pub(crate) async fn has_any_recipients(store: &Store, cfg: &QqBridgeConfig) -> Result<bool> {
    if !cfg.allowed_users.is_empty() {
        return Ok(true);
    }
    Ok(has_any_chat_bindings(store).await? || super::groups::has_active(store, &cfg.qq_account).await?)
}

pub(crate) async fn is_authorized_qq_user(
    store: &Store,
    cfg: &QqBridgeConfig,
    qq_user: &str,
) -> Result<bool> {
    if qq_user.is_empty() {
        return Ok(false);
    }
    if cfg.allowed_users.iter().any(|u| u == qq_user) {
        return Ok(true);
    }
    Ok(find_chat_binding_by_user(store, qq_user).await?.is_some())
}

pub(crate) async fn is_bridge_ready(store: &Store, cfg: &QqBridgeConfig) -> Result<bool> {
    Ok(has_any_recipients(store, cfg).await? && !cfg.event_secret.is_empty())
}

pub(crate) async fn advance_binding_watermark(
    store: &Store,
    qq_user: &str,
    chat_id: &str,
    seq: i64,
) -> Result<()> {
    let mut tx = store.write().await?;
    sqlx::query(
        "UPDATE qq_bridge_chat_bindings
         SET watermark_seq = ?, updated_at = ?
         WHERE qq_user = ? AND chat_id = ? AND watermark_seq < ?",
    )
    .bind(seq)
    .bind(now())
    .bind(qq_user)
    .bind(chat_id)
    .bind(seq)
    .execute(&mut *tx)
    .await?;
    store.commit(tx).await
}

pub(crate) async fn upsert_chat_binding(
    store: &Store,
    req: ChatBindingUpsert,
) -> Result<ChatBindingView> {
    let _guard = store.qq_delivery_lock.lock().await;
    let qq_user = validate_qq_id(&req.qq_user, "qq_user")?;
    let chat_id = req.chat_id.trim().to_owned();
    if chat_id.is_empty() {
        return Err(Fault::invalid("请选择要链接的对话"));
    }
    if chat_id == "top" {
        return Err(Fault::invalid(
            "顶层总控请直接添加到总控白名单，无需作为项目对话链接",
        ));
    }
    let cfg = load_config(store).await?;
    if !cfg.qq_account.is_empty() && cfg.qq_account == qq_user {
        return Err(Fault::invalid("不能将机器人小号自身链接为联系人 QQ"));
    }
    if cfg.allowed_users.iter().any(|u| u == &qq_user) {
        return Err(Fault::conflict(format!(
            "QQ 号 {qq_user} 已在总控白名单中，请先从总控白名单移除后再链接到项目对话"
        )));
    }

    let ts = now();
    let now_secs = ts / 1000;
    let mut tx = store.write().await?;

    let target_meta: Option<(String, i64, i64)> = sqlx::query_as(
        "SELECT kind, is_responsibility, archived FROM chats WHERE id = ?",
    )
    .bind(&chat_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((kind, is_resp, archived)) = target_meta else {
        return Err(Fault::missing("目标项目对话"));
    };
    if kind == "top" || kind == "agent" || is_resp != 0 {
        return Err(Fault::invalid(
            "仅支持链接项目负责人、项目对话或独立对话",
        ));
    }
    if archived != 0 {
        return Err(Fault::conflict("目标对话已归档，请先取消归档"));
    }
    let wechat_bound: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM wechat_account WHERE chat_id=?)")
            .bind(&chat_id)
            .fetch_one(&mut *tx)
            .await?;
    if wechat_bound {
        return Err(Fault::conflict("目标对话已绑定微信，请先解除微信绑定"));
    }

    let existing: Option<ChatBinding> = sqlx::query_as(
        "SELECT qq_user, chat_id, label, forward_approvals, sync_all_replies,
                watermark_seq, created_at, updated_at
         FROM qq_bridge_chat_bindings WHERE qq_user = ?",
    )
    .bind(&qq_user)
    .fetch_optional(&mut *tx)
    .await?;

    if existing.is_none() {
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM qq_bridge_chat_bindings")
            .fetch_one(&mut *tx)
            .await?;
        if count >= 64 {
            return Err(Fault::invalid("最多支持配置 64 个项目对话 QQ 链接"));
        }
    }

    let original = existing.as_ref().map(|e| e.chat_id.as_str());
    let same_chat = original == Some(chat_id.as_str());
    if let Some(expected) = req.expected_chat_id.as_deref() {
        if original != Some(expected) {
            return Err(Fault::conflict("QQ binding changed since selection"));
        }
    } else if original.is_some() && !same_chat {
        return Err(Fault::conflict("confirm the existing QQ binding before reassignment"));
    }
    let label = match req.label {
        Some(raw) => truncate_chars(raw.trim(), 48),
        None => existing.as_ref().map(|e| e.label.clone()).unwrap_or_default(),
    };
    let forward_approvals = req.forward_approvals
        .unwrap_or_else(|| existing.as_ref().is_some_and(|e| e.forward_approvals));
    let sync_all_replies = req.sync_all_replies
        .unwrap_or_else(|| existing.as_ref().is_none_or(|e| e.sync_all_replies));
    let (watermark_seq, created_at) = if same_chat {
        let prev = existing.as_ref().unwrap();
        (prev.watermark_seq, prev.created_at)
    } else {
        let current_max: i64 =
            sqlx::query_scalar("SELECT COALESCE(MAX(seq), 0) FROM messages WHERE chat_id = ?")
                .bind(&chat_id)
                .fetch_one(&mut *tx)
                .await?;
        // Anchor history reconciliation at bind time so pre-binding QQ messages never replay into this chat.
        let rec_key = format!("recovery_since:{qq_user}");
        let prev_since: i64 = sqlx::query_scalar("SELECT value FROM qq_bridge_state WHERE key = ?")
            .bind(&rec_key)
            .fetch_optional(&mut *tx)
            .await?
            .and_then(|s: String| s.parse::<i64>().ok())
            .unwrap_or(0);
        let next_since = prev_since.max(now_secs);
        sqlx::query(
            "INSERT INTO qq_bridge_state (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(&rec_key)
        .bind(next_since.to_string())
        .bind(ts)
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM qq_bridge_state WHERE key IN (?,?)")
            .bind(format!("recovery_anchor:{qq_user}"))
            .bind(format!("recovery_gap:{qq_user}"))
            .execute(&mut *tx)
            .await?;
        (current_max, ts)
    };

    sqlx::query(
        "INSERT INTO qq_bridge_chat_bindings (
             qq_user, chat_id, label, forward_approvals, sync_all_replies,
             watermark_seq, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(qq_user) DO UPDATE SET
             chat_id = excluded.chat_id,
             label = excluded.label,
             forward_approvals = excluded.forward_approvals,
             sync_all_replies = excluded.sync_all_replies,
             watermark_seq = excluded.watermark_seq,
             created_at = excluded.created_at,
             updated_at = excluded.updated_at",
    )
    .bind(&qq_user)
    .bind(&chat_id)
    .bind(&label)
    .bind(if forward_approvals { 1 } else { 0 })
    .bind(if sync_all_replies { 1 } else { 0 })
    .bind(watermark_seq)
    .bind(created_at)
    .bind(ts)
    .execute(&mut *tx)
    .await?;

    // Ensure qq_bridge_config has generated secrets if this is the very first QQ recipient configured.
    if cfg.event_secret.is_empty() || cfg.onebot_token.is_empty() {
        let token = if cfg.onebot_token.is_empty() {
            generate_secret()
        } else {
            cfg.onebot_token.clone()
        };
        let secret = if cfg.event_secret.is_empty() {
            generate_secret()
        } else {
            cfg.event_secret.clone()
        };
        let token_blob = protect_secret(&token)?;
        let secret_blob = protect_secret(&secret)?;
        sqlx::query(
            "INSERT INTO qq_bridge_config (
                id, enabled, auto_start, auto_launch_napcat, forward_approvals, sync_all_replies,
                qq_account, allowed_users, onebot_url, listen_port, napcat_dir, send_roots,
                onebot_token_blob, event_secret_blob, max_attachments, max_attachment_mb, updated_at
            ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                onebot_token_blob = COALESCE(qq_bridge_config.onebot_token_blob, excluded.onebot_token_blob),
                event_secret_blob = COALESCE(qq_bridge_config.event_secret_blob, excluded.event_secret_blob),
                updated_at = excluded.updated_at",
        )
        .bind(if cfg.enabled { 1 } else { 0 })
        .bind(if cfg.auto_start { 1 } else { 0 })
        .bind(if cfg.auto_launch_napcat { 1 } else { 0 })
        .bind(if cfg.forward_approvals { 1 } else { 0 })
        .bind(if cfg.sync_all_replies { 1 } else { 0 })
        .bind(&cfg.qq_account)
        .bind(serde_json::to_string(&cfg.allowed_users)?)
        .bind(&cfg.onebot_url)
        .bind(i64::from(cfg.listen_port))
        .bind(&cfg.napcat_dir)
        .bind(serde_json::to_string(&cfg.send_roots)?)
        .bind(token_blob)
        .bind(secret_blob)
        .bind(cfg.max_attachments)
        .bind(UNLIMITED_ATTACHMENT_MB)
        .bind(ts)
        .execute(&mut *tx)
        .await?;
    }

    super::inbox::revoke_unbound(&mut tx).await?;
    cancel_unauthorized_outgoing(&mut tx).await?;
    emit(
        &mut tx,
        "qq_bridge.changed",
        json!({"reason":"bindings","qq_user":qq_user,"chat_id":chat_id}),
    )
    .await?;
    store.commit(tx).await?;

    let view: ChatBindingView = sqlx::query_as(
        "SELECT b.qq_user, b.chat_id, c.title AS chat_title, c.kind AS chat_kind, c.archived,
                c.project_id, p.title AS project_name,
                CASE WHEN p.manager_chat_id = c.id THEN 1 ELSE 0 END AS is_manager,
                b.label, b.forward_approvals, b.sync_all_replies,
                b.watermark_seq, b.created_at, b.updated_at
         FROM qq_bridge_chat_bindings b
         JOIN chats c ON c.id = b.chat_id
         LEFT JOIN projects p ON p.id = c.project_id
         WHERE b.qq_user = ?",
    )
    .bind(&qq_user)
    .fetch_one(&store.pool)
    .await?;
    Ok(view)
}

pub(crate) async fn delete_chat_binding(
    store: &Store,
    raw_qq: &str,
    expected_chat_id: Option<&str>,
) -> Result<bool> {
    let _guard = store.qq_delivery_lock.lock().await;
    let qq_user = validate_qq_id(raw_qq, "qq_user")?;
    let mut tx = store.write().await?;
    let removed = sqlx::query("DELETE FROM qq_bridge_chat_bindings WHERE qq_user = ? AND (? IS NULL OR chat_id=?)")
        .bind(&qq_user)
        .bind(expected_chat_id)
        .bind(expected_chat_id)
        .execute(&mut *tx)
        .await?
        .rows_affected()
        > 0;
    if !removed && expected_chat_id.is_some() {
        return Err(Fault::conflict("QQ binding changed since selection"));
    }
    super::inbox::revoke_unbound(&mut tx).await?;
    cancel_unauthorized_outgoing(&mut tx).await?;
    emit(
        &mut tx,
        "qq_bridge.changed",
        json!({"reason":"bindings_deleted","qq_user":qq_user}),
    )
    .await?;
    store.commit(tx).await?;
    Ok(removed)
}

pub(crate) struct OutgoingDraft {
    pub dedup_key: String,
    pub qq_user: String,
    pub kind: String,
    pub text_content: Option<String>,
    pub file_path: Option<String>,
    pub display_name: Option<String>,
    pub source_seq: Option<i64>,
    pub target_chat_id: Option<String>,
}

pub(crate) async fn enqueue_outgoing(store: &Store, items: Vec<OutgoingDraft>) -> Result<usize> {
    if items.is_empty() {
        return Ok(0);
    }
    let mut tx = store.write().await?;
    let inserted = enqueue_outgoing_in(&mut tx, items).await?;
    store.commit(tx).await?;
    Ok(inserted)
}

pub(crate) async fn enqueue_outgoing_in(
    db: &mut sqlx::SqliteConnection,
    items: Vec<OutgoingDraft>,
) -> Result<usize> {
    let mut inserted = 0usize;
    let ts = now();
    for item in items {
        let scope_chat = item.target_chat_id.as_deref().unwrap_or("top");
        let rows = sqlx::query(
            "INSERT OR IGNORE INTO qq_bridge_outgoing
             (id, dedup_key, qq_user, kind, text_content, file_path, display_name, source_seq,
              status, attempts, created_at, updated_at, target_chat_id)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?
             WHERE (
                 (? = 'top' AND ? IN (SELECT u.value FROM qq_bridge_config c, json_each(c.allowed_users) u WHERE c.id=1))
                 OR (? != 'top' AND EXISTS (
                     SELECT 1 FROM qq_bridge_chat_bindings b
                     JOIN chats ch ON ch.id = b.chat_id AND ch.archived = 0
                     WHERE b.qq_user = ? AND b.chat_id = ?
                 ))
             )",
        )
        .bind(id())
        .bind(&item.dedup_key)
        .bind(&item.qq_user)
        .bind(&item.kind)
        .bind(&item.text_content)
        .bind(&item.file_path)
        .bind(&item.display_name)
        .bind(item.source_seq)
        .bind(ts)
        .bind(ts)
        .bind(scope_chat)
        .bind(scope_chat)
        .bind(&item.qq_user)
        .bind(scope_chat)
        .bind(&item.qq_user)
        .bind(scope_chat)
        .execute(&mut *db)
        .await?
        .rows_affected();
        inserted += rows as usize;
    }
    if inserted > 0 {
        emit(db, "qq_bridge.changed", json!({"reason":"outgoing_queued"})).await?;
    }
    Ok(inserted)
}

// A revoked item remains terminal even if its recipient is granted access later.
// Prior versions could also queue media by interpreting text in top-chat replies.
async fn cancel_unauthorized_outgoing(db: &mut sqlx::SqliteConnection) -> Result<u64> {
    let rows = sqlx::query(
        "UPDATE qq_bridge_outgoing SET status = 'revoked', updated_at = ?,
         last_error = CASE WHEN status = 'uncertain' THEN '重试授权已撤销，原投递结果未知'
                      ELSE '投递授权已撤销' END
         WHERE status IN ('queued','uncertain') AND (
             (COALESCE(target_chat_id, 'top') = 'top' AND NOT EXISTS (
                 SELECT 1 FROM qq_bridge_config c, json_each(c.allowed_users) u
                 WHERE c.id=1 AND u.value=qq_bridge_outgoing.qq_user
             ))
             OR (COALESCE(target_chat_id, 'top') != 'top' AND NOT EXISTS (
                 SELECT 1 FROM qq_bridge_chat_bindings b
                 JOIN chats ch ON ch.id = b.chat_id AND ch.archived = 0
                 WHERE b.qq_user = qq_bridge_outgoing.qq_user
                   AND b.chat_id = qq_bridge_outgoing.target_chat_id
             ))
             OR ((dedup_key GLOB 'top_msg:*' OR dedup_key GLOB 'chat_msg:*') AND kind IN ('image','file'))
         )",
    )
    .bind(now())
    .execute(&mut *db)
    .await?
    .rows_affected();
    if rows > 0 {
        emit(db, "qq_bridge.changed", json!({"reason":"outgoing_revoked"})).await?;
    }
    Ok(rows)
}

pub(crate) async fn recover_inflight_outgoing(store: &Store) -> Result<u64> {
    let _guard = store.qq_delivery_lock.lock().await;
    let mut tx = store.write().await?;
    let rows = sqlx::query(
        "UPDATE qq_bridge_outgoing
         SET status = 'uncertain',
             last_error = COALESCE(last_error, '后台重启时正在发送，为避免重复未自动重发，请确认后手动重试'),
             updated_at = ?
         WHERE status = 'sending'",
    )
    .bind(now())
    .execute(&mut *tx)
    .await?
    .rows_affected();
    cancel_unauthorized_outgoing(&mut tx).await?;
    store.commit(tx).await?;
    Ok(rows)
}

pub(crate) async fn claim_next_outgoing(store: &Store) -> Result<Option<OutgoingRecord>> {
    let mut tx = store.write().await?;
    let cancelled = cancel_unauthorized_outgoing(&mut tx).await?;
    let row: Option<OutgoingRecord> = sqlx::query_as(
        "SELECT * FROM qq_bridge_outgoing WHERE status = 'queued' ORDER BY enqueue_seq LIMIT 1",
    )
    .fetch_optional(&mut *tx)
    .await?;
    let Some(mut item) = row else {
        if cancelled > 0 {
            store.commit(tx).await?;
        }
        return Ok(None);
    };
    let ts = now();
    sqlx::query(
        "UPDATE qq_bridge_outgoing
         SET status = 'sending', attempts = attempts + 1, updated_at = ?
         WHERE id = ?",
    )
    .bind(ts)
    .bind(&item.id)
    .execute(&mut *tx)
    .await?;
    store.commit(tx).await?;
    item.status = "sending".into();
    item.attempts += 1;
    item.updated_at = ts;
    Ok(Some(item))
}

pub(crate) async fn finish_outgoing_sent(
    store: &Store,
    outgoing_id: &str,
    remote_message_id: Option<&str>,
) -> Result<()> {
    let mut tx = store.write().await?;
    sqlx::query(
        "UPDATE qq_bridge_outgoing
         SET status = 'sent', remote_message_id = ?, last_error = NULL, updated_at = ?
         WHERE id = ?",
    )
    .bind(remote_message_id)
    .bind(now())
    .bind(outgoing_id)
    .execute(&mut *tx)
    .await?;
    emit(&mut tx, "qq_bridge.changed", json!({"reason":"outgoing_sent"})).await?;
    store.commit(tx).await
}

pub(crate) async fn finish_outgoing_uncertain(
    store: &Store,
    outgoing_id: &str,
    error: &str,
) -> Result<()> {
    let mut tx = store.write().await?;
    sqlx::query(
        "UPDATE qq_bridge_outgoing
         SET status = 'uncertain', last_error = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(truncate_chars(error, 500))
    .bind(now())
    .bind(outgoing_id)
    .execute(&mut *tx)
    .await?;
    emit(
        &mut tx,
        "qq_bridge.changed",
        json!({"reason":"outgoing_uncertain"}),
    )
    .await?;
    store.commit(tx).await
}

pub(crate) async fn retry_uncertain_outgoing(
    store: &Store,
    outgoing_id: Option<&str>,
) -> Result<u64> {
    let mut tx = store.write().await?;
    cancel_unauthorized_outgoing(&mut tx).await?;
    let rows = if let Some(id_val) = outgoing_id {
        sqlx::query(
            "UPDATE qq_bridge_outgoing SET status = 'queued', updated_at = ?
             WHERE id = ? AND status = 'uncertain'",
        )
        .bind(now())
        .bind(id_val)
        .execute(&mut *tx)
        .await?
        .rows_affected()
    } else {
        sqlx::query(
            "UPDATE qq_bridge_outgoing SET status = 'queued', updated_at = ?
             WHERE status = 'uncertain'",
        )
        .bind(now())
        .execute(&mut *tx)
        .await?
        .rows_affected()
    };
    if rows > 0 {
        emit(&mut tx, "qq_bridge.changed", json!({"reason":"retry_uncertain"})).await?;
    }
    store.commit(tx).await?;
    Ok(rows)
}

pub(crate) async fn clear_uncertain_outgoing(
    store: &Store,
    outgoing_id: Option<&str>,
) -> Result<u64> {
    let mut tx = store.write().await?;
    let rows = if let Some(id_val) = outgoing_id {
        sqlx::query(
            "UPDATE qq_bridge_outgoing SET status = 'dismissed', updated_at = ?
             WHERE id = ? AND status = 'uncertain'",
        )
        .bind(now())
        .bind(id_val)
        .execute(&mut *tx)
        .await?
        .rows_affected()
    } else {
        sqlx::query(
            "UPDATE qq_bridge_outgoing SET status = 'dismissed', updated_at = ?
             WHERE status = 'uncertain'",
        )
        .bind(now())
        .execute(&mut *tx)
        .await?
        .rows_affected()
    };
    if rows > 0 {
        emit(&mut tx, "qq_bridge.changed", json!({"reason":"clear_uncertain"})).await?;
    }
    store.commit(tx).await?;
    Ok(rows)
}

pub(crate) async fn recent_incoming(store: &Store, limit: i64) -> Result<Vec<IncomingRecord>> {
    Ok(sqlx::query_as(
        "SELECT * FROM qq_bridge_incoming ORDER BY created_at DESC, rowid DESC LIMIT ?",
    )
    .bind(limit.clamp(1, 50))
    .fetch_all(&store.pool)
    .await?)
}

pub(crate) async fn recent_outgoing(store: &Store, limit: i64) -> Result<Vec<OutgoingRecord>> {
    Ok(sqlx::query_as(
        "SELECT * FROM qq_bridge_outgoing ORDER BY enqueue_seq DESC LIMIT ?",
    )
    .bind(limit.clamp(1, 50))
    .fetch_all(&store.pool)
    .await?)
}

pub(crate) async fn uncertain_outgoing(store: &Store) -> Result<Vec<OutgoingRecord>> {
    Ok(sqlx::query_as(
        "SELECT * FROM qq_bridge_outgoing WHERE status = 'uncertain' ORDER BY enqueue_seq LIMIT 50",
    )
    .fetch_all(&store.pool)
    .await?)
}

pub(crate) async fn allowed_send_roots(store: &Store, cfg: &QqBridgeConfig) -> Result<Vec<PathBuf>> {
    let mut roots = vec![store.root.join("qq-bridge").join("outbox")];
    let project_roots: Vec<String> = sqlx::query_scalar("SELECT root FROM projects WHERE workspace_trusted=1")
        .fetch_all(&store.pool)
        .await?;
    for root in project_roots {
        if let Ok(path) = crate::files::paths::approved_directory(&root) {
            roots.push(path);
        }
    }
    for root in &cfg.send_roots {
        roots.push(PathBuf::from(root));
    }
    Ok(roots)
}

pub(crate) async fn allowed_send_roots_for_chat(
    store: &Store,
    cfg: &QqBridgeConfig,
    chat_id: &str,
) -> Result<Vec<PathBuf>> {
    if chat_id == "top" {
        return allowed_send_roots(store, cfg).await;
    }
    let mut roots = vec![store.root.join("qq-bridge").join("outbox")];
    let project_root: Option<String> = sqlx::query_scalar(
        "SELECT p.root FROM chats c
         JOIN projects p ON p.id = c.project_id
         WHERE c.id = ? AND p.workspace_trusted = 1",
    )
    .bind(chat_id)
    .fetch_optional(&store.pool)
    .await?;
    if let Some(root) = project_root
        && let Ok(path) = crate::files::paths::approved_directory(&root)
    {
        roots.push(path);
    }
    Ok(roots)
}

pub(crate) fn read_napcat_webui_url(napcat_dir: &str) -> Option<String> {
    let trimmed = napcat_dir.trim();
    if trimmed.is_empty() {
        return None;
    }
    let webui_path = Path::new(trimmed)
        .join("napcat")
        .join("config")
        .join("webui.json");
    let raw = std::fs::read_to_string(&webui_path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let host_raw = parsed
        .get("host")
        .and_then(Value::as_str)
        .unwrap_or("127.0.0.1")
        .trim();
    let host = match host_raw {
        "" | "0.0.0.0" | "127.0.0.1" | "localhost" => "127.0.0.1",
        "::1" | "[::1]" => "[::1]",
        _ => return None,
    };
    let port = parsed
        .get("port")
        .and_then(Value::as_u64)
        .filter(|&p| (1..=65535).contains(&p))
        .unwrap_or(6099);
    let token = parsed
        .get("token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if token.is_empty() {
        Some(format!("http://{host}:{port}/webui/"))
    } else {
        Some(format!(
            "http://{host}:{port}/webui/?token={}",
            percent_encode_query_value(token)
        ))
    }
}

pub(crate) struct ImportedConfig {
    config: QqBridgeConfig,
    pub(crate) source: PathBuf,
    napcat_only: bool,
}

pub(crate) fn import_config_from_path(input_path: &Path) -> Result<ImportedConfig> {
    if !input_path.exists() {
        return Err(Fault::invalid(format!(
            "找不到要导入的配置文件或目录: {}",
            input_path.display()
        )));
    }

    if input_path.is_file() {
        let fname = input_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        if fname.starts_with("onebot11_") && fname.ends_with(".json") {
            return import_from_napcat_onebot_file(input_path, None);
        }
        let base_dir = input_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        return import_from_bridge_json(&base_dir, input_path);
    }

    // Directory selected: prefer config.json if present, otherwise inspect NapCat onebot11_<qq>.json
    let direct_json = input_path.join("config.json");
    if direct_json.is_file() {
        return import_from_bridge_json(input_path, &direct_json);
    }

    if let Some(onebot_file) = find_napcat_onebot_file(input_path) {
        return import_from_napcat_onebot_file(&onebot_file, Some(input_path));
    }

    Err(Fault::invalid(
        "所选目录中未找到 config.json 或 NapCat 的 napcat/config/onebot11_<QQ号>.json",
    ))
}

fn find_napcat_onebot_file(dir: &Path) -> Option<PathBuf> {
    let config_dirs = [
        dir.join("napcat").join("config"),
        dir.join("vendor").join("napcat-node").join("napcat").join("config"),
        dir.to_path_buf(),
    ];
    for cfg_dir in config_dirs {
        let Ok(entries) = std::fs::read_dir(&cfg_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if let Some(stem) = name
                .strip_prefix("onebot11_")
                .and_then(|s| s.strip_suffix(".json"))
                && !stem.is_empty()
                && stem.bytes().all(|b| b.is_ascii_digit())
            {
                return Some(path);
            }
        }
    }
    None
}

fn detect_napcat_runtime_dir(base_dir: &Path) -> Option<String> {
    let candidates = [
        base_dir.to_path_buf(),
        base_dir.join("napcat-node"),
        base_dir.join("vendor").join("napcat-node"),
    ];
    for dir in candidates {
        if dir.join("index.js").is_file() || dir.join("napcat").join("config").is_dir() {
            return Some(dir.to_string_lossy().into_owned());
        }
    }
    None
}

fn import_from_napcat_onebot_file(
    file_path: &Path,
    hint_dir: Option<&Path>,
) -> Result<ImportedConfig> {
    let raw = std::fs::read_to_string(file_path)
        .map_err(|e| Fault::invalid(format!("读取 NapCat 配置文件失败: {e}")))?;
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|e| Fault::invalid(format!("解析 NapCat OneBot11 配置失败: {e}")))?;

    if !["/network/httpServers", "/network/httpClients"]
        .iter()
        .any(|path| parsed.pointer(path).is_some_and(Value::is_array))
    {
        return Err(Fault::invalid("未找到 NapCat OneBot11 的 HTTP 配置"));
    }
    let mut cfg = QqBridgeConfig::default();

    if let Some(name) = file_path.file_name().and_then(|s| s.to_str())
        && let Some(qq) = name
            .strip_prefix("onebot11_")
            .and_then(|s| s.strip_suffix(".json"))
        && validate_qq_id(qq, "qq_account").is_ok()
    {
        cfg.qq_account = qq.to_owned();
    }

    if let Some(server) = parsed
        .pointer("/network/httpServers")
        .and_then(Value::as_array)
        .and_then(|arr| arr.iter().find(|s| s["enable"].as_bool() != Some(false)))
    {
        let host = match server["host"].as_str().unwrap_or("127.0.0.1").trim() {
            "" | "0.0.0.0" | "127.0.0.1" | "localhost" => "127.0.0.1",
            "::1" | "[::1]" => "[::1]",
            other => other,
        };
        let port = server["port"].as_u64().unwrap_or(13001);
        let candidate_url = format!("http://{host}:{port}");
        if let Ok(valid_url) = validate_loopback_onebot_url(&candidate_url) {
            cfg.onebot_url = valid_url;
        }
        if let Some(tok) = server["token"].as_str()
            && !tok.trim().is_empty()
        {
            cfg.onebot_token = tok.trim().to_owned();
        }
    }

    if let Some(client) = parsed
        .pointer("/network/httpClients")
        .and_then(Value::as_array)
        .and_then(|arr| arr.iter().find(|c| c["enable"].as_bool() != Some(false)))
    {
        if let Some(url_str) = client["url"].as_str()
            && let Ok(parsed_url) = Url::parse(url_str)
            && let Some(port) = parsed_url.port()
            && validate_listen_port(port).is_ok()
        {
            cfg.listen_port = port;
        }
        if let Some(sec) = client["token"].as_str()
            && !sec.trim().is_empty()
        {
            cfg.event_secret = sec.trim().to_owned();
        }
    }

    // Resolve NapCat runtime root from hint_dir or grandparent of napcat/config/onebot11_*.json
    if let Some(dir) = hint_dir.and_then(detect_napcat_runtime_dir) {
        cfg.napcat_dir = dir;
    } else if let Some(root) = file_path
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        && let Some(dir) = detect_napcat_runtime_dir(root)
    {
        cfg.napcat_dir = dir;
    }

    if cfg.onebot_token.is_empty() {
        cfg.onebot_token = generate_secret();
    }
    if cfg.event_secret.is_empty() {
        cfg.event_secret = generate_secret();
    }

    Ok(ImportedConfig { config: cfg, source: file_path.to_owned(), napcat_only: true })
}

fn import_from_bridge_json(base_dir: &Path, config_file: &Path) -> Result<ImportedConfig> {
    let raw = std::fs::read_to_string(config_file)
        .map_err(|e| Fault::invalid(format!("读取配置文件失败: {e}")))?;
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|e| Fault::invalid(format!("解析 config.json 失败: {e}")))?;

    // Older portable bridge configs omit the switches. Keep their defaults
    // but never silently turn an explicit opt-out back on.
    let switch = |name: &str| match parsed.get(name) {
        Some(value) => value
            .as_bool()
            .ok_or_else(|| Fault::invalid(format!("{name} 必须为 true 或 false"))),
        None => Ok(true),
    };
    let mut cfg = QqBridgeConfig {
        enabled: switch("enabled")?,
        auto_start: switch("auto_start")?,
        forward_approvals: switch("forward_approvals")?,
        sync_all_replies: switch("sync_all_replies")?,
        // Importing a file must not opt into launching a local executable.
        ..QqBridgeConfig::default()
    };

    if let Some(value) = parsed.get("qq_account")
        && value.as_str().is_none_or(|s| !s.trim().is_empty())
    {
        let qq = json_string_or_int(value)
            .ok_or_else(|| Fault::invalid("qq_account 必须为 QQ 号"))?;
        cfg.qq_account = validate_qq_id(&qq, "qq_account")?;
    }
    if let Some(value) = parsed.get("allowed_users") {
        let users = value
            .as_array()
            .ok_or_else(|| Fault::invalid("allowed_users 必须为 QQ 号数组"))?
            .iter()
            .map(|v| json_string_or_int(v).ok_or_else(|| Fault::invalid("allowed_users 包含无效 QQ 号")))
            .collect::<Result<Vec<_>>>()?;
        cfg.allowed_users = normalize_allowed_users(&users)?;
    }
    if let Some(value) = parsed.get("onebot_url") {
        let url = value
            .as_str()
            .ok_or_else(|| Fault::invalid("onebot_url 必须为本机 HTTP 地址"))?;
        cfg.onebot_url = validate_loopback_onebot_url(url)?;
    }
    if let Some(value) = parsed.get("listen_port") {
        let port = value
            .as_u64()
            .and_then(|n| u16::try_from(n).ok())
            .ok_or_else(|| Fault::invalid("listen_port 必须为 0 或 1024-65535 之间的整数"))?;
        cfg.listen_port = validate_listen_port(port)?;
    }
    if let Some(token) = parsed.get("onebot_token").and_then(Value::as_str) {
        cfg.onebot_token = token.trim().to_owned();
    }
    if let Some(secret) = parsed.get("event_secret").and_then(Value::as_str) {
        cfg.event_secret = secret.trim().to_owned();
    }
    if cfg.qq_account.is_empty()
        && cfg.allowed_users.is_empty()
        && parsed.get("onebot_url").is_none()
        && cfg.onebot_token.is_empty()
        && cfg.event_secret.is_empty()
    {
        return Err(Fault::invalid("未找到 QQ 桥接配置，请选择桥接或 OneBot11 配置文件"));
    }
    if let Some(max_a) = parsed.get("max_attachments").and_then(Value::as_i64) {
        cfg.max_attachments = max_a.clamp(1, 20);
    }
    let mut roots = Vec::new();
    if let Some(arr) = parsed.get("send_roots").and_then(Value::as_array) {
        for val in arr {
            if let Some(s) = val.as_str()
                && !s.trim().is_empty()
            {
                roots.push(s.trim().to_owned());
            }
        }
    }
    cfg.send_roots = normalize_send_roots(&roots)?;

    if let Some(explicit_napcat) = parsed.get("napcat_dir").and_then(Value::as_str)
        && !explicit_napcat.trim().is_empty()
    {
        cfg.napcat_dir = explicit_napcat.trim().to_owned();
    } else if let Some(detected) = detect_napcat_runtime_dir(base_dir) {
        cfg.napcat_dir = detected;
    }

    if cfg.onebot_token.is_empty() {
        cfg.onebot_token = generate_secret();
    }
    if cfg.event_secret.is_empty() {
        cfg.event_secret = generate_secret();
    }

    Ok(ImportedConfig { config: cfg, source: config_file.to_owned(), napcat_only: false })
}

pub(crate) fn build_napcat_onebot_payload(cfg: &QqBridgeConfig) -> Result<Value> {
    if cfg.onebot_token.trim().is_empty() || cfg.event_secret.trim().is_empty() {
        return Err(Fault::invalid(
            "请先保存配置以生成 OneBot Token 和事件签名密钥",
        ));
    }
    let onebot_url = Url::parse(&cfg.onebot_url)
        .map_err(|_| Fault::invalid("onebot_url 格式无效"))?;
    let api_port = onebot_url.port_or_known_default().unwrap_or(13001);
    let listen_port = cfg.listen_port;
    if listen_port == 0 {
        return Err(Fault::invalid(
            "自动分配的事件端口尚未就绪，请先开启连接或设置固定端口",
        ));
    }
    Ok(json!({
        "network": {
            "httpServers": [
                {
                    "name": "subwake-api",
                    "enable": true,
                    "host": "127.0.0.1",
                    "port": api_port,
                    "token": cfg.onebot_token,
                    "enableCors": false,
                    "enableWebsocket": false,
                    "messagePostFormat": "array",
                    "debug": false
                }
            ],
            "httpClients": [
                {
                    "name": "subwake-events",
                    "enable": true,
                    "url": format!("http://127.0.0.1:{listen_port}/events"),
                    "token": cfg.event_secret,
                    "messagePostFormat": "array",
                    "reportSelfMessage": false,
                    "debug": false
                }
            ],
            "websocketServers": [],
            "websocketClients": [],
            "plugins": []
        },
        "musicSignUrl": "",
        "enableLocalFile2Url": false,
        "parseMultMsg": false
    }))
}

pub(crate) fn write_napcat_onebot_config(cfg: &QqBridgeConfig, overwrite: bool) -> Result<PathBuf> {
    if cfg.napcat_dir.trim().is_empty() {
        return Err(Fault::invalid("请先配置 NapCat 目录 (napcat_dir)"));
    }
    if cfg.qq_account.trim().is_empty() {
        return Err(Fault::invalid("请先配置机器人 QQ 号 (qq_account)"));
    }
    let payload = build_napcat_onebot_payload(cfg)?;
    let napcat_root = Path::new(cfg.napcat_dir.trim());
    if !napcat_root.is_dir() {
        return Err(Fault::invalid(format!(
            "NapCat 目录不存在: {}",
            napcat_root.display()
        )));
    }

    let config_dir = napcat_root.join("napcat").join("config");
    std::fs::create_dir_all(&config_dir).map_err(Fault::internal)?;
    let target = config_dir.join(format!("onebot11_{}.json", cfg.qq_account.trim()));
    let exists = || {
        Fault::conflict(format!(
            "NapCat 配置文件已存在 ({})，如需覆盖请勾选覆盖写入",
            target.display()
        ))
    };
    let existed = target.try_exists().map_err(Fault::internal)?;
    if existed && !overwrite {
        return Err(exists());
    }
    let staged = tempfile::NamedTempFile::new_in(&config_dir).map_err(Fault::internal)?;
    serde_json::to_writer_pretty(staged.as_file(), &payload)?;
    staged.as_file().sync_all().map_err(Fault::internal)?;
    if existed {
        // A failed backup must leave both the old config and any prior backup
        // intact. Stage both files beside the target so replacement is atomic.
        let backup = target.with_extension("json.bak");
        let mut copy = tempfile::NamedTempFile::new_in(&config_dir).map_err(Fault::internal)?;
        {
            let mut original = std::fs::File::open(&target).map_err(Fault::internal)?;
            std::io::copy(&mut original, &mut copy).map_err(Fault::internal)?;
        }
        copy.as_file().sync_all().map_err(Fault::internal)?;
        copy.persist(&backup).map_err(|e| Fault::internal(e.error))?;
        staged.persist(&target).map_err(|e| Fault::internal(e.error))?;
    } else {
        staged.persist_noclobber(&target).map_err(|e| {
            if e.error.kind() == std::io::ErrorKind::AlreadyExists {
                exists()
            } else {
                Fault::internal(e.error)
            }
        })?;
    }
    Ok(target)
}

fn json_string_or_int(val: &Value) -> Option<String> {
    match val {
        Value::String(s) => Some(s.trim().to_owned()).filter(|s| !s.is_empty()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

pub(crate) fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}
