use crate::error::{Fault, Result};
use crate::provider::stream;
use reqwest::{
    Client, Url,
    header::{HeaderMap, WWW_AUTHENTICATE},
};
use serde_json::{Value, json};
use std::{net::IpAddr, time::Duration};

pub(super) struct Endpoint {
    pub resource: String,
    pub issuer: String,
    pub authorization: Url,
    pub token: Url,
    pub registration: Option<Url>,
    pub scope: String,
    pub require_iss: bool,
}

pub(super) fn secure_url(value: &str) -> Result<Url> {
    let url = Url::parse(value).map_err(|_| Fault::invalid("invalid OAuth URL"))?;
    let loopback = url.host_str().is_some_and(|host| {
        host == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    });
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(Fault::invalid(
            "MCP OAuth URLs require HTTPS or local loopback HTTP",
        ));
    }
    Ok(url)
}

fn well_known(base: &Url, prefix: &str, include_path: bool) -> Url {
    let mut url = base.clone();
    let path = if include_path && base.path() != "/" {
        base.path()
    } else {
        ""
    };
    url.set_path(&format!("/.well-known/{prefix}{path}"));
    url.set_query(None);
    url
}

async fn get(client: &Client, url: Url) -> Result<Value> {
    let response = client
        .get(url)
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|_| Fault::upstream("OAuth metadata endpoint is unavailable"))?;
    if !response.status().is_success() {
        return Err(Fault::upstream("OAuth metadata was rejected"));
    }
    stream::json_response(response).await
}

pub(super) async fn discover(
    client: &Client,
    server: &str,
    headers: &HeaderMap,
    configured: &[String],
) -> Result<Endpoint> {
    let url = secure_url(server)?;
    let probe=client.post(url.clone()).headers(headers.clone())
        .header("accept","application/json, text/event-stream")
        .header("MCP-Protocol-Version","2026-07-28").header("Mcp-Method","server/discover")
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{
            "io.modelcontextprotocol/protocolVersion":"2026-07-28",
            "io.modelcontextprotocol/clientInfo":{"name":"Subwake","version":env!("CARGO_PKG_VERSION")},
            "io.modelcontextprotocol/clientCapabilities":{}
        }}}))
        .timeout(Duration::from_secs(8)).send().await
        .map_err(|_|Fault::upstream("MCP OAuth discovery request failed"))?;
    let challenge = probe
        .headers()
        .get_all(WWW_AUTHENTICATE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .find(|value| {
            value
                .get(..7)
                .is_some_and(|part| part.eq_ignore_ascii_case("Bearer "))
        })
        .unwrap_or_default();
    let prm = match field(challenge, "resource_metadata") {
        Some(hint) => get(client, secure_url(hint)?).await?,
        None => match get(client, well_known(&url, "oauth-protected-resource", true)).await {
            Ok(meta) => meta,
            Err(_) => get(client, well_known(&url, "oauth-protected-resource", false)).await?,
        },
    };
    let resource = prm["resource"]
        .as_str()
        .ok_or_else(|| Fault::invalid("OAuth resource metadata omitted resource"))?;
    if secure_url(resource)? != url {
        return Err(Fault::invalid(
            "OAuth resource does not match the MCP endpoint",
        ));
    }
    let issuers = prm["authorization_servers"]
        .as_array()
        .ok_or_else(|| Fault::invalid("MCP OAuth issuer is missing"))?;
    let mut scope: Vec<String> = configured.to_vec();
    if let Some(required) = field(challenge, "scope") {
        scope.extend(required.split_ascii_whitespace().map(str::to_owned));
    } else if scope.is_empty() {
        scope.extend(
            prm["scopes_supported"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned),
        );
    }
    scope.sort();
    scope.dedup();
    super::OAuthConfig {
        client_id: None,
        scopes: scope.clone(),
    }
    .validate()?;
    for issuer in issuers.iter().take(4).filter_map(Value::as_str) {
        let Ok(issuer_url) = secure_url(issuer) else {
            continue;
        };
        if issuer_url.query().is_some() {
            continue;
        }
        let mut oidc = issuer_url.clone();
        let oidc_path = format!(
            "{}/.well-known/openid-configuration",
            issuer_url.path().trim_end_matches('/')
        );
        oidc.set_path(&oidc_path);
        for url in [
            well_known(&issuer_url, "oauth-authorization-server", true),
            well_known(&issuer_url, "openid-configuration", true),
            oidc,
        ] {
            let Ok(meta) = get(client, url).await else {
                continue;
            };
            if meta["issuer"].as_str() != Some(issuer) {
                continue;
            }
            let pkce = meta["code_challenge_methods_supported"].as_array();
            if !pkce.is_some_and(|methods| methods.iter().any(|v| v == "S256")) {
                continue;
            }
            return Ok(Endpoint {
                resource: resource.into(),
                issuer: issuer.into(),
                authorization: secure_url(required(&meta, "authorization_endpoint")?)?,
                token: secure_url(required(&meta, "token_endpoint")?)?,
                registration: meta["registration_endpoint"]
                    .as_str()
                    .map(secure_url)
                    .transpose()?,
                scope: scope.join(" "),
                require_iss: meta["authorization_response_iss_parameter_supported"] == true,
            });
        }
    }
    Err(Fault::invalid(
        "MCP authorization server metadata with S256 PKCE was not found",
    ))
}

pub(super) async fn register(
    client: &Client,
    endpoint: &Endpoint,
    redirect: &str,
) -> Result<String> {
    let url = endpoint
        .registration
        .clone()
        .ok_or_else(|| Fault::invalid("configure the MCP OAuth client_id for this service"))?;
    let response=client.post(url).timeout(Duration::from_secs(12)).json(&json!({
        "client_name":"Subwake","redirect_uris":[redirect],"grant_types":["authorization_code","refresh_token"],
        "response_types":["code"],"token_endpoint_auth_method":"none","application_type":"native",
    })).send().await.map_err(|_|Fault::upstream("MCP OAuth client registration failed"))?;
    if !response.status().is_success() {
        return Err(Fault::upstream(
            "MCP OAuth client registration was rejected",
        ));
    }
    let result = stream::json_response(response).await?;
    let id = required(&result, "client_id")?;
    super::OAuthConfig {
        client_id: Some(id.into()),
        scopes: vec![],
    }
    .validate()?;
    if result["token_endpoint_auth_method"]
        .as_str()
        .is_some_and(|value| value != "none")
    {
        return Err(Fault::invalid(
            "MCP OAuth server did not register a public desktop client",
        ));
    }
    Ok(id.into())
}

fn required<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .ok_or_else(|| Fault::invalid(format!("MCP OAuth metadata omitted {key}")))
}

fn field<'a>(challenge: &'a str, key: &str) -> Option<&'a str> {
    let mut remaining = challenge.get(7..)?.trim();
    while let Some((name, rest)) = remaining.split_once('=') {
        let rest = rest.trim_start();
        let (value, tail) = if let Some(quoted) = rest.strip_prefix('"') {
            quoted.split_once('"')?
        } else {
            rest.split_once(',').unwrap_or((rest, ""))
        };
        if name.trim().eq_ignore_ascii_case(key) {
            return Some(value.trim());
        }
        remaining = tail.trim_start_matches([',', ' ']);
    }
    None
}
