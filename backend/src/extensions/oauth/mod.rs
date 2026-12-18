mod discovery;
mod token;

use crate::error::{Fault, Result};
use crate::extensions::Transport;
use crate::store::Store;
use crate::types::{id, nonempty, now};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use discovery::{Endpoint, discover, register};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use tokio::sync::Mutex;

use token::Token;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct OAuthConfig {
    pub client_id: Option<String>,
    pub scopes: Vec<String>,
}

impl OAuthConfig {
    pub fn validate(&self) -> Result<()> {
        if let Some(value) = &self.client_id {
            nonempty(value, 2048, "OAuth client ID")?
        }
        if self.scopes.len() > 32
            || self.scopes.iter().any(|scope| {
                scope.is_empty()
                    || scope.len() > 256
                    || !scope
                        .bytes()
                        .all(|b| matches!(b,0x21|0x23..=0x5b|0x5d..=0x7e))
            })
        {
            return Err(Fault::invalid("invalid MCP OAuth scopes"));
        }
        Ok(())
    }
}

#[derive(Serialize)]
pub struct Login {
    pub authorization_url: String,
    pub expires_at: i64,
}

#[derive(Deserialize)]
pub struct Callback {
    pub state: String,
    pub code: Option<String>,
    pub iss: Option<String>,
    pub error: Option<String>,
}

struct Pending {
    server: String,
    endpoint: Endpoint,
    verifier: String,
    client_id: String,
    expires_at: i64,
}

pub struct Broker {
    redirect_uri: String,
    pending: Mutex<BTreeMap<String, Pending>>,
}

impl Broker {
    pub fn new(loopback: &str) -> Self {
        Self {
            redirect_uri: format!("{loopback}/oauth/mcp/callback"),
            pending: Mutex::new(BTreeMap::new()),
        }
    }

    pub async fn start(
        &self,
        store: &Store,
        client: &reqwest::Client,
        id_of_server: &str,
    ) -> Result<Login> {
        if !cfg!(windows) {
            return Err(Fault::invalid(
                "MCP OAuth token storage requires Windows DPAPI",
            ));
        }
        let lock = store.oauth_lock(id_of_server).await;
        let _serial = lock.lock().await;
        let entry = store.mcp_entry(id_of_server).await?;
        entry.spec.transport.validate()?;
        let Transport::Http {
            url,
            bearer_env: None,
            oauth,
            headers_env,
        } = entry.spec.transport
        else {
            return Err(Fault::invalid(
                "OAuth requires an HTTP server without a fixed bearer credential",
            ));
        };
        let config = oauth.unwrap_or_default();
        let headers = super::mcp_http::resolve_headers(&headers_env)?;
        let endpoint = tokio::time::timeout(
            std::time::Duration::from_secs(40),
            discover(client, &url, &headers, &config.scopes),
        )
        .await
        .map_err(|_| Fault::upstream("MCP OAuth discovery timed out"))??;
        let client_id = match config.client_id {
            Some(value) => value,
            None => register(client, &endpoint, &self.redirect_uri).await?,
        };
        let state = format!("{}{}", id(), id());
        let verifier = format!("{}{}", id(), id());
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let mut authorization_url = endpoint.authorization.clone();
        let expires_at = now() + 10 * 60 * 1000;
        authorization_url
            .query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", &client_id)
            .append_pair("redirect_uri", &self.redirect_uri)
            .append_pair("resource", &endpoint.resource)
            .append_pair("state", &state)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256");
        if !endpoint.scope.is_empty() {
            authorization_url
                .query_pairs_mut()
                .append_pair("scope", &endpoint.scope);
        }
        let mut pending = self.pending.lock().await;
        pending.retain(|_, login| login.expires_at > now() && login.server != id_of_server);
        if pending.len() >= 32 {
            return Err(Fault::conflict("too many pending MCP authorizations"));
        }
        pending.insert(
            state,
            Pending {
                server: id_of_server.into(),
                endpoint,
                verifier,
                client_id,
                expires_at,
            },
        );
        Ok(Login {
            authorization_url: authorization_url.into(),
            expires_at,
        })
    }

    pub async fn finish(
        &self,
        store: &Store,
        client: &reqwest::Client,
        params: Callback,
    ) -> Result<()> {
        nonempty(&params.state, 128, "OAuth state")?;
        let server = self
            .pending
            .lock()
            .await
            .get(&params.state)
            .map(|login| login.server.clone())
            .ok_or_else(|| Fault::invalid("MCP OAuth state is invalid or expired"))?;
        let lock = store.oauth_lock(&server).await;
        let _serial = lock.lock().await;
        let session = self
            .pending
            .lock()
            .await
            .remove(&params.state)
            .filter(|entry| entry.expires_at > now())
            .ok_or_else(|| Fault::invalid("MCP OAuth state is invalid or expired"))?;
        if (session.endpoint.require_iss || params.iss.is_some())
            && params.iss.as_deref() != Some(&session.endpoint.issuer)
        {
            return Err(Fault::invalid("unexpected MCP OAuth issuer"));
        }
        if params.error.is_some() {
            return Err(Fault::conflict("MCP authorization was declined"));
        }
        let code = params
            .code
            .ok_or_else(|| Fault::invalid("MCP OAuth callback omitted the code"))?;
        nonempty(&code, 8192, "OAuth code")?;
        let mut token = Token::new(&session.endpoint, session.client_id);
        token
            .exchange(
                client,
                &[
                    ("grant_type", "authorization_code"),
                    ("code", &code),
                    ("code_verifier", &session.verifier),
                    ("redirect_uri", &self.redirect_uri),
                ],
            )
            .await?;
        store.save_oauth(&session.server, &token).await
    }

    pub async fn pending_until(&self, server: &str) -> Option<i64> {
        let now = now();
        self.pending.lock().await.values()
            .find(|session| session.server == server && session.expires_at > now)
            .map(|session| session.expires_at)
    }

    // Cancel only the browser flow the user saw. Refreshing an existing
    // authorization must not discard the current credential on cancellation.
    pub async fn cancel_pending(&self, store: &Store, server: &str, until: i64) -> Result<()> {
        let lock = store.oauth_lock(server).await;
        let _serial = lock.lock().await;
        let mut pending = self.pending.lock().await;
        let count = pending.len();
        pending.retain(|_, session| session.server != server || session.expires_at != until);
        if pending.len() == count {
            return Err(Fault::conflict("MCP login is no longer pending"));
        }
        Ok(())
    }

    pub async fn disconnect(&self, store: &Store, server: &str) -> Result<serde_json::Value> {
        let lock = store.oauth_lock(server).await;
        let _serial = lock.lock().await;
        self.pending
            .lock()
            .await
            .retain(|_, login| login.server != server);
        store.disconnect_oauth(server).await
    }
}
