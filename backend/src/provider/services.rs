use super::{
    model_config::gemini_route,
    registry::{Model, ModelInput, Wire},
    secret, stream,
};
use crate::error::{Fault, Result};
use crate::store::{Store, emit};
use crate::types::{id, nonempty, now};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqliteConnection;
use std::{collections::BTreeSet, time::Duration};

#[derive(Clone, Serialize, sqlx::FromRow)]
pub struct ModelService {
    pub id: String,
    pub name: String,
    pub url: String,
    pub api_key_env: Option<String>,
    pub encrypted_key: bool,
    pub created_at: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServiceInput {
    pub name: String,
    pub url: String,
    pub api_key_env: Option<String>,
    pub api_key: Option<String>,
    #[serde(default)]
    pub clear_secret: bool,
    #[serde(default)]
    pub allow_insecure_http: bool,
}

fn base_url(value: &str, allow_insecure_http: bool) -> Result<Url> {
    let mut url = Url::parse(value).map_err(|_| Fault::invalid("invalid model service URL"))?;
    if url.query() == Some("alt=sse") && gemini_route(url.path().trim_end_matches('/')).is_some() {
        url.set_query(None);
    }
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(Fault::invalid(
            "model service URL requires an HTTP(S) base without credentials, query or fragment",
        ));
    }
    if !allow_insecure_http && !crate::extensions::http_endpoint::permits_credentials(&url) {
        return Err(Fault::invalid("confirm unencrypted HTTP for this model service or use HTTPS"));
    }
    let raw = url.path().trim_end_matches('/');
    let base = ["/responses", "/chat/completions", "/models", "/messages"]
        .iter()
        .find_map(|suffix| raw.strip_suffix(suffix))
        .or_else(|| gemini_route(raw).map(|(base, _)| base))
        .unwrap_or(raw)
        .to_owned();
    url.set_path(&base);
    Ok(url)
}

pub async fn service(db: &mut SqliteConnection, id: &str) -> Result<ModelService> {
    sqlx::query_as("SELECT id,name,url,api_key_env,secret IS NOT NULL AS encrypted_key,created_at FROM model_services WHERE id=?")
        .bind(id).fetch_optional(db).await?.ok_or_else(||Fault::missing("model service"))
}

impl Store {
    pub async fn model_services(&self) -> Result<Vec<ModelService>> {
        Ok(sqlx::query_as(
            "SELECT id,name,url,api_key_env,secret IS NOT NULL AS encrypted_key,created_at
            FROM model_services ORDER BY created_at,id",
        )
        .fetch_all(&self.pool)
        .await?)
    }

    pub async fn save_model_service(
        &self,
        identifier: Option<&str>,
        mut input: ServiceInput,
        agent_request: bool,
    ) -> Result<ModelService> {
        nonempty(&input.name, 128, "model service name")?;
        let base = base_url(&input.url, input.allow_insecure_http && !agent_request)?;
        let needs_consent = !crate::extensions::http_endpoint::permits_credentials(&base);
        let url = base.to_string();
        if let Some(env) = &input.api_key_env {
            secret::validate_env(env)?
        }
        if let Some(value) = &input.api_key {
            nonempty(value, 8192, "API key")?
        }
        if input.api_key.is_some() && (input.api_key_env.is_some() || input.clear_secret) {
            return Err(Fault::invalid("select one credential source"));
        }
        let credentials = input.api_key.as_deref().map(secret::protect).transpose()?;
        let mut tx = self.write().await?;
        let id = if let Some(identifier) = identifier {
            let before = service(&mut tx, identifier).await?;
            if before.url != url {
                return Err(Fault::conflict(
                    "register a new service to change its endpoint",
                ));
            }
            if agent_request {
                input.api_key_env.clone_from(&before.api_key_env);
            }
            let clear = input.clear_secret || input.api_key_env.is_some();
            let rotate = credentials.is_some()
                || input.clear_secret
                || before.api_key_env != input.api_key_env;
            sqlx::query(
                "UPDATE model_services SET name=?,api_key_env=?,
                 secret=CASE WHEN ? THEN NULL ELSE COALESCE(?,secret) END,
                 key_epoch=CASE WHEN ? THEN ? ELSE key_epoch END WHERE id=?",
            )
            .bind(&input.name)
            .bind(&input.api_key_env)
            .bind(clear)
            .bind(credentials)
            .bind(rotate)
            .bind(id())
            .bind(identifier)
            .execute(&mut *tx)
            .await?;
            identifier.into()
        } else {
            let identifier = id();
            sqlx::query("INSERT INTO model_services(id,name,url,api_key_env,secret,key_epoch,created_at) VALUES(?,?,?,?,?,?,?)")
                .bind(&identifier).bind(&input.name).bind(&url).bind(&input.api_key_env)
                .bind(credentials).bind(id()).bind(now()).execute(&mut *tx).await?;
            identifier
        };
        if needs_consent {
            sqlx::query("INSERT OR REPLACE INTO model_service_http_consents(service_id,approved_url) VALUES(?,?)")
                .bind(&id)
                .bind(&url)
                .execute(&mut *tx)
                .await?;
        }
        let saved = service(&mut tx, &id).await?;
        emit(&mut tx, "model.service_changed", json!({"id":id})).await?;
        self.commit(tx).await?;
        Ok(saved)
    }

    pub async fn remove_model_service(&self, id: &str) -> Result<Value> {
        let mut tx = self.write().await?;
        let in_use: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM models WHERE service_id=?)")
                .bind(id)
                .fetch_one(&mut *tx)
                .await?;
        if in_use {
            return Err(Fault::conflict(
                "remove linked model entries before removing the service",
            ));
        }
        if sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM cli_provider_profiles WHERE service_id=?)",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?
        {
            return Err(Fault::conflict(
                "switch or remove linked CLI provider profiles before removing the service",
            ));
        }
        if sqlx::query("DELETE FROM model_services WHERE id=?")
            .bind(id)
            .execute(&mut *tx)
            .await?
            .rows_affected()
            == 0
        {
            return Err(Fault::missing("model service"));
        }
        emit(
            &mut tx,
            "model.service_changed",
            json!({"id":id,"removed":true}),
        )
        .await?;
        self.commit(tx).await?;
        Ok(json!({"ok":true}))
    }

    pub async fn link_model(&self, service_id: &str, mut request: ModelInput) -> Result<Model> {
        request.service_id = Some(Some(service_id.into()));
        self.save_model(None, request).await
    }

    pub(crate) async fn model_service_credentials(&self, service_id: &str) -> Result<(Url, Option<String>)> {
        let (base, env, stored, approved): (String, Option<String>, Option<Vec<u8>>, bool) =
            sqlx::query_as("SELECT url,api_key_env,secret,approved_url IS url
                FROM model_services LEFT JOIN model_service_http_consents ON service_id=id WHERE id=?")
                .bind(service_id)
                .fetch_optional(&self.pool)
                .await?
                .ok_or_else(|| Fault::missing("model service"))?;
        let url = base_url(&base, approved)?;
        Ok((url, environment_or_secret(env.as_deref(), stored)?))
    }

    pub async fn discover_models(&self, client: &Client, service_id: &str) -> Result<Value> {
        self.discover_models_for(client, service_id, Wire::ChatCompletions).await
    }

    pub async fn discover_models_for(
        &self,
        client: &Client,
        service_id: &str,
        wire: Wire,
    ) -> Result<Value> {
        let (mut url, key) = self.model_service_credentials(service_id).await?;
        // An explicit Responses directory request also powers managed Codex
        // profiles, where a bare origin means the standard /v1 base.
        if wire == Wire::Responses && url.path() == "/" {
            url.set_path("/v1/models");
        } else {
            let path = format!("{}/models", wire.versioned_base(url.path()));
            url.set_path(&path);
        }
        let client = crate::extensions::http_endpoint::client(client, &url)?;
        let entries = self.models().await?;
        let mut seen = BTreeSet::new();
        let mut cursors = BTreeSet::new();
        let mut results = vec![];
        let mut truncated = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        'pages: loop {
            let remaining = deadline.checked_duration_since(tokio::time::Instant::now())
                .ok_or_else(|| Fault::upstream("model directory request timed out"))?;
            let call = wire.authenticate(client.get(url.clone()), key.as_deref());
            let response = call.timeout(remaining).send().await
                .map_err(|_| Fault::upstream("model directory endpoint is unreachable"))?;
            if !response.status().is_success() {
                return Err(Fault::upstream(format!(
                    "model directory returned HTTP {}",
                    response.status().as_u16()
                )));
            }
            let body = stream::json_response(response).await?;
            let field = if wire == Wire::Gemini { "models" } else { "data" };
            let available = body[field].as_array().ok_or_else(||
                Fault::upstream(format!("model directory omitted its {field} array")))?;
            for item in available {
                let Some(model) = directory_id(wire, item) else { continue };
                if !seen.insert(model.to_owned()) {
                    continue;
                }
                if results.len() == 2000 {
                    truncated = true;
                    break 'pages;
                }
                let registered: Vec<_> = entries
                    .iter()
                    .filter(|entry| {
                        let id = entry.spec.model.as_str();
                        entry.service_id.as_deref() == Some(service_id)
                            && (entry.spec.wire == wire || matches!((wire, entry.spec.wire),
                                (Wire::Responses | Wire::ChatCompletions, Wire::Responses | Wire::ChatCompletions)))
                            && (id == model || (wire == Wire::Gemini && id.strip_prefix("models/") == Some(model)))
                    })
                    .map(|entry| entry.id.as_str())
                    .collect();
                results.push(json!({
                    "id": model,
                    "registered_model_ids": registered,
                    "efforts": discovered_efforts(item),
                }));
            }
            // Keep credentials on the originally approved origin and path. Never
            // follow an upstream-provided URL for pagination.
            let (name, value) = match wire {
                Wire::Gemini => ("pageToken", body["nextPageToken"].as_str()),
                Wire::Anthropic if body["has_more"] == true => ("after_id", body["last_id"].as_str()),
                _ => break,
            };
            let Some(value) = value.filter(|s| !s.is_empty()) else { break };
            if results.len() == 2000 || cursors.len() >= 19 || value.len() > 4096
                || !cursors.insert(value.to_owned())
            {
                truncated = true;
                break;
            }
            url.set_query(None);
            url.query_pairs_mut().append_pair(name, value);
        }
        Ok(json!({"service_id":service_id,"models":results,"truncated":truncated}))
    }
}

fn directory_id(wire: Wire, item: &Value) -> Option<&str> {
    let id = if wire == Wire::Gemini {
        if let Some(methods) = item["supportedGenerationMethods"].as_array()
            && !methods.iter().any(|method| method == "generateContent")
        {
            return None;
        }
        let name = item["name"].as_str()?;
        name.strip_prefix("models/").unwrap_or(name)
    } else {
        item["id"].as_str()?
    };
    nonempty(id, 256, "model id").ok().map(|_| id)
}

// Directory metadata is optional. Keep unknown distinct from an explicit empty list.
fn discovered_efforts(model: &Value) -> Option<Vec<String>> {
    for key in [
        "supported_reasoning_levels",
        "supported_reasoning_efforts",
        "reasoning_efforts",
        "efforts",
    ] {
        let Some(levels) = model.get(key).and_then(Value::as_array) else {
            continue;
        };
        let mut seen = BTreeSet::new();
        let efforts: Vec<_> = levels
            .iter()
            .filter_map(|level| {
                level
                    .as_str()
                    .or_else(|| level.get("effort").and_then(Value::as_str))
            })
            .map(str::trim)
            .filter(|level| nonempty(level, 32, "reasoning effort").is_ok())
            .filter(|level| seen.insert(*level))
            .take(16)
            .map(str::to_owned)
            .collect();
        if levels.is_empty() || !efforts.is_empty() {
            return Some(efforts);
        }
    }
    None
}

pub(super) fn environment_or_secret(
    env: Option<&str>,
    blob: Option<Vec<u8>>,
) -> Result<Option<String>> {
    match (env, blob) {
        (Some(env), _) => Ok(Some(secret::read_env(env)?)),
        (None, Some(bytes)) => Ok(Some(secret::unprotect(&bytes)?)),
        _ => Ok(None),
    }
}

#[cfg(test)]
mod discovery_tests {
    use super::*;

    #[test]
    fn remote_model_services_require_explicit_http_consent() {
        for url in ["http://localhost:8800/v1", "http://127.0.0.1:8800/v1", "http://[::1]:8800/v1", "https://example.org/v1"] {
            assert!(base_url(url, false).is_ok());
        }
        assert!(base_url("http://example.org/v1", false).is_err());
        assert!(base_url("http://example.org/v1", true).is_ok());
        for url in ["http://user@example.org", "ftp://example.org", "http://example.org/?key=x", "http://example.org/#x"] {
            assert!(base_url(url, true).is_err());
        }
    }

    #[tokio::test]
    async fn remote_model_service_consent_is_scoped_and_survives_reopen() -> anyhow::Result<()> {
        use crate::provider::capabilities::probe::ProbeInput;
        use axum::{Json, Router, routing::{get, post}};

        // Exercise the remote-host path without using DNS or sending data off-device.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let client = Client::builder().no_proxy().resolve("model.invalid", addr).build()?;
        let app = Router::new()
            .route("/v1/models", get(|| async { Json(json!({"data":[{"id":"sample"}]})) }))
            .route("/v1/chat/completions", post(|Json(body): Json<Value>| async move {
                let text = body.to_string();
                let start = text.find("SUBWAKE-").unwrap();
                let marker = &text[start..start + 18];
                Json(json!({"choices":[{"message":{"role":"assistant","content":marker},"finish_reason":"stop"}]}))
            }));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let dir = tempfile::tempdir()?;
        let path = dunce::canonicalize(dir.path())?;
        let store = Store::open(path.clone()).await?;
        let url = format!("http://model.invalid:{}/v1", addr.port());
        let service_input = |allowed: bool| serde_json::from_value::<ServiceInput>(json!({
            "name":"Fixture", "url":format!("{url}/models"), "allow_insecure_http":allowed
        }));
        assert!(store.save_model_service(None, service_input(false)?, false).await.is_err());
        assert!(store.save_model_service(None, service_input(true)?, true).await.is_err());
        let service = store.save_model_service(None, service_input(true)?, false).await?;
        assert_eq!(service.url, url);
        let input = json!({"spec":{"name":"Fixture","model":"sample","wire":"chat_completions","stream":false,"url":url}});
        assert!(store.save_model(None, serde_json::from_value(input.clone())?).await.is_err());
        let model = store.link_model(&service.id, serde_json::from_value(input)?).await?;
        drop(store);
        let store = Store::open(path).await?;
        let found = store.discover_models(&client, &service.id).await?;
        assert_eq!(found["models"][0]["registered_model_ids"], json!([model.id]));
        let result = store.probe_model_capabilities(&client, &model.id, ProbeInput {
            checks: vec!["text".to_string()],
        }).await?;
        let result = serde_json::to_value(result)?;
        assert_eq!(result["checks"]["text"]["status"], "verified", "{result}");
        let mut changed = model.spec;
        changed.url.push_str("/elsewhere");
        assert!(changed.endpoint().is_err());
        server.abort();
        Ok(())
    }

    #[test]
    fn service_bases_accept_native_full_endpoints_without_storing_model_or_query() {
        for (input, expected) in [
            ("/v1/messages/", "/v1"),
            ("/gateway/v1beta/models/sample:generateContent", "/gateway/v1beta"),
            ("/proxy/v1beta/models/sample:streamGenerateContent?alt=sse", "/proxy/v1beta"),
        ] {
            let raw = format!("https://fixture.invalid{input}");
            assert_eq!(base_url(&raw, false).unwrap().as_str(), format!("https://fixture.invalid{expected}"));
        }
        assert!(base_url("https://fixture.invalid/v1beta/models/sample:generateContent?key=test", false).is_err());
    }

    #[tokio::test]
    async fn explicit_responses_on_a_bare_origin_matches_codex_without_changing_default() -> anyhow::Result<()> {
        use axum::{Json, Router, routing::get};
        let app = Router::new()
            .route("/models", get(|| async { Json(json!({"data":[{"id":"legacy"}]})) }))
            .route("/v1/models", get(|| async { Json(json!({"data":[{"id":"codex"}]})) }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let dir = tempfile::tempdir()?;
        let store = Store::open(dunce::canonicalize(dir.path())?).await?;
        let service = store.save_model_service(None, serde_json::from_value(json!({
            "name":"Fixture","url":url
        }))?, false).await?;
        let client = Client::new();
        let legacy = store.discover_models(&client, &service.id).await?;
        let codex = store.discover_models_for(&client, &service.id, Wire::Responses).await?;
        assert_eq!(legacy["models"][0]["id"], "legacy");
        assert_eq!(codex["models"][0]["id"], "codex");
        server.abort();
        Ok(())
    }

    #[tokio::test]
    async fn native_directory_pagination_credentials_linking_and_removal() -> anyhow::Result<()> {
        use axum::{Json, Router, extract::Query, http::HeaderMap, routing::get};
        use std::collections::HashMap;
        type Params = HashMap<String, String>;

        let app = Router::new()
            .route("/proxy/v1/models", get(|headers: HeaderMap, Query(params): Query<Params>| async move {
                assert_eq!(headers["anthropic-version"], "2023-06-01");
                assert!(!headers.contains_key("authorization") && !headers.contains_key("x-goog-api-key"));
                #[cfg(windows)]
                assert_eq!(headers["x-api-key"], "dummy-test-key");
                if params.get("after_id").is_some_and(|id| id == "claude-a") {
                    Json(json!({"data":[{"id":"claude-b"}],"has_more":false}))
                } else {
                    assert!(params.is_empty());
                    Json(json!({"data":[{"id":"claude-a"}],"has_more":true,"last_id":"claude-a"}))
                }
            }))
            .route("/proxy/v1beta/models", get(|headers: HeaderMap, Query(params): Query<Params>| async move {
                assert!(!headers.contains_key("authorization") && !headers.contains_key("x-api-key"));
                #[cfg(windows)]
                assert_eq!(headers["x-goog-api-key"], "dummy-test-key");
                if params.get("pageToken").is_some_and(|token| token == "a&b=c") {
                    assert_eq!(params.len(), 1);
                    Json(json!({"models":[{"name":"models/gemini-a"},{"name":"models/gemini-b"}]}))
                } else {
                    assert!(params.is_empty());
                    Json(json!({"models":[
                        {"name":"models/embedding","supportedGenerationMethods":["embedContent"]},
                        {"name":"models/gemini-a","supportedGenerationMethods":["generateContent"]}
                    ],"nextPageToken":"a&b=c"}))
                }
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}/proxy", listener.local_addr()?);
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let dir = tempfile::tempdir()?;
        let store = Store::open(dunce::canonicalize(dir.path())?).await?;
        let client = Client::new();
        let key = cfg!(windows).then_some("dummy-test-key");
        let service = store.save_model_service(None, serde_json::from_value(json!({
            "name":"Fixture","url":url,"api_key":key
        }))?, false).await?;
        for (wire, family) in [(Wire::Anthropic, "claude"), (Wire::Gemini, "gemini")] {
            let first = format!("{family}-a");
            let model = store.link_model(&service.id, serde_json::from_value(json!({
                "spec":{"model":first,"name":first,"wire":wire}
            }))?).await?;
            let (saved, credential) = store.model_credentials(&model.id).await?;
            assert_eq!(saved.spec.wire, wire);
            assert_eq!(credential.as_deref(), key);
            let result = store.discover_models_for(&client, &service.id, wire).await?;
            assert!(!result.to_string().contains("dummy-test-key"));
            assert_eq!(result["models"].as_array().unwrap().len(), 2);
            assert_eq!(result["models"][0]["id"], first);
            assert_eq!(result["models"][0]["registered_model_ids"], json!([model.id]));
            assert_eq!(result["models"][1]["id"], format!("{family}-b"));
            assert_eq!(result["truncated"], false);
            store.remove_model(&model.id).await?;
        }
        sqlx::query("INSERT INTO acp_workers(id,name,kind,command,protocol,updated_at)
                     VALUES('fixture','Fixture','codex','codex','cli',1)")
            .execute(&store.pool).await?;
        sqlx::query("INSERT INTO cli_provider_profiles(worker_id,service_id,profile)
                     VALUES('fixture',?,'{}')")
            .bind(&service.id).execute(&store.pool).await?;
        let conflict = store.remove_model_service(&service.id).await.unwrap_err();
        assert!(conflict.message.contains("CLI provider"));
        sqlx::query("DELETE FROM acp_workers WHERE id='fixture'").execute(&store.pool).await?;
        store.remove_model_service(&service.id).await?;
        server.abort();
        Ok(())
    }

    #[test]
    fn preserves_advertised_efforts_without_guessing_missing_metadata() {
        let supplied =
            json!({"supported_reasoning_levels":["low",{"effort":"high"},"low",null," "]});
        assert_eq!(
            discovered_efforts(&supplied),
            Some(vec!["low".into(), "high".into()])
        );
        assert_eq!(discovered_efforts(&json!({"id":"no-metadata"})), None);
        assert_eq!(
            discovered_efforts(&json!({"supported_reasoning_efforts":[]})),
            Some(vec![])
        );
        assert_eq!(
            discovered_efforts(&json!({"reasoning_efforts":[{"bad":"low"}]})),
            None
        );
    }
}
