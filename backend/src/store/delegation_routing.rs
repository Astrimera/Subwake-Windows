use super::{Store, tasks::require_task};
use crate::error::{Fault, Result};
use crate::provider::{
    capabilities::{read as profile, selection},
    registry::{Model, ModelAuth, select_model},
};
use crate::types::{Run, digest, now};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

pub(crate) async fn subscription(db: &mut SqliteConnection) -> Result<&'static str> {
    let plan: Option<String> = sqlx::query_scalar(
        "SELECT plan_type FROM chatgpt_accounts ORDER BY is_active DESC, updated_at DESC, id DESC LIMIT 1",
    )
    .fetch_optional(db)
    .await?
    .flatten();
    Ok(
        match plan.as_deref().map(str::to_ascii_lowercase).as_deref() {
            Some("pro") => "pro",
            Some("plus") => "plus",
            _ => "unknown",
        },
    )
}

async fn parent_run(db: &mut SqliteConnection, run: &Run) -> Result<Option<String>> {
    if let Some(task) = run.task_id.as_deref() {
        return Ok(require_task(db, task).await?.supervisor_run_id);
    }
    let cause = run
        .wakeup_cause
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok());
    Ok(cause
        .filter(|v| v["trigger_rule"] == "codex_spawn")
        .and_then(|v| v["parent_run_id"].as_str().map(str::to_owned)))
}

fn health_key(model: &Model) -> String {
    format!("delegation_route:{}", model.id)
}

async fn route_stamp(db: &mut SqliteConnection, model: &Model) -> Result<String> {
    let account: Option<String> = if model.spec.auth == ModelAuth::Chatgpt {
        sqlx::query_scalar("SELECT id FROM chatgpt_accounts ORDER BY is_active DESC, updated_at DESC, id DESC LIMIT 1")
            .fetch_optional(db).await?
    } else {
        None
    };
    Ok(digest(&serde_json::to_vec(&(
        &model.key_epoch,
        &model.spec.url,
        &model.spec.model,
        model.spec.wire,
        account,
    ))?))
}

pub(crate) async fn cooling_until(db: &mut SqliteConnection, model: &Model) -> Result<Option<i64>> {
    Ok(route_issue(db, model).await?.map(|(until, _)| until))
}

pub(crate) async fn route_issue(
    db: &mut SqliteConnection,
    model: &Model,
) -> Result<Option<(i64, String)>> {
    let stamp = route_stamp(db, model).await?;
    let issue = sqlx::query_as(
        "SELECT json_extract(value,'$.until'),json_extract(value,'$.reason') FROM preferences
         WHERE key=? AND json_extract(value,'$.epoch')=? AND json_extract(value,'$.until')>?",
    )
    .bind(health_key(model))
    .bind(stamp)
    .bind(now())
    .fetch_optional(db)
    .await?;
    Ok(issue)
}

async fn cool(db: &mut SqliteConnection, model: &Model, until: i64, reason: &str) -> Result<()> {
    let stamp = route_stamp(db, model).await?;
    sqlx::query("INSERT INTO preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .bind(health_key(model))
        .bind(json!({"epoch":stamp,"until":until,"reason":reason,"recorded_at":now()}).to_string())
        .execute(db).await?;
    Ok(())
}

async fn require_available(db: &mut SqliteConnection, model: &Model) -> Result<()> {
    if let Some((until, reason)) = route_issue(db, model).await? {
        let next = if until == crate::error::ROUTE_REQUIRES_ACTION {
            "Resolve the cause or use an independently available route."
        } else {
            "Wait for the cooldown or use an independently available route."
        };
        return Err(Fault::new(
            axum::http::StatusCode::CONFLICT,
            "model_route_cooling",
            format!("Model {} is unavailable. {reason} {next}", model.spec.name),
        ));
    }
    Ok(())
}

async fn select(
    db: &mut SqliteConnection,
    required: &[String],
    preferred: Option<(Model, Option<String>)>,
) -> Result<Option<(Model, Option<String>)>> {
    let preferred_id = preferred.as_ref().map(|(model, _)| model.id.clone());
    let candidates = selection::ranked_models(db).await?;
    let preferred = preferred.into_iter();
    let others = candidates
        .into_iter()
        .filter(|model| preferred_id.as_deref() != Some(model.id.as_str()))
        .map(|model| (model, None));
    for (model, mut effort) in preferred.chain(others) {
        if cooling_until(db, &model).await?.is_some()
            || !selection::eligible(db, &model, required, None).await?
        {
            continue;
        }
        let caps = profile(db, &model).await?;
        if effort.as_deref().is_some_and(|level| {
            !model.spec.efforts.iter().any(|value| value == level) || !caps.permits_effort(level)
        }) {
            effort = ["high", "medium", "low", "minimal", "none"]
                .into_iter()
                .find(|level| {
                    caps.permits_effort(level)
                        && model.spec.efforts.iter().any(|value| value == level)
                })
                .map(str::to_owned);
        }
        return Ok(Some((model, effort)));
    }
    Ok(None)
}

pub(super) async fn choose_for_task(
    db: &mut SqliteConnection,
    task_id: &str,
    preferred: Option<(Model, Option<String>)>,
    explicit_route: bool,
) -> Result<(Model, Option<String>)> {
    let required = selection::task_requirements(db, Some(task_id)).await?;
    if explicit_route && let Some((model, _)) = &preferred {
        require_available(db, model).await?;
    }
    select(db, &required, preferred).await?.ok_or_else(|| {
        Fault::conflict("no available subagent route matches the required capabilities; use a different configured route or ask the user")
    })
}

pub(super) async fn choose_for_fork(
    db: &mut SqliteConnection,
    preferred: Model,
    effort: Option<String>,
    explicit_route: bool,
) -> Result<(Model, Option<String>)> {
    if explicit_route {
        require_available(db, &preferred).await?;
    }
    select(db, &[], Some((preferred, effort)))
        .await?
        .ok_or_else(|| {
            Fault::conflict(
                "no available subagent route; check the configured routes or ask the user",
            )
        })
}

impl Store {
    pub(crate) async fn check_delegated_route(&self, run: &Run, model: &Model) -> Result<()> {
        if run.task_id.is_none() && run.wakeup_cause.is_none() {
            return Ok(());
        }
        let mut db = self.pool.acquire().await?;
        if run.task_id.is_none() && parent_run(&mut db, run).await?.is_none() {
            return Ok(());
        }
        let manual = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM inputs WHERE run_id=? AND user_authored=1)",
        )
        .bind(&run.id)
        .fetch_one(&mut *db)
        .await?;
        if !manual {
            require_available(&mut db, model).await?;
        }
        Ok(())
    }

    pub(crate) async fn record_delegated_route_failure(
        &self,
        run: &Run,
        model: &Model,
        error: &Fault,
    ) -> Result<()> {
        let Some(until) = error.delegation_unavailable_until(now()) else {
            return Ok(());
        };
        let mut tx = self.write().await?;
        if run.task_id.is_none() && parent_run(&mut tx, run).await?.is_none() {
            return Ok(());
        }
        let current = select_model(&mut tx, Some(&model.id), None).await?;
        if current.key_epoch != model.key_epoch
            || current.spec.url != model.spec.url
            || current.spec.model != model.spec.model
            || current.spec.wire != model.spec.wire
        {
            return Ok(());
        }
        cool(&mut tx, model, until, &error.message).await?;
        if error.delegation_credentials_blocked() {
            for other in selection::ranked_models(&mut tx).await? {
                if other.id != model.id
                    && ((model.service_id.is_some() && model.service_id == other.service_id)
                        || (model.spec.auth == ModelAuth::Chatgpt
                            && other.spec.auth == ModelAuth::Chatgpt))
                {
                    cool(&mut tx, &other, until, &error.message).await?;
                }
            }
        }
        self.commit(tx).await
    }

    pub(crate) async fn clear_delegated_route_failure(
        &self,
        run: &Run,
        model: &Model,
    ) -> Result<()> {
        if run.steps != 0 {
            return Ok(());
        }
        let mut db = self.pool.acquire().await?;
        if route_issue(&mut db, model).await?.is_none() {
            return Ok(());
        }
        drop(db);
        let mut tx = self.write().await?;
        let stamp = route_stamp(&mut tx, model).await?;
        sqlx::query(
            "DELETE FROM preferences WHERE key=? AND json_extract(value,'$.epoch')=?
                     AND json_extract(value,'$.recorded_at')<?",
        )
        .bind(health_key(model))
        .bind(stamp)
        .bind(run.started_at.unwrap_or(run.created_at))
        .execute(&mut *tx)
        .await?;
        self.commit(tx).await
    }
}
