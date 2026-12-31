use super::{
    NewChat, Store,
    chats::insert_chat,
    events::event,
    paging::{Cursor, Page},
    requests::{Submission, insert_submission},
    require_chat,
};
use crate::agents::{DelegationTarget, Tier};
use crate::error::{Fault, Result};
use crate::orchestration::TaskKind;
use crate::types::{Decision, Input, Permissions, Run, digest, id, nonempty, now};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::json;
use sqlx::SqliteConnection;
use std::collections::HashSet;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TaskCheck {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub command: String,
}

impl TaskCheck {
    pub fn from_command(command: String) -> Self {
        Self {
            id: String::new(),
            label: None,
            command,
        }
    }

    pub fn display_summary(&self) -> String {
        match self.label.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(label) => format!("[{}] {}: {}", self.id, label, self.command),
            None if !self.id.is_empty() => format!("[{}] {}", self.id, self.command),
            None => self.command.clone(),
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RawTaskCheck {
    Command(String),
    Structured {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        label: Option<String>,
        command: String,
    },
}

impl<'de> Deserialize<'de> for TaskCheck {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        match RawTaskCheck::deserialize(deserializer)? {
            RawTaskCheck::Command(command) => Ok(Self::from_command(command)),
            RawTaskCheck::Structured { id, label, command } => Ok(Self {
                id: id.unwrap_or_default(),
                label,
                command,
            }),
        }
    }
}

fn normalize_checks(checks: &mut [TaskCheck]) -> Result<()> {
    let mut used = HashSet::new();
    for check in checks.iter_mut() {
        check.id = check.id.trim().to_owned();
        check.command = check.command.trim().to_owned();
        check.label = check
            .label
            .take()
            .map(|l| l.trim().to_owned())
            .filter(|l| !l.is_empty());
        if !check.id.is_empty() {
            validate_check_id(&check.id)?;
            if !used.insert(check.id.clone()) {
                return Err(Fault::invalid(format!(
                    "duplicate check id: {}",
                    check.id
                )));
            }
        }
    }
    let mut next_idx = 1usize;
    for check in checks.iter_mut() {
        if check.id.is_empty() {
            loop {
                let candidate = format!("check-{next_idx}");
                next_idx += 1;
                if used.insert(candidate.clone()) {
                    check.id = candidate;
                    break;
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn validate_check_id(value: &str) -> Result<()> {
    nonempty(value, 64, "check_id")?;
    if !value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(Fault::invalid(
            "check_id may only contain ASCII letters, digits, '-', '_' or '.'",
        ));
    }
    Ok(())
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TaskSpec {
    pub request_id: String,
    pub title: String,
    pub brief: String,
    pub target_chat_id: Option<String>,
    pub project_id: Option<String>,
    pub model_id: Option<String>,
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_tier: Option<DelegationTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_intensity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_precision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_kind: Option<TaskKind>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_round: Option<u8>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub high_risk_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_extra_review_round: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub required_capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub criteria: Vec<String>,
    #[serde(default)]
    pub checks: Vec<TaskCheck>,
    #[serde(default)]
    pub artifacts: Vec<String>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolation: Option<String>,
    /// Shorthand CLI selector (e.g. `"claude"`, `"codex"`, `"gemini"`, `"opencode"`,
    /// `"aider"`, `"qwen"`, `"kilo"`, `"cline"`, `"copilot"`, `"amp"`, `"droid"`, `"vibe"`,
    /// `"goose"`, `"kimi"`, or a registered worker's name/ID). Resolved into `acp_worker_id`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acp_worker_id: Option<String>,
    /// Lightweight conversational follow-up (auto-settles on turn end with visible replies,
    /// no mandatory `review_task` ceremony unless explicit `checks`/`artifacts` are set).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lightweight: bool,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct Task {
    pub id: String,
    pub source_chat_id: String,
    pub target_chat_id: String,
    pub parent_task_id: Option<String>,
    pub supervisor_run_id: Option<String>,
    #[sqlx(json)]
    pub spec: TaskSpec,
    pub state: String,
    pub active_run_id: Option<String>,
    pub run_state: Option<String>,
    pub run_model_id: Option<String>,
    pub run_effort: Option<String>,
    pub result_message_seq: Option<i64>,
    pub result_excerpt: Option<String>,
    pub blocked_dependencies: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

pub(super) async fn require_task(db: &mut SqliteConnection, id: &str) -> Result<Task> {
    sqlx::query_as("SELECT * FROM task_records WHERE id=?")
        .bind(id)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| Fault::missing("task"))
}

impl Store {
    pub async fn task(&self, id: &str) -> Result<Task> {
        require_task(&mut *self.pool.acquire().await?, id).await
    }

    pub async fn tasks(
        &self,
        chat: Option<&str>,
        state: Option<&str>,
        cursor: Option<&str>,
        limit: i64,
    ) -> Result<Page<Task>> {
        let key = Cursor::decode(cursor)?;
        let limit = limit.clamp(1, 300);
        let rows = sqlx::query_as(
            "SELECT * FROM task_records WHERE (? IS NULL OR source_chat_id=? OR target_chat_id=?)
             AND (? IS NULL OR state=? OR (?='blocked' AND blocked_dependencies>0 AND state='open'))
             AND (? IS NULL OR (-updated_at,id) > (?,?))
             ORDER BY updated_at DESC,id LIMIT ?",
        )
        .bind(chat)
        .bind(chat)
        .bind(chat)
        .bind(state)
        .bind(state)
        .bind(state)
        .bind(cursor)
        .bind(key.as_ref().map(|key| key.1))
        .bind(key.as_ref().map(|key| key.2.as_str()))
        .bind(limit + 1)
        .fetch_all(&self.pool)
        .await?;
        Page::from_rows(rows, limit, |row: &Task| {
            Cursor(0, -row.updated_at, row.id.clone())
        })
    }

    /// Keep active assignments reachable even if more than a page of other
    /// tasks finished since their last update. The cursor is still the end of
    /// the regular first page so older history can be loaded without gaps.
    pub(crate) async fn monitor_tasks(&self, limit: i64) -> Result<Page<Task>> {
        let mut page = self.tasks(None, None, None, limit).await?;
        if page.next_cursor.is_some() {
            let active: Vec<Task> = sqlx::query_as(
                "SELECT * FROM task_records WHERE active_run_id IN (
                     SELECT id FROM runs WHERE task_id IS NOT NULL
                       AND state NOT IN ('succeeded','failed','cancelled')
                 ) ORDER BY updated_at DESC,id",
            )
            .fetch_all(&self.pool)
            .await?;
            let known: HashSet<_> = page.rows.iter().map(|t| t.id.clone()).collect();
            page.rows.extend(active.into_iter().filter(|t| !known.contains(&t.id)));
        }
        Ok(page)
    }

    pub async fn task_runs(&self, task: &str, before: Option<i64>, limit: i64) -> Result<Vec<Run>> {
        self.task(task).await?;
        Ok(
            sqlx::query_as(
                "SELECT * FROM runs WHERE task_id=? AND seq<? ORDER BY seq DESC LIMIT ?",
            )
            .bind(task)
            .bind(before.unwrap_or(i64::MAX))
            .bind(limit.clamp(1, 100))
            .fetch_all(&self.pool)
            .await?,
        )
    }

    pub async fn delegate(
        &self,
        source: &str,
        actor: Option<&Run>,
        spec: TaskSpec,
    ) -> Result<Task> {
        self.delegate_bound(source, actor, spec, None).await
    }

    pub(crate) async fn delegate_bound(
        &self,
        source: &str,
        actor: Option<&Run>,
        mut spec: TaskSpec,
        binding: Option<&super::commitments::dispatch::Binding>,
    ) -> Result<Task> {
        if binding.is_some() && (spec.acp_worker_id.is_some() || spec.cli.is_some()) {
            return Err(Fault::invalid("use a local worker for tracked dispatches"));
        }
        // Resolve shorthand `cli` (e.g. "claude", "gemini", "opencode", "aider") or non-UUID
        // worker reference before acquiring the SQLite write lock (may auto-register detected CLI).
        let requested_cli = spec
            .cli
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if spec.acp_worker_id.is_none()
            && let Some(cli_ref) = requested_cli.as_deref()
        {
            let worker = self.resolve_cli_worker_ref(cli_ref).await?;
            spec.acp_worker_id = Some(worker.id);
        } else if let Some(raw_ref) = spec
            .acp_worker_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
        {
            let worker = self.resolve_cli_worker_ref(&raw_ref).await?;
            spec.acp_worker_id = Some(worker.id);
        }
        let mut tx = self.write().await?;
        let full_access = super::permissions::full_access(&mut tx).await?;
        validate(&spec, full_access)?;
        if spec.task_kind.is_some_and(TaskKind::enforces_read_only) {
            spec.read_only = true;
        }
        if spec.task_kind == Some(TaskKind::CodeReview) && spec.review_round.is_none() {
            spec.review_round = Some(1);
        }
        spec.artifacts = spec
            .artifacts
            .iter()
            .map(|path| crate::files::paths::relative(path))
            .collect::<Result<Vec<_>>>()?;
        let hash = match binding {
            None => digest(&serde_json::to_vec(&spec)?),
            Some(link) => digest(&serde_json::to_vec(&(&spec, link))?),
        };
        let parent = require_chat(&mut tx, source).await?;
        let old: Option<(String, String)> = sqlx::query_as(
            "SELECT id,request_hash FROM tasks WHERE source_chat_id=? AND request_key=?",
        )
        .bind(source)
        .bind(&spec.request_id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((id, old_hash)) = old {
            if hash != old_hash {
                return Err(Fault::conflict(
                    "request_id already represents a different task",
                ));
            }
            return require_task(&mut tx, &id).await;
        }
        let tier = Tier::of(&parent);
        let can_spawn_worker = tier == Tier::Quick
            && parent.kind != "agent"
            && spec.target_tier.unwrap_or_default() == DelegationTarget::Worker;
        if !tier.supervises() && !can_spawn_worker && !full_access {
            return Err(Fault::invalid(
                "only a coordinator or manager can delegate work",
            ));
        }
        if let Some(run) = actor {
            if run.chat_id != parent.id {
                return Err(Fault::invalid("the run belongs to a different supervisor"));
            }
            super::effects::assert_active(&mut tx, run).await?;
            super::project_goals::reserve_dispatch(&mut tx, run, &spec).await?;
        }
        if let Some(worker_id) = &spec.acp_worker_id {
            let enabled: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM acp_workers WHERE id=? AND enabled=1)")
                .bind(worker_id).fetch_one(&mut *tx).await?;
            if !enabled {
                return Err(Fault::missing("enabled ACP worker"));
            }
        }
        if let Some(reference) = &spec.project_id {
            spec.project_id = Some(super::projects::resolve_project_id(&mut tx, reference).await?);
        }
        let requested = match &spec.target_chat_id {
            Some(id) => {
                super::project_goals::check_worker_chat(&mut tx, id).await?;
                Some(require_chat(&mut tx, id).await?)
            },
            None => None,
        };
        if let (Some(project), Some(target)) = (&spec.project_id, &requested)
            && target.project_id.as_ref() != Some(project)
        {
            return Err(Fault::invalid("target chat is in a different project"));
        }
        let project = spec
            .project_id
            .clone()
            .or_else(|| {
                requested
                    .as_ref()
                    .and_then(|target| target.project_id.clone())
            })
            .or_else(|| parent.project_id.clone());
        if !full_access && matches!(tier, Tier::Manager | Tier::Quick) && project != parent.project_id {
            return Err(Fault::invalid("send project work to its Subwake manager"));
        }
        let orchestration = crate::orchestration::read_global(&mut tx).await?;
        if spec.task_kind == Some(TaskKind::CodeReview)
            && orchestration.enabled
            && orchestration.review_gate.enabled
            && spec.review_round.unwrap_or(1) > orchestration.review_gate.max_rounds
        {
            if !spec.allow_extra_review_round {
                return Err(Fault::conflict(format!(
                    "code review reached the configured cap of {} rounds. Request user approval with allow_extra_review_round=true",
                    orchestration.review_gate.max_rounds
                )));
            }
            if let Some(actor) = actor {
                super::review_override::require_grant(
                    &mut tx, actor, spec.request_id.strip_prefix("tool:"), None, i64::from(spec.review_round.unwrap_or(1)),
                ).await?;
            }
        }
        let routes_to_manager = project.is_some()
            && spec.acp_worker_id.is_none()
            && if full_access {
                requested.is_none()
                    && (spec.target_tier == Some(DelegationTarget::Manager)
                        || (tier == Tier::Coordinator
                            && spec.target_tier.is_none()
                            && !spec.read_only))
            } else {
                tier == Tier::Coordinator
                    && !(spec.read_only && spec.target_tier != Some(DelegationTarget::Manager))
            };
        let target = if routes_to_manager {
            let settings = child_settings(&mut tx, &parent, spec.role_id.as_deref(), None).await?;
            spec.project_id = project.clone();
            spec.target_tier = Some(DelegationTarget::Manager);
            let chat = super::projects::project_manager(
                &mut tx,
                NewChat {
                    project_id: project,
                    settings,
                    ..NewChat::default()
                },
                Some(&parent),
            )
            .await?;
            spec.target_chat_id.clone_from(&Some(chat.id.clone()));
            chat
        } else if let Some(target) = requested {
            let target_tier = Tier::of(&target);
            if target.id == parent.id || !matches!(target_tier, Tier::Manager | Tier::Worker) {
                return Err(Fault::invalid("choose another manager or worker chat"));
            }
            if spec
                .target_tier
                .is_some_and(|requested| requested.tier() != target_tier)
            {
                return Err(Fault::invalid("the target chat has a different tier"));
            }
            if !full_access && matches!(tier, Tier::Manager | Tier::Quick)
                && (target_tier != Tier::Worker || target.parent_id.as_deref() != Some(source))
            {
                return Err(Fault::invalid("a manager can message its own worker chats"));
            }
            target
        } else {
            let target_tier = spec.target_tier.unwrap_or_default();
            if !full_access && matches!(tier, Tier::Manager | Tier::Quick) && target_tier != DelegationTarget::Worker {
                return Err(Fault::invalid("only the coordinator can start a manager"));
            }
            let ceiling = read_only_ceiling(spec.task_kind, spec.read_only);
            let mut settings =
                child_settings(&mut tx, &parent, spec.role_id.as_deref(), ceiling).await?;
            apply_worker_runtime_mode(&mut settings, &parent, project.as_deref(), &spec);
            if actor.is_some_and(Run::project_goal_decision) {
                settings.acp_worker_id = None;
                // The evidence collector consumes run_command and publish_artifact.
                if !spec.checks.is_empty() || !spec.artifacts.is_empty() {
                    settings.agent_mode = Some("subwake".into());
                }
            }
            insert_chat(
                &mut tx,
                NewChat {
                    title: Some(spec.title.clone()),
                    project_id: project,
                    settings,
                    mode: super::ChatMode::Workspace,
                },
                Some((&parent, target_tier)),
            )
            .await?
        };
        if full_access {
            let cycle: bool = sqlx::query_scalar(
                "WITH RECURSIVE ancestors(id,source_chat_id,parent_task_id) AS (
                    SELECT id,source_chat_id,parent_task_id FROM tasks WHERE id=?
                    UNION SELECT t.id,t.source_chat_id,t.parent_task_id FROM tasks t JOIN ancestors a ON t.id=a.parent_task_id)
                 SELECT ?=? OR EXISTS(SELECT 1 FROM ancestors WHERE source_chat_id=?)"
            ).bind(actor.and_then(|a| a.task_id.as_deref())).bind(source).bind(&target.id)
                .bind(&target.id).fetch_one(&mut *tx).await?;
            if cycle {
                return Err(Fault::invalid(
                    "cannot delegate back to the same chat or an assigning ancestor",
                ));
            }
        }
        if let Some(role) = &spec.role_id
            && target.settings.role_id.as_ref() != Some(role)
        {
            return Err(Fault::invalid(
                "assign the role to the target chat before delegation",
            ));
        }
        for dependency in &spec.depends_on {
            let prior = require_task(&mut tx, dependency).await?;
            if prior.source_chat_id != source {
                return Err(Fault::invalid(
                    "prerequisites must belong to the source chat",
                ));
            }
        }
        let role =
            crate::extensions::roles::optional(&mut tx, target.settings.role_id.as_deref()).await?;
        let role_selects_model = role
            .as_ref()
            .is_some_and(|r| r.model_id.is_some() || r.model_hint.is_some());
        if let Some(role) = role {
            for check in role.completion_checks {
                if !spec
                    .checks
                    .iter()
                    .any(|existing| existing.command.trim() == check.trim())
                {
                    spec.checks.push(TaskCheck::from_command(check));
                }
            }
            validate(&spec, full_access)?;
        }
        normalize_checks(&mut spec.checks)?;
        validate(&spec, full_access)?;
        if target.project_id.is_none() && (!spec.artifacts.is_empty() || !spec.checks.is_empty()) {
            return Err(Fault::invalid(
                "checks and artifacts require a project workspace",
            ));
        }
        let parent_task = match actor.and_then(|a| a.task_id.as_deref()) {
            Some(parent_id) => Some(require_task(&mut tx, parent_id).await?),
            None => None,
        };
        let global_intensity = crate::intensity::read_global(&mut tx).await?;
        let inherited_intensity = global_intensity.resolve(
            parent_task
                .as_ref()
                .and_then(|t| t.spec.model_intensity.as_deref()),
            parent_task
                .as_ref()
                .and_then(|t| t.spec.task_precision.as_deref()),
            &parent.settings,
        );
        if spec
            .model_intensity
            .as_deref()
            .is_none_or(|v| v.trim().is_empty())
        {
            spec.model_intensity = Some(inherited_intensity.model.as_str().to_owned());
        } else if let Some(parsed) =
            crate::intensity::ModelIntensity::parse_optional(spec.model_intensity.as_deref())?
        {
            spec.model_intensity = Some(parsed.as_str().to_owned());
        }
        if spec
            .task_precision
            .as_deref()
            .is_none_or(|v| v.trim().is_empty())
        {
            spec.task_precision = Some(inherited_intensity.precision.as_str().to_owned());
        } else if let Some(parsed) =
            crate::intensity::TaskPrecision::parse_optional(spec.task_precision.as_deref())?
        {
            spec.task_precision = Some(parsed.as_str().to_owned());
        }
        let identifier = id();
        sqlx::query("INSERT INTO tasks(id,source_chat_id,target_chat_id,parent_task_id,supervisor_run_id,request_key,request_hash,spec,state,
            created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'open',?,?)").bind(&identifier)
            .bind(source).bind(&target.id).bind(actor.and_then(|a| a.task_id.as_deref()))
            .bind(actor.map(|a| a.id.as_str()))
            .bind(&spec.request_id).bind(hash).bind(serde_json::to_string(&spec)?)
            .bind(now()).bind(now()).execute(&mut *tx).await?;
        for dependency in &spec.depends_on {
            sqlx::query(
                "INSERT OR IGNORE INTO task_dependencies(task_id,prerequisite) VALUES(?,?)",
            )
            .bind(&identifier)
            .bind(dependency)
            .execute(&mut *tx)
            .await?;
        }
        let criteria_block = if spec.criteria.is_empty() {
            String::new()
        } else {
            format!("\n\n验收说明\n{}", spec.criteria.join("\n"))
        };
        let checks_block = if spec.checks.is_empty() {
            String::new()
        } else {
            format!(
                "\n\n验收命令（请在 run_command 中原样执行登记的命令，并传入对应 check_id）\n{}",
                spec.checks
                    .iter()
                    .map(TaskCheck::display_summary)
                    .collect::<Vec<_>>()
                    .join("\n")
            )
        };
        let kind_banner = spec
            .task_kind
            .map(|kind| {
                let ro = if spec.read_only { " · 只读" } else { "" };
                let round = if kind == TaskKind::CodeReview {
                    format!(
                        " · 第 {}/{} 轮",
                        spec.review_round.unwrap_or(1),
                        orchestration.review_gate.max_rounds
                    )
                } else {
                    String::new()
                };
                format!(" [模式：{}{ro}{round}]", kind.label_zh())
            })
            .unwrap_or_default();
        let description = if spec.lightweight {
            spec.brief.clone()
        } else {
            format!(
                "任务 {identifier}{kind_banner}\n{}\n\n{}{criteria_block}{checks_block}\n\n交付物\n{}",
                spec.title,
                spec.brief,
                spec.artifacts.join("\n")
            )
        };
        // Consult specialist orchestration role bindings when task_kind is set and caller
        // did not pin an explicit model or role.
        let models: Vec<_> = crate::provider::registry::select_models(&mut tx)
            .await?
            .into_iter()
            .filter(|m| !m.spec.paused)
            .collect();
        let routed = spec.task_kind.map(|kind| {
            crate::orchestration::resolve_task_route(
                &orchestration,
                &models,
                kind,
                &spec.high_risk_paths,
                &spec.brief,
            )
        });
        let routed_model_id = if spec.model_id.is_none()
            && !role_selects_model
            && (spec.target_chat_id.is_none() || target.settings.model_id.is_none())
        {
            routed.as_ref().and_then(|r| r.model_id.clone())
        } else {
            None
        };
        // A new child inherits the parent's settings. Its automatic assignment can use
        // the ranked catalog, while an explicitly configured target or role keeps its model.
        let ranked = if spec.model_id.is_none()
            && routed_model_id.is_none()
            && !role_selects_model
            && (spec.target_chat_id.is_none() || target.settings.model_id.is_none())
        {
            crate::provider::capabilities::selection::preferred_task_model(
                &mut tx,
                &spec.required_capabilities,
                spec.effort.as_deref().or(target.settings.effort.as_deref()),
            )
            .await?
        } else {
            None
        };
        let chosen_model_id = spec.model_id.or(routed_model_id.clone()).or(ranked.clone()).or_else(|| {
            actor.map(|r| r.model_id.clone()).filter(|_| {
                target.settings.model_id.is_none()
                    && target.settings.role_id.is_none()
                    && spec.required_capabilities.is_empty()
            })
        });
        let review_auto_effort = if spec.effort.is_none()
            && spec.task_kind == Some(TaskKind::CodeReview)
        {
            let is_high_risk = routed
                .as_ref()
                .is_some_and(|r| !r.high_risk_matches.is_empty());
            let effective_model_id = chosen_model_id
                .as_deref()
                .or(target.settings.model_id.as_deref());
            effective_model_id
                .and_then(|mid| models.iter().find(|m| m.id == mid))
                .and_then(|m| {
                    crate::orchestration::select_compatible_review_effort(
                        &orchestration,
                        m,
                        is_high_risk,
                    )
                })
        } else {
            None
        };
        // A specialist route already includes the reviewer's configured effort
        // and any high-risk escalation. Use the generic gate only as a fallback.
        let effort = spec
            .effort
            .or_else(|| {
                if routed_model_id.is_some() {
                    routed.as_ref().and_then(|r| r.effort.clone())
                } else {
                    None
                }
            })
            .or(review_auto_effort)
            .or_else(|| ranked.as_ref().and(target.settings.effort.clone()));
        let parent_hop = actor.map_or(0, |a| a.hop_count);
        let child_hop = if actor.is_some() { parent_hop + 1 } else { 0 };
        if child_hop > super::responsibilities::MAX_WAKEUP_HOPS {
            // Return the failure to the owning local follow-up. Do not publish
            // it as a global notice or commit the partially prepared task.
            let local_only = match actor {
                Some(parent) => crate::im_channels::local_delivery_in(&mut tx, &parent.id).await?,
                None => false,
            };
            if binding.is_some() || local_only {
                return Err(Fault::conflict(format!(
                    "delegation hop limit exceeded ({child_hop} > {})",
                    super::responsibilities::MAX_WAKEUP_HOPS
                )));
            }
            let notice_text = format!(
                "任务委派「{}」触发自激熔断：当前连续唤醒跳数达到 {}（上限 {}），已阻止继续嵌套委派。",
                spec.title,
                child_hop,
                super::responsibilities::MAX_WAKEUP_HOPS
            );
            sqlx::query(
                "INSERT INTO agent_notices(id,dedupe_key,kind,title,text,about,chat_id,run_id,acknowledged,created_at,updated_at)
                 VALUES(?,?, 'notice', '连续委派跳数触发熔断', ?, ?, ?, ?, 0, ?, ?)
                 ON CONFLICT(dedupe_key) DO UPDATE SET text=excluded.text, acknowledged=0, updated_at=excluded.updated_at",
            )
            .bind(id())
            .bind(format!("hop_breaker:delegate:{source}"))
            .bind(&notice_text)
            .bind(&spec.title)
            .bind(source)
            .bind(actor.map(|a| a.id.as_str()))
            .bind(now())
            .bind(now())
            .execute(&mut *tx)
            .await?;
            self.commit(tx).await?;
            return Err(Fault::conflict(format!(
                "delegation hop limit exceeded ({child_hop} > {}); circuit breaker triggered",
                super::responsibilities::MAX_WAKEUP_HOPS
            )));
        }
        let run = insert_submission(
            &mut tx,
            &target,
            Some(&identifier),
            actor.is_none(),
            Submission {
                request_id: format!("task:{identifier}"),
                input: Input {
                    text: description,
                    files: vec![],
                    injected_prefix: None,
                },
                model_id: chosen_model_id,
                effort,
                max_steps: None,
                step_budget: actor.is_some_and(Run::project_goal_decision).then_some(64),
            },
        )
        .await?;
        let wakeup_cause = json!({
            "trigger_rule": "delegation",
            "cause": spec.task_kind.map(TaskKind::as_str).unwrap_or("task"),
            "task_id": identifier,
            "parent_run_id": actor.map(|a| a.id.as_str()),
            "source_chat_id": source,
            "hop_count": child_hop,
        })
        .to_string();
        sqlx::query("UPDATE runs SET hop_count=?, wakeup_cause=? WHERE id=?")
            .bind(child_hop)
            .bind(&wakeup_cause)
            .bind(&run.id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE tasks SET active_run_id=? WHERE id=?")
            .bind(&run.id)
            .bind(&identifier)
            .execute(&mut *tx)
            .await?;
        if let Some(binding) = binding {
            let actor = actor.ok_or_else(|| Fault::invalid("a coordinator run is required"))?;
            let call_id = spec.request_id.strip_prefix("tool:")
                .ok_or_else(|| Fault::invalid("missing internal dispatch call"))?;
            let receiver = super::commitments::dispatch::Recipient {
                run: &run, task_id: &identifier, request_key: &format!("task:{identifier}"),
                forwarded_verbatim: false,
            };
            binding.bind(&mut tx, actor, call_id, receiver).await?;
        }
        let isolated = spec.isolation.as_deref() == Some("worktree");
        if isolated {
            let project_id = target.project_id.as_deref().filter(|_| target.kind == "agent")
                .ok_or_else(|| Fault::invalid("worktree isolation requires a project execution worker"))?;
            let root = self.project_root(project_id).await?;
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM tasks WHERE target_chat_id=? AND id<>?)"
            ).bind(&target.id).bind(&identifier).fetch_one(&mut *tx).await?;
            if exists {
                return Err(Fault::conflict("assign a new worker chat for a new isolated worktree"));
            }
            let (path, branch) = crate::files::worktree::layout(&self.root, &identifier);
            sqlx::query("INSERT INTO task_worktrees(task_id,project_root,worktree_path,branch_name,base_commit,state,created_at,updated_at)
                VALUES(?,?,?,?,'','provisioning',?,?)")
                .bind(&identifier).bind(root.to_string_lossy().as_ref())
                .bind(path.to_string_lossy().as_ref()).bind(branch)
                .bind(now()).bind(now()).execute(&mut *tx).await?;
        }
        if let Some(parent) = actor {
            super::project_goals::bind_worker(&mut tx, parent, &identifier, &run, child_hop).await?;
        }
        super::supervision::report_failed_dependencies(&mut tx, &identifier).await?;
        event(
            &mut tx,
            "task.dispatched",
            Some(source),
            Some(&run.id),
            Some(&identifier),
            json!({
                "target_chat_id": target.id,
                "task_kind": spec.task_kind.map(TaskKind::as_str),
                "read_only": spec.read_only,
            }),
        )
        .await?;
        self.commit(tx).await?;
        if isolated && let Err(error) = self.workspace(&target).await {
            // Dispatch is committed. Surface the provisioning failure on the existing task;
            // the worker independently verifies its workspace before executing any tools.
            let mut tx = self.write().await?;
            event(&mut tx, "task.worktree_provision_failed", Some(&target.id), Some(&run.id),
                  Some(&identifier), json!({"error":error.message})).await?;
            self.commit(tx).await?;
        }
        self.task(&identifier).await
    }
}

fn read_only_ceiling(kind: Option<TaskKind>, read_only: bool) -> Option<Permissions> {
    let enforces_ro = read_only || kind.is_some_and(TaskKind::enforces_read_only);
    if !enforces_ro {
        return None;
    }
    let deny_shell = kind.is_some_and(TaskKind::denies_shell)
        || (read_only && kind != Some(TaskKind::CodeReview));
    Some(Permissions {
        write: Decision::Deny,
        shell: if deny_shell {
            Decision::Deny
        } else {
            Decision::Allow
        },
        mcp: Decision::Allow,
    })
}

pub(super) async fn child_settings(
    db: &mut SqliteConnection,
    parent: &crate::types::Chat,
    role: Option<&str>,
    extra_ceiling: Option<Permissions>,
) -> Result<crate::types::ChatSettings> {
    let mut settings = parent.settings.clone();
    if let Some(role) = role {
        crate::extensions::roles::get(db, role).await?;
        settings.role_id = Some(role.into());
        settings.model_id = None;
        settings.effort = None;
    }
    if let Some(ceiling) = extra_ceiling {
        settings.permission_ceiling = Some(match settings.permission_ceiling {
            Some(existing) => existing.restrict(&ceiling),
            None => ceiling,
        });
    }
    Ok(settings)
}

fn requires_subwake_native_tools(brief: &str) -> bool {
    let lower = brief.to_ascii_lowercase();
    lower.contains("computer_use_ultra") || lower.contains("agent_credentials")
}

/// Pin delegated workers that need Subwake-native desktop/credential/browser tools
/// (such as `computer_use_ultra` and `agent_credentials`) to `"subwake"` mode so
/// global `agent_architecture = "codex"` does not strip those tools.
/// Project coding workers without explicit Subwake-tool needs stay in default/Codex mode.
fn apply_worker_runtime_mode(
    settings: &mut crate::types::ChatSettings,
    parent: &crate::types::Chat,
    project: Option<&str>,
    spec: &TaskSpec,
) {
    let needs_native_tools = requires_subwake_native_tools(&spec.brief);
    let is_browser_research = spec.task_kind == Some(TaskKind::BrowserResearch);
    let is_coordinator_non_project =
        (parent.kind == "top" || parent.is_responsibility) && project.is_none();
    if let Some(worker_id) = &spec.acp_worker_id {
        settings.acp_worker_id = Some(worker_id.clone());
        settings.agent_mode = Some("subwake".into());
    }
    if settings.agent_mode.is_none()
        && (is_browser_research || is_coordinator_non_project || needs_native_tools)
    {
        settings.agent_mode = Some("subwake".into());
    }
    if cfg!(windows)
        && parent.kind == "top"
        && (is_browser_research
            || spec.brief.to_ascii_lowercase().contains("computer_use_ultra"))
        && !settings.plugins.iter().any(|p| p == crate::computer::ID)
    {
        settings.plugins.push(crate::computer::ID.to_owned());
    }
}

fn validate(spec: &TaskSpec, full_access: bool) -> Result<()> {
    nonempty(&spec.request_id, 160, "request_id")?;
    crate::intensity::ModelIntensity::parse_optional(spec.model_intensity.as_deref())?;
    crate::intensity::TaskPrecision::parse_optional(spec.task_precision.as_deref())?;
    crate::provider::capabilities::selection::validate_requirements(&spec.required_capabilities)?;
    nonempty(&spec.title, 256, "task title")?;
    nonempty(&spec.brief, 96 * 1024, "task brief")?;
    if let Some(round) = spec.review_round
        && !(1..=20).contains(&round)
    {
        return Err(Fault::invalid("review_round must be in 1..=20"));
    }
    if spec.high_risk_paths.len() > 32 {
        return Err(Fault::invalid("too many high_risk_paths"));
    }
    for path in &spec.high_risk_paths {
        nonempty(path, 256, "high_risk_path")?;
    }
    if !full_access && spec.task_kind.is_some_and(TaskKind::denies_shell) && !spec.checks.is_empty() {
        return Err(Fault::invalid(
            "read-only advisor tasks cannot require executable shell checks",
        ));
    }
    if spec.criteria.len() > 16
        || spec.checks.len() > 16
        || spec.artifacts.len() > 16
        || spec.depends_on.len() > 24
    {
        return Err(Fault::invalid(
            "too many criteria, checks, artifacts or dependencies",
        ));
    }
    for criterion in &spec.criteria {
        nonempty(criterion, 512, "acceptance criterion")?;
    }
    let mut seen_ids = HashSet::new();
    for check in &spec.checks {
        if !check.id.trim().is_empty() {
            validate_check_id(check.id.trim())?;
            if !seen_ids.insert(check.id.trim().to_owned()) {
                return Err(Fault::invalid(format!(
                    "duplicate check id: {}",
                    check.id.trim()
                )));
            }
        }
        if let Some(label) = &check.label
            && !label.trim().is_empty()
        {
            nonempty(label, 256, "check label")?;
        }
        nonempty(&check.command, 1024, "check command")?;
    }
    Ok(())
}

#[cfg(test)]
mod worker_mode_tests {
    use super::*;
    use crate::types::{Chat, ChatSettings};

    fn dummy_chat(kind: &str, project_id: Option<&str>, agent_mode: Option<&str>) -> Chat {
        Chat {
            id: kind.into(),
            kind: kind.into(),
            mode: "workspace".into(),
            title: kind.into(),
            project_id: project_id.map(str::to_owned),
            parent_id: None,
            depth: 0,
            read_seq: 0,
            history_revision: 0,
            archived: false,
            pinned: false,
            is_responsibility: false,
            settings: ChatSettings {
                agent_mode: agent_mode.map(str::to_owned),
                ..ChatSettings::default()
            },
            created_at: 0,
            updated_at: 0,
        }
    }

    fn dummy_spec(task_kind: Option<TaskKind>, brief: &str) -> TaskSpec {
        TaskSpec {
            request_id: "req-1".into(),
            title: "Task".into(),
            brief: brief.into(),
            target_chat_id: None,
            project_id: None,
            model_id: None,
            effort: None,
            target_tier: Some(DelegationTarget::Worker),
            role_id: None,
            model_intensity: None,
            task_precision: None,
            task_kind,
            read_only: false,
            review_round: None,
            high_risk_paths: vec![],
            allow_extra_review_round: false,
            required_capabilities: vec![],
            criteria: vec![],
            checks: vec![],
            artifacts: vec![],
            depends_on: vec![],
            isolation: None,
            cli: None,
            acp_worker_id: None,
            lightweight: false,
        }
    }

    #[test]
    fn browser_research_and_top_non_project_workers_pin_subwake_mode() {
        let top = dummy_chat("top", None, None);
        let mut settings = ChatSettings::default();
        let spec = dummy_spec(
            Some(TaskKind::BrowserResearch),
            "Inspect Canvas via computer_use_ultra in Microsoft Edge",
        );
        apply_worker_runtime_mode(&mut settings, &top, None, &spec);
        assert_eq!(settings.agent_mode.as_deref(), Some("subwake"));
        if cfg!(windows) {
            assert!(settings.plugins.iter().any(|p| p == crate::computer::ID));
        }

        // Plain non-project worker spawned from Coordinator also uses Subwake native runtime.
        let mut non_project_settings = ChatSettings::default();
        let plain_spec = dummy_spec(None, "Check desktop app status");
        apply_worker_runtime_mode(&mut non_project_settings, &top, None, &plain_spec);
        assert_eq!(non_project_settings.agent_mode.as_deref(), Some("subwake"));
    }

    #[test]
    fn project_coding_workers_keep_default_codex_mode_unless_native_tools_requested() {
        let manager = dummy_chat("project", Some("proj-1"), None);
        let mut coding_settings = ChatSettings::default();
        let coding_spec = dummy_spec(Some(TaskKind::Implementation), "Fix parser edge case");
        apply_worker_runtime_mode(&mut coding_settings, &manager, Some("proj-1"), &coding_spec);
        assert_eq!(coding_settings.agent_mode, None);

        let mut desktop_settings = ChatSettings::default();
        let desktop_spec = dummy_spec(
            Some(TaskKind::Implementation),
            "Verify login flow with computer_use_ultra and agent_credentials",
        );
        apply_worker_runtime_mode(&mut desktop_settings, &manager, Some("proj-1"), &desktop_spec);
        assert_eq!(desktop_settings.agent_mode.as_deref(), Some("subwake"));
    }

    #[test]
    fn explicit_parent_codex_mode_is_preserved() {
        let pinned_codex = dummy_chat("project", Some("proj-1"), Some("codex"));
        let mut settings = pinned_codex.settings.clone();
        let spec = dummy_spec(Some(TaskKind::BrowserResearch), "Research web docs");
        apply_worker_runtime_mode(&mut settings, &pinned_codex, Some("proj-1"), &spec);
        assert_eq!(settings.agent_mode.as_deref(), Some("codex"));
    }
}
