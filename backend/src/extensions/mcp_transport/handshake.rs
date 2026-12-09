use super::{Connection, Peer, RpcError, mcp_modern};
use crate::error::{Fault, Result};
use crate::extensions::{
    Transport,
    catalog::McpEntry,
    mcp_http::{HttpPeer, resolve_headers},
    stdio::{CLOSED, StdioPeer},
};
use crate::provider::secret;
use crate::store::Store;
use reqwest::{Client, header::HeaderMap};
use serde_json::{Value, json};
use std::path::Path;

const LEGACY: &str = "2025-11-25";

impl Connection {
    pub(in crate::extensions) async fn start(
        store: &Store,
        entry: &McpEntry,
        client: &Client,
        cwd: Option<&Path>,
    ) -> Result<Self> {
        // Registrations persisted by older versions must satisfy the current policy as well.
        entry.spec.transport.validate()?;
        let connect = || -> Result<Peer> {
            Ok(match &entry.spec.transport {
                Transport::Stdio {
                    command,
                    args,
                    env,
                    cwd: explicit,
                } => Peer::Stdio(Box::new(StdioPeer::start(
                    command,
                    args,
                    env,
                    explicit.as_deref().or(cwd),
                )?)),
                Transport::Http {
                    url,
                    bearer_env,
                    headers_env,
                    ..
                } => Peer::Http(Box::new(HttpPeer::new(
                    client.clone(),
                    store.clone(),
                    entry.id.clone(),
                    url.clone(),
                    bearer_env.as_deref().map(secret::read_env).transpose()?,
                    resolve_headers(headers_env)?,
                )?)),
            })
        };
        let root_uri = cwd
            .and_then(|path| reqwest::Url::from_directory_path(path).ok())
            .map(Into::into);
        let mut connection = Self {
            peer: connect()?,
            next: 1,
            capabilities: Value::Null,
            reconnect: false,
            modern: true,
            version: mcp_modern::VERSION.into(),
            root_uri,
        };
        let discovery = connection
            .send_request("server/discover", json!({}), 5, &HeaderMap::new())
            .await;
        match discovery {
            Ok(info) if info["capabilities"].is_object() => {
                connection.capabilities = info["capabilities"].clone()
            }
            Ok(_) | Err(RpcError::Legacy) | Err(RpcError::Deadline) => {
                connection.initialize().await?
            }
            Err(RpcError::Unconfirmed(error)) if error.code == CLOSED => {
                // Some older stdio peers exit when the first request is not initialize.
                connection.peer = connect()?;
                connection.initialize().await?;
            }
            Err(error) => return Err(error.fault()),
        }
        Ok(connection)
    }

    pub(super) async fn initialize(&mut self) -> Result<()> {
        self.modern = false;
        let capabilities = if self.root_uri.is_some() {
            json!({"roots":{"listChanged":false}})
        } else {
            json!({})
        };
        let result = self
            .send_request(
                "initialize",
                json!({"protocolVersion":LEGACY,"capabilities":capabilities,
                "clientInfo":{"name":"subwake-backend","version":env!("CARGO_PKG_VERSION")}}),
                15,
                &HeaderMap::new(),
            )
            .await
            .map_err(RpcError::fault)?;
        let negotiated = result["protocolVersion"]
            .as_str()
            .ok_or_else(|| Fault::upstream("MCP omitted protocol version"))?;
        if !matches!(
            negotiated,
            LEGACY | "2025-06-18" | "2025-03-26" | "2024-11-05"
        ) || (matches!(self.peer, Peer::Http(_)) && negotiated == "2024-11-05")
        {
            return Err(Fault::upstream("unsupported MCP protocol version"));
        }
        if let Peer::Http(peer) = &mut self.peer {
            peer.version = Some(negotiated.into());
        }
        self.version = negotiated.into();
        self.capabilities = result.get("capabilities").cloned().unwrap_or_default();
        self.notify("notifications/initialized", json!({}))
            .await
            .map_err(RpcError::fault)?;
        Ok(())
    }
}
