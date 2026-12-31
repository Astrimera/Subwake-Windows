use super::{secret, services};
use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::{id, nonempty, now};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

pub use super::model_config::{
    default_reasoning_efforts, Model, ModelAuth, ModelInput, ModelSpec, PersistentMode, Wire,
    normalize_chatgpt_service_tier,
};

pub async fn import_model(
    db: &mut SqliteConnection,
    spec: Value,
    preview: bool,
) -> Result<Option<String>> {
    let spec: ModelSpec = serde_json::from_value(spec)
        .map_err(|_| Fault::invalid("legacy model settings are invalid"))?;
    if spec.auth != ModelAuth::Api {
        return Err(Fault::invalid(
            "subscription models are managed by account sync",
        ));
    }
    spec.validate()?;
    if preview {
        return Ok(None);
    }
    let key = id();
    sqlx::query("INSERT INTO models(id,spec,key_epoch,created_at) VALUES(?,?,?,?)")
        .bind(&key)
        .bind(serde_json::to_string(&spec)?)
        .bind(id())
        .bind(now())
        .execute(db)
        .await?;
    Ok(Some(key))
}

fn model(
    (id, spec, encrypted_key, key_epoch, service_id, approved_http_url): (
        String,
        String,
        bool,
        String,
        Option<String>,
        Option<String>,
    ),
) -> Result<Model> {
    let mut spec: ModelSpec = serde_json::from_str(&spec)?;
    spec.approved_http_url = approved_http_url;
    spec.normalize_capabilities();
    Ok(Model {
        id,
        spec,
        encrypted_key,
        key_epoch,
        service_id,
    })
}

// Bind each rank in the current account's catalog to one existing subscription
// slot. This preserves the position of every API row, including interleaved
// providers. Use the same snapshot and order for implicit selection and listing.
const AVAILABLE_MODELS: &str = "
    WITH slots AS (
        SELECT m.id, m.created_at,
               row_number() OVER (ORDER BY m.created_at,m.id) - 1 AS position
        FROM chatgpt_plan_order o JOIN models m ON m.id=o.model_id
    )
    SELECT r.id,r.spec,r.secret IS NOT NULL,r.key_epoch,r.service_id,approved_url
    FROM model_registry r LEFT JOIN model_service_http_consents USING(service_id)
    LEFT JOIN chatgpt_plan_order o ON o.model_id=r.id
    LEFT JOIN slots s ON s.position=o.position
    WHERE r.id NOT IN (SELECT model_id FROM unavailable_subscription_models)
    ORDER BY coalesce(s.created_at,r.created_at),coalesce(s.id,r.id)
    LIMIT ?";

pub async fn select_model(
    db: &mut SqliteConnection,
    id: Option<&str>,
    effort: Option<&str>,
) -> Result<Model> {
    let chosen = match id {
        Some(id) => {
            let row = sqlx::query_as(
                "SELECT id,spec,secret IS NOT NULL,key_epoch,service_id,approved_url FROM model_registry
             LEFT JOIN model_service_http_consents USING(service_id) WHERE id=? AND id NOT IN (SELECT model_id FROM unavailable_subscription_models)",
            )
            .bind(id)
            .fetch_optional(&mut *db)
            .await?;
            let Some(row) = row else {
                // Never silently charge a different provider when a saved subscription
                // model is waiting for authorization or missing from this account.
                let pending: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM unavailable_subscription_models WHERE model_id=?1)",
                )
                .bind(id)
                .fetch_one(db)
                .await?;
                return Err(Fault::invalid(if pending {
                    "This ChatGPT model is unavailable. In Models & API, sign in with ChatGPT again or sync the selected account’s models."
                } else {
                    "choose a configured Subwake model"
                }));
            };
            model(row)?
        }
        None => {
            let default_id = super::preferences::default_model_id(db).await?;
            let mut chosen: Option<Model> = None;
            if let Some(def_id) = default_id.as_deref() {
                if let Some(row) = sqlx::query_as(
                    "SELECT id,spec,secret IS NOT NULL,key_epoch,service_id,approved_url FROM model_registry
                 LEFT JOIN model_service_http_consents USING(service_id) WHERE id=? AND id NOT IN (SELECT model_id FROM unavailable_subscription_models)",
                )
                .bind(def_id)
                .fetch_optional(&mut *db)
                .await?
                {
                    let candidate = model(row)?;
                    if !candidate.spec.paused {
                        chosen = Some(candidate);
                    }
                }
            }
            if chosen.is_none() {
                let all = select_models(&mut *db).await?;
                if let Some(active) = all.iter().find(|m| !m.spec.paused) {
                    chosen = Some(active.clone());
                } else if !all.is_empty() {
                    return Err(Fault::conflict(
                        "All configured Subwake models are paused. Resume a model in Models & API.",
                    ));
                }
            }
            let Some(chosen) = chosen else {
                let pending: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM unavailable_subscription_models)",
                )
                .fetch_one(db)
                .await?;
                return Err(Fault::invalid(if pending {
                    "This ChatGPT model is unavailable. In Models & API, sign in with ChatGPT again or sync the selected account’s models."
                } else {
                    "choose a configured Subwake model"
                }));
            };
            chosen
        }
    };
    if let Some(level) = effort
        && !chosen.spec.efforts.iter().any(|allowed| allowed == chosen.spec.canonical_effort(level))
    {
        return Err(Fault::invalid(
            "reasoning effort is not available for the selected model",
        ));
    }
    Ok(chosen)
}

pub async fn select_models(db: &mut SqliteConnection) -> Result<Vec<Model>> {
    sqlx::query_as(AVAILABLE_MODELS)
        .bind(-1)
        .fetch_all(db)
        .await?
        .into_iter()
        .map(model)
        .collect()
}

impl Store {
    pub async fn models(&self) -> Result<Vec<Model>> {
        select_models(&mut *self.pool.acquire().await?).await
    }

    pub async fn model_credentials(&self, id: &str) -> Result<(Model, Option<String>)> {
        let (spec, blob, key_epoch, env, service_id, approved_http_url): (
            String,
            Option<Vec<u8>>,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
        ) = sqlx::query_as(
            "SELECT spec,secret,key_epoch,api_key_env,service_id,approved_url FROM model_registry
             LEFT JOIN model_service_http_consents USING(service_id) WHERE id=?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or_else(|| Fault::missing("model"))?;
        let model = model((id.to_owned(), spec, blob.is_some(), key_epoch, service_id, approved_http_url))?;
        model.spec.endpoint()?;
        let secret = services::environment_or_secret(env.as_deref(), blob)?;
        Ok((model, secret))
    }

    pub async fn resolve_model(
        &self,
        client: &reqwest::Client,
        id: &str,
    ) -> Result<super::RegistryReply> {
        self.resolve_model_for(client, id, None, false).await
    }

    pub async fn resolve_model_for_probe(
        &self,
        client: &reqwest::Client,
        id: &str,
    ) -> Result<super::RegistryReply> {
        self.resolve_model_for(client, id, None, true).await
    }

    pub(crate) async fn resolve_run_model(
        &self,
        client: &reqwest::Client,
        run: &crate::types::Run,
    ) -> Result<super::RegistryReply> {
        self.resolve_model_for(client, &run.model_id, Some(&run.id), false).await
    }

    async fn resolve_model_for(
        &self,
        client: &reqwest::Client,
        id: &str,
        run_id: Option<&str>,
        allow_paused: bool,
    ) -> Result<super::RegistryReply> {
        let (model, secret) = self.model_credentials(id).await?;
        if !allow_paused && model.spec.paused {
            return Err(Fault::conflict(format!(
                "model '{}' is paused; resume it in Models & API or select another model",
                model.spec.name
            )));
        }
        if model.spec.auth == ModelAuth::Chatgpt {
            let chatgpt = self.plan_model_access(client, run_id).await?;
            self.check_plan_selection(&chatgpt, &model).await?;
            Ok(super::RegistryReply {
                model,
                secret: None,
                chatgpt: Some(chatgpt),
            })
        } else {
            Ok(super::RegistryReply {
                model,
                secret,
                chatgpt: None,
            })
        }
    }

    pub async fn set_model_paused(&self, id: &str, paused: bool) -> Result<Model> {
        let mut tx = self.write().await?;
        let mut current = select_model(&mut tx, Some(id), None).await?;
        if current.spec.paused != paused {
            current.spec.paused = paused;
            let spec_json = serde_json::to_string(&current.spec)?;
            sqlx::query("UPDATE models SET spec=? WHERE id=?")
                .bind(&spec_json)
                .bind(id)
                .execute(&mut *tx)
                .await?;
            super::super::store::emit(
                &mut tx,
                "model.saved",
                json!({"id": id, "paused": paused}),
            )
            .await?;
        }
        let row = sqlx::query_as(
            "SELECT id,spec,secret IS NOT NULL,key_epoch,service_id,approved_url FROM model_registry
             LEFT JOIN model_service_http_consents USING(service_id) WHERE id=?",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        self.commit(tx).await?;
        model(row)
    }

    pub async fn save_model(&self, id_param: Option<&str>, input: ModelInput) -> Result<Model> {
        self.save_model_with_policy(id_param, input, false).await
    }

    pub(crate) async fn save_model_with_policy(
        &self,
        id_param: Option<&str>,
        mut input: ModelInput,
        preserve_credential: bool,
    ) -> Result<Model> {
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
        if preserve_credential
            && let Some(previous) = &previous
            && previous.service_id.is_none()
            && input.service_id.is_none()
            && (previous.encrypted_key || previous.spec.api_key_env.is_some())
        {
            if previous.spec.endpoint()? != input.spec.endpoint()? {
                return Err(Fault::invalid(
                    "select a saved provider connection to change a credentialed endpoint",
                ));
            }
            input.spec.api_key_env = previous.spec.api_key_env.clone();
        }
        if let Some(previous) = &previous
            && previous.spec.auth == ModelAuth::Chatgpt
        {
            if input.api_key.is_some()
                || input.spec.api_key_env.is_some()
                || input.service_id.as_ref().is_some_and(Option::is_some)
                || input.clear_secret
                || input.spec.url != previous.spec.url
                || input.spec.wire != previous.spec.wire
                || input.spec.model != previous.spec.model
            {
                return Err(Fault::invalid(
                    "only the name and context window of a subscription model can be edited",
                ));
            }
            let display_name = input.spec.name;
            input.spec = previous.spec.clone();
            input.spec.name = display_name;
            if let Some(choice) = input.context_selection {
                input.spec.select_context(choice)?;
            }
            sqlx::query("INSERT OR REPLACE INTO preferences(key,value) VALUES(?,?)")
                .bind(format!("subscription_model_name:{}", previous.id))
                .bind(&input.spec.name)
                .execute(&mut *tx)
                .await?;
        } else if input.spec.auth == ModelAuth::Chatgpt {
            return Err(Fault::invalid(
                "subscription models are created by account sync",
            ));
        }
        if input.spec.auth == ModelAuth::Api
            && (input.context_selection.is_some() || input.spec.context_policy.is_some())
        {
            return Err(Fault::invalid("context policies are only for subscription models"));
        }
        let link = input
            .service_id
            .clone()
            .unwrap_or_else(|| previous.as_ref().and_then(|model| model.service_id.clone()));
        input.spec.approved_http_url = None;
        if let Some(service_id) = &link {
            if input.api_key.is_some() || input.spec.api_key_env.is_some() || input.clear_secret {
                return Err(Fault::invalid(
                    "update the service to change its credential",
                ));
            }
            let service = services::service(&mut tx, service_id).await?;
            input.spec.url = service.url;
            input.spec.approved_http_url = sqlx::query_scalar(
                "SELECT approved_url FROM model_service_http_consents WHERE service_id=?",
            )
            .bind(service_id)
            .fetch_optional(&mut *tx)
            .await?;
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
            let detached = previous.service_id.is_some() && link.is_none();
            let clear = input.clear_secret
                || input.spec.api_key_env.is_some()
                || link.is_some()
                || (detached && maybe_secret.is_none());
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
                || previous.service_id != link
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
            "SELECT id,spec,secret IS NOT NULL,key_epoch,service_id,approved_url FROM model_registry
             LEFT JOIN model_service_http_consents USING(service_id) WHERE id=?",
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
        let plans: Vec<String> = sqlx::query_scalar(
            "SELECT json_extract(plan,'$.title') FROM responsibilities
             WHERE json_extract(plan,'$.model_id')=? ORDER BY created_at,id",
        )
        .bind(id)
        .fetch_all(&mut *tx)
        .await?;
        if !plans.is_empty() {
            return Err(Fault::conflict(format!(
                "select another model for these responsibilities before deleting this model: {}",
                plans.join(", ")
            )));
        }
        delete_model_record(&mut tx, id).await?;
        self.commit(tx).await?;
        Ok(json!({"ok":true}))
    }
}

pub(super) async fn delete_model_record(db: &mut SqliteConnection, id: &str) -> Result<()> {
    if sqlx::query("DELETE FROM models WHERE id=?")
        .bind(id)
        .execute(&mut *db)
        .await?
        .rows_affected()
        == 0
    {
        return Err(Fault::missing("model"));
    }
    // A subscription catalog can retire a model without a user-initiated deletion.
    let paused: Vec<String> = sqlx::query_scalar(
        "UPDATE responsibilities SET paused=1,next_at=NULL,revision=revision+1,updated_at=?,
         last_error='Model removed. Select an available model and resume this responsibility.'
         WHERE json_extract(plan,'$.model_id')=? RETURNING id",
    )
    .bind(now())
    .bind(id)
    .fetch_all(&mut *db)
    .await?;
    for responsibility in paused {
        crate::store::emit(db, "responsibility.changed", json!({"id":responsibility})).await?;
    }
    super::preferences::ModelPreferences::remove_model(db, id).await?;
    crate::orchestration::remove_model(db, id).await?;
    let chats: Vec<String> = sqlx::query_scalar(
        "UPDATE chats SET settings=json_remove(settings,'$.model_id','$.effort','$.service_tier')
         WHERE json_extract(settings,'$.model_id')=? RETURNING id",
    )
    .bind(id)
    .fetch_all(&mut *db)
    .await?;
    for chat in chats {
        crate::store::event(db, "chat.updated", Some(&chat), None, None, json!({})).await?;
    }
    let roles: Vec<String> = sqlx::query_scalar(
        "UPDATE roles SET spec=json_set(spec,'$.model_id',NULL)
         WHERE json_extract(spec,'$.model_id')=? RETURNING id",
    )
    .bind(id)
    .fetch_all(&mut *db)
    .await?;
    sqlx::query("DELETE FROM preferences WHERE key=?")
        .bind(format!("subscription_model_name:{id}"))
        .execute(&mut *db)
        .await?;
    for role in roles {
        crate::store::emit(&mut *db, "roles.changed", json!({"id":role})).await?;
    }
    let summary = sqlx::query("DELETE FROM preferences WHERE key='summary_model' AND value=?")
        .bind(id)
        .execute(&mut *db)
        .await?;
    if summary.rows_affected() != 0 {
        crate::store::emit(db, "summary.settings", json!({})).await?;
    }
    super::super::store::emit(&mut *db, "model.removed", json!({"id":id})).await?;
    Ok(())
}
