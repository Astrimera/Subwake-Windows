use super::{
    registry::{Model, ModelInput},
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
}

pub fn base_url(value: &str) -> Result<Url> {
    let mut url = Url::parse(value).map_err(|_| Fault::invalid("invalid model service URL"))?;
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
    if !crate::extensions::http_endpoint::permits_credentials(&url) {
        return Err(Fault::invalid("remote model services require HTTPS; HTTP is supported on loopback"));
    }
    let raw = url.path().trim_end_matches('/');
    let base = ["/responses", "/chat/completions", "/models"]
        .iter()
        .find_map(|suffix| raw.strip_suffix(suffix))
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
        preserve_credential: bool,
    ) -> Result<ModelService> {
        nonempty(&input.name, 128, "model service name")?;
        let url = base_url(&input.url)?.to_string();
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
            if preserve_credential {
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

    pub async fn discover_models(&self, client: &Client, service_id: &str) -> Result<Value> {
        let (base, env, stored): (String, Option<String>, Option<Vec<u8>>) =
            sqlx::query_as("SELECT url,api_key_env,secret FROM model_services WHERE id=?")
                .bind(service_id)
                .fetch_optional(&self.pool)
                .await?
                .ok_or_else(|| Fault::missing("model service"))?;
        let mut url = base_url(&base)?;
        let path = format!("{}/models", url.path().trim_end_matches('/'));
        url.set_path(&path);
        let mut call = crate::extensions::http_endpoint::client(client, &url)?.get(url).timeout(Duration::from_secs(20));
        if let Some(key) = environment_or_secret(env.as_deref(), stored)? {
            call = call.bearer_auth(key)
        }
        let response = call
            .send()
            .await
            .map_err(|_| Fault::upstream("model directory endpoint is unreachable"))?;
        if !response.status().is_success() {
            return Err(Fault::upstream(format!(
                "model directory returned HTTP {}",
                response.status().as_u16()
            )));
        }
        let body = stream::json_response(response).await?;
        let Some(available) = body["data"].as_array() else {
            return Err(Fault::upstream("model directory omitted its data array"));
        };
        let entries = self.models().await?;
        let mut seen = BTreeSet::new();
        let mut results = vec![];
        for item in available {
            let Some(model) = item["id"]
                .as_str()
                .filter(|value| nonempty(value, 256, "model id").is_ok())
            else {
                continue;
            };
            if !seen.insert(model) {
                continue;
            }
            let registered: Vec<_> = entries
                .iter()
                .filter(|entry| {
                    entry.service_id.as_deref() == Some(service_id) && entry.spec.model == model
                })
                .map(|entry| entry.id.as_str())
                .collect();
            results.push(json!({
                "id": model,
                "registered_model_ids": registered,
                "efforts": discovered_efforts(item),
            }));
            if results.len() == 2000 {
                break;
            }
        }
        Ok(json!({"service_id":service_id,"models":results,"truncated":available.len()>2000}))
    }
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
    fn only_local_models_can_use_plain_http() {
        for url in ["http://localhost:8800/v1", "http://127.0.0.1:8800/v1", "http://[::1]:8800/v1", "https://example.org/v1"] {
            assert!(base_url(url).is_ok());
        }
        assert!(base_url("http://example.org/v1").is_err());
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
