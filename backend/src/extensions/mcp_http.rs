use super::{
    mcp_modern,
    mcp_transport::{RpcError, RpcResult},
};
use crate::error::{Fault, Result};
use crate::provider::{secret, stream};
use crate::store::Store;
use reqwest::{
    Client, Response,
    header::{ACCEPT, HeaderMap, HeaderName, HeaderValue},
};
use serde_json::Value;
use std::{collections::BTreeMap, time::Duration};

pub(super) struct HttpPeer {
    client: Client,
    endpoint_client: Client,
    store: Store,
    server: String,
    url: String,
    fixed_key: Option<String>,
    last_key: Option<String>,
    extra: HeaderMap,
    session: Option<HeaderValue>,
    pub(super) version: Option<String>,
}

impl HttpPeer {
    pub(super) fn new(
        client: Client,
        store: Store,
        server: String,
        url: String,
        key: Option<String>,
        extra: HeaderMap,
    ) -> Result<Self> {
        let address = reqwest::Url::parse(&url).map_err(|_| Fault::invalid("invalid MCP URL"))?;
        let endpoint_client = super::http_endpoint::client(&client, &address)?.clone();
        Ok(Self {
            client,
            endpoint_client,
            store,
            server,
            url,
            fixed_key: key,
            last_key: None,
            extra,
            session: None,
            version: None,
        })
    }

    fn headers(
        &self,
        mut request: reqwest::RequestBuilder,
        key: Option<&str>,
        modern: bool,
    ) -> reqwest::RequestBuilder {
        request = request.headers(self.extra.clone());
        if let Some(key) = key {
            request = request.bearer_auth(key)
        }
        if !modern {
            if let Some(id) = &self.session {
                request = request.header("Mcp-Session-Id", id)
            }
            if let Some(version) = &self.version {
                request = request.header("MCP-Protocol-Version", version)
            }
        }
        request
    }

    async fn post(
        &self,
        message: &Value,
        params: &HeaderMap,
        key: Option<&str>,
    ) -> RpcResult<Response> {
        let mut headers = params.clone();
        let modern = mcp_modern::request_headers(&mut headers, message)
            .map_err(|e| RpcError::Rejected(e.message))?;
        self.headers(self.endpoint_client.post(&self.url), key, modern)
            .headers(headers)
            .header(ACCEPT, "application/json, text/event-stream")
            .json(message)
            .send()
            .await
            .map_err(|_| Fault::upstream("MCP HTTP request failed").into())
    }

    pub(super) async fn send(
        &mut self,
        message: &Value,
        params: &HeaderMap,
    ) -> RpcResult<Response> {
        let mut key = match &self.fixed_key {
            Some(key) => Some(key.clone()),
            None => self
                .store
                .bearer_for(&self.client, &self.server, &self.url, None)
                .await
                .map_err(|error| RpcError::Rejected(error.message))?,
        };
        let mut response = self.post(message, params, key.as_deref()).await?;
        if response.status().as_u16() == 401
            && self.fixed_key.is_none()
            && let Some(rejected) = &key
        {
            let next = self
                .store
                .bearer_for(&self.client, &self.server, &self.url, Some(rejected))
                .await
                .map_err(|error| RpcError::Rejected(error.message))?;
            if let Some(next) = next {
                response = self.post(message, params, Some(&next)).await?;
                key = Some(next);
            }
        }
        self.last_key = key;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            if status == 401 {
                return Err(RpcError::Rejected(
                    "MCP authentication required; authorize the server in Subwake".into(),
                ));
            }
            if message["method"] == "server/discover"
                && matches!(status, 400 | 404 | 405 | 415 | 422)
            {
                if let Ok(body) = stream::json_response(response).await {
                    let code = body["error"]["code"].as_i64().unwrap_or_default();
                    if (-32022..=-32020).contains(&code) {
                        return Err(RpcError::Protocol(code));
                    }
                }
                return Err(RpcError::Legacy);
            }
            if status == 404 && self.session.take().is_some() {
                self.version = None;
                return Err(RpcError::Expired);
            }
            let detail = format!("MCP returned HTTP {status}");
            return Err(
                if matches!(status, 400 | 403 | 404 | 405 | 413 | 415 | 422) {
                    RpcError::Rejected(detail)
                } else {
                    RpcError::Unconfirmed(Fault::upstream(detail))
                },
            );
        }
        if message["method"] == "initialize" {
            self.session = response.headers().get("Mcp-Session-Id").cloned()
        }
        Ok(response)
    }
}

pub(super) fn resolve_headers(values: &BTreeMap<String, String>) -> Result<HeaderMap> {
    let mut headers = HeaderMap::new();
    for (name, env) in values {
        let name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| Fault::invalid("invalid MCP header name"))?;
        let mut value = HeaderValue::from_str(&secret::read_env(env)?)
            .map_err(|_| Fault::invalid("invalid MCP header value"))?;
        value.set_sensitive(true);
        headers.insert(name, value);
    }
    Ok(headers)
}

impl Drop for HttpPeer {
    fn drop(&mut self) {
        if self.session.is_some()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            let close = self.headers(
                self.endpoint_client.delete(&self.url),
                self.last_key.as_deref(),
                false,
            );
            runtime.spawn(async move {
                let _ = tokio::time::timeout(Duration::from_secs(2), close.send()).await;
            });
        }
    }
}
