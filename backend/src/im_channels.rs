//! Structured `agent_notices` (notice / fyi with dedupe_key upsert) and external IM notification
//! & decision card channels (Feishu/Lark, DingTalk, WeCom, Slack, Discord, generic Webhook).

mod endpoint;
pub(crate) use endpoint::upgrade_endpoints;

use crate::error::{Fault, Result};
use crate::store::{Store, emit};
use crate::types::{id, nonempty, now};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::Duration;

const VALID_CHANNEL_KINDS: &[&str] =
    &["feishu", "dingtalk", "wecom", "slack", "discord", "webhook"];

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct AgentNotice {
    pub id: String,
    pub dedupe_key: Option<String>,
    pub kind: String, // "notice" | "fyi"
    pub title: String,
    pub text: String,
    pub about: Option<String>,
    pub chat_id: Option<String>,
    pub run_id: Option<String>,
    pub responsibility_id: Option<String>,
    pub acknowledged: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug)]
pub struct NewNotice {
    pub dedupe_key: Option<String>,
    pub kind: String,
    pub title: String,
    pub text: String,
    pub about: Option<String>,
    pub chat_id: Option<String>,
    pub run_id: Option<String>,
    pub responsibility_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ImChannelSummary {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub enabled: bool,
    pub endpoint_url: String,
    pub has_secret: bool,
    pub notify_kinds: Vec<String>,
    pub updated_at: i64,
}

#[derive(sqlx::FromRow)]
struct ImChannelRow {
    id: String,
    kind: String,
    name: String,
    enabled: i64,
    endpoint_url: String,
    endpoint_blob: Vec<u8>,
    secret_blob: Option<Vec<u8>>,
    notify_kinds: String,
    updated_at: i64,
}

impl ImChannelRow {
    fn summary(&self) -> ImChannelSummary {
        ImChannelSummary {
            id: self.id.clone(),
            kind: self.kind.clone(),
            name: self.name.clone(),
            enabled: self.enabled != 0,
            endpoint_url: self.endpoint_url.clone(),
            has_secret: self.secret_blob.as_ref().is_some_and(|b| !b.is_empty()),
            notify_kinds: serde_json::from_str(&self.notify_kinds)
                .unwrap_or_else(|_| vec!["ask".into(), "notice".into()]),
            updated_at: self.updated_at,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ImChannelUpsert {
    pub kind: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub endpoint_url: Option<String>,
    pub secret: Option<String>,
    #[serde(default)]
    pub clear_secret: bool,
    pub notify_kinds: Option<Vec<String>>,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug)]
pub struct OutboundCard {
    pub kind: String, // "ask" | "notice" | "fyi"
    pub title: String,
    pub text: String,
    pub about: Option<String>,
    pub options: Vec<String>,
    pub recommend: Option<String>,
    pub approval_id: Option<String>,
}

fn protect_secret(value: &str) -> Result<Vec<u8>> {
    #[cfg(any(windows, target_os = "macos"))]
    {
        crate::provider::secret::protect(value)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = value;
        Err(Fault::invalid("Encrypted credential storage is unavailable on this platform"))
    }
}

fn unprotect_secret(blob: &[u8]) -> Result<String> {
    #[cfg(any(windows, target_os = "macos"))]
    {
        crate::provider::secret::unprotect(blob)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = blob;
        Err(Fault::invalid("Encrypted credential storage is unavailable on this platform"))
    }
}

/// Pure-Rust RFC 2104 HMAC-SHA256 (used for Feishu & DingTalk webhook signing).
pub(crate) fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        let digest = Sha256::digest(key);
        block[..32].copy_from_slice(&digest);
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Vec::with_capacity(64 + data.len());
    for byte in &block {
        inner.push(byte ^ 0x36);
    }
    inner.extend_from_slice(data);
    let inner_hash = Sha256::digest(&inner);
    let mut outer = [0u8; 96];
    for (idx, byte) in block.iter().enumerate() {
        outer[idx] = byte ^ 0x5c;
    }
    outer[64..].copy_from_slice(&inner_hash);
    let final_hash = Sha256::digest(outer);
    let mut out = [0u8; 32];
    out.copy_from_slice(&final_hash);
    out
}

fn validate_channel_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|_| Fault::invalid("invalid channel endpoint_url"))?;
    match parsed.scheme() {
        "https" => Ok(trimmed.to_owned()),
        "http" => {
            let host = parsed.host_str().unwrap_or("");
            if matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]") {
                Ok(trimmed.to_owned())
            } else {
                Err(Fault::invalid(
                    "external IM webhook URLs must use https (http allowed only on loopback)",
                ))
            }
        }
        _ => Err(Fault::invalid("endpoint_url must use https or local http")),
    }
}

fn normalize_notify_kinds(kinds: Option<Vec<String>>) -> Result<Vec<String>> {
    let raw = kinds.unwrap_or_else(|| vec!["ask".into(), "notice".into()]);
    let mut out = Vec::new();
    for k in raw {
        let norm = k.trim().to_ascii_lowercase();
        if !matches!(norm.as_str(), "ask" | "notice" | "fyi") {
            return Err(Fault::invalid(
                "notify_kinds entries must be ask, notice, or fyi",
            ));
        }
        if !out.contains(&norm) {
            out.push(norm);
        }
    }
    Ok(out)
}

impl Store {
    /// Upserts a non-blocking `notice` or `fyi` card. When `dedupe_key` is provided and already
    /// exists, updates the card in place without creating spam duplicates.
    pub async fn upsert_notice(&self, input: NewNotice) -> Result<(AgentNotice, bool)> {
        let kind = match input.kind.trim().to_ascii_lowercase().as_str() {
            "notice" => "notice",
            "fyi" => "fyi",
            _ => return Err(Fault::invalid("notice kind must be notice or fyi")),
        };
        nonempty(&input.title, 240, "notice title")?;
        nonempty(&input.text, 16 * 1024, "notice text")?;
        let dedupe = input
            .dedupe_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(160).collect::<String>());
        let ts = now();
        let mut tx = self.write().await?;
        let existing_id: Option<String> = if let Some(key) = &dedupe {
            sqlx::query_scalar("SELECT id FROM agent_notices WHERE dedupe_key = ?")
                .bind(key)
                .fetch_optional(&mut *tx)
                .await?
        } else {
            None
        };
        let (notice, created): (AgentNotice, bool) = if let Some(eid) = existing_id {
            let row: AgentNotice = sqlx::query_as(
                "UPDATE agent_notices
                 SET kind=?, title=?, text=?, about=?, chat_id=COALESCE(?, chat_id),
                     run_id=COALESCE(?, run_id), responsibility_id=COALESCE(?, responsibility_id),
                     acknowledged=0, updated_at=?
                 WHERE id=? RETURNING *",
            )
            .bind(kind)
            .bind(input.title.trim())
            .bind(input.text.trim())
            .bind(input.about.as_deref().map(str::trim))
            .bind(&input.chat_id)
            .bind(&input.run_id)
            .bind(&input.responsibility_id)
            .bind(ts)
            .bind(&eid)
            .fetch_one(&mut *tx)
            .await?;
            (row, false)
        } else {
            let row: AgentNotice = sqlx::query_as(
                "INSERT INTO agent_notices
                 (id, dedupe_key, kind, title, text, about, chat_id, run_id, responsibility_id, acknowledged, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?) RETURNING *",
            )
            .bind(id())
            .bind(&dedupe)
            .bind(kind)
            .bind(input.title.trim())
            .bind(input.text.trim())
            .bind(input.about.as_deref().map(str::trim))
            .bind(&input.chat_id)
            .bind(&input.run_id)
            .bind(&input.responsibility_id)
            .bind(ts)
            .bind(ts)
            .fetch_one(&mut *tx)
            .await?;
            (row, true)
        };
        emit(
            &mut tx,
            "notice.updated",
            json!({
                "id": notice.id,
                "kind": notice.kind,
                "dedupe_key": notice.dedupe_key,
                "created": created
            }),
        )
        .await?;
        self.commit(tx).await?;
        Ok((notice, created))
    }

    pub async fn notices(&self, unread_only: bool, limit: i64) -> Result<Vec<AgentNotice>> {
        Ok(sqlx::query_as(
            "SELECT * FROM agent_notices
             WHERE (NOT ? OR acknowledged = 0)
             ORDER BY updated_at DESC LIMIT ?",
        )
        .bind(unread_only)
        .bind(limit.clamp(1, 200))
        .fetch_all(&self.pool)
        .await?)
    }

    pub async fn acknowledge_notice(&self, notice_id: &str) -> Result<AgentNotice> {
        let mut tx = self.write().await?;
        let row: AgentNotice = sqlx::query_as(
            "UPDATE agent_notices SET acknowledged = 1, updated_at = ? WHERE id = ? RETURNING *",
        )
        .bind(now())
        .bind(notice_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Fault::missing("notice"))?;
        emit(
            &mut tx,
            "notice.updated",
            json!({"id": row.id, "acknowledged": true}),
        )
        .await?;
        self.commit(tx).await?;
        Ok(row)
    }

    pub async fn im_channels(&self) -> Result<Vec<ImChannelSummary>> {
        let rows: Vec<ImChannelRow> =
            sqlx::query_as("SELECT * FROM im_channels ORDER BY updated_at DESC, id")
                .fetch_all(&self.pool)
                .await?;
        Ok(rows.iter().map(ImChannelRow::summary).collect())
    }

    pub async fn save_im_channel(
        &self,
        existing_id: Option<&str>,
        input: ImChannelUpsert,
    ) -> Result<ImChannelSummary> {
        let kind = input.kind.trim().to_ascii_lowercase();
        if !VALID_CHANNEL_KINDS.contains(&kind.as_str()) {
            return Err(Fault::invalid(
                "kind must be feishu, dingtalk, wecom, slack, discord, or webhook",
            ));
        }
        nonempty(&input.name, 120, "channel name")?;
        let supplied_endpoint = input
            .endpoint_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let notify_kinds = normalize_notify_kinds(input.notify_kinds)?;
        let ts = now();

        let mut tx = self.write().await?;
        let row: ImChannelRow = if let Some(cid) = existing_id {
            let old: ImChannelRow = sqlx::query_as("SELECT * FROM im_channels WHERE id = ?")
                .bind(cid)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(|| Fault::missing("im channel"))?;
            let replacement = supplied_endpoint
                .filter(|s| *s != old.endpoint_url)
                .map(validate_channel_url)
                .transpose()?;
            let target_changed = match &replacement {
                Some(url) => {
                    endpoint::open(&self.root, &old.endpoint_blob).ok().as_ref() != Some(url)
                }
                None => false,
            };
            let (endpoint_url, endpoint_blob) = match replacement {
                Some(url) => (endpoint::display(&url)?, endpoint::seal(&self.root, &url)?),
                None => (old.endpoint_url, old.endpoint_blob),
            };
            let secret_blob = if input.clear_secret {
                None
            } else if let Some(sec) = input.secret.as_deref().filter(|s| !s.trim().is_empty()) {
                Some(protect_secret(sec.trim())?)
            } else if target_changed || kind != old.kind {
                None
            } else {
                old.secret_blob
            };
            sqlx::query_as(
                "UPDATE im_channels
                 SET kind=?, name=?, enabled=?, endpoint_url=?, endpoint_blob=?, secret_blob=?, notify_kinds=?, updated_at=?
                 WHERE id=? RETURNING *",
            )
            .bind(&kind)
            .bind(input.name.trim())
            .bind(if input.enabled { 1 } else { 0 })
            .bind(&endpoint_url)
            .bind(endpoint_blob)
            .bind(secret_blob)
            .bind(serde_json::to_string(&notify_kinds)?)
            .bind(ts)
            .bind(cid)
            .fetch_one(&mut *tx)
            .await?
        } else {
            let endpoint_url = validate_channel_url(
                supplied_endpoint.ok_or_else(|| Fault::invalid("endpoint_url is required"))?,
            )?;
            let secret_blob = match input.secret.as_deref().filter(|s| !s.trim().is_empty()) {
                Some(sec) => Some(protect_secret(sec.trim())?),
                None => None,
            };
            sqlx::query_as(
                "INSERT INTO im_channels
                 (id, kind, name, enabled, endpoint_url, endpoint_blob, secret_blob, notify_kinds, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
            )
            .bind(id())
            .bind(&kind)
            .bind(input.name.trim())
            .bind(if input.enabled { 1 } else { 0 })
            .bind(endpoint::display(&endpoint_url)?)
            .bind(endpoint::seal(&self.root, &endpoint_url)?)
            .bind(secret_blob)
            .bind(serde_json::to_string(&notify_kinds)?)
            .bind(ts)
            .fetch_one(&mut *tx)
            .await?
        };
        emit(&mut tx, "im_channels.changed", json!({"id": row.id})).await?;
        self.commit(tx).await?;
        Ok(row.summary())
    }

    pub async fn delete_im_channel(&self, channel_id: &str) -> Result<()> {
        let mut tx = self.write().await?;
        let deleted = sqlx::query("DELETE FROM im_channels WHERE id = ?")
            .bind(channel_id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        if deleted == 0 {
            return Err(Fault::missing("im channel"));
        }
        emit(&mut tx, "im_channels.changed", json!({"id": channel_id})).await?;
        self.commit(tx).await
    }

    /// Dispatches a card to all enabled external IM channels subscribed to `card.kind`.
    pub async fn dispatch_im_card(&self, card: OutboundCard) -> Result<usize> {
        let rows: Vec<ImChannelRow> = sqlx::query_as("SELECT * FROM im_channels WHERE enabled = 1")
            .fetch_all(&self.pool)
            .await?;
        if rows.is_empty() {
            return Ok(0);
        }
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(12))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(Fault::internal)?;
        let mut sent = 0usize;
        for row in rows {
            let kinds: Vec<String> = serde_json::from_str(&row.notify_kinds).unwrap_or_default();
            if !kinds.iter().any(|k| k == &card.kind) {
                continue;
            }
            let Ok(url) = endpoint::open(&self.root, &row.endpoint_blob) else {
                continue;
            };
            let Ok(secret) = row.secret_blob.as_deref().map(unprotect_secret).transpose() else {
                continue;
            };
            if send_to_channel(&client, &row.kind, &url, secret.as_deref(), &card)
                .await
                .is_ok()
            {
                sent += 1;
            }
        }
        Ok(sent)
    }

    pub async fn test_im_channel(&self, channel_id: &str) -> Result<Value> {
        let row: ImChannelRow = sqlx::query_as("SELECT * FROM im_channels WHERE id = ?")
            .bind(channel_id)
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(|| Fault::missing("im channel"))?;
        let secret = match row.secret_blob.as_deref() {
            Some(blob) if !blob.is_empty() => Some(unprotect_secret(blob)?),
            _ => None,
        };
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(12))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(Fault::internal)?;
        let card = OutboundCard {
            kind: "notice".into(),
            title: "Subwake 通道连通性测试".into(),
            text: "这是一条来自 Subwake 的测试通知，配置已生效。".into(),
            about: Some(row.name.clone()),
            options: Vec::new(),
            recommend: None,
            approval_id: None,
        };
        send_to_channel(
            &client,
            &row.kind,
            &endpoint::open(&self.root, &row.endpoint_blob)?,
            secret.as_deref(),
            &card,
        )
        .await?;
        Ok(json!({"ok": true, "channel_id": row.id}))
    }
}

fn format_card_markdown(card: &OutboundCard) -> String {
    let prefix = match card.kind.as_str() {
        "ask" => "【需要拍板】",
        "fyi" => "【进展同步】",
        _ => "【Subwake 通知】",
    };
    let mut out = format!("{prefix} {}", card.title);
    if let Some(about) = card.about.as_deref().filter(|s| !s.is_empty()) {
        out.push_str(&format!("\n关联：{about}"));
    }
    out.push_str(&format!("\n\n{}", card.text));
    if !card.options.is_empty() {
        out.push_str("\n\n备选方案：");
        for (idx, opt) in card.options.iter().enumerate() {
            let mark = if card.recommend.as_deref() == Some(opt.as_str()) {
                " ★推荐"
            } else {
                ""
            };
            out.push_str(&format!("\n{}. {opt}{mark}", idx + 1));
        }
    }
    if let Some(aid) = &card.approval_id {
        let short = &aid[..aid.len().min(8)];
        out.push_str(&format!("\n\n审批编号：{short}"));
    }
    out
}

async fn send_to_channel(
    client: &reqwest::Client,
    kind: &str,
    endpoint_url: &str,
    secret: Option<&str>,
    card: &OutboundCard,
) -> Result<()> {
    let md = format_card_markdown(card);
    let mut target_url = endpoint_url.to_owned();
    let payload: Value = match kind {
        "feishu" => {
            let mut body = json!({
                "msg_type": "interactive",
                "card": {
                    "header": {
                        "title": { "tag": "plain_text", "content": card.title },
                        "template": if card.kind == "ask" { "orange" } else { "blue" }
                    },
                    "elements": [
                        { "tag": "markdown", "content": md }
                    ]
                }
            });
            if let Some(sec) = secret {
                let ts = (now() / 1000).to_string();
                let sign_str = format!("{ts}\n{sec}");
                let mac = hmac_sha256(sign_str.as_bytes(), b"");
                body["timestamp"] = json!(ts);
                body["sign"] = json!(STANDARD.encode(mac));
            }
            body
        }
        "dingtalk" => {
            if let Some(sec) = secret {
                let ts = now().to_string();
                let sign_str = format!("{ts}\n{sec}");
                let mac = hmac_sha256(sec.as_bytes(), sign_str.as_bytes());
                let b64 = STANDARD.encode(mac);
                let encoded = crate::qq_bridge::media::percent_encode_query_value(&b64);
                let sep = if target_url.contains('?') { '&' } else { '?' };
                target_url = format!("{target_url}{sep}timestamp={ts}&sign={encoded}");
            }
            json!({
                "msgtype": "markdown",
                "markdown": {
                    "title": card.title,
                    "text": md
                }
            })
        }
        "wecom" => json!({
            "msgtype": "markdown",
            "markdown": { "content": md }
        }),
        "slack" => json!({ "text": md }),
        "discord" => json!({ "content": md.chars().take(1900).collect::<String>() }),
        _ => json!({
            "event": "subwake.card",
            "kind": card.kind,
            "title": card.title,
            "text": card.text,
            "about": card.about,
            "options": card.options,
            "recommend": card.recommend,
            "approval_id": card.approval_id,
            "formatted": md,
            "timestamp": now()
        }),
    };

    let raw_body = serde_json::to_vec(&payload)?;
    let mut req = client
        .post(&target_url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(raw_body.clone());
    if kind == "webhook"
        && let Some(sec) = secret
    {
        let sig = hmac_sha256(sec.as_bytes(), &raw_body);
        let hex: String = sig.iter().map(|b| format!("{b:02x}")).collect();
        req = req
            .header("Authorization", format!("Bearer {sec}"))
            .header("X-Subwake-Signature", format!("sha256={hex}"));
    }

    let resp = req.send().await.map_err(|e| {
        Fault::upstream(format!(
            "IM channel {kind} request failed: {}",
            e.without_url()
        ))
    })?;
    if !resp.status().is_success() {
        return Err(Fault::upstream(format!(
            "IM channel {kind} returned HTTP {}",
            resp.status().as_u16()
        )));
    }
    validate_receipt(kind, resp).await
}

async fn validate_receipt(kind: &str, mut response: reqwest::Response) -> Result<()> {
    let fields: &[&str] = match kind {
        "dingtalk" | "wecom" => &["errcode"],
        "feishu" => &["code", "StatusCode"],
        _ => return Ok(()),
    };
    let error = || Fault::upstream(format!("IM channel {kind} returned an invalid receipt"));
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| error())? {
        if chunk.len() > 64 * 1024 - bytes.len() {
            return Err(error());
        }
        bytes.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| error())?;
    let code = fields
        .iter()
        .find_map(|f| value.get(f)?.as_i64())
        .ok_or_else(error)?;
    if code != 0 {
        return Err(Fault::upstream(format!(
            "IM channel {kind} rejected the message (code {code})"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_sha256_matches_rfc4231_vector() {
        let key = [0x0bu8; 20];
        let mac = hmac_sha256(&key, b"Hi There");
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(
            hex,
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
    }
}
