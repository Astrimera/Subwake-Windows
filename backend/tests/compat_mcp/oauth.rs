use super::support::{Backend, Server, id};
use anyhow::Result;
use axum::{
    Form, Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

#[derive(Default)]
struct Provider {
    base: String,
    registered_redirect: String,
    challenge: String,
    refreshes: usize,
    revoked: bool,
}
type ProviderState = Arc<Mutex<Provider>>;

#[tokio::test]
async fn mcp_oauth_callback_uses_pkce_resource_binding_and_rotating_refresh() -> Result<()> {
    let provider = ProviderState::default();
    let router=Router::new()
        .route("/mcp",post(guarded_mcp))
        .route("/prm",get(|State(p):State<ProviderState>|async move{
            let state=p.lock().unwrap();
            Json(json!({"resource":format!("{}/mcp",state.base),"authorization_servers":[state.base],
                "scopes_supported":["notes:read"]}))
        }))
        .route("/.well-known/oauth-authorization-server",get(|State(p):State<ProviderState>|async move{
            let state=p.lock().unwrap();
            Json(json!({"issuer":state.base,
                "authorization_endpoint":format!("{}/authorize",state.base),
                "token_endpoint":format!("{}/token",state.base),
                "registration_endpoint":format!("{}/register",state.base),
                "code_challenge_methods_supported":["S256"],"authorization_response_iss_parameter_supported":true}))
        }))
        .route("/register",post(register))
        .route("/token",post(token))
        .with_state(provider.clone());
    let server = Server::start(router).await?;
    provider.lock().unwrap().base = server.url.clone();
    let tmp = tempfile::tempdir()?;
    let b = Backend::start(&tmp.path().join("data"), &tmp.path().join("unused")).await?;
    let entry = b
        .post(
            "/extensions/mcp_servers",
            json!({"name":"OAuth","transport":{"type":"http","url":format!("{}/mcp",server.url),
        "oauth":{"scopes":["notes:read"]}}}),
        )
        .await?;
    let path = format!("/extensions/mcp_servers/{}/oauth", id(&entry));
    let denied = b
        .client
        .post(format!("{}{path}/start", b.url))
        .json(&json!({}))
        .send()
        .await?;
    assert_eq!(denied.status(), 401);
    assert_eq!(b.get(&path).await?["status"], "disconnected");
    let login = b.post(&format!("{path}/start"), json!({})).await?;
    let url = reqwest::Url::parse(login["authorization_url"].as_str().unwrap())?;
    let query: BTreeMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(query["code_challenge_method"], "S256");
    assert_eq!(query["resource"], format!("{}/mcp", server.url));
    assert_eq!(query["scope"], "notes:read");
    provider.lock().unwrap().challenge = query["code_challenge"].clone();

    let mut callback = reqwest::Url::parse(&query["redirect_uri"])?;
    callback
        .query_pairs_mut()
        .append_pair("state", &query["state"])
        .append_pair("iss", &server.url)
        .append_pair("code", "fixture-code");
    assert_eq!(b.client.get(callback.clone()).send().await?.status(), 200);
    assert_eq!(b.client.get(callback).send().await?.status(), 400);
    assert_eq!(b.get(&path).await?["status"], "connected");
    let another = b.post(&format!("{path}/start"), json!({})).await?;
    let pending = b.get(&path).await?;
    assert_eq!(pending["pending_until"], another["expires_at"]);
    assert_eq!(pending["status"], "connected");
    assert!(b.delete(&format!("{path}?pending_until=1")).await.is_err());
    let canceled = b.delete(&format!("{path}?pending_until={}", another["expires_at"])).await?;
    assert_eq!(canceled["status"], "connected");
    assert!(canceled.get("pending_until").is_none());
    let another_url = reqwest::Url::parse(another["authorization_url"].as_str().unwrap())?;
    let params: BTreeMap<_, _> = another_url.query_pairs().into_owned().collect();
    let mut late = reqwest::Url::parse(&params["redirect_uri"])?;
    late.query_pairs_mut()
        .append_pair("state", &params["state"])
        .append_pair("iss", &server.url)
        .append_pair("code", "fixture-code");
    assert_eq!(b.client.get(late).send().await?.status(), 400);
    b.post(
        &format!("/extensions/mcp_servers/{}/probe", id(&entry)),
        json!({}),
    )
    .await?;
    assert_eq!(provider.lock().unwrap().refreshes, 1);
    let public = b.get("/extensions").await?.to_string();
    assert!(!public.contains("fixture-access") && !public.contains("fixture-refresh"));
    b.stop().await?;

    let b = Backend::start(&tmp.path().join("data"), &tmp.path().join("unused")).await?;
    assert_eq!(b.get(&path).await?["status"], "connected");
    b.post(
        &format!("/extensions/mcp_servers/{}/probe", id(&entry)),
        json!({}),
    )
    .await?;
    assert_eq!(provider.lock().unwrap().refreshes, 1);
    provider.lock().unwrap().revoked = true;
    let failed = b
        .client
        .post(format!(
            "{}/extensions/mcp_servers/{}/probe",
            b.url,
            id(&entry)
        ))
        .bearer_auth(&b.token)
        .send()
        .await?;
    assert_eq!(failed.status(), 502);
    assert_eq!(b.get(&path).await?["status"], "disconnected");
    assert_eq!(provider.lock().unwrap().refreshes, 2);
    assert_eq!(
        b.client
            .delete(format!("{}{path}", b.url))
            .bearer_auth(&b.token)
            .send()
            .await?
            .status(),
        200
    );
    assert_eq!(b.get(&path).await?["status"], "disconnected");
    b.stop().await?;
    Ok(())
}

async fn guarded_mcp(
    State(provider): State<ProviderState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> axum::response::Response {
    let token = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok());
    if token != Some("Bearer fixture-access-new") || provider.lock().unwrap().revoked {
        let guard = provider.lock().unwrap();
        let reply = format!(
            "Bearer resource_metadata=\"{}/prm\", scope=\"notes:read\"",
            guard.base
        );
        return (StatusCode::UNAUTHORIZED, [("www-authenticate", reply)]).into_response();
    }
    let reply = match body["method"].as_str().unwrap() {
        "server/discover" => json!({"capabilities":{"tools":{}}}),
        "tools/list" => json!({"tools":[]}),
        method => panic!("Unexpected method {method}"),
    };
    Json(json!({"jsonrpc":"2.0","id":body["id"],"result":reply})).into_response()
}

async fn register(State(provider): State<ProviderState>, Json(body): Json<Value>) -> Json<Value> {
    assert_eq!(body["token_endpoint_auth_method"], "none");
    provider.lock().unwrap().registered_redirect =
        body["redirect_uris"][0].as_str().unwrap().into();
    Json(json!({"client_id":"client-id","token_endpoint_auth_method":"none"}))
}

async fn token(
    State(provider): State<ProviderState>,
    Form(input): Form<BTreeMap<String, String>>,
) -> (StatusCode, Json<Value>) {
    let mut state = provider.lock().unwrap();
    assert_eq!(input["resource"], format!("{}/mcp", state.base));
    assert_eq!(input["client_id"], "client-id");
    match input["grant_type"].as_str() {
        "authorization_code" => {
            assert_eq!(input["redirect_uri"], state.registered_redirect);
            assert_eq!(input["code"], "fixture-code");
            assert_eq!(
                URL_SAFE_NO_PAD.encode(Sha256::digest(input["code_verifier"].as_bytes())),
                state.challenge
            );
            (
                StatusCode::OK,
                Json(
                    json!({"token_type":"Bearer","access_token":"fixture-access-old","refresh_token":"fixture-refresh-old","expires_in":90}),
                ),
            )
        }
        "refresh_token" => {
            state.refreshes += 1;
            if state.revoked {
                assert_eq!(input["refresh_token"], "fixture-refresh-new");
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":"invalid_grant"})),
                );
            }
            assert_eq!(input["refresh_token"], "fixture-refresh-old");
            (
                StatusCode::OK,
                Json(
                    json!({"token_type":"Bearer","access_token":"fixture-access-new","refresh_token":"fixture-refresh-new","expires_in":3600}),
                ),
            )
        }
        _ => panic!("Unexpected authorization grant"),
    }
}
