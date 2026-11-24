use super::{Capabilities, read, validate_feature};
use crate::error::{Fault, Result};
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
        let model = select_model(db, explicit.or(preferred), effort).await?;
        if effort.is_some() || !required.is_empty() {
            let profile = read(db, &model).await?;
            if effort.is_some_and(|level| !profile.permits_effort(level)) {
                return Err(Fault::invalid("selected reasoning effort is disabled"));
            }
            require(&profile, required)?;
        }
        return Ok(model);
    }
    let mut candidates = select_models(db).await?;
    if let Some(id) = preferred {
        candidates.sort_by_key(|entry| entry.id != id)
    }
    for model in candidates {
        if effort.is_some_and(|level| !model.spec.efforts.iter().any(|value| value == level)) {
            continue;
        }
        let profile = read(db, &model).await?;
        if effort.is_none_or(|level| profile.permits_effort(level))
            && required.iter().all(|feature| profile.supports(feature))
        {
            return Ok(model);
        }
    }
    Err(Fault::conflict(
        "no available model matches all required capabilities",
    ))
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
        let models = select_models(&mut db).await?;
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
            output.push(
                json!({"id":model.id,"name":model.spec.name,"model":model.spec.model,
                "efforts":model.spec.efforts,"context_tokens":model.spec.context_tokens,
                "input_price":model.spec.input_price,"capabilities":profile}),
            );
            if output.len() >= 200 {
                break;
            }
        }
        Ok(json!({"ok":true,"models":output}))
    }
}
