mod handshake;

use super::{mcp_http::HttpPeer, mcp_modern, stdio::StdioPeer};
use crate::error::Fault;
use crate::provider::stream;
use futures::StreamExt;
use reqwest::header::{CONTENT_TYPE, HeaderMap};
use serde_json::{Value, json};
use std::time::Duration;

pub(super) enum RpcError {
    Rejected(String),
    Legacy,
    Protocol(i64),
    Deadline,
    Expired,
    Unconfirmed(Fault),
}

pub(super) type RpcResult<T> = std::result::Result<T, RpcError>;

impl From<Fault> for RpcError {
    fn from(error: Fault) -> Self {
        Self::Unconfirmed(error)
    }
}

impl RpcError {
    pub(super) fn fault(self) -> Fault {
        match self {
            Self::Rejected(message) => Fault::upstream(message),
            Self::Legacy => Fault::upstream("MCP server requires an initialize handshake"),
            Self::Protocol(code) => {
                Fault::upstream(format!("MCP protocol negotiation failed (JSON-RPC {code})"))
            }
            Self::Deadline => Fault::upstream("MCP request timed out"),
            Self::Expired => {
                Fault::upstream("MCP session expired; reinitialize before the next request")
            }
            Self::Unconfirmed(error) => error,
        }
    }
}

enum Peer {
    Stdio(Box<StdioPeer>),
    Http(Box<HttpPeer>),
}

pub(super) struct Connection {
    peer: Peer,
    next: u64,
    capabilities: Value,
    reconnect: bool,
    modern: bool,
    version: String,
    root_uri: Option<String>,
}

impl Connection {
    pub(super) fn modern_http(&self) -> bool {
        self.modern && matches!(self.peer, Peer::Http(_))
    }

    pub(super) fn description(&self) -> Value {
        json!({"version":self.version,"dialect":if self.modern {"per_request"} else {"initialize"},"capabilities":self.capabilities})
    }

    pub(super) fn supports(&self, name: &str) -> bool {
        self.capabilities.get(name).is_some_and(Value::is_object)
    }

    async fn notify(&mut self, method: &str, params: Value) -> RpcResult<()> {
        self.send_message(&json!({"jsonrpc":"2.0","method":method,"params":params}))
            .await
    }

    async fn send_message(&mut self, message: &Value) -> RpcResult<()> {
        match &mut self.peer {
            Peer::Stdio(peer) => peer.send(message).await.map_err(Into::into),
            Peer::Http(peer) => peer.send(message, &HeaderMap::new()).await.map(|_| ()),
        }
    }

    pub(super) async fn request(
        &mut self,
        method: &str,
        params: Value,
        seconds: u64,
    ) -> RpcResult<Value> {
        self.request_routed(method, params, seconds, &HeaderMap::new())
            .await
    }

    pub(super) async fn request_routed(
        &mut self,
        method: &str,
        params: Value,
        seconds: u64,
        headers: &HeaderMap,
    ) -> RpcResult<Value> {
        if self.reconnect {
            if let Err(error) = self.initialize().await {
                return Err(RpcError::Rejected(error.message));
            }
            self.reconnect = false;
        }
        let outcome = self.send_request(method, params, seconds, headers).await;
        self.reconnect = matches!(outcome, Err(RpcError::Expired));
        outcome
    }

    async fn send_request(
        &mut self,
        method: &str,
        mut params: Value,
        seconds: u64,
        headers: &HeaderMap,
    ) -> RpcResult<Value> {
        if self.modern {
            mcp_modern::metadata(&mut params);
        }
        let id = self.next;
        self.next += 1;
        let message = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
        match tokio::time::timeout(
            Duration::from_secs(seconds),
            self.exchange(id, &message, headers),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => {
                let _ = tokio::time::timeout(Duration::from_secs(1), async {
                    if !matches!(method, "initialize" | "server/discover") && !self.modern_http() {
                        let _ = self
                            .notify(
                                "notifications/cancelled",
                                json!({"requestId":id,"reason":"Subwake request timed out"}),
                            )
                            .await;
                    }
                })
                .await;
                Err(if method == "server/discover" {
                    RpcError::Deadline
                } else {
                    RpcError::Unconfirmed(Fault::upstream("MCP request timed out"))
                })
            }
        }
    }

    async fn exchange(
        &mut self,
        id: u64,
        message: &Value,
        headers: &HeaderMap,
    ) -> RpcResult<Value> {
        match &mut self.peer {
            Peer::Stdio(peer) => {
                peer.send(message).await?;
                loop {
                    let item = peer.receive().await?;
                    if item["id"] == id && item["method"].is_null() {
                        return result(item, message["method"] == "server/discover");
                    }
                    if !self.modern
                        && let Some(reply) = peer_reply(&item, self.root_uri.as_deref())
                    {
                        peer.send(&reply).await?;
                    }
                }
            }
            Peer::Http(peer) => {
                let response = peer.send(message, headers).await?;
                let is_sse = response
                    .headers()
                    .get(CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| v.starts_with("text/event-stream"));
                if !is_sse {
                    let reply = stream::json_response(response).await?;
                    if reply["id"] != id || !reply["method"].is_null() {
                        return Err(Fault::upstream("MCP returned a different response ID").into());
                    }
                    return result(reply, message["method"] == "server/discover");
                }
                let mut frames = Box::pin(stream::frames(response));
                while let Some(frame) = frames.next().await {
                    if let stream::Frame::Data(item) = frame? {
                        if item["id"] == id && item["method"].is_null() {
                            return result(item, message["method"] == "server/discover");
                        }
                        if !self.modern
                            && let Some(reply) = peer_reply(&item, self.root_uri.as_deref())
                        {
                            peer.send(&reply, &HeaderMap::new()).await?;
                        }
                    }
                }
                Err(Fault::upstream("MCP stream ended before its response").into())
            }
        }
    }
}

fn peer_reply(item: &Value, root_uri: Option<&str>) -> Option<Value> {
    let (Some(id), Some(method)) = (item.get("id"), item["method"].as_str()) else {
        return None;
    };
    if method == "ping" {
        Some(json!({"jsonrpc":"2.0","id":id,"result":{}}))
    } else if method == "roots/list"
        && let Some(uri) = root_uri
    {
        Some(
            json!({"jsonrpc":"2.0","id":id,"result":{"roots":[{"uri":uri,"name":"Subwake project"}]}}),
        )
    } else {
        Some(
            json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"unsupported client capability"}}),
        )
    }
}

fn result(mut message: Value, discovery: bool) -> RpcResult<Value> {
    if message["jsonrpc"] != "2.0" {
        return Err(Fault::upstream("invalid MCP JSON-RPC response").into());
    }
    if let Some(code) = message["error"]["code"].as_i64() {
        if (-32022..=-32020).contains(&code) {
            return Err(RpcError::Protocol(code));
        }
        if discovery && matches!(code, -32700 | -32600 | -32601 | -32602) {
            return Err(RpcError::Legacy);
        }
        let description = format!("MCP server rejected the request (JSON-RPC {code})");
        return Err(if matches!(code, -32700 | -32600 | -32601 | -32602) {
            RpcError::Rejected(description)
        } else {
            RpcError::Unconfirmed(Fault::upstream(description))
        });
    }
    if message["result"]["resultType"] == "input_required"
        || message["result"]["inputRequests"].is_object()
    {
        return Err(RpcError::Rejected(
            "MCP server requested a client interaction not enabled for this session".into(),
        ));
    }
    message
        .as_object_mut()
        .and_then(|obj| obj.remove("result"))
        .ok_or_else(|| Fault::upstream("MCP omitted the result").into())
}
