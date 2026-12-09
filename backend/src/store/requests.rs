use super::{Store, inputs::enqueue, require_chat};
use crate::error::{Fault, Result};
use crate::provider::capabilities::selection;
use crate::provider::registry::Model;
use crate::types::{Chat, ChatSettings, Input, Item, Run, digest, id, nonempty, now};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::SqliteConnection;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Submission {
    pub request_id: String,
    pub input: Input,
    pub model_id: Option<String>,
    pub effort: Option<String>,
    pub max_steps: Option<i64>,
    /// Optional enforced per-run step budget (>0). Distinct from legacy `max_steps`
    /// so older clients sending small `max_steps` values remain unlimited.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_budget: Option<i64>,
}

pub(crate) async fn validate_chat_settings(
    db: &mut SqliteConnection,
    settings: &ChatSettings,
) -> Result<()> {
    let role = crate::extensions::roles::optional(db, settings.role_id.as_deref()).await?;
    if let Some(tier) = settings.service_tier.as_deref() {
        let norm = tier.trim().to_ascii_lowercase();
        if !matches!(
            norm.as_str(),
            "" | "default" | "standard" | "fast" | "priority" | "ultrafast" | "flex"
        ) {
            return Err(Fault::invalid("unsupported service_tier value"));
        }
    }
    if let Some(intensity) = settings.task_intensity.as_deref() {
        let norm = intensity.trim().to_ascii_lowercase();
        if !matches!(
            norm.as_str(),
            "" | "light" | "basic" | "standard" | "deep" | "very_high" | "extreme"
        ) {
            return Err(Fault::invalid("unsupported task_intensity value"));
        }
    }
    crate::intensity::ModelIntensity::parse_optional(settings.model_intensity.as_deref())?;
    crate::intensity::TaskPrecision::parse_optional(settings.task_precision.as_deref())?;
    if let Some(mode) = settings.agent_mode.as_deref() {
        let norm = mode.trim().to_ascii_lowercase();
        if !matches!(norm.as_str(), "" | "default" | "subwake" | "codex") {
            return Err(Fault::invalid(
                "unsupported agent_mode (use default, subwake, or codex)",
            ));
        }
    }
    if let Some(mode) = settings.sandbox_mode.as_deref() {
        let norm = mode.trim().to_ascii_lowercase();
        if !matches!(norm.as_str(), "" | "host" | "workspace_write" | "read_only") {
            return Err(Fault::invalid("unsupported sandbox_mode (use host, workspace_write, or read_only)"));
        }
    }
    if let Some(mode) = settings.collaboration_mode.as_deref() {
        let norm = mode.trim().to_ascii_lowercase();
        if !matches!(norm.as_str(), "" | "default" | "plan") {
            return Err(Fault::invalid("unsupported collaboration_mode (use default or plan)"));
        }
    }
    if settings.model_id.is_some() || settings.effort.is_some() {
        let base_model = settings
            .model_id
            .as_deref()
            .or(role.as_ref().and_then(|role| role.model_id.as_deref()));
        selection::choose(db, &[], base_model, None, settings.effort.as_deref()).await?;
    }
    for (query, selected) in [
        (
            "SELECT EXISTS(SELECT 1 FROM skills WHERE id=?)",
            &settings.skills,
        ),
        (
            "SELECT EXISTS(SELECT 1 FROM mcp_servers WHERE id=?)",
            &settings.mcp_servers,
        ),
        (
            "SELECT EXISTS(SELECT 1 FROM plugins WHERE id=?)",
            &settings.plugins,
        ),
    ] {
        if selected.len() > 16 {
            return Err(Fault::invalid(
                "enable at most 16 entries per extension kind",
            ));
        }
        for id in selected {
            if query.contains("FROM plugins")
                && ((cfg!(windows) && id == crate::computer::ID) || id == crate::qq_bridge::ID)
            {
                continue;
            }
            let exists: i64 = sqlx::query_scalar(query)
                .bind(id)
                .fetch_one(&mut *db)
                .await?;
            if exists == 0 {
                return Err(Fault::missing("extension"));
            }
        }
    }
    Ok(())
}

async fn validate_input(db: &mut SqliteConnection, chat: &str, input: &Input) -> Result<()> {
    input.validate()?;
    let mut total = 0i64;
    for file in &input.files {
        let bytes: Option<i64> =
            sqlx::query_scalar("SELECT bytes FROM files WHERE chat_id=? AND id=?")
                .bind(chat)
                .bind(file)
                .fetch_optional(&mut *db)
                .await?;
        total += bytes.ok_or_else(|| Fault::missing("attachment in this chat"))?;
    }
    if total > 16 * 1024 * 1024 {
        return Err(Fault::invalid("total attached bytes exceed 16 MiB"));
    }
    Ok(())
}

pub(crate) async fn insert_submission(
    db: &mut SqliteConnection,
    chat: &Chat,
    task_id: Option<&str>,
    user_authored: bool,
    request: Submission,
) -> Result<Run> {
    insert_run(db, chat, task_id, user_authored, false, request).await
}

pub(super) async fn insert_report_submission(
    db: &mut SqliteConnection,
    chat: &Chat,
    task_id: Option<&str>,
    request: Submission,
) -> Result<Run> {
    insert_run(db, chat, task_id, false, true, request).await
}

pub(super) async fn choose_run_model(
    db: &mut SqliteConnection,
    chat: &Chat,
    task_id: Option<&str>,
    model_id: Option<&str>,
    effort: Option<&str>,
) -> Result<(Model, Option<String>)> {
    let role = crate::extensions::roles::optional(db, chat.settings.role_id.as_deref()).await?;
    let lead = if chat.kind == "top" {
        let settings = crate::orchestration::read_global(db).await?;
        settings.enabled.then_some(settings.roles.lead)
    } else {
        None
    };
    let role_model = role.as_ref().and_then(|r| r.model_id.as_deref());
    let lead_model = lead.as_ref().and_then(|r| r.model_id.as_deref());
    let preferred = chat.settings.model_id.as_deref().or(role_model).or(lead_model);
    let selected = model_id.or(preferred);
    if selected.is_none() && role.as_ref().is_some_and(|r| r.model_hint.is_some()) {
        return Err(Fault::invalid("map this role's model hint or select a Subwake model explicitly"));
    }
    // A reasoning level is meaningful only for the model that supplied its default.
    let default_effort = if selected == preferred {
        chat.settings.effort.as_deref()
            .or_else(|| role.as_ref().filter(|_| role_model.is_none() || role_model == selected).and_then(|r| r.effort.as_deref()))
            .or_else(|| lead.as_ref().filter(|_| lead_model == selected).and_then(|r| r.effort.as_deref()))
    } else {
        None
    };
    let effort = effort.or(default_effort);
    let required = selection::task_requirements(db, task_id).await?;
    let model = selection::choose(db, &required, model_id, preferred, effort).await?;
    Ok((model, effort.map(str::to_owned)))
}

async fn insert_run(
    db: &mut SqliteConnection,
    chat: &Chat,
    task_id: Option<&str>,
    user_authored: bool,
    report: bool,
    request: Submission,
) -> Result<Run> {
    nonempty(&request.request_id, 160, "request_id")?;
    let hash = digest(&serde_json::to_vec(&(task_id, &request))?);
    let cached: Option<(String, String)> =
        sqlx::query_as("SELECT id,request_hash FROM runs WHERE chat_id=? AND request_key=?")
            .bind(&chat.id)
            .bind(&request.request_id)
            .fetch_optional(&mut *db)
            .await?;
    if let Some((run_id, old_hash)) = cached {
        if old_hash != hash {
            return Err(Fault::conflict(
                "request_id already represents different input",
            ));
        }
        return super::runs::require_run(db, &run_id).await;
    }
    if chat.archived {
        return Err(Fault::conflict("unarchive the chat before sending"));
    }
    validate_input(db, &chat.id, &request.input).await?;
    let selection = choose_run_model(
        db,
        chat,
        task_id,
        request.model_id.as_deref(),
        request.effort.as_deref(),
    )
    .await;
    let (chosen, effort) = if let Some(task) = task_id.filter(|_| !user_authored && !report) {
        let preferred = match selection {
            Ok(route) => Some(route),
            Err(error) if matches!(error.code, "invalid_request" | "conflict") => {
                match choose_run_model(db, chat, task_id, request.model_id.as_deref(), None).await {
                    Ok((model, _)) => Some((model, request.effort.clone())),
                    Err(error) if matches!(error.code, "invalid_request" | "conflict") => None,
                    Err(error) => return Err(error),
                }
            }
            Err(error) => return Err(error),
        };
        let task = super::tasks::require_task(db, task).await?;
        let pinned_route = task.spec.model_id.is_some() || task.active_run_id.is_some();
        super::delegation_routing::choose_for_task(db, &task.id, preferred, pinned_route).await?
    } else {
        selection?
    };
    let identifier = id();
    let enforced_steps = request
        .step_budget
        .filter(|n| *n > 0)
        .map(|n| n.clamp(1, 10_000))
        .unwrap_or(0);
    let run: Run = sqlx::query_as(
        "INSERT INTO runs(id,chat_id,task_id,request_key,request_hash,state,
                                    model_id,effort,max_steps,created_at,updated_at)
                                    VALUES(?,?,?,?,?,'queued',?,?,?,?,?) RETURNING *",
    )
    .bind(&identifier)
    .bind(&chat.id)
    .bind(task_id)
    .bind(&request.request_id)
    .bind(hash)
    .bind(&chosen.id)
    .bind(effort)
    .bind(enforced_steps)
    .bind(now())
    .bind(now())
    .fetch_one(&mut *db)
    .await?;
    let item = if report {
        Item::Notice {
            text: request.input.text,
        }
    } else {
        Item::from(request.input)
    };
    enqueue(
        db,
        &run,
        &request.request_id,
        &serde_json::to_string(&item)?,
        user_authored,
    )
    .await?;
    super::events::run_event(
        db,
        &run,
        "run.queued",
        json!({"model_id":run.model_id,"effort":run.effort}),
    )
    .await?;
    Ok(run)
}

impl Store {
    pub async fn submit(&self, chat_id: &str, request: Submission) -> Result<Run> {
        let mut tx = self.write().await?;
        let chat = require_chat(&mut tx, chat_id).await?;
        let run = insert_submission(&mut tx, &chat, None, true, request).await?;
        self.commit(tx).await?;
        Ok(run)
    }

    pub async fn steer(&self, run_id: &str, request_id: &str, input: Input) -> Result<Run> {
        let mut tx = self.write().await?;
        let run = super::runs::require_run(&mut tx, run_id).await?;
        steer(&mut tx, &run, request_id, input, true).await?;
        self.commit(tx).await?;
        self.run(run_id).await
    }

    pub async fn set_model(
        &self,
        run_id: &str,
        model_id: &str,
        effort: Option<&str>,
    ) -> Result<Run> {
        let mut tx = self.write().await?;
        let run = super::runs::require_run(&mut tx, run_id).await?;
        set_model(&mut tx, &run, model_id, effort).await?;
        self.commit(tx).await?;
        self.run(run_id).await
    }

    pub(crate) async fn set_agent_model(
        &self,
        run_id: &str,
        model_id: &str,
        effort: Option<&str>,
    ) -> Result<Run> {
        let mut tx = self.write().await?;
        let run = super::runs::require_run(&mut tx, run_id).await?;
        set_model_for_agent(&mut tx, &run, model_id, effort).await?;
        self.commit(tx).await?;
        self.run(run_id).await
    }
}

pub(super) async fn set_model_for_agent(
    db: &mut SqliteConnection,
    run: &Run,
    model_id: &str,
    effort: Option<&str>,
) -> Result<()> {
    if let Some(task_id) = run.task_id.as_deref() {
        let model = crate::provider::registry::select_model(db, Some(model_id), None).await?;
        let (chosen, effort) = super::delegation_routing::choose_for_task(
            db, task_id, Some((model, effort.map(str::to_owned))), true,
        ).await?;
        set_model(db, run, &chosen.id, effort.as_deref()).await
    } else {
        set_model(db, run, model_id, effort).await
    }
}

pub(crate) async fn steer(
    db: &mut SqliteConnection,
    run: &Run,
    request_id: &str,
    input: Input,
    user_authored: bool,
) -> Result<()> {
    nonempty(request_id, 160, "request_id")?;
    let text = serde_json::to_string(&Item::from(input.clone()))?;
    let existing: Option<String> =
        sqlx::query_scalar("SELECT item FROM inputs WHERE run_id=? AND request_key=?")
            .bind(&run.id)
            .bind(request_id)
            .fetch_optional(&mut *db)
            .await?;
    if let Some(existing) = existing {
        if text != existing {
            return Err(Fault::conflict(
                "request_id already represents different input",
            ));
        }
        return Ok(());
    }
    if run.terminal() || run.cancel_requested {
        return Err(Fault::conflict("submit a new turn for a finished run"));
    }
    validate_input(db, &run.chat_id, &input).await?;
    enqueue(db, run, request_id, &text, user_authored).await?;
    if run.state == "waiting_workers" {
        super::effects::release_wait(db, run).await?;
    }
    super::events::run_event(db, run, "run.steered", json!({"request_id":request_id})).await?;
    Ok(())
}

pub(super) async fn set_model(
    db: &mut SqliteConnection,
    run: &Run,
    model_id: &str,
    effort: Option<&str>,
) -> Result<()> {
    if run.terminal() || run.cancel_requested {
        return Err(Fault::conflict("run is finished"));
    }
    let requirements = selection::task_requirements(db, run.task_id.as_deref()).await?;
    selection::choose(db, &requirements, Some(model_id), None, effort).await?;
    sqlx::query("UPDATE runs SET model_id=?,effort=?,updated_at=? WHERE id=?")
        .bind(model_id)
        .bind(effort)
        .bind(now())
        .bind(&run.id)
        .execute(&mut *db)
        .await?;
    super::events::run_event(
        db,
        run,
        "run.model_selected",
        json!({"model_id":model_id,"effort":effort}),
    )
    .await?;
    Ok(())
}
