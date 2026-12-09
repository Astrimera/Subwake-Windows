//! Route selection for native Codex subagents.
use super::{Store, events::run_event, requests::set_model, runs::require_run};
use crate::error::{Fault, Result};
use crate::intensity::ModelIntensity;
use crate::provider::{
    RegistryReply,
    capabilities::{read, selection},
    preferences::ModelPreferences,
    registry::{Model, ModelAuth, select_models},
};
use crate::types::{Chat, Run, digest, now};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::SqliteConnection;

const MINUTE: i64 = 60_000;
const HEALTH_PREFIX: &str = "codex_route_health:";

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ModelConstraint {
    #[default]
    Preferred,
    SameModel,
    ExactRoute,
}

#[derive(Default, Deserialize, Serialize)]
pub(crate) struct SpawnPolicy {
    pub constraint: ModelConstraint,
    pub required_capabilities: Vec<String>,
}

#[derive(Deserialize, Serialize)]
struct Dispatch {
    trigger_rule: String,
    policy: SpawnPolicy,
    preferred_id: String,
    selected_id: String,
    switched: bool,
    intensity: ModelIntensity,
}

impl Dispatch {
    fn read(run: &Run) -> Option<Self> {
        let parsed: Self = serde_json::from_str(run.wakeup_cause.as_deref()?).ok()?;
        (parsed.trigger_rule == "codex_spawn").then_some(parsed)
    }
}

#[derive(Deserialize, Serialize)]
struct Issue {
    reason: String,
    observed_at: i64,
    retry_at: Option<i64>,
}

async fn active_account(db: &mut SqliteConnection) -> Result<Option<String>> {
    Ok(sqlx::query_scalar(
        "SELECT id FROM chatgpt_accounts ORDER BY is_active DESC, updated_at DESC, id DESC LIMIT 1",
    )
    .fetch_optional(db)
    .await?)
}

fn route_key(model: &Model, account: Option<&str>) -> Result<String> {
    let endpoint = model.spec.endpoint()?;
    Ok(format!(
        "{HEALTH_PREFIX}{}",
        digest(&serde_json::to_vec(&(
            endpoint.as_str(),
            model.spec.wire,
            &model.spec.model,
            &model.key_epoch,
            account,
            // Some standalone API routes have no service identity.
            if model.spec.auth == ModelAuth::Chatgpt {
                "chatgpt"
            } else {
                model.service_id.as_deref().unwrap_or(&model.id)
            },
        ))?)
    ))
}

fn account_quota_key(account: &str) -> String {
    format!("{HEALTH_PREFIX}quota:{}", digest(account.as_bytes()))
}

async fn read_issue(db: &mut SqliteConnection, key: &str) -> Result<Option<Issue>> {
    let raw: Option<String> = sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
        .bind(key)
        .fetch_optional(db)
        .await?;
    Ok(raw.as_deref().map(serde_json::from_str).transpose()?)
}

async fn write_issue(db: &mut SqliteConnection, key: &str, issue: &Issue) -> Result<()> {
    sqlx::query(
        "INSERT INTO preferences(key,value) VALUES(?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .bind(key)
    .bind(serde_json::to_string(issue)?)
    .execute(db)
    .await?;
    Ok(())
}

async fn blocked(
    db: &mut SqliteConnection,
    model: &Model,
    account: Option<&str>,
) -> Result<Option<String>> {
    if model.spec.auth == ModelAuth::Chatgpt && account.is_none() {
        return Ok(Some("no connected ChatGPT account".into()));
    }
    let mut keys = vec![route_key(model, account)?];
    if let Some(account) = account {
        keys.push(account_quota_key(account));
    }
    for key in keys {
        if let Some(issue) = read_issue(db, &key).await?
            && issue.retry_at.is_none_or(|retry| retry > now())
        {
            return Ok(Some(issue.reason));
        }
    }
    Ok(None)
}

fn model_family(model: &Model) -> Option<&'static str> {
    let name = model.spec.model.to_ascii_lowercase();
    ["astra", "luna", "sol", "terra", "opus", "sonnet", "haiku", "flash"]
        .into_iter()
        .find(|family| name.split(['-', '/', ':']).any(|part| part == *family))
}

fn affordable_alternative(preferred: &Model, candidate: &Model, same_model: bool) -> bool {
    match (preferred.spec.auth, candidate.spec.auth) {
        (ModelAuth::Chatgpt, ModelAuth::Chatgpt) => {
            // A weaker subscription tier may be insufficient, and moving to
            // Astra would override the caller's economy choice.
            same_model || model_family(preferred).is_some_and(|family| model_family(candidate) == Some(family))
        }
        (ModelAuth::Api, ModelAuth::Api) => {
            let within = |from: Option<f64>, to: Option<f64>| {
                from.zip(to).map_or(same_model, |(from, to)| to <= from)
            };
            within(preferred.spec.input_price, candidate.spec.input_price)
                && within(preferred.spec.output_price, candidate.spec.output_price)
        }
        _ => false,
    }
}

async fn choose(
    db: &mut SqliteConnection,
    preferred_id: &str,
    effort: Option<&str>,
    policy: &SpawnPolicy,
    intensity: ModelIntensity,
    exclude: Option<&str>,
) -> Result<(Model, Option<String>)> {
    selection::validate_requirements(&policy.required_capabilities)?;
    let mut models = select_models(db).await?;
    let preferred = models
        .iter()
        .find(|model| model.id == preferred_id)
        .ok_or_else(|| Fault::invalid("choose a configured Subwake model"))?
        .clone();
    let same_model = |model: &Model| model.spec.model.eq_ignore_ascii_case(&preferred.spec.model);
    let order = ModelPreferences::read(db).await?;
    models.sort_by_key(|model| {
        (
            model.id != preferred_id,
            !same_model(model),
            order
                .preferences
                .iter()
                .position(|slot| slot.as_deref() == Some(&model.id))
                .unwrap_or(order.preferences.len()),
        )
    });
    let active = active_account(db).await?;
    let mut blocked_reason = None;
    for model in models {
        let same = same_model(&model);
        let strict_tier = intensity.level() >= ModelIntensity::Strong.level();
        let comparable = model_family(&preferred).is_some_and(|family| model_family(&model) == Some(family));
        if exclude == Some(&model.id)
            || model.id != preferred_id
                && (policy.constraint == ModelConstraint::ExactRoute
                    || model.spec.wire != preferred.spec.wire
                    || model.spec.auth != preferred.spec.auth
                    || (preferred.spec.image_input && !model.spec.image_input)
                    || !affordable_alternative(&preferred, &model, same)
                    || (!same && (policy.constraint == ModelConstraint::SameModel
                        || (strict_tier && !comparable))))
        {
            continue;
        }
        let profile = read(db, &model).await?;
        if effort.is_some_and(|level| {
            !model.spec.efforts.iter().any(|value| value == level) || !profile.permits_effort(level)
        }) {
            if model.id == preferred_id {
                return Err(Fault::invalid(
                    "the selected subagent route does not support the requested effort",
                ));
            }
            continue;
        }
        if policy.required_capabilities.iter().any(|key| !profile.supports(key)) {
            blocked_reason.get_or_insert_with(|| "the selected route lacks required capabilities".into());
            continue;
        }
        let account = (model.spec.auth == ModelAuth::Chatgpt)
            .then_some(active.as_deref())
            .flatten();
        if let Some(reason) = blocked(db, &model, account).await? {
            blocked_reason.get_or_insert(reason);
            continue;
        }
        return Ok((model, effort.map(str::to_owned)));
    }
    let reason = blocked_reason.unwrap_or_else(|| "no compatible alternative is available".into());
    Err(Fault::new(
        StatusCode::CONFLICT,
        "subagent_route_unavailable",
        format!(
            "Subagent route unavailable: {reason}. Choose another permitted model or retry after recovery."
        ),
    ))
}

pub(super) async fn prepare_spawn(
    db: &mut SqliteConnection,
    settings: &mut crate::types::ChatSettings,
    policy: SpawnPolicy,
) -> Result<String> {
    let preferred_id = settings
        .model_id
        .clone()
        .ok_or_else(|| Fault::invalid("a starting subagent model is required"))?;
    let intensity = crate::intensity::read_global(db).await?.resolve(None, None, settings).model;
    let (model, effort) =
        choose(db, &preferred_id, settings.effort.as_deref(), &policy, intensity, None).await?;
    settings.model_id = Some(model.id.clone());
    settings.effort = effort;
    Ok(serde_json::to_string(&Dispatch {
        trigger_rule: "codex_spawn".into(),
        preferred_id,
        selected_id: model.id,
        policy,
        switched: false,
        intensity,
    })?)
}

impl Store {
    /// Reserve an expired route for one sampler while other subagents continue past it.
    pub(crate) async fn check_codex_subagent_route(
        &self,
        run: &Run,
        route: &RegistryReply,
    ) -> Result<()> {
        let Some(dispatch) = Dispatch::read(run) else {
            return Ok(());
        };
        if dispatch.selected_id != run.model_id {
            return Ok(()); // The user changed this run's model.
        }
        let account = route.chatgpt.as_ref().map(|access| access.row_id.as_str());
        let mut tx = self.write().await?;
        if let Some(reason) = blocked(&mut tx, &route.model, account).await? {
            return Err(Fault::new(
                StatusCode::CONFLICT,
                "subagent_route_unavailable",
                reason,
            ));
        }
        let mut keys = vec![route_key(&route.model, account)?];
        if let Some(account) = account {
            keys.push(account_quota_key(account));
        }
        for key in keys {
            if let Some(mut issue) = read_issue(&mut tx, &key).await? {
                issue.retry_at = Some(now() + MINUTE);
                write_issue(&mut tx, &key, &issue).await?;
            }
        }
        tx.commit().await?;
        Ok(())
    }

    pub(crate) async fn record_codex_route_result(
        &self,
        route: &RegistryReply,
        started: i64,
        failure: Option<&Fault>,
    ) -> Result<bool> {
        let selected_account = route.chatgpt.as_ref().map(|access| access.row_id.as_str());
        let Some(error) = failure else {
            let mut db = self.pool.acquire().await?;
            if selected_account.is_some()
                && active_account(&mut db).await?.as_deref() != selected_account
            {
                return Ok(false);
            }
            let key = route_key(&route.model, selected_account)?;
            let quota = selected_account.map(account_quota_key);
            sqlx::query("DELETE FROM preferences WHERE (key=? OR key=?) AND json_extract(value,'$.observed_at')<=?")
                .bind(key).bind(quota).bind(started).execute(&mut *db).await?;
            return Ok(false);
        };
        let Some((status, account)) = error.provider_response() else {
            return Ok(false);
        };
        let (reason, retry_at) = match status.as_u16() {
            401 => ("HTTP 401 (authentication)", None),
            402 => ("HTTP 402 (billing)", None),
            403 => ("HTTP 403 (access denied)", None),
            429 => (
                "HTTP 429 (rate or usage limit)",
                Some(now().saturating_add(error.retry_after_ms().unwrap_or(MINUTE).max(1000))),
            ),
            500..=599 => ("temporary upstream server failure", Some(now() + MINUTE)),
            _ => return Ok(false),
        };
        let key = if status == StatusCode::TOO_MANY_REQUESTS
            && let Some(account) = account
        {
            account_quota_key(account)
        } else {
            route_key(&route.model, account)?
        };
        let mut tx = self.write().await?;
        write_issue(
            &mut tx,
            &key,
            &Issue {
                reason: reason.into(),
                observed_at: now(),
                retry_at,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(matches!(status.as_u16(), 401 | 402 | 403 | 429))
    }

    pub(crate) async fn switch_unstarted_codex_subagent(
        &self,
        run: &Run,
        chat: &Chat,
    ) -> Result<bool> {
        let Some(mut dispatch) = Dispatch::read(run) else {
            return Ok(false);
        };
        if dispatch.switched || dispatch.selected_id != run.model_id || run.steps != 0 {
            return Ok(false);
        }
        let mut tx = self.write().await?;
        let current = require_run(&mut tx, &run.id).await?;
        if current.cancel_requested
            || current.state != "running"
            || current.steps != 0
            || current.model_id != run.model_id
            || current.effort != run.effort
        {
            return Ok(false);
        }
        let (model, effort) = match choose(
            &mut tx,
            &dispatch.preferred_id,
            run.effort.as_deref(),
            &dispatch.policy,
            dispatch.intensity,
            Some(&run.model_id),
        )
        .await
        {
            Ok(choice) => choice,
            Err(error) if error.code == "subagent_route_unavailable" => return Ok(false),
            Err(error) => return Err(error),
        };
        set_model(&mut tx, &current, &model.id, effort.as_deref()).await?;
        dispatch.selected_id = model.id.clone();
        dispatch.switched = true;
        sqlx::query("UPDATE runs SET wakeup_cause=? WHERE id=?")
            .bind(serde_json::to_string(&dispatch)?)
            .bind(&run.id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE chats SET settings=json_set(settings,'$.model_id',?,'$.effort',?),updated_at=? WHERE id=? AND updated_at=?")
            .bind(&model.id).bind(effort.as_deref()).bind(now()).bind(&chat.id).bind(chat.updated_at)
            .execute(&mut *tx).await?;
        run_event(
            &mut tx,
            run,
            "codex.subagent_route_changed",
            json!({"from_model_id":run.model_id,"to_model_id":model.id}),
        )
        .await?;
        self.commit(tx).await?;
        Ok(true)
    }
}
