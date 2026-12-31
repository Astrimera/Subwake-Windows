use super::{Capabilities, read, validate_feature};
use crate::error::{Fault, Result};
use crate::provider::preferences::ModelPreferences;
use crate::provider::registry::{Model, select_model, select_models};
use crate::store::Store;
use serde_json::{Value, json};
use sqlx::SqliteConnection;

pub fn validate_requirements(items: &[String]) -> Result<()> {
    if items.len() > 12 {
        return Err(Fault::invalid("too many model capability requirements"));
    }
    for feature in items {
        validate_feature(feature)?
    }
    Ok(())
}

pub async fn task_requirements(
    db: &mut SqliteConnection,
    task: Option<&str>,
) -> Result<Vec<String>> {
    let Some(id) = task else { return Ok(vec![]) };
    let raw: Option<String> = sqlx::query_scalar(
        "SELECT json_extract(spec,'$.required_capabilities') FROM tasks WHERE id=?",
    )
    .bind(id)
    .fetch_one(db)
    .await?;
    raw.map(|raw| Ok(serde_json::from_str(&raw)?))
        .transpose()
        .map(Option::unwrap_or_default)
}

pub async fn choose(
    db: &mut SqliteConnection,
    required: &[String],
    explicit: Option<&str>,
    preferred: Option<&str>,
    effort: Option<&str>,
) -> Result<Model> {
    validate_requirements(required)?;
    if required.is_empty() || explicit.is_some() {
        let model = if let Some(explicit_id) = explicit {
            let m = select_model(db, Some(explicit_id), effort).await?;
            if m.spec.paused {
                return Err(Fault::conflict(format!(
                    "model '{}' is paused; resume it in Models & API or select another model",
                    m.spec.name
                )));
            }
            m
        } else if let Some(preferred_id) = preferred {
            match select_model(db, Some(preferred_id), effort).await {
                Ok(m) if !m.spec.paused => m,
                _ => select_model(db, None, effort).await?,
            }
        } else {
            select_model(db, None, effort).await?
        };
        if effort.is_some() || !required.is_empty() {
            let profile = read(db, &model).await?;
            if effort.is_some_and(|level| !profile.permits_effort(model.spec.canonical_effort(level))) {
                return Err(Fault::invalid("selected reasoning effort is disabled"));
            }
            require(&profile, required)?;
        }
        return Ok(model);
    }
    let mut candidates = ranked_models(db).await?;
    if let Some(id) = preferred {
        candidates.sort_by_key(|entry| entry.id != id)
    }
    for model in candidates {
        if eligible(db, &model, required, effort).await? {
            return Ok(model);
        }
    }
    Err(Fault::conflict(
        "no available model matches all required capabilities",
    ))
}

async fn ranked_models(db: &mut SqliteConnection) -> Result<Vec<Model>> {
    let mut models: Vec<Model> = select_models(db)
        .await?
        .into_iter()
        .filter(|m| !m.spec.paused)
        .collect();
    let order = ModelPreferences::read(db).await?;
    models.sort_by_key(|model| {
        order
            .preferences
            .iter()
            .position(|slot| slot.as_deref() == Some(model.id.as_str()))
            .unwrap_or(order.preferences.len())
    });
    Ok(models)
}

async fn eligible(
    db: &mut SqliteConnection,
    model: &Model,
    required: &[String],
    effort: Option<&str>,
) -> Result<bool> {
    if model.spec.paused {
        return Ok(false);
    }
    if effort.is_some_and(|level| !model.spec.efforts.iter().any(|value| value == model.spec.canonical_effort(level))) {
        return Ok(false);
    }
    if required.is_empty() && effort.is_none() {
        return Ok(true);
    }
    let profile = read(db, model).await?;
    Ok(effort.is_none_or(|level| profile.permits_effort(model.spec.canonical_effort(level)))
        && required.iter().all(|feature| profile.supports(feature)))
}

pub(crate) async fn preferred_task_model(
    db: &mut SqliteConnection,
    required: &[String],
    effort: Option<&str>,
) -> Result<Option<String>> {
    let models: Vec<Model> = select_models(db)
        .await?
        .into_iter()
        .filter(|m| !m.spec.paused)
        .collect();
    for id in ModelPreferences::read(db)
        .await?
        .preferences
        .into_iter()
        .flatten()
    {
        let Some(model) = models.iter().find(|m| m.id == id) else {
            continue;
        };
        if eligible(db, model, required, effort).await? {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

fn require(profile: &Capabilities, required: &[String]) -> Result<()> {
    let missing: Vec<_> = required
        .iter()
        .filter(|key| !profile.supports(key))
        .collect();
    if missing.is_empty() {
        Ok(())
    } else {
        Err(Fault::conflict(format!(
            "selected model's required capabilities are not verified or enabled: {}",
            missing
                .into_iter()
                .map(String::as_str)
                .collect::<Vec<_>>()
                .join(", ")
        )))
    }
}

impl Store {
    pub async fn model_choices(&self, args: &Value) -> Result<Value> {
        let required: Vec<String> = args
            .get("requires")
            .map(|value| serde_json::from_value(value.clone()))
            .transpose()
            .map_err(|_| Fault::invalid("requires must contain capability names"))?
            .unwrap_or_default();
        validate_requirements(&required)?;
        let mut db = self.pool.acquire().await?;
        let order = ModelPreferences::read(&mut db).await?;
        let models = ranked_models(&mut db).await?;
        let mut output = vec![];
        for mut model in models {
            let profile = read(&mut db, &model).await?;
            if required.iter().any(|feature| !profile.supports(feature)) {
                continue;
            }
            model
                .spec
                .efforts
                .retain(|level| profile.permits_effort(level));
            let preference_rank = order
                .preferences
                .iter()
                .position(|slot| slot.as_deref() == Some(model.id.as_str()))
                .map(|idx| idx + 1);
            output.push(
                json!({"id":model.id,"name":model.spec.name,"model":model.spec.model,
                "auth":model.spec.auth,"efforts":model.spec.efforts,"context_tokens":model.spec.context_tokens,
                "input_price":model.spec.effective_prices().0,"output_price":model.spec.effective_prices().1,
                "preference_rank":preference_rank,"capabilities":profile}),
            );
            if output.len() >= 200 {
                break;
            }
        }
        Ok(json!({"ok":true,"models":output}))
    }
}
