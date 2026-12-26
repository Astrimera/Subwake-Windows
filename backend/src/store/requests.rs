use super::{Store, inputs::enqueue, require_chat};
use crate::error::{Fault, Result};
use crate::provider::capabilities::selection;
use crate::provider::registry::Model;
use crate::types::{Chat, ChatSettings, Input, Item, Run, digest, id, nonempty, now};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::SqliteConnection;

mod commitment_ref;
pub(crate) use commitment_ref::{CommitmentRef, validate_commitment_reply};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Submission<T = Input> {
    pub request_id: String,
    pub input: T,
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
    validate_settings_for_chat(db, settings, false).await
}

async fn lead_binding(
    db: &mut SqliteConnection,
    top: bool,
) -> Result<Option<crate::orchestration::RoleModelBinding>> {
    if !top {
        return Ok(None);
    }
    let settings = crate::orchestration::read_global(db).await?;
    Ok(settings.enabled.then_some(settings.roles.lead))
}

pub(super) async fn validate_settings_for_chat(
    db: &mut SqliteConnection,
    settings: &ChatSettings,
    top: bool,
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
    if settings.acp_model.is_some() || settings.acp_effort.is_some() {
        let wid = settings.acp_worker_id.as_deref().ok_or_else(|| Fault::invalid("请选择外部代理。"))?;
        let kind: String = sqlx::query_scalar("SELECT kind FROM acp_workers WHERE id=? AND enabled=1")
            .bind(wid).fetch_optional(&mut *db).await?.ok_or_else(|| Fault::missing("enabled ACP worker"))?;
        crate::acp::choices::validate(&kind, settings.acp_model.as_deref(), settings.acp_effort.as_deref())?;
    }
    if let Some(worker_id) = settings.acp_worker_id.as_deref() {
        let trimmed = worker_id.trim();
        if !trimmed.is_empty() {
            let enabled: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM acp_workers WHERE id=? AND enabled=1)",
            )
            .bind(trimmed)
            .fetch_one(&mut *db)
            .await?;
            if !enabled {
                return Err(Fault::missing("enabled ACP worker"));
            }
        }
    }
    if let Some(prompt_injection) = settings.prompt_injection.as_ref() {
        super::prompt_injection::validate_chat_prompt_injection(prompt_injection)?;
    }
    if settings.acp_worker_id.is_none() && (settings.model_id.is_some() || settings.effort.is_some()) {
        let lead = lead_binding(db, top).await?;
        let base_model = settings
            .model_id
            .as_deref()
            .or(role.as_ref().and_then(|role| role.model_id.as_deref()))
            .or(lead.as_ref().and_then(|lead| lead.model_id.as_deref()));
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
                && ((cfg!(windows) && id == crate::computer::ID)
                    || id == crate::qq_bridge::ID)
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
    insert_run(db, chat, task_id, user_authored, false, request, None).await
}

pub(super) async fn insert_report_submission(
    db: &mut SqliteConnection,
    chat: &Chat,
    task_id: Option<&str>,
    request: Submission,
) -> Result<Run> {
    insert_run(db, chat, task_id, false, true, request, None).await
}

impl Store {
    /// Public coordinator sessions inherit routing but no private transcript,
    /// project, credentials, developer prompts, or local tool permissions.
    pub(crate) async fn coordinator_model(&self) -> Result<(Model, Option<String>, Option<String>)> {
        let mut db = self.pool.acquire().await?;
        let top = require_chat(&mut db, "top").await?;
        let (model, effort) = choose_run_model(&mut db, &top, None, None, None).await?;
        Ok((model, effort, top.settings.service_tier))
    }
}

pub(super) async fn choose_run_model(
    db: &mut SqliteConnection,
    chat: &Chat,
    task_id: Option<&str>,
    model_id: Option<&str>,
    effort: Option<&str>,
) -> Result<(Model, Option<String>)> {
    let role = crate::extensions::roles::optional(db, chat.settings.role_id.as_deref()).await?;
    let lead = lead_binding(db, chat.kind == "top").await?;
    let role_model = role.as_ref().and_then(|r| r.model_id.as_deref());
    let lead_model = lead.as_ref().and_then(|r| r.model_id.as_deref());
    let preferred = chat.settings.model_id.as_deref().or(role_model).or(lead_model);
    let selected = model_id.or(preferred);
    if selected.is_none() && role.as_ref().is_some_and(|r| r.model_hint.is_some()) {
        return Err(Fault::invalid("map this role's model hint or select a Subwake model explicitly"));
    }
    // The desktop resolves the catalog default to a concrete ID before
    // sending. That must not discard an effort-only chat or role preference.
    let same_choice = preferred.is_none() || selected == preferred;
    let explicit = effort.or_else(|| {
        same_choice
            .then_some(chat.settings.effort.as_deref())
            .flatten()
    });
    let role_effort = role.as_ref().and_then(|r| r.effort.as_deref());
    let bound_effort = if same_choice {
        role_effort
            .filter(|_| role_model.is_some() && role_model == selected)
            .or_else(|| {
                lead.as_ref()
                    .filter(|_| lead_model == selected)
                    .and_then(|r| r.effort.as_deref())
            })
    } else {
        None
    };
    let mut effort = explicit.or(bound_effort);
    let required = selection::task_requirements(db, task_id).await?;
    let model = selection::choose(db, &required, model_id, preferred, effort).await?;
    // A portable role can be used with several providers. Apply its hint
    // only where supported, falling back to the model's own default.
    if explicit.is_none()
        && role_model.is_none()
        && let Some(hint) = role_effort
        && model.spec.efforts.iter().any(|level| level == hint)
        && crate::provider::capabilities::read(db, &model)
            .await?
            .permits_effort(hint)
    {
        effort = Some(hint);
    }
    if effort.is_none() && model.spec.default_reasoning_level.as_deref() == Some(super::persistent::MODE)
        && model.spec.efforts.iter().any(|e| e == super::persistent::MODE)
    {
        effort = Some(super::persistent::MODE);
    }
    let effort = effort.map(|level| model.spec.canonical_effort(level).to_owned());
    Ok((model, effort))
}

// Called inside the run's write transaction. A tool changing models or an
// automatic effort fallback must never replace the run's original account.
pub(super) async fn bind_plan_run(db: &mut SqliteConnection, run_id: &str) -> Result<()> {
    sqlx::query(
        "INSERT INTO chatgpt_plan_runs(run_id,profile_id,generation)
         SELECT r.id,p.id,p.generation FROM runs r JOIN models m ON m.id=r.model_id
         JOIN chatgpt_plan_profiles p ON p.is_active=1
         WHERE r.id=? AND json_extract(m.spec,'$.auth')='chatgpt'
         ON CONFLICT(run_id) DO NOTHING",
    )
    .bind(run_id)
    .execute(db)
    .await?;
    Ok(())
}

async fn insert_run(
    db: &mut SqliteConnection,
    chat: &Chat,
    task_id: Option<&str>,
    user_authored: bool,
    report: bool,
    request: Submission,
    reference: Option<&CommitmentRef>,
) -> Result<Run> {
    nonempty(&request.request_id, 160, "request_id")?;
    // Keep old request hashes byte-identical for clients without a card.
    let hash = match reference {
        Some(card) => digest(&serde_json::to_vec(&(task_id, &request, card))?),
        None => digest(&serde_json::to_vec(&(task_id, &request))?),
    };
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
    if let Some(project) = &chat.project_id {
        super::projects::require_registered(db, project).await?;
    }
    validate_input(db, &chat.id, &request.input).await?;
    // Match the execution adapter: an explicit task worker overrides the chat.
    // Its CLI kind must not inherit the previous worker's model or effort.
    let task_worker = match task_id {
        Some(tid) => super::tasks::require_task(db, tid).await?.spec.acp_worker_id,
        None => None,
    };
    let cli_worker_id = task_worker.or_else(|| chat.settings.acp_worker_id.clone());
    let (chosen_model_id, effort) = if let Some(wid) = cli_worker_id {
        let kind: String = sqlx::query_scalar("SELECT kind FROM acp_workers WHERE id=? AND enabled=1")
            .bind(&wid).fetch_optional(&mut *db).await?.ok_or_else(|| Fault::missing("enabled ACP worker"))?;
        let same = chat.settings.acp_worker_id.as_deref() == Some(&wid);
        let model = same.then_some(chat.settings.acp_model.as_deref()).flatten();
        let effort = same.then_some(chat.settings.acp_effort.clone()).flatten();
        crate::acp::choices::validate(&kind, model, effort.as_deref())?;
        (model.map_or_else(||format!("cli:{kind}"), |m|format!("cli:{kind}:{m}")), effort)
    } else {
        let (chosen, eff) = choose_run_model(
        db,
        chat,
        task_id,
        request.model_id.as_deref(),
        request.effort.as_deref(),
    )
        .await?;
        (chosen.id, eff)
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
    .bind(&chosen_model_id)
    .bind(effort)
    .bind(enforced_steps)
    .bind(now())
    .bind(now())
    .fetch_one(&mut *db)
    .await?;
    bind_plan_run(db, &run.id).await?;
    let item = if report {
        Item::Notice {
            text: request.input.text,
        }
    } else if user_authored {
        let global = super::prompt_injection::read_settings(&mut *db).await?;
        let effective_prefix = if global.developer_mode {
            let resolved = global.resolve_for_chat(chat.settings.prompt_injection.as_ref());
            super::prompt_injection::combine_prefixes(
                &resolved.user_prefix,
                request.input.injected_prefix.as_deref(),
            )
        } else {
            None
        };
        Item::User {
            text: request.input.text,
            files: request.input.files,
            injected_prefix: effective_prefix,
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
    if let Some(card) = reference {
        card.bind(db, &run, &request.request_id).await?;
    }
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
        self.submit_with_reference(chat_id, request, None).await
    }

    pub(crate) async fn submit_with_reference(
        &self, chat_id: &str, request: Submission, reference: Option<CommitmentRef>,
    ) -> Result<Run> {
        let mut tx = self.write().await?;
        let chat = require_chat(&mut tx, chat_id).await?;
        let run = insert_run(&mut tx, &chat, None, true, false, request, reference.as_ref()).await?;
        self.commit(tx).await?;
        Ok(run)
    }

    pub async fn steer(&self, run_id: &str, request_id: &str, input: Input) -> Result<Run> {
        self.steer_with_reference(run_id, request_id, input, None).await
    }

    pub(crate) async fn steer_with_reference(
        &self, run_id: &str, request_id: &str, input: Input, reference: Option<CommitmentRef>,
    ) -> Result<Run> {
        let mut tx = self.write().await?;
        let run = super::runs::require_run(&mut tx, run_id).await?;
        // A user's message belongs in a separate foreground turn. Steering
        // an assigned worker also hands the target back to the user on enqueue.
        let goal_worker = run.task_id.is_some() && sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM project_goal_turns WHERE worker_run=?)",
        ).bind(run_id).fetch_one(&mut *tx).await?;
        if run.project_goal_decision() || goal_worker {
            let chat = require_chat(&mut tx, &run.chat_id).await?;
            let request = Submission {
                request_id: request_id.to_owned(),
                input,
                model_id: None,
                effort: None,
                max_steps: None,
                step_budget: None,
            };
            let next = insert_run(&mut tx, &chat, None, true, false, request, reference.as_ref()).await?;
            self.commit(tx).await?;
            return Ok(next);
        }
        steer_inner(&mut tx, &run, request_id, input, true, reference.as_ref()).await?;
        self.commit(tx).await?;
        self.run(run_id).await
    }

    /// Apply a known rejection before another model call, including after restart.
    pub(crate) async fn apply_known_effort(
        &self, run: &Run, model: &Model, profile: &crate::provider::capabilities::Capabilities,
    ) -> Result<bool> {
        let Some(level) = run.effort.as_deref().or(model.spec.default_reasoning_level.as_deref()) else {
            return Ok(false);
        };
        if level == super::persistent::MODE && !model.spec.efforts.iter().any(|e| e == level) {
            return Err(Fault::invalid("当前模型未声明支持 Persistent，请刷新模型列表或切换推理档位。"));
        }
        if !profile.permits_effort(level) {
            return Err(Fault::invalid("selected reasoning effort is disabled"));
        }
        let Some(rejection) = profile.rejection(model.spec.wire, level) else { return Ok(false) };
        if let Some(to) = rejection.fallback_to.as_deref()
            && self.switch_rejected_effort(run, model, level, to).await?
        {
            return Ok(true);
        }
        Err(Fault::invalid(format!(
            "当前模型接口已明确拒绝推理档位 {level}。请更换档位，或在模型能力中重新检测。"
        )))
    }

    /// Retry this run once at a level explicitly accepted by the same endpoint.
    /// Leave chat defaults, capability overrides and explicit task requirements intact.
    pub(crate) async fn retry_rejected_effort(
        &self,
        run: &Run,
        selected: &crate::provider::RegistryReply,
        configured_binding: &str,
        error: &Fault,
    ) -> Result<bool> {
        let attempted = &selected.model;
        let level = run
            .effort
            .as_deref()
            .or(attempted.spec.default_reasoning_level.as_deref());
        let Some(level) = level.filter(|_| error.effort_rejected) else { return Ok(false) };
        let fallback = error.effort_fallback.filter(|(from, _)| *from == level);
        let observation = crate::provider::capabilities::Observation {
            checked_at: now(), status: "failed".into(), rejected: true,
            detail: "The model endpoint rejected this reasoning effort.".into(),
            fallback_to: fallback.map(|(_, to)| to.to_owned()),
        };
        if let Err(cache_error) = self.record_probes(
            selected, configured_binding, [(format!("effort:{level}"), observation)].into(),
        ).await {
            // A stale connection or a failed cache write must not replace the
            // provider's diagnostic or switch a run onto a different binding.
            tracing::warn!(code = cache_error.code, "could not record reasoning effort rejection");
            return Ok(false);
        }
        let Some((from, to)) = fallback else { return Ok(false) };
        self.switch_rejected_effort(run, attempted, from, to).await
    }

    async fn switch_rejected_effort(
        &self, run: &Run, attempted: &Model, from: &str, to: &str,
    ) -> Result<bool> {
        let level = run.effort.as_deref().or(attempted.spec.default_reasoning_level.as_deref());
        if attempted.id != run.model_id
            || attempted.spec.wire != crate::provider::registry::Wire::Responses
            || (from, to) != ("ultra", "max")
            || level != Some(from)
            || !attempted.spec.efforts.iter().any(|e| e == to)
        {
            return Ok(false);
        }

        let mut tx = self.write().await?;
        let current = super::runs::require_run(&mut tx, &run.id).await?;
        if current.cancel_requested
            || current.state != "running"
            || current.model_id != run.model_id
            || current.effort != run.effort
            || current.steps != run.steps
        {
            // The outer turn loop will observe a concurrent stop or model switch.
            return Ok(true);
        }
        let requirements = selection::task_requirements(&mut tx, run.task_id.as_deref()).await?;
        if requirements.iter().any(|r| r.starts_with("effort:")) {
            return Ok(false);
        }
        let model =
            match selection::choose(&mut tx, &requirements, Some(&run.model_id), None, Some(to))
                .await
            {
                Ok(model) => model,
                Err(err) if matches!(err.code, "invalid_request" | "conflict") => return Ok(false),
                Err(err) => return Err(err),
            };
        if crate::provider::capabilities::read(&mut tx, &model).await?.rejection(attempted.spec.wire, to).is_some()
            || model.key_epoch != attempted.key_epoch
            || model.spec.wire != attempted.spec.wire
            || model.spec.model != attempted.spec.model
            || model.spec.url != attempted.spec.url
        {
            return Ok(false);
        }
        record_model_selection(&mut tx, run, &run.model_id, Some(to), Some(from)).await?;
        self.commit(tx).await?;
        Ok(true)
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
}

pub(crate) async fn steer(
    db: &mut SqliteConnection,
    run: &Run,
    request_id: &str,
    input: Input,
    user_authored: bool,
) -> Result<()> {
    steer_inner(db, run, request_id, input, user_authored, None).await
}

async fn steer_inner(
    db: &mut SqliteConnection,
    run: &Run,
    request_id: &str,
    input: Input,
    user_authored: bool,
    reference: Option<&CommitmentRef>,
) -> Result<()> {
    if run.project_goal_decision() {
        return Err(Fault::conflict("请单独发起一轮对话，不能向负责人的后台检查插入指令"));
    }
    nonempty(request_id, 160, "request_id")?;
    let item = if user_authored {
        let chat = require_chat(&mut *db, &run.chat_id).await?;
        let global = super::prompt_injection::read_settings(&mut *db).await?;
        let effective_prefix = if global.developer_mode {
            let resolved = global.resolve_for_chat(chat.settings.prompt_injection.as_ref());
            super::prompt_injection::combine_prefixes(
                &resolved.user_prefix,
                input.injected_prefix.as_deref(),
            )
        } else {
            None
        };
        Item::User {
            text: input.text.clone(),
            files: input.files.clone(),
            injected_prefix: effective_prefix,
        }
    } else {
        Item::from(input.clone())
    };
    let text = serde_json::to_string(&item)?;
    let existing: Option<(String, Option<String>, Option<String>)> =
        sqlx::query_as("SELECT item,deleted_item_hash,commitment_ref FROM inputs WHERE run_id=? AND request_key=?")
            .bind(&run.id)
            .bind(request_id)
            .fetch_optional(&mut *db)
            .await?;
    if let Some((existing, deleted, previous_ref)) = existing {
        if previous_ref != reference.map(serde_json::to_string).transpose()?
            || deleted.as_deref().map_or(text != existing, |hash| digest(text.as_bytes()) != hash) {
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
    if let Some(card) = reference {
        card.bind(db, run, request_id).await?;
    }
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
    record_model_selection(db, run, model_id, effort, None).await?;
    if run.model_id != model_id {
        bind_plan_run(db, &run.id).await?;
    }
    Ok(())
}

async fn record_model_selection(
    db: &mut SqliteConnection,
    run: &Run,
    model_id: &str,
    effort: Option<&str>,
    fallback_from: Option<&str>,
) -> Result<()> {
    if run.rest_until.is_some() {
        super::persistent::wake(db, run, "model_changed").await?;
    }
    if effort != Some(super::persistent::MODE) && (run.up_next.is_some() || run.result_ready) {
        sqlx::query("UPDATE runs SET up_next=NULL,result_ready=0 WHERE id=?")
            .bind(&run.id).execute(&mut *db).await?;
    }
    sqlx::query("UPDATE runs SET model_id=?,effort=?,updated_at=? WHERE id=?")
        .bind(model_id)
        .bind(effort)
        .bind(now())
        .bind(&run.id)
        .execute(&mut *db)
        .await?;
    let mut data = json!({"model_id":model_id,"effort":effort});
    if let Some(from) = fallback_from {
        data["fallback_from"] = json!(from);
    }
    super::events::run_event(db, run, "run.model_selected", data).await?;
    Ok(())
}

#[cfg(test)]
#[tokio::test]
async fn stale_capability_binding_does_not_mask_an_upstream_rejection() -> anyhow::Result<()> {
    let (_dir, store) = super::regressions::fresh().await?;
    let mut prompt = super::regressions::prompt("stale", "test");
    prompt.effort = Some("high".into());
    store.submit("top", prompt).await?;
    let run = super::regressions::claim(&store).await?;
    let selected = store.resolve_model(&reqwest::Client::new(), &run.model_id).await?;
    let original = store.model_profile(&selected.model).await?;
    let mut changed = selected.model.spec.clone();
    changed.url = "http://127.0.0.1:10/v1".into();
    store.save_model(Some(&run.model_id), serde_json::from_value(json!({"spec":changed}))?).await?;
    let mut error = Fault::upstream("original provider rejection");
    error.effort_rejected = true;
    assert!(!store.retry_rejected_effort(&run, &selected, &original.binding, &error).await?);
    assert!(store.capabilities(&run.model_id).await?.checks.is_empty());
    Ok(())
}
