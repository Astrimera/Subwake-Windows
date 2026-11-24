use super::{model_config::ModelSpec, secret, services};
use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::{id, nonempty, now};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

pub use super::model_config::{Model, ModelInput, Wire};

pub async fn import_model(
    db: &mut SqliteConnection,
    spec: Value,
    secret: Option<Vec<u8>>,
    preview: bool,
) -> Result<Option<String>> {
    let spec: ModelSpec = serde_json::from_value(spec)
        .map_err(|_| Fault::invalid("legacy model settings are invalid"))?;
    spec.validate()?;
    if preview {
        return Ok(None);
    }
    let key = id();
    sqlx::query("INSERT INTO models(id,spec,secret,key_epoch,created_at) VALUES(?,?,?,?,?)")
        .bind(&key)
        .bind(serde_json::to_string(&spec)?)
        .bind(secret)
        .bind(id())
        .bind(now())
        .execute(db)
        .await?;
    Ok(Some(key))
}

fn model(
    (id, spec, encrypted_key, key_epoch, service_id): (
        String,
        String,
        bool,
        String,
        Option<String>,
    ),
) -> Result<Model> {
    Ok(Model {
        id,
        spec: serde_json::from_str(&spec)?,
        encrypted_key,
        key_epoch,
        service_id,
    })
}

pub async fn select_model(
    db: &mut SqliteConnection,
    id: Option<&str>,
    effort: Option<&str>,
) -> Result<Model> {
    let row = sqlx::query_as(
        "SELECT id,spec,secret IS NOT NULL,key_epoch,service_id FROM model_registry WHERE (? IS NULL OR id=?)
                             ORDER BY created_at,id LIMIT 1",
    )
    .bind(id)
    .bind(id)
    .fetch_optional(db)
    .await?
    .ok_or_else(|| Fault::invalid("choose a configured CodeY model"))?;
    let chosen = model(row)?;
    if let Some(level) = effort
        && !chosen.spec.efforts.iter().any(|allowed| allowed == level)
    {
        return Err(Fault::invalid(
            "reasoning effort is not available for the selected model",
        ));
    }
    Ok(chosen)
}

pub async fn select_models(db: &mut SqliteConnection) -> Result<Vec<Model>> {
    let rows=sqlx::query_as("SELECT id,spec,secret IS NOT NULL,key_epoch,service_id FROM model_registry ORDER BY created_at,id")
        .fetch_all(db).await?;
    rows.into_iter().map(model).collect()
}

impl Store {
    pub async fn models(&self) -> Result<Vec<Model>> {
        select_models(&mut *self.pool.acquire().await?).await
    }

    pub async fn model_credentials(&self, id: &str) -> Result<(Model, Option<String>)> {
        let (spec, blob, key_epoch, env, service_id): (
            String,
            Option<Vec<u8>>,
            String,
            Option<String>,
            Option<String>,
        ) = sqlx::query_as(
            "SELECT spec,secret,key_epoch,api_key_env,service_id FROM model_registry WHERE id=?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or_else(|| Fault::missing("model"))?;
        let model = model((id.to_owned(), spec, blob.is_some(), key_epoch, service_id))?;
        let secret = services::environment_or_secret(env.as_deref(), blob)?;
        Ok((model, secret))
    }

    pub async fn save_model(&self, id_param: Option<&str>, mut input: ModelInput) -> Result<Model> {
        if let Some(key) = &input.api_key {
            nonempty(key, 8192, "API key")?;
        }
        if input.api_key.is_some() && (input.clear_secret || input.spec.api_key_env.is_some()) {
            return Err(Fault::invalid("select one credential source"));
        }
        let maybe_secret = input.api_key.as_deref().map(secret::protect).transpose()?;
        let mut tx = self.write().await?;
        let previous = if let Some(identifier) = id_param {
            Some(select_model(&mut tx, Some(identifier), None).await?)
        } else {
            None
        };
        let link = input
            .service_id
            .clone()
            .or_else(|| previous.as_ref().and_then(|model| model.service_id.clone()));
        if let Some(service_id) = &link {
            if input.api_key.is_some() || input.spec.api_key_env.is_some() || input.clear_secret {
                return Err(Fault::invalid(
                    "update the service to change its credential",
                ));
            }
            let service = services::service(&mut tx, service_id).await?;
            input.spec.url = service.url;
        }
        input.spec.validate()?;
        let spec = serde_json::to_string(&input.spec)?;
        if id_param.is_none()
            && let Some(service_id) = &link
            && let Some(entry_id) = sqlx::query_scalar::<_, String>(
                "SELECT id FROM models WHERE service_id=? AND spec=? ORDER BY created_at,id LIMIT 1",
            )
            .bind(service_id)
            .bind(&spec)
            .fetch_optional(&mut *tx)
            .await?
        {
            return select_model(&mut tx, Some(&entry_id), None).await;
        }
        let chosen_id = if let (Some(identifier), Some(previous)) = (id_param, previous) {
            let clear = input.clear_secret || input.spec.api_key_env.is_some() || link.is_some();
            let origin_changed =
                previous.spec.endpoint()?.origin() != input.spec.endpoint()?.origin();
            if origin_changed && previous.encrypted_key && !clear && maybe_secret.is_none() {
                return Err(Fault::conflict(
                    "provide or clear the stored key before changing the model origin",
                ));
            }
            if origin_changed
                && input.spec.api_key_env.is_some()
                && input.spec.api_key_env == previous.spec.api_key_env
                && !input.rebind_credential
            {
                return Err(Fault::conflict(
                    "confirm reuse of the environment key at the new origin",
                ));
            }
            let key_changed = origin_changed
                || input.clear_secret
                || maybe_secret.is_some()
                || input.spec.api_key_env != previous.spec.api_key_env;
            let key_epoch = if key_changed {
                id()
            } else {
                previous.key_epoch
            };
            sqlx::query("UPDATE models SET spec=?,secret=CASE WHEN ? THEN NULL ELSE COALESCE(?,secret) END,key_epoch=?,service_id=? WHERE id=?")
                .bind(&spec).bind(clear).bind(maybe_secret).bind(key_epoch).bind(&link).bind(identifier)
                .execute(&mut *tx).await?;
            identifier.to_owned()
        } else {
            let identifier = id();
            sqlx::query(
                "INSERT INTO models(id,spec,secret,key_epoch,created_at,service_id) VALUES(?,?,?,?,?,?)",
            )
            .bind(&identifier)
            .bind(&spec)
            .bind(maybe_secret)
            .bind(id())
            .bind(now())
            .bind(&link)
            .execute(&mut *tx)
            .await?;
            identifier
        };
        let row = sqlx::query_as(
            "SELECT id,spec,secret IS NOT NULL,key_epoch,service_id FROM model_registry WHERE id=?",
        )
        .bind(&chosen_id)
        .fetch_one(&mut *tx)
        .await?;
        super::super::store::emit(&mut tx, "model.saved", json!({"id":chosen_id})).await?;
        self.commit(tx).await?;
        model(row)
    }

    pub async fn remove_model(&self, id: &str) -> Result<Value> {
        let mut tx = self.write().await?;
        let in_use: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM runs WHERE model_id=? AND
            state NOT IN ('succeeded','failed','cancelled'))",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        if in_use {
            return Err(Fault::conflict("model is assigned to an unfinished run"));
        }
        if sqlx::query("DELETE FROM models WHERE id=?")
            .bind(id)
            .execute(&mut *tx)
            .await?
            .rows_affected()
            == 0
        {
            return Err(Fault::missing("model"));
        }
        sqlx::query("UPDATE chats SET settings=json_remove(settings,'$.model_id','$.effort') WHERE json_extract(settings,'$.model_id')=?")
            .bind(id).execute(&mut *tx).await?;
        let roles: Vec<String> = sqlx::query_scalar(
            "UPDATE roles SET spec=json_set(spec,'$.model_id',NULL)
             WHERE json_extract(spec,'$.model_id')=? RETURNING id",
        )
        .bind(id)
        .fetch_all(&mut *tx)
        .await?;
        for role in roles {
            crate::store::emit(&mut tx, "roles.changed", json!({"id":role})).await?;
        }
        sqlx::query("DELETE FROM preferences WHERE key='summary_model' AND value=?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        super::super::store::emit(&mut tx, "model.removed", json!({"id":id})).await?;
        self.commit(tx).await?;
        Ok(json!({"ok":true}))
    }
}
