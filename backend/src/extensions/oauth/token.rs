use super::discovery::{Endpoint, secure_url};
use crate::error::{Fault, Result};
use crate::extensions::Transport;
use crate::provider::{secret, stream};
use crate::store::{Store, emit};
use crate::types::{id, nonempty, now};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;

#[derive(Deserialize, Serialize)]
pub struct Token {
    pub resource: String,
    token_endpoint: String,
    client_id: String,
    scope: String,
    pub access: String,
    refresh: Option<String>,
    pub expires_at: Option<i64>,
}

impl Token {
    pub(super) fn new(endpoint: &Endpoint, client_id: String) -> Self {
        Self {
            resource: endpoint.resource.clone(),
            token_endpoint: endpoint.token.to_string(),
            client_id,
            scope: endpoint.scope.clone(),
            access: String::new(),
            refresh: None,
            expires_at: None,
        }
    }

    pub(super) async fn exchange(
        &mut self,
        client: &Client,
        additional: &[(&str, &str)],
    ) -> Result<()> {
        let mut form = vec![
            ("client_id", self.client_id.as_str()),
            ("resource", &self.resource),
        ];
        form.extend_from_slice(additional);
        let url = secure_url(&self.token_endpoint)?;
        let response = crate::extensions::http_endpoint::client(client, &url)?
            .post(url)
            .timeout(Duration::from_secs(12))
            .form(&form)
            .send()
            .await
            .map_err(|_| Fault::upstream("MCP OAuth token request failed"))?;
        if !response.status().is_success() {
            if matches!(
                response.status(),
                StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED
            ) && let Ok(body) = stream::json_response(response).await
                && matches!(
                    body["error"].as_str(),
                    Some("invalid_grant" | "invalid_client")
                )
            {
                return Err(Fault::new(
                    StatusCode::CONFLICT,
                    "oauth_renewal_required",
                    "MCP authorization needs to be renewed",
                ));
            }
            return Err(Fault::upstream(
                "MCP OAuth token endpoint rejected the request",
            ));
        }
        let body = stream::json_response(response).await?;
        let access = body["access_token"]
            .as_str()
            .ok_or_else(|| Fault::upstream("OAuth token response omitted access_token"))?;
        nonempty(access, 16 * 1024, "OAuth access token")?;
        if !body["token_type"]
            .as_str()
            .is_some_and(|kind| kind.eq_ignore_ascii_case("Bearer"))
            || reqwest::header::HeaderValue::from_str(access).is_err()
        {
            return Err(Fault::upstream(
                "OAuth token response did not contain a valid bearer token",
            ));
        }
        if let Some(refresh) = body["refresh_token"].as_str() {
            nonempty(refresh, 16 * 1024, "OAuth refresh token")?;
            self.refresh = Some(refresh.into());
        }
        self.access = access.into();
        self.expires_at = body["expires_in"]
            .as_u64()
            .map(|seconds| now().saturating_add(seconds.min(31_536_000) as i64 * 1000));
        if let Some(scope) = body["scope"].as_str() {
            self.scope = scope.chars().take(8192).collect()
        }
        Ok(())
    }
}

impl Store {
    pub(super) async fn save_oauth(&self, server: &str, token: &Token) -> Result<()> {
        let row = self.mcp_entry(server).await?;
        let Transport::Http {
            url,
            bearer_env: None,
            ..
        } = row.spec.transport
        else {
            return Err(Fault::conflict(
                "MCP resource changed before authorization completed",
            ));
        };
        if secure_url(&url)? != secure_url(&token.resource)? {
            return Err(Fault::conflict(
                "MCP resource changed before authorization completed",
            ));
        }
        let mut tx = self.write().await?;
        let resource = secure_url(&token.resource)?.to_string();
        let body = secret::protect(&serde_json::to_string(token)?)?;
        sqlx::query("INSERT INTO mcp_oauth_tokens(server_id,resource,payload,revision) VALUES(?,?,?,?)
            ON CONFLICT(server_id) DO UPDATE SET resource=excluded.resource,payload=excluded.payload,revision=excluded.revision")
            .bind(server).bind(&resource).bind(body).bind(id()).execute(&mut *tx).await?;
        emit(&mut tx, "extensions.authenticated", json!({"id":server})).await?;
        self.commit(tx).await
    }

    async fn load_oauth(&self, server: &str, resource: &str) -> Result<Option<(Token, String)>> {
        let normalized = secure_url(resource)?.to_string();
        let row: Option<(Vec<u8>, String)> = sqlx::query_as(
            "SELECT payload,revision FROM mcp_oauth_tokens WHERE server_id=? AND resource=?",
        )
        .bind(server)
        .bind(normalized)
        .fetch_optional(&self.pool)
        .await?;
        row.map(|(blob, revision)| {
            let decoded = secret::unprotect(&blob)?;
            let token = serde_json::from_str(&decoded)
                .map_err(|_| Fault::conflict("stored MCP authorization is invalid"))?;
            Ok((token, revision))
        })
        .transpose()
    }

    pub async fn oauth_status(&self, server: &str) -> Result<Value> {
        let row = self.mcp_entry(server).await?;
        let Transport::Http {
            url,
            bearer_env: None,
            ..
        } = row.spec.transport
        else {
            return Ok(json!({"status":"not_applicable"}));
        };
        if !secret::supported() || secure_url(&url).is_err() {
            return Ok(json!({"status":"unavailable"}));
        }
        let Some((token, _)) = self.load_oauth(server, &url).await? else {
            return Ok(json!({"status":"disconnected"}));
        };
        let status =
            if token.expires_at.is_some_and(|time| time <= now()) && token.refresh.is_none() {
                "expired"
            } else {
                "connected"
            };
        Ok(json!({"status":status,"expires_at":token.expires_at,"scope":token.scope}))
    }

    pub async fn disconnect_oauth(&self, server: &str) -> Result<Value> {
        self.mcp_entry(server).await?;
        let mut tx = self.write().await?;
        sqlx::query("DELETE FROM mcp_oauth_tokens WHERE server_id=?")
            .bind(server)
            .execute(&mut *tx)
            .await?;
        emit(&mut tx, "extensions.disconnected", json!({"id":server})).await?;
        self.commit(tx).await?;
        Ok(json!({"status":"disconnected"}))
    }

    pub async fn bearer_for(
        &self,
        client: &Client,
        server: &str,
        resource: &str,
        rejected: Option<&str>,
    ) -> Result<Option<String>> {
        if secure_url(resource).is_err() {
            return Ok(None);
        }
        let Some((token, _)) = self.load_oauth(server, resource).await? else {
            return Ok(None);
        };
        if usable(&token, rejected) {
            return Ok(Some(token.access));
        }
        let refresh_lock = self.oauth_lock(server).await;
        let _guard = refresh_lock.lock().await;
        let Some((mut token, revision)) = self.load_oauth(server, resource).await? else {
            return Ok(None);
        };
        if usable(&token, rejected) {
            return Ok(Some(token.access));
        }
        let refresh = token
            .refresh
            .clone()
            .ok_or_else(|| Fault::conflict("MCP authorization expired; reconnect in Subwake"))?;
        let exchange = token
            .exchange(
                client,
                &[("grant_type", "refresh_token"), ("refresh_token", &refresh)],
            )
            .await;
        if let Err(fault) = exchange {
            if fault.code == "oauth_renewal_required" {
                self.forget_revoked_authorization(server, &revision).await?;
            }
            return Err(fault);
        }
        let payload = secret::protect(&serde_json::to_string(&token)?)?;
        let changed = sqlx::query(
            "UPDATE mcp_oauth_tokens SET payload=?,revision=? WHERE server_id=? AND revision=?",
        )
        .bind(payload)
        .bind(id())
        .bind(server)
        .bind(revision)
        .execute(&self.pool)
        .await?
        .rows_affected();
        if changed != 1 {
            return Ok(self
                .load_oauth(server, resource)
                .await?
                .map(|(token, _)| token.access));
        }
        Ok(Some(token.access))
    }

    async fn forget_revoked_authorization(&self, server: &str, revision: &str) -> Result<()> {
        let mut tx = self.write().await?;
        let count = sqlx::query("DELETE FROM mcp_oauth_tokens WHERE server_id=? AND revision=?")
            .bind(server)
            .bind(revision)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        if count == 1 {
            emit(&mut tx, "extensions.disconnected", json!({"id":server})).await?;
        }
        self.commit(tx).await
    }
}

fn usable(token: &Token, rejected: Option<&str>) -> bool {
    rejected != Some(token.access.as_str())
        && token.expires_at.is_none_or(|time| time > now() + 5000)
}
