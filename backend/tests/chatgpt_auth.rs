//! Exercise the desktop client against a local OpenID issuer and a public-shaped
//! Responses endpoint. No shared credentials and no requests to production.
#![cfg(all(windows, debug_assertions))]
mod support;

use anyhow::{Result, ensure};
use axum::{
    Form, Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ring::{
    rand::SystemRandom,
    signature::{RSA_PKCS1_SHA256, RsaKeyPair},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use support::{Answer, Backend, Server, responses_sse};

type Map = HashMap<String, String>;
const SCOPE: &str = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const RESOURCE: &str = "https://api.openai.com/v1";

struct Issuer {
    url: String,
    key: RsaKeyPair,
    jwk: Value,
    authorize: Map,
    exchanges: usize,
    refreshes: usize,
    revocations: usize,
    mode: &'static str,
    calls: Vec<(String, Value)>,
    routes: Vec<(String, String, String)>,
    violations: Vec<String>,
}
type Shared = Arc<Mutex<Issuer>>;

fn issuer() -> Result<Shared> {
    // Generate an ephemeral key using Node (the desktop build dependency)
    // instead of checking a long-lived private fixture into the repository.
    let output = std::process::Command::new("node")
        .args([
            "-e",
            r#"
        const {generateKeyPairSync} = require("node:crypto")
        const pair=generateKeyPairSync("rsa",{modulusLength:2048})
        console.log(JSON.stringify({
          key:pair.privateKey.export({format:"der",type:"pkcs8"}).toString("base64url"),
          jwk:{...pair.publicKey.export({format:"jwk"}),alg:"RS256",kid:"fixture",use:"sig"}
        }))
    "#,
        ])
        .output()?;
    ensure!(
        output.status.success(),
        "could not create local identity fixture"
    );
    let fixture: Value = serde_json::from_slice(&output.stdout)?;
    let key = RsaKeyPair::from_pkcs8(&B64.decode(fixture["key"].as_str().unwrap())?).unwrap();
    Ok(Arc::new(Mutex::new(Issuer {
        url: String::new(),
        key,
        jwk: fixture["jwk"].clone(),
        authorize: Map::new(),
        exchanges: 0,
        refreshes: 0,
        revocations: 0,
        mode: "ok",
        calls: vec![],
        routes: vec![],
        violations: vec![],
    })))
}
fn token(s: &Issuer, client: &str) -> String {
    let clock = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let profile = if s.mode == "different-subject" {
        "unrelated"
    } else {
        client
    };
    let nonce = if s.mode == "bad-nonce" {
        "wrong"
    } else {
        &s.authorize["nonce"]
    };
    let payload = json!({"iss":s.url,"aud":client,"sub":profile,"email":"test@example.invalid",
        "nonce":nonce,"iat":clock,"exp":clock+3600});
    let signed = format!(
        "{}.{}",
        B64.encode(br#"{"alg":"RS256","kid":"fixture"}"#),
        B64.encode(payload.to_string())
    );
    let mut sig = vec![0; s.key.public().modulus_len()];
    s.key
        .sign(
            &RSA_PKCS1_SHA256,
            &SystemRandom::new(),
            signed.as_bytes(),
            &mut sig,
        )
        .unwrap();
    if s.mode == "bad-signature" {
        sig[0] ^= 1
    }
    format!("{signed}.{}", B64.encode(sig))
}

async fn exchange(State(shared): State<Shared>, Form(data): Form<Map>) -> Response {
    let mut s = shared.lock().unwrap();
    let client = &data["client_id"];
    assert_ne!(client, "dynamic_agent_client");
    assert_eq!(data["resource"], RESOURCE);
    assert!(!data.contains_key("client_secret"));
    let mut response = json!({"token_type":"Bearer","expires_in":3600,"scope":SCOPE});
    if data["grant_type"] == "authorization_code" {
        s.exchanges += 1;
        assert_eq!(data["code"], "fixture-code");
        assert_eq!(data["redirect_uri"], s.authorize["redirect_uri"]);
        assert_eq!(
            B64.encode(Sha256::digest(data["code_verifier"].as_bytes())),
            s.authorize["code_challenge"]
        );
        if s.mode == "expired-code" {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error":"invalid_grant"})),
            )
                .into_response();
        }
        response["id_token"] = json!(token(&s, client));
        if s.mode == "no-consent" {
            response["scope"] = json!("openid profile email offline_access")
        }
        response["access_token"] = json!(format!("access-{client}"));
        response["refresh_token"] = json!(format!("renew-{client}"));
    } else {
        assert_eq!(data["grant_type"], "refresh_token");
        assert!(!data.contains_key("scope"));
        s.refreshes += 1;
        if s.mode == "expired-grant" {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error":"invalid_grant"})),
            )
                .into_response();
        }
        assert_eq!(data["refresh_token"], format!("renew-{client}"));
        response["access_token"] = json!(format!("rotated-{client}"));
        response["refresh_token"] = json!(format!("renew-rotated-{client}"));
    }
    Json(response).into_response()
}

async fn revoke(State(shared): State<Shared>, Form(data): Form<Map>) -> StatusCode {
    let mut s = shared.lock().unwrap();
    assert_eq!(data["token_type_hint"], "refresh_token");
    assert!(data["token"].ends_with(&data["client_id"]));
    if data["client_id"] == "app-a" && s.refreshes > 0 {
        assert_eq!(data["token"], "renew-rotated-app-a");
    }
    s.revocations += 1;
    if s.mode == "revoke-unavailable" {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::OK
    }
}
fn bearer(headers: &HeaderMap) -> String {
    for h in [
        "chatgpt-account-id",
        "originator",
        "session_id",
        "x-codex-turn-state",
        "openai-beta",
    ] {
        assert!(!headers.contains_key(h))
    }
    headers["authorization"]
        .to_str()
        .unwrap()
        .strip_prefix("Bearer ")
        .unwrap()
        .to_string()
}
async fn models(State(shared): State<Shared>, headers: HeaderMap) -> Response {
    let auth = bearer(&headers);
    let mut s = shared.lock().unwrap();
    if s.mode == "expired-grant" || s.mode == "refresh-models" && auth.starts_with("access-") {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":{"code":"token_expired"}})),
        )
            .into_response();
    }
    if s.mode == "blocked" {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"error":{"code":"subscription_sharing_user_not_eligible"}})),
        )
            .into_response();
    }
    let all = if auth.ends_with("app-b") {
        json!([{"slug":"second","visibility":"list","input_modalities":["text"]}])
    } else {
        json!([
            {"slug":"hidden","visibility":"hide"},{"slug":"missing-visibility"},
            {"slug":"gpt-6.3-astra","display_name":"Astra","context_window":272000,"visibility":"list",
                "input_modalities":["text","image","audio","video"],"additional_speed_tiers":["fast"],
                "supported_reasoning_levels":["low","medium","high","max"]},
            {"slug":"other","visibility":"list","supported_reasoning_levels":["medium"]}
        ])
    };
    s.calls.push((auth, json!("models")));
    Json(json!({"models":all})).into_response()
}

async fn inference(
    State(shared): State<Shared>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    let auth = bearer(&headers);
    let mut s = shared.lock().unwrap();
    s.calls.push((auth.clone(), request.clone()));
    let id = |name: &str| {
        headers
            .get(name)
            .and_then(|s| s.to_str().ok())
            .unwrap_or_default()
            .to_owned()
    };
    s.routes
        .push((id("session-id"), id("thread-id"), id("x-client-request-id")));
    if s.mode == "expired-grant" || s.mode == "refresh" && auth.starts_with("access-") {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":{"code":"token_expired"}})),
        )
            .into_response();
    }
    if let Some((status, code)) = match s.mode {
        "unsupported" => Some((
            StatusCode::BAD_REQUEST,
            "subscription_sharing_unsupported_capability",
        )),
        "invalid-user" => Some((
            StatusCode::UNAUTHORIZED,
            "subscription_sharing_invalid_user",
        )),
        "usage-unavailable" => Some((
            StatusCode::SERVICE_UNAVAILABLE,
            "subscription_sharing_usage_unavailable",
        )),
        _ => None,
    } {
        return (
            status,
            [("x-request-id", "req_fixture_error")],
            Json(json!({"error":{"code":code,"param":"service_tier"}})),
        )
            .into_response();
    }
    if s.mode == "revoked-stream" {
        return support::stream(
            vec![
                json!({"type":"response.failed","response":{"error":{"type":"app_disconnected"}}}),
            ],
            false,
        );
    }
    if s.mode == "limit" {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [("x-request-id", "req_fixture_limit")],
            Json(json!({"error":{"code":"subscription_sharing_usage_limit_exceeded"}})),
        )
            .into_response();
    }
    if s.mode == "failed" {
        return support::stream(
            vec![
                json!({"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}}),
            ],
            false,
        );
    }
    if s.mode == "tool" {
        let second =
            request["input"].as_array().unwrap().iter().any(|item| {
                item["type"] == "function_call_output" && item["call_id"] == "plan-time"
            });
        let (item, cached) = if second {
            (
                json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"Tool worked"}]}),
                2048,
            )
        } else {
            (
                json!({"type":"function_call","namespace":"subwake","name":"current_time","arguments":"{}","call_id":"plan-time"}),
                0,
            )
        };
        return support::stream(
            vec![
                json!({"type":"response.output_item.done","item":item}),
                json!({"type":"response.completed","response":{"status":"completed","output":[item],"usage":{"input_tokens":4096,"output_tokens":8,"input_tokens_details":{"cached_tokens":cached}}}}),
            ],
            false,
        );
    }
    if s.mode == "cut-on-accept" {
        // The handler has read the whole POST. Fail before yielding a single
        // byte of the body, possibly before the HTTP headers reach the client.
        let reset = futures::stream::once(async {
            Err::<bytes::Bytes, _>(std::io::Error::from(std::io::ErrorKind::ConnectionReset))
        });
        return (
            [("content-type", "text/event-stream")],
            axum::body::Body::from_stream(reset),
        ).into_response();
    }
    if matches!(s.mode, "cut-after-create" | "cut-after-tool") {
        let event = if s.mode == "cut-after-create" {
            json!({"type":"response.created","response":{"id":"resp_started"}})
        } else {
            json!({"type":"response.function_call_arguments.delta","delta":"{"})
        };
        // Truncate the next SSE event. A clean EOF already takes a separate
        // non-retryable path and would not exercise the transport failure.
        return (
            [("content-type", "text/event-stream")],
            format!("data: {event}\n\ndata: {{"),
        ).into_response();
    }
    if s.mode == "partial" {
        return support::stream(
            vec![json!({"type":"response.output_text.delta","delta":"partial output"})],
            true,
        );
    }
    if s.mode == "refresh" {
        // The plan can accept priority but report standard processing at completion.
        let item = json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"Mock success"}]});
        return support::stream(
            vec![
                json!({"type":"response.output_item.done","item":item}),
                json!({"type":"response.completed","response":{"status":"completed","service_tier":"default","output":[item],"usage":{"input_tokens":9,"output_tokens":2}}}),
            ],
            false,
        );
    }
    responses_sse(Answer::Text("Mock success"))
}

async fn start(s: &Shared) -> Result<Server> {
    let server = Server::start(
        Router::new()
            .route(
                "/.well-known/openid-configuration",
                get(|State(s): State<Shared>| async move {
                    let s = s.lock().unwrap();
                    Json(
                        json!({"issuer":s.url,"jwks_uri":format!("{}/.well-known/jwks.json",s.url),
              "revocation_endpoint":format!("{}/api/accounts/oauth/revoke",s.url),
              "token_endpoint":format!("{}/api/accounts/oauth/token",s.url)}),
                    )
                }),
            )
            .route(
                "/.well-known/jwks.json",
                get(|State(s): State<Shared>| async move {
                    Json(json!({"keys":[s.lock().unwrap().jwk]}))
                }),
            )
            .route("/api/accounts/oauth/token", post(exchange))
            .route("/api/accounts/oauth/revoke", post(revoke))
            .route("/v1/models", get(models))
            .route("/v1/responses", post(inference))
            .fallback(
                |State(shared): State<Shared>, uri: axum::http::Uri| async move {
                    shared
                        .lock()
                        .unwrap()
                        .violations
                        .push(uri.path().to_owned());
                    StatusCode::NOT_FOUND
                },
            )
            .with_state(s.clone()),
    )
    .await?;
    s.lock().unwrap().url = server.url.clone();
    Ok(server)
}

async fn backend(dir: &tempfile::TempDir, server: &Server) -> Result<Backend> {
    let home = dir.path().join("external");
    std::fs::create_dir_all(&home)?;
    Backend::start_with_env(
        &dir.path().join("data"),
        &home,
        &[
            ("SUBWAKE_TEST_CHATGPT_ISSUER", &server.url),
            (
                "SUBWAKE_TEST_CHATGPT_API_BASE",
                &format!("{}/v1", server.url),
            ),
            ("SUBWAKE_RESPONSES_WS", "true"),
        ],
    )
    .await
}

async fn begin(b: &Backend, s: &Shared, options: Value) -> Result<Map> {
    let res = b.post("/auth/chatgpt/login/start", options).await?;
    let mut url = reqwest::Url::parse(res["authorization_url"].as_str().unwrap())?;
    if url.path() == "/auth/continue" {
        let local = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let resp = local.get(url.clone()).send().await?;
        assert!(resp.status().is_redirection());
        assert_eq!(local.get(url).send().await?.status(), StatusCode::NOT_FOUND);
        url = reqwest::Url::parse(resp.headers()["location"].to_str()?)?;
    }
    assert_eq!(url.path(), "/api/accounts/authorize");
    let params: Map = url.query_pairs().into_owned().collect();
    assert_eq!(params["resource"], RESOURCE);
    assert_eq!(params["scope"], SCOPE);
    assert_eq!(params["response_type"], "code");
    assert_eq!(params["code_challenge_method"], "S256");
    assert_eq!(
        params["redirect_uri"],
        format!("http://127.0.0.1:{}/auth/callback", res["callback_port"])
    );
    assert!(params["ext_agent_host_id"].starts_with("urn:uuid:"));
    assert!(!params["nonce"].is_empty());
    let mut s = s.lock().unwrap();
    if !s.authorize.is_empty() {
        assert_eq!(
            s.authorize["ext_agent_host_id"],
            params["ext_agent_host_id"]
        );
        for name in ["nonce", "state", "code_challenge"] {
            assert_ne!(s.authorize[name], params[name]);
        }
    }
    s.authorize = params.clone();
    Ok(params)
}
async fn callback(b: &Backend, params: &Map, issued: Option<&str>) -> Result<StatusCode> {
    let mut req = b
        .client
        .get(&params["redirect_uri"])
        .query(&[("code", "fixture-code"), ("state", &params["state"])]);
    if let Some(client) = issued {
        req = req.query(&[("client_id", client)]);
    }
    let resp = req.send().await?;
    let status = resp.status();
    let html = resp.text().await?;
    assert!(!html.contains("fixture-code") && !html.contains("renew-"));
    Ok(status)
}
async fn send(b: &Backend, model: &str, tier: Option<&str>, success: bool) -> Result<Value> {
    let chat=b.post("/chats",json!({"mode":"quick","title":"Plan integration","settings":{"model_id":model,"service_tier":tier}})).await?;
    let run=b.post(&format!("/chats/{}/runs",chat["id"].as_str().unwrap()),
        json!({"request_id":uuid::Uuid::new_v4().to_string(),"input":{"text":"reply OK","files":[]},"model_id":model,"effort":"medium"})).await?;
    let finished = b
        .poll(&format!("/runs/{}", run["id"].as_str().unwrap()), |r| {
            matches!(
                r["state"].as_str(),
                Some("succeeded" | "failed" | "needs_recovery")
            )
        })
        .await?;
    assert_eq!(finished["state"] == "succeeded", success, "{finished}");
    Ok(finished)
}

#[tokio::test]
async fn oauth_claims_reconsent_and_durable_registration() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let s = issuer()?;
    let server = start(&s).await?;
    let b = backend(&temp, &server).await?;
    let p = begin(&b, &s, json!({})).await?;
    assert_eq!(p["client_id"], "dynamic_agent_client");
    assert_eq!(p["agent_name_hint"], "Subwake");
    let mut wrong = p.clone();
    wrong.insert("state".into(), "unrelated".into());
    assert_eq!(
        callback(&b, &wrong, Some("app-a")).await?,
        StatusCode::BAD_REQUEST
    );
    let denied = b
        .client
        .get(&p["redirect_uri"])
        .query(&[("state", &p["state"] as &str), ("error", "access_denied")])
        .send()
        .await?;
    assert_eq!(denied.status(), StatusCode::BAD_REQUEST);
    let p = begin(&b, &s, json!({})).await?;
    assert_eq!(callback(&b, &p, None).await?, StatusCode::BAD_REQUEST);
    assert_eq!(s.lock().unwrap().exchanges, 0);
    s.lock().unwrap().mode = "expired-code";
    let p = begin(&b, &s, json!({})).await?;
    assert_eq!(
        callback(&b, &p, Some("app-a")).await?,
        StatusCode::BAD_REQUEST
    );
    let status = b.get("/auth/chatgpt").await?;
    let account = &status["accounts"][0]["id"];
    assert!(account.is_string());
    b.stop().await?;
    let b = backend(&temp, &server).await?;
    let p = begin(&b, &s, json!({"account_id":account})).await?;
    assert_eq!(p["client_id"], "app-a");
    assert!(!p.contains_key("agent_name_hint"));
    assert_eq!(
        callback(&b, &p, Some("app-other")).await?,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(s.lock().unwrap().exchanges, 1);
    for mode in ["bad-nonce", "bad-signature"] {
        s.lock().unwrap().mode = mode;
        let p = begin(&b, &s, json!({"account_id":account})).await?;
        assert_eq!(callback(&b, &p, None).await?, StatusCode::BAD_REQUEST);
        assert_eq!(b.get("/auth/chatgpt").await?["connected"], false);
    }
    s.lock().unwrap().mode = "no-consent";
    let p = begin(&b, &s, json!({"account_id":account})).await?;
    assert_eq!(callback(&b, &p, None).await?, StatusCode::OK);
    let state = b.get("/auth/chatgpt").await?;
    assert_eq!(state["accounts"][0]["status"], "consent");
    assert!(
        b.post("/auth/chatgpt/models/sync", json!({}))
            .await
            .is_err()
    );
    assert!(s.lock().unwrap().calls.is_empty());
    s.lock().unwrap().mode = "different-subject";
    let p = begin(&b, &s, json!({"account_id":account,"consent":true})).await?;
    assert!(p.contains_key("id_token_hint"));
    assert_eq!(p["prompt"], "consent");
    assert_eq!(callback(&b, &p, None).await?, StatusCode::BAD_REQUEST);
    s.lock().unwrap().mode = "ok";
    let p = begin(&b, &s, json!({"account_id":account,"consent":true})).await?;
    assert_eq!(callback(&b, &p, None).await?, StatusCode::OK);
    let state = b.poll("/auth/chatgpt", |v| v["model_count"] == 2).await?;
    assert_eq!(state["connected"], true);
    for key in [
        "id_token",
        "access_token",
        "refresh_token",
        "client_id",
        "credentials",
        "access-app",
        "renew-app",
        "codex_auth_path",
        "quota",
    ] {
        assert!(!state.to_string().contains(key), "{key}");
    }
    let signout = b.delete("/auth/chatgpt").await?;
    assert_eq!(signout["revoked"], true);
    assert_eq!(s.lock().unwrap().revocations, 1);
    assert_eq!(
        b.get("/auth/chatgpt").await?["accounts"][0]["status"],
        "signed_out"
    );
    let p = begin(&b, &s, json!({"account_id":account})).await?;
    assert_eq!(p["client_id"], "app-a");
    assert!(!p.contains_key("id_token_hint") && !p.contains_key("prompt"));
    b.post("/auth/chatgpt/login/cancel", json!({})).await?;
    assert!(s.lock().unwrap().violations.is_empty());
    b.stop().await
}

#[tokio::test]
async fn account_switch_refresh_fast_sse_and_usage_isolation() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let s = issuer()?;
    let server = start(&s).await?;
    let b = backend(&temp, &server).await?;
    // Count only the requested run. The background prompt summary is a separate turn.
    b.put("/summary-settings", json!({"automatic":false}))
        .await?;
    let p = begin(&b, &s, json!({})).await?;
    assert_eq!(callback(&b, &p, Some("app-a")).await?, StatusCode::OK);
    let a = b.poll("/auth/chatgpt", |v| v["model_count"] == 2).await?;
    let a = a["active_account_id"].as_str().unwrap();
    let models = b.get("/models").await?;
    let first = &models["models"][0];
    let id = first["id"].as_str().unwrap();
    assert_eq!(first["spec"]["model"], "gpt-6.3-astra");
    assert_eq!(first["spec"]["audio_input"], false);
    assert_eq!(first["spec"]["video_input"], false);
    assert_eq!(first["spec"]["service_tiers"][0]["id"], "priority");
    assert_eq!(first["spec"]["url"], format!("{}/v1", server.url));
    let p = begin(&b, &s, json!({})).await?;
    assert_eq!(callback(&b, &p, Some("app-b")).await?, StatusCode::OK);
    let other = b.poll("/auth/chatgpt", |v| v["model_count"] == 1).await?;
    assert_eq!(other["accounts"].as_array().unwrap().len(), 2);
    let other = other["active_account_id"].as_str().unwrap();
    assert_ne!(a, other);
    s.lock().unwrap().mode = "blocked";
    let activate = format!("/auth/chatgpt/accounts/{a}/activate");
    assert!(b.post(&activate, json!({})).await.is_err());
    assert_eq!(b.get("/auth/chatgpt").await?["active_account_id"], other);
    s.lock().unwrap().mode = "refresh";
    b.post(&activate, json!({})).await?;
    assert_eq!(b.get("/models").await?["models"][0]["id"], id);
    let finished = send(&b, id, Some("fast"), true).await?;
    let db = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(temp.path().join("data/subwake.sqlite3"))
        .read_only(true);
    let pool = sqlx::SqlitePool::connect_with(db).await?;
    let event: String =
        sqlx::query_scalar("SELECT data FROM events WHERE kind='model.completed' AND run_id=?")
            .bind(finished["id"].as_str().unwrap())
            .fetch_one(&pool)
            .await?;
    let event: Value = serde_json::from_str(&event)?;
    assert_eq!(
        event["usage"]["subwake_plan_tier"],
        json!({"requested":"priority","actual":"default"})
    );
    pool.close().await;
    {
        let state = s.lock().unwrap();
        assert_eq!(state.refreshes, 1);
        let requests: Vec<_> = state.calls.iter().filter(|(_, r)| r.is_object()).collect();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].0, "access-app-a");
        assert_eq!(requests[1].0, "rotated-app-a");
        let request = &requests[1].1;
        assert_eq!(request["service_tier"], "priority");
        assert_eq!(request["stream"], true);
        assert_eq!(request["store"], false);
        assert_eq!(request["model"], "gpt-6.3-astra");
        assert!(request["input"].is_array());
        assert!(request.get("prompt_cache_retention").is_none());
        assert!(
            request["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["type"] == "namespace")
        );
    }
    for mode in ["limit", "failed"] {
        s.lock().unwrap().mode = mode;
        send(&b, id, None, false).await?;
        let status = b.get("/auth/chatgpt").await?;
        assert_eq!(status["active_account_id"], a);
        assert_eq!(status["account"]["limited"], true);
        let count = s.lock().unwrap().calls.len();
        assert!(
            b.post("/auth/chatgpt/models/sync", json!({}))
                .await
                .is_err()
        );
        assert_eq!(s.lock().unwrap().calls.len(), count);
        s.lock().unwrap().mode = "ok";
        b.post(&format!("/auth/chatgpt/accounts/{a}/resume"), json!({}))
            .await?;
    }
    s.lock().unwrap().mode = "partial";
    send(&b, id, None, false).await?;
    assert_eq!(b.get("/auth/chatgpt").await?["account"]["limited"], false);
    b.stop().await?;
    let b = backend(&temp, &server).await?;
    assert_eq!(b.get("/auth/chatgpt").await?["active_account_id"], a);
    let signed_out = b.delete(&format!("/auth/chatgpt/accounts/{a}")).await?;
    assert_eq!(signed_out["revoked"], true);
    assert!(
        !b.get("/auth/chatgpt").await?["connected"]
            .as_bool()
            .unwrap()
    );
    b.post(
        &format!("/auth/chatgpt/accounts/{other}/activate"),
        json!({}),
    )
    .await?;
    s.lock().unwrap().mode = "expired-grant";
    assert!(
        b.post("/auth/chatgpt/models/sync", json!({}))
            .await
            .is_err()
    );
    let status = b.get("/auth/chatgpt").await?;
    assert_eq!(status["account"]["status"], "reauthorize");
    assert_eq!(status["model_count"], 0);
    assert!(s.lock().unwrap().violations.is_empty());
    b.stop().await
}

#[tokio::test]
async fn plan_http_disconnect_before_visible_text_does_not_replay() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let s = issuer()?;
    let server = start(&s).await?;
    let b = backend(&temp, &server).await?;
    b.put("/summary-settings", json!({"automatic":false})).await?;
    let p = begin(&b, &s, json!({})).await?;
    assert_eq!(callback(&b, &p, Some("app-a")).await?, StatusCode::OK);
    b.poll("/auth/chatgpt", |v| v["model_count"] == 2).await?;
    let models = b.get("/models").await?;
    let id = models["models"][0]["id"].as_str().unwrap();
    for mode in ["cut-on-accept", "cut-after-create", "cut-after-tool"] {
        let before = {
            let mut state = s.lock().unwrap();
            state.mode = mode;
            state.routes.len()
        };
        let run = send(&b, id, None, false).await?;
        assert_eq!(s.lock().unwrap().routes.len() - before, 1, "{mode}");
        let error = run["error"].as_str().unwrap_or_default();
        if mode != "cut-on-accept" {
            assert!(error.contains("disconnected mid-event"), "{mode}: {run}");
        }
        assert!(error.contains("before retrying"), "{mode}: {run}");
    }
    assert_eq!(s.lock().unwrap().refreshes, 0);
    b.stop().await
}

#[tokio::test]
async fn plan_denials_do_not_rotate_credentials_and_stream_revocation_stops_usage() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let s = issuer()?;
    let server = start(&s).await?;
    let b = backend(&temp, &server).await?;
    // Count only the requested run. The background prompt summary is a separate turn.
    b.put("/summary-settings", json!({"automatic":false}))
        .await?;
    let p = begin(&b, &s, json!({})).await?;
    assert_eq!(callback(&b, &p, Some("app-a")).await?, StatusCode::OK);
    let profile = b.poll("/auth/chatgpt", |v| v["model_count"] == 2).await?;
    let account = &profile["active_account_id"];
    let models = b.get("/models").await?;
    let id = models["models"][0]["id"].as_str().unwrap();
    for mode in [
        "unsupported",
        "invalid-user",
        "usage-unavailable",
        "revoked-stream",
    ] {
        let before = {
            let mut state = s.lock().unwrap();
            state.mode = mode;
            state.calls.len()
        };
        send(&b, id, None, false).await?;
        let status = b.get("/auth/chatgpt").await?;
        let state = s.lock().unwrap();
        assert_eq!(state.refreshes, 0);
        let attempts = state.calls.len() - before;
        if mode == "usage-unavailable" {
            assert_eq!(attempts, 3);
        } else {
            assert_eq!(attempts, 1, "{mode}");
        }
        assert_eq!(&status["active_account_id"], account);
        if mode == "revoked-stream" {
            assert_eq!(status["account"]["status"], "reauthorize");
            assert_eq!(status["model_count"], 0);
        } else {
            assert_eq!(status["account"]["status"], "connected");
            assert_eq!(status["model_count"], 2);
        }
    }
    assert!(s.lock().unwrap().violations.is_empty());
    b.stop().await
}

#[tokio::test]
async fn plan_local_persistent_replays_namespaced_tools_and_accounts_for_cached_input() -> Result<()>
{
    let temp = tempfile::tempdir()?;
    let s = issuer()?;
    let server = start(&s).await?;
    let b = backend(&temp, &server).await?;
    // Count only the requested run. The background prompt summary is a separate turn.
    b.put("/summary-settings", json!({"automatic":false}))
        .await?;
    let p = begin(&b, &s, json!({})).await?;
    assert_eq!(callback(&b, &p, Some("app-a")).await?, StatusCode::OK);
    b.poll("/auth/chatgpt", |v| v["model_count"] == 2).await?;
    let models = b.get("/models").await?;
    let first = &models["models"][0];
    let id = first["id"].as_str().unwrap();
    assert_eq!(first["spec"]["persistent_mode"], "local");
    assert!(
        first["spec"]["efforts"]
            .as_array()
            .unwrap()
            .contains(&json!("persistent"))
    );
    s.lock().unwrap().mode = "tool";
    let chat=b.post("/chats",json!({"mode":"quick","title":"Tool replay","settings":{"model_id":id,"effort":"persistent"}})).await?;
    let run=b.post(&format!("/chats/{}/runs",chat["id"].as_str().unwrap()),json!({
        "request_id":"plan-local-tool","input":{"text":"Tell me the current time."},"effort":"persistent",
    })).await?;
    let run_id = run["id"].as_str().unwrap();
    let finished = b
        .poll(&format!("/runs/{run_id}"), |r| {
            matches!(
                r["state"].as_str(),
                Some("succeeded" | "failed" | "needs_recovery")
            )
        })
        .await?;
    assert_eq!(finished["state"], "succeeded", "{finished}");
    {
        let state = s.lock().unwrap();
        let sent = state
            .calls
            .iter()
            .map(|(_, body)| body)
            .filter(|b| b.is_object())
            .collect::<Vec<_>>();
        assert_eq!(sent.len(), 2);
        for body in &sent {
            assert_eq!(body["store"], false);
            assert_eq!(body["stream"], true);
            assert!(body["previous_response_id"].is_null());
            assert!(body["prompt_cache_retention"].is_null());
            assert!(body["reasoning"]["experimental"].is_null());
            assert_ne!(body["reasoning"]["effort"], "persistent");
            assert_ne!(body["reasoning"]["effort"], "disabled");
            let ns = body["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["type"] == "namespace" && t["name"] == "subwake")
                .unwrap();
            for name in ["sleep", "current_time", "update_up_next"] {
                assert!(
                    ns["tools"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|t| t["name"] == name),
                    "Missing {name}"
                );
            }
        }
        assert!(sent[0]["prompt_cache_key"].is_string());
        assert_eq!(sent[0]["prompt_cache_key"], sent[1]["prompt_cache_key"]);
        let items = sent[1]["input"].as_array().unwrap();
        assert!(items.iter().any(|v| v["type"] == "function_call"
            && v["call_id"] == "plan-time"
            && v["namespace"] == "subwake"));
        let result = items
            .iter()
            .find(|v| v["type"] == "function_call_output" && v["call_id"] == "plan-time")
            .unwrap();
        assert!(
            !result["output"]
                .to_string()
                .to_lowercase()
                .contains("unknown tool")
        );
    }
    let db = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(temp.path().join("data/subwake.sqlite3"))
        .read_only(true);
    let pool = sqlx::SqlitePool::connect_with(db).await?;
    let counters: String = sqlx::query_scalar("SELECT counters FROM run_usage WHERE run_id=?")
        .bind(run_id)
        .fetch_one(&pool)
        .await?;
    let counters: Value = serde_json::from_str(&counters)?;
    assert_eq!(counters["totals"]["requests"], 2);
    assert_eq!(counters["totals"]["measured_input"], 8192);
    assert_eq!(counters["totals"]["cached"], 2048);
    pool.close().await;
    b.stop().await
}

#[tokio::test]
async fn concurrent_sync_rotates_once_and_failed_revocation_still_signs_out_locally() -> Result<()>
{
    let temp = tempfile::tempdir()?;
    let s = issuer()?;
    let server = start(&s).await?;
    let b = backend(&temp, &server).await?;
    let p = begin(&b, &s, json!({})).await?;
    assert_eq!(callback(&b, &p, Some("app-a")).await?, StatusCode::OK);
    let status = b.poll("/auth/chatgpt", |v| v["model_count"] == 2).await?;
    let id = status["active_account_id"].as_str().unwrap();
    s.lock().unwrap().mode = "refresh-models";
    let (a, c) = tokio::join!(
        b.post("/auth/chatgpt/models/sync", json!({})),
        b.post("/auth/chatgpt/models/sync", json!({}))
    );
    a?;
    c?;
    assert_eq!(s.lock().unwrap().refreshes, 1);
    s.lock().unwrap().mode = "revoke-unavailable";
    let result = b.delete("/auth/chatgpt").await?;
    assert_eq!(result["revoked"], false);
    assert_eq!(s.lock().unwrap().revocations, 3);
    assert_eq!(b.get("/auth/chatgpt").await?["connected"], false);
    assert!(
        b.get("/models").await?["models"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(
        b.post("/auth/chatgpt/models/sync", json!({}))
            .await
            .is_err()
    );
    b.stop().await?;
    let b = backend(&temp, &server).await?;
    let status = b.get("/auth/chatgpt").await?;
    assert_eq!(status["accounts"][0]["status"], "signed_out");
    let p = begin(&b, &s, json!({"account_id":id})).await?;
    assert_eq!(p["client_id"], "app-a");
    assert!(!p.contains_key("id_token_hint"));
    b.stop().await
}

#[tokio::test]
async fn legacy_profiles_require_a_new_grant_and_restore_bindings_by_slug() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let s = issuer()?;
    let server = start(&s).await?;
    let b = backend(&temp, &server).await?;
    let custom = b
        .post(
            "/models",
            json!({"spec":{"name":"Keep my API","model":"custom-api","wire":"responses",
        "url":format!("{}/v1",server.url),"context_tokens":128000}}),
        )
        .await?;
    let api_id = custom["id"].as_str().unwrap();
    let chat = b
        .post(
            "/chats",
            json!({"mode":"quick","title":"Preserved chat","settings":{"model_id":api_id}}),
        )
        .await?;
    let chat_id = chat["id"].as_str().unwrap();
    b.stop().await?;
    let db = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(temp.path().join("data/subwake.sqlite3"));
    let pool = sqlx::SqlitePool::connect_with(db).await?;
    // Synthetic pre-migration rows. The legacy placeholder is intentionally
    // not decryptable and must never be used by the new provider.
    sqlx::query("DELETE FROM preferences WHERE key='chatgpt_plan_v1'")
        .execute(&pool)
        .await?;
    sqlx::query("INSERT INTO chatgpt_accounts(id,account_id,email,plan_type,source,tokens,expires_at,created_at,updated_at,is_active)
        VALUES('legacy','former','qa@example.invalid','Plus','codex_import',X'00',0,1,1,1)").execute(&pool).await?;
    sqlx::query("UPDATE models SET created_at=2 WHERE id=?")
        .bind(api_id)
        .execute(&pool)
        .await?;
    for (key, slug, ts) in [("old-a", "other", 1i64), ("old-b", "gpt-6.3-astra", 3)] {
        let spec = json!({"model":slug,"name":"Legacy","wire":"responses","auth":"chatgpt",
            "url":"https://previous.invalid/v1","context_tokens":100000,
            "context_policy":{"default_tokens":272000,"max_tokens":272000,"effective_percent":95,
                "selection":{"mode":"custom","tokens":100000}}});
        sqlx::query("INSERT INTO models(id,spec,key_epoch,created_at) VALUES(?,?,'old',?)")
            .bind(key)
            .bind(spec.to_string())
            .bind(ts)
            .execute(&pool)
            .await?;
    }
    sqlx::query("INSERT OR REPLACE INTO preferences(key,value) VALUES('default_model_id','old-b'),('subscription_model_name:old-b','Custom Astra name')").execute(&pool).await?;
    sqlx::query("UPDATE chats SET settings=json_set(settings,'$.model_id','old-b') WHERE id=?")
        .bind(chat_id)
        .execute(&pool)
        .await?;
    pool.close().await;
    let b = backend(&temp, &server).await?;
    let status = b.get("/auth/chatgpt").await?;
    assert_eq!(status["connected"], false);
    assert_eq!(status["accounts"][0]["status"], "legacy");
    let available = b.get("/models").await?;
    assert_eq!(available["models"], json!([custom]));
    assert_eq!(b.get("/state").await?["default_model_id"], "old-b");
    assert!(
        b.post("/auth/chatgpt/models/sync", json!({}))
            .await
            .is_err()
    );
    assert!(s.lock().unwrap().calls.is_empty());
    let p = begin(&b, &s, json!({"account_id":"legacy"})).await?;
    assert_eq!(p["client_id"], "dynamic_agent_client");
    assert!(!p.contains_key("id_token_hint"));
    assert_eq!(callback(&b, &p, Some("app-a")).await?, StatusCode::OK);
    let active = b.poll("/auth/chatgpt", |v| v["model_count"] == 2).await?;
    assert_eq!(active["active_account_id"], "legacy");
    assert_eq!(active["accounts"].as_array().unwrap().len(), 1);
    let catalog = b.get("/models").await?;
    let models = catalog["models"].as_array().unwrap();
    assert_eq!(
        models
            .iter()
            .map(|m| m["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["old-b", api_id, "old-a"]
    );
    assert_eq!(models[1], custom);
    assert_eq!(models[0]["spec"]["name"], "Custom Astra name");
    assert_eq!(models[0]["spec"]["context_tokens"], 100000);
    let state = b.get("/state").await?;
    assert_eq!(state["default_model_id"], "old-b");
    let chat = state["chats"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == chat_id)
        .unwrap();
    assert_eq!(chat["settings"]["model_id"], "old-b");
    b.stop().await?;
    let b = backend(&temp, &server).await?;
    assert_eq!(
        b.get("/auth/chatgpt").await?["accounts"][0]["status"],
        "connected"
    );
    assert_eq!(b.get("/models").await?["models"], catalog["models"]);
    b.stop().await
}

fn installed_fixture(root: &std::path::Path, enabled: bool) -> Result<std::path::PathBuf> {
    let folder = root.join("backend");
    let data = root.join("data");
    std::fs::create_dir_all(&folder)?;
    std::fs::create_dir_all(&data)?;
    let exe = folder.join("subwake-backend.exe");
    if !exe.exists() {
        std::fs::copy(env!("CARGO_BIN_EXE_subwake-backend"), &exe)?;
    }
    let mut cfg = json!({"app":"Subwake","install_dir":root,"data_dir":data,"configured_at":10});
    if enabled {
        cfg["codex_consent"] = json!("codex-compat-v1");
        cfg["codex_consent_at"] = json!(10);
    }
    std::fs::write(root.join("install-config.json"), cfg.to_string())?;
    Ok(exe)
}

#[tokio::test]
async fn plan_routing_follows_installer_without_changing_login_or_history() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let s = issuer()?;
    let server = start(&s).await?;
    let home = dir.path().join("external");
    std::fs::create_dir_all(&home)?;
    let mut chat = String::new();
    let mut previous = None;
    for (i, enabled) in [false, true, true, false].into_iter().enumerate() {
        let exe = installed_fixture(dir.path(), enabled)?;
        let b = Backend::start_binary(
            &exe,
            &dir.path().join("data"),
            &home,
            &[
                ("SUBWAKE_TEST_CHATGPT_ISSUER", &server.url),
                (
                    "SUBWAKE_TEST_CHATGPT_API_BASE",
                    &format!("{}/v1", server.url),
                ),
                ("SUBWAKE_RESPONSES_WS", "false"),
            ],
            2,
        )
        .await?;
        assert_eq!(
            b.get("/auth/chatgpt").await?["codex_compatibility"],
            enabled
        );
        if i == 0 {
            b.put("/summary-settings", json!({"automatic":false}))
                .await?;
            let p = begin(&b, &s, json!({})).await?;
            assert_eq!(callback(&b, &p, Some("app-a")).await?, StatusCode::OK);
            b.poll("/auth/chatgpt", |v| v["model_count"] == 2).await?;
            let models = b.get("/models").await?;
            let id = models["models"][0]["id"].as_str().unwrap();
            chat = b
                .post(
                    "/chats",
                    json!({"mode":"quick","title":"routing","settings":{"model_id":id}}),
                )
                .await?["id"]
                .as_str()
                .unwrap()
                .to_owned();
        }
        let run=b.post(&format!("/chats/{chat}/runs"),json!({
            "request_id":format!("routing-{i}"),"input":{"text":format!("routing test {i}")},"effort":"medium"
        })).await?;
        let done = b
            .poll(&format!("/runs/{}", run["id"].as_str().unwrap()), |v| {
                matches!(v["state"].as_str(), Some("succeeded" | "failed"))
            })
            .await?;
        assert_eq!(done["state"], "succeeded");
        {
            let st = s.lock().unwrap();
            let (auth, body) = st.calls.iter().rev().find(|(_, b)| b.is_object()).unwrap();
            assert_eq!(auth, "access-app-a");
            let key = body["prompt_cache_key"].as_str().unwrap().to_owned();
            let route = st.routes.last().unwrap();
            if enabled {
                uuid::Uuid::parse_str(&key)?;
                assert_ne!(key, chat);
                assert_eq!(route, &(key.clone(), key.clone(), key.clone()));
                if let Some(ref old) = previous {
                    assert_eq!(old, &key);
                }
                previous = Some(key);
            } else {
                assert_eq!(key, chat);
                assert_eq!(route, &Default::default());
            }
            assert!(body["input"].to_string().contains("routing test 0"));
        }
        b.stop().await?;
    }
    Ok(())
}

// Loopback-only public Responses WebSocket. Exercise the real HTTP upgrade,
// bearer, per-chat pool and error handling through separate UI runs.
#[tokio::test]
async fn plan_ws_reuses_across_runs_rebuilds_rejected_prefix_and_stops_on_limit() -> Result<()> {
    exercise_plan_ws(false, false).await?;
    exercise_plan_ws(true, false).await
}

#[tokio::test]
async fn plan_ws_disconnect_waits_for_manual_retry_and_uses_full_http_history() -> Result<()> {
    exercise_plan_ws(false, true).await?;
    exercise_plan_ws(true, true).await
}

async fn exercise_plan_ws(enabled: bool, disconnect: bool) -> Result<()> {
    use base64::engine::general_purpose::STANDARD;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
    };
    async fn receive(stream: &mut TcpStream) -> Result<Value> {
        assert_eq!(stream.read_u8().await?, 0x81);
        let n = stream.read_u8().await?;
        ensure!(n & 128 != 0, "client masking");
        let len = match n & 127 {
            126 => u64::from(stream.read_u16().await?),
            127 => stream.read_u64().await?,
            short => u64::from(short),
        };
        ensure!(len < 1024 * 1024);
        let mut mask = [0; 4];
        stream.read_exact(&mut mask).await?;
        let mut data = vec![0; len as usize];
        stream.read_exact(&mut data).await?;
        for (i, byte) in data.iter_mut().enumerate() {
            *byte ^= mask[i % 4];
        }
        let v: Value = serde_json::from_slice(&data)?;
        assert_eq!(v["type"], "response.create");
        assert_eq!(v["store"], false);
        assert!(v.get("stream").is_none());
        assert_eq!(v["model"], "gpt-6.3-astra");
        Ok(v)
    }
    async fn deliver(stream: &mut TcpStream, frame: Value) -> Result<()> {
        let data = serde_json::to_vec(&frame)?;
        ensure!(data.len() < 65536);
        stream.write_all(&[0x81, 126]).await?;
        stream.write_u16(data.len() as u16).await?;
        stream.write_all(&data).await?;
        Ok(())
    }
    let temp = tempfile::tempdir()?;
    let state = issuer()?;
    let server = start(&state).await?;
    let api = TcpListener::bind("127.0.0.1:0").await?;
    let url = format!("http://{}/v1", api.local_addr()?);
    async fn inference(api: &TcpListener) -> Result<(TcpStream, String)> {
        loop {
            let (mut socket, _) = api.accept().await?;
            let mut header = vec![];
            while !header.ends_with(b"\r\n\r\n") {
                ensure!(header.len() < 16384);
                header.push(socket.read_u8().await?);
            }
            let raw = String::from_utf8(header)?;
            let h = raw.to_ascii_lowercase();
            ensure!(h.contains("authorization: bearer access-app-a\r\n"));
            if h.starts_with("get /v1/models ") {
                let body=json!({"models":[{"slug":"gpt-6.3-astra","context_window":272000,
                    "visibility":"list","input_modalities":["text"],"supported_reasoning_levels":["medium"]}]}).to_string();
                socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",body.len()).as_bytes()).await?;
                continue;
            }
            return Ok((socket, raw));
        }
    }
    let (allow_retry, mut retry_requested) = tokio::sync::oneshot::channel::<()>();
    let ws = tokio::spawn(async move {
        let (mut socket, raw) = inference(&api).await?;
        let h = raw.to_ascii_lowercase();
        ensure!(h.starts_with("get /v1/responses ") && h.contains("upgrade: websocket"));
        ensure!(!h.contains("openai-beta:"));
        let key = raw
            .lines()
            .filter_map(|l| l.split_once(':'))
            .find(|(k, _)| k.eq_ignore_ascii_case("sec-websocket-key"))
            .unwrap()
            .1
            .trim();
        let challenge = format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
        let accept = STANDARD.encode(ring::digest::digest(
            &ring::digest::SHA1_FOR_LEGACY_USE_ONLY,
            challenge.as_bytes(),
        ));
        socket.write_all(format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n").as_bytes()).await?;
        let (mut conn, handshake) = (socket, h);
        let ok = |id: &str| {
            json!({"type":"response.completed","response":{"id":id,"status":"completed","service_tier":"default",
            "output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"OK"}]}],
            "usage":{"input_tokens":12288,"output_tokens":1,"input_tokens_details":{"cached_tokens":0,"cache_write_tokens":0}}}})
        };
        let first = receive(&mut conn).await?;
        let session = first["prompt_cache_key"].as_str().unwrap();
        for field in ["session-id", "thread-id", "x-client-request-id"] {
            if enabled {
                assert!(handshake.contains(&format!("\r\n{field}: {session}\r\n")));
            } else {
                assert!(!handshake.contains(&format!("\r\n{field}:")));
            }
        }
        assert!(first.get("previous_response_id").is_none());
        let count = first["input"].as_array().unwrap().len();
        assert!(count >= 2);
        deliver(&mut conn, ok("resp_first")).await?;
        let next = receive(&mut conn).await?;
        assert_eq!(next["previous_response_id"], "resp_first");
        assert_eq!(next["input"].as_array().unwrap().len(), 1);
        if disconnect {
            if enabled {
                deliver(&mut conn, json!({"type":"response.created","response":{"id":"resp_lost"}})).await?;
            }
            drop(conn);
            let (mut http, raw) = inference(&api).await?;
            ensure!(retry_requested.try_recv().is_ok(), "unexpected automatic replay");
            let headers = raw.to_ascii_lowercase();
            ensure!(headers.starts_with("post /v1/responses "));
            ensure!(headers.contains("accept: text/event-stream"));
            ensure!(headers.contains("authorization: bearer access-app-a\r\n"));
            let length: usize = headers.lines()
                .find_map(|h| h.strip_prefix("content-length: "))
                .ok_or_else(|| anyhow::anyhow!("expected content length"))?.parse()?;
            ensure!(length < 1024 * 1024);
            let mut data = vec![0; length];
            http.read_exact(&mut data).await?;
            let body: Value = serde_json::from_slice(&data)?;
            assert!(body.get("previous_response_id").is_none());
            assert_eq!(body["prompt_cache_key"], session);
            assert_eq!(body["input"].as_array().unwrap().len(), count + 2);
            let sse = format!("data: {}\n\n", ok("resp_recovered"));
            http.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{sse}", sse.len()).as_bytes()).await?;
            return Ok(());
        }
        deliver(&mut conn,json!({"type":"error","status":400,"error":{"type":"invalid_request_error","code":"previous_response_not_found","message":"Mock reference expired"}})).await?;
        let replay = receive(&mut conn).await?;
        assert!(replay.get("previous_response_id").is_none());
        assert_eq!(replay["input"].as_array().unwrap().len(), count + 2);
        deliver(&mut conn, ok("resp_second")).await?;
        let last = receive(&mut conn).await?;
        assert_eq!(last["previous_response_id"], "resp_second");
        deliver(&mut conn,json!({"type":"error","status":429,"error":{"type":"rate_limit_error","code":"subscription_sharing_usage_limit_exceeded","message":"Mock plan limit"}})).await?;
        // The client must close the socket and not start another HTTP or WS request.
        assert!(conn.read_u8().await.is_err());
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(500), api.accept())
                .await
                .is_err()
        );
        Ok::<_, anyhow::Error>(())
    });
    let home = temp.path().join("external");
    std::fs::create_dir_all(&home)?;
    let exe = installed_fixture(temp.path(), enabled)?;
    let data = temp.path().join("data");
    let env = [
        ("SUBWAKE_TEST_CHATGPT_ISSUER", server.url.as_str()),
        ("SUBWAKE_TEST_CHATGPT_API_BASE", url.as_str()),
        ("SUBWAKE_RESPONSES_WS", "true"),
    ];
    let mut b = Backend::start_binary(&exe, &data, &home, &env, 3).await?;
    b.put("/summary-settings", json!({"automatic":false}))
        .await?;
    let p = begin(&b, &state, json!({})).await?;
    assert_eq!(callback(&b, &p, Some("app-a")).await?, StatusCode::OK);
    b.poll("/auth/chatgpt", |v| v["model_count"] == 1).await?;
    let models = b.get("/models").await?;
    let id = models["models"][0]["id"].as_str().unwrap();
    let chat = b
        .post(
            "/chats",
            json!({"mode":"quick","title":"Plan WS","settings":{"model_id":id}}),
        )
        .await?;
    for i in 0..3 {
        let run=b.post(&format!("/chats/{}/runs",chat["id"].as_str().unwrap()),json!({
            "request_id":format!("plan-turn-{i}"),"input":{"text":format!("OK turn {i}"),"files":[]},"model_id":id,"effort":"medium"
        })).await?;
        let finished = b
            .poll(&format!("/runs/{}", run["id"].as_str().unwrap()), |r| {
                matches!(
                    r["state"].as_str(),
                    Some("succeeded" | "failed" | "needs_recovery")
                )
            })
            .await?;
        if disconnect && i == 1 {
            assert_eq!(finished["state"], "failed", "{finished}");
            assert!(finished["error"].as_str().unwrap_or_default().contains("before retrying"));
            let path = format!("/runs/{}", run["id"].as_str().unwrap());
            let retry = format!("{path}/retry");
            // A restart removes all in-memory socket and cooldown state.
            if enabled {
                b.stop().await?;
                b = Backend::start_binary(&exe, &data, &home, &env, 3).await?;
            }
            let ticket = b.get(&retry).await?;
            assert!(ticket["failure_seq"].is_i64(), "{ticket}");
            allow_retry.send(()).unwrap();
            b.post(&retry, json!({"failure_seq":ticket["failure_seq"], "model_id":id})).await?;
            let done = b.poll(&path, |r| r["state"] == "succeeded").await?;
            assert_eq!(done["state"], "succeeded");
            break;
        }
        assert_eq!(finished["state"] == "succeeded", i < 2, "{finished}");
    }
    tokio::time::timeout(std::time::Duration::from_secs(5), ws).await???;
    let info = b.get("/auth/chatgpt").await?;
    assert_eq!(info["accounts"][0]["limited"], !disconnect);
    assert_eq!(state.lock().unwrap().refreshes, 0);
    b.stop().await
}
