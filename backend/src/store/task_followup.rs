use super::{
    ChatMode, NewChat, Store,
    chats::insert_chat,
    commitments::dispatch::{Binding, Recipient, check_route},
    events::event,
    requests::{Submission, insert_submission, set_model, steer},
    require_chat,
    runs::require_run,
    tasks::{Task, TaskSpec, child_settings, require_task},
};
use crate::agents::Tier;
use crate::error::{Fault, Result};
use crate::orchestration::TaskKind;
use crate::types::{Input, Run, digest, id, nonempty, now};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::SqliteConnection;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChatFollowUp {
    pub chat_id: Option<String>,
    pub project_id: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    /// Omitted = forward once per destination. Explicit true requests a resend.
    pub forward_user_message: Option<bool>,
    pub title: Option<String>,
    #[serde(default)]
    pub new_chat: bool,
    pub model_id: Option<String>,
    pub effort: Option<String>,
    #[serde(default)]
    pub cli: Option<String>,
    #[serde(default)]
    pub acp_worker_id: Option<String>,
}

/// A report can wake the same supervisor run. Its previous user message is
/// still in history, so a run boundary alone cannot identify a new request.
/// Fortunately the receiver's enqueue receipt and the supervisor's successful
/// tool result share an internal call ID, even across a restart. The receipt's
/// accepted_after is a global messages.seq watermark taken inside enqueue.
async fn already_forwarded(
    db: &mut SqliteConnection,
    actor: &Run,
    destination: &str,
    source_seq: i64,
) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM calls c
            JOIN runs r ON r.id=json_extract(c.output,'$.run_id')
            JOIN inputs i ON i.run_id=r.id AND i.request_key='chat-followup:' || c.id
            WHERE c.run_id=? AND c.state='done' AND json_extract(c.call,'$.name')='follow_up_chat'
              AND json_extract(c.output,'$.ok')=1 AND json_extract(c.output,'$.forwarded_verbatim')=1
              AND r.chat_id=? AND i.accepted_after>=?
              AND i.user_authored=0 AND i.rewound=0 AND i.deleted_item_hash IS NULL
              AND (i.message_seq IS NOT NULL OR r.state NOT IN ('succeeded','failed','cancelled'))
        )",
    )
    .bind(&actor.id)
    .bind(destination)
    .bind(source_seq)
    .fetch_one(db)
    .await?)
}

/// Mechanical verbatim-passthrough resolver for Coordinator -> project chat routing.
/// Eliminates "telephone game" distortion and mid-layer scope narrowing:
/// - On a direct user turn with `forward_user_message == true`:
///   - If `text` is omitted OR `new_chat == true`, forwards the user's exact raw
///     message verbatim so the coding session inspects the real repo directly.
///   - Otherwise (continuing an existing chat with an added note), preserves the
///     user's verbatim message upfront followed by the note.
/// - If there is no new direct input for this destination, require a fresh note.
fn resolve_followup_text(
    origin_user_text: Option<&str>,
    note: Option<&str>,
    new_chat: bool,
    forward_user_message: bool,
) -> Result<(String, bool)> {
    let raw = origin_user_text.map(str::trim).filter(|s| !s.is_empty());
    let note = note.map(str::trim).filter(|s| !s.is_empty());
    match (raw, note) {
        (Some(raw), None) if forward_user_message => Ok((raw.to_owned(), true)),
        (Some(raw), Some(_)) if forward_user_message && new_chat => Ok((raw.to_owned(), true)),
        (Some(raw), Some(note)) if forward_user_message => {
            if note.contains(raw) {
                Ok((note.to_owned(), true))
            } else {
                Ok((format!("{raw}\n\n{note}"), true))
            }
        }
        (_, Some(note)) => Ok((note.to_owned(), false)),
        (_, None) => Err(Fault::invalid(
            "provide a follow-up note when there is no new user request to forward",
        )),
    }
}

impl Store {
    pub async fn continue_task(&self, id: &str, request: Submission) -> Result<Task> {
        let mut tx = self.write().await?;
        let task = require_task(&mut tx, id).await?;
        continue_task(&mut tx, &task, request, true).await?;
        self.commit(tx).await?;
        self.task(id).await
    }

    pub async fn follow_up_task(
        &self,
        actor: Option<&Run>,
        task_id: &str,
        request: Submission,
    ) -> Result<Run> {
        self.follow_up_task_with_options(actor, task_id, request, false)
            .await
    }

    pub async fn follow_up_task_with_options(
        &self,
        actor: Option<&Run>,
        task_id: &str,
        request: Submission,
        allow_extra_review_round: bool,
    ) -> Result<Run> {
        self.follow_up_task_bound(actor, task_id, request, allow_extra_review_round, None).await
    }

    pub(crate) async fn follow_up_task_bound(
        &self,
        actor: Option<&Run>,
        task_id: &str,
        request: Submission,
        allow_extra_review_round: bool,
        binding: Option<&Binding>,
    ) -> Result<Run> {
        nonempty(&request.request_id, 160, "request_id")?;
        let key = if actor.is_some() {
            format!("agent:{}", request.request_id)
        } else {
            format!("user:{}", request.request_id)
        };
        let hash = match binding {
            None => digest(&serde_json::to_vec(&(&request, allow_extra_review_round))?),
            Some(link) => digest(&serde_json::to_vec(&(&request, allow_extra_review_round, link))?),
        };
        let request_key = request.request_id.clone();
        let mut tx = self.write().await?;
        let mut task = require_task(&mut tx, task_id).await?;
        if sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM project_goal_turns WHERE task_id=?)")
            .bind(task_id).fetch_one(&mut *tx).await? {
            return Err(Fault::conflict("请在项目跟进中处理此任务，避免重复派工"));
        }
        let full_access = super::permissions::full_access(&mut tx).await?;
        if let Some(actor) = actor && !full_access {
            if task.source_chat_id != actor.chat_id {
                return Err(Fault::invalid("only the delegating chat can follow up"));
            }
            if actor.task_id.is_some() && actor.task_id != task.parent_task_id {
                return Err(Fault::invalid(
                    "a delegated run can follow up on its own child tasks",
                ));
            }
            let source = require_chat(&mut tx, &actor.chat_id).await?;
            let can_follow_up = Tier::of(&source).supervises()
                || (Tier::of(&source) == Tier::Quick && source.kind != "agent");
            if !can_follow_up {
                return Err(Fault::invalid(
                    "only a supervisor can message a delegated task",
                ));
            }
        }
        let cached: Option<(String, String)> = sqlx::query_as(
            "SELECT run_id,request_hash FROM task_followups WHERE task_id=? AND request_key=?",
        )
        .bind(task_id)
        .bind(&key)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((id, saved)) = cached {
            if hash != saved {
                return Err(Fault::conflict(
                    "request_id already represents different follow-up input",
                ));
            }
            return require_run(&mut tx, &id).await;
        }
        if let Some(actor) = actor {
            super::effects::assert_active(&mut tx, actor).await?;
            if !full_access && actor.chat_id == "top" && !task.spec.read_only {
                let target = require_chat(&mut tx, &task.target_chat_id).await?;
                if let Some(project) = &target.project_id {
                    let manager: Option<String> =
                        sqlx::query_scalar("SELECT manager_chat_id FROM projects WHERE id=?")
                            .bind(project)
                            .fetch_one(&mut *tx)
                            .await?;
                    if manager.as_deref() != Some(&target.id) {
                        return Err(Fault::invalid(format!(
                            "send project follow-ups to its Subwake manager using delegate_task with project_id={project}"
                        )));
                    }
                }
            }
            if actor.chat_id == task.source_chat_id && actor.task_id == task.parent_task_id {
                sqlx::query(
                    "UPDATE tasks SET supervisor_run_id=?
                     WHERE id=? AND (supervisor_run_id IS NULL OR EXISTS(
                       SELECT 1 FROM runs r WHERE r.id=supervisor_run_id
                        AND r.state IN ('succeeded','failed','cancelled')
                     ))",
                )
                .bind(&actor.id)
                .bind(task_id)
                .execute(&mut *tx)
                .await?;
            }
        }
        let current = task
            .active_run_id
            .as_deref()
            .ok_or_else(|| Fault::conflict("task has no active run"))?;
        let run = require_run(&mut tx, current).await?;
        if !run.terminal() && actor.is_some() {
            check_route(&mut tx, &run.id, binding.is_some()).await?;
        }
        let user_authored = actor.is_none();
        if let Some(actor) = actor
            && run.terminal()
            && task.spec.task_kind == Some(TaskKind::CodeReview)
        {
            let orchestration = crate::orchestration::read_global(&mut tx).await?;
            if orchestration.enabled && orchestration.review_gate.enabled {
                let next_round = super::review_override::next_round(&mut tx, task_id).await?;
                let completed_rounds = next_round - 1;
                if next_round > i64::from(orchestration.review_gate.max_rounds) {
                    if !allow_extra_review_round {
                        event(
                            &mut tx,
                            "task.review_cap_reached",
                            Some(&task.source_chat_id),
                            Some(&run.id),
                            Some(task_id),
                            json!({
                                "title": task.spec.title,
                                "completed_rounds": completed_rounds,
                                "max_rounds": orchestration.review_gate.max_rounds,
                            }),
                        )
                        .await?;
                        self.commit(tx).await?;
                        return Err(Fault::conflict(format!(
                            "code review for task {} reached the cap of {} rounds ({} completed). Request approval for this specific round with allow_extra_review_round=true.",
                            task.id, orchestration.review_gate.max_rounds, completed_rounds
                        )));
                    }
                    super::review_override::require_grant(
                        &mut tx, actor, request.request_id.strip_prefix("agent-followup:"), Some(task_id), next_round,
                    ).await?;
                    event(
                        &mut tx,
                        "task.review_override",
                        Some(&task.source_chat_id),
                        Some(&run.id),
                        Some(task_id),
                        json!({
                            "next_round": next_round,
                            "user_confirmed": true,
                        }),
                    )
                    .await?;
                }
                task.spec.review_round = Some(next_round.clamp(1, 20) as u8);
                sqlx::query("UPDATE tasks SET spec=?,updated_at=? WHERE id=?")
                    .bind(serde_json::to_string(&task.spec)?)
                    .bind(now())
                    .bind(task_id)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        let selected = if run.terminal() {
            continue_task(&mut tx, &task, request, user_authored).await?
        } else {
            if request.model_id.is_some() || request.effort.is_some() {
                let model = request.model_id.as_deref().unwrap_or(&run.model_id);
                set_model(&mut tx, &run, model, request.effort.as_deref()).await?;
            }
            steer(
                &mut tx,
                &run,
                &request.request_id,
                request.input,
                user_authored,
            )
            .await?;
            require_run(&mut tx, &run.id).await?
        };
        if let Some(binding) = binding {
            let actor = actor.ok_or_else(|| Fault::invalid("a coordinator run is required"))?;
            let call_id = request_key.strip_prefix("agent-followup:")
                .ok_or_else(|| Fault::invalid("missing internal follow-up call"))?;
            let receiver = Recipient {
                run: &selected, task_id, request_key: &request_key, forwarded_verbatim: false,
            };
            binding.bind(&mut tx, actor, call_id, receiver).await?;
        }
        sqlx::query(
            "INSERT INTO task_followups(task_id,request_key,request_hash,run_id) VALUES(?,?,?,?)",
        )
        .bind(task_id)
        .bind(key)
        .bind(hash)
        .bind(&selected.id)
        .execute(&mut *tx)
        .await?;
        self.commit(tx).await?;
        Ok(selected)
    }

    /// Lightweight human-like conversational follow-up from the Coordinator:
    /// reuses an existing persistent project assistant chat (or creates one `mode="quick"`
    /// hands-on assistant chat on first use), sends a clean natural follow-up message
    /// (steering if active, starting a new turn if idle), and auto-delivers all
    /// human-visible assistant replies back to the Coordinator when the turn completes.
    pub async fn follow_up_chat(
        &self,
        actor: &Run,
        call_id: &str,
        request: ChatFollowUp,
    ) -> Result<Value> {
        self.follow_up_chat_bound(actor, call_id, request, None).await
    }

    pub(crate) async fn follow_up_chat_bound(
        &self,
        actor: &Run,
        call_id: &str,
        request: ChatFollowUp,
        binding: Option<&Binding>,
    ) -> Result<Value> {
        if binding.is_some() && (request.cli.is_some() || request.acp_worker_id.is_some()) {
            return Err(Fault::invalid("use a local worker for tracked dispatches"));
        }
        if let Some(title) = request.title.as_deref() {
            nonempty(title, 256, "chat title")?;
        }
        let resolved_cli_worker_id = if let Some(raw_ref) = request
            .acp_worker_id
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or(request.cli.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(self.resolve_cli_worker_ref(raw_ref).await?.id)
        } else {
            None
        };
        let mut tx = self.write().await?;
        super::effects::assert_active(&mut tx, actor).await?;
        let source = require_chat(&mut tx, &actor.chat_id).await?;
        let full_access = super::permissions::full_access(&mut tx).await?;
        if !matches!(Tier::of(&source), Tier::Coordinator | Tier::Responsibility) && !full_access {
            return Err(Fault::invalid(
                "only the global coordinator or a responsibility runner can use follow_up_chat",
            ));
        }
        let child_hop = actor.hop_count + 1;
        if child_hop > super::responsibilities::MAX_WAKEUP_HOPS {
            return Err(Fault::conflict(format!(
                "delegation hop limit exceeded ({child_hop} > {}); circuit breaker triggered",
                super::responsibilities::MAX_WAKEUP_HOPS
            )));
        }

        let explicit_chat_id = request
            .chat_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let explicit_project_ref = request
            .project_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let resolved_project_id = match explicit_project_ref {
            Some(reference) => Some(super::projects::resolve_project_id(&mut tx, reference).await?),
            None => None,
        };

        let (target, reused_chat) = if let Some(cid) = explicit_chat_id {
            let mut chat = require_chat(&mut tx, cid).await?;
            if chat.id == source.id || chat.kind == "top" {
                return Err(Fault::invalid("cannot follow up on the coordinator chat itself"));
            }
            if let Some(pid) = &resolved_project_id
                && chat.project_id.as_deref() != Some(pid.as_str())
            {
                return Err(Fault::invalid("target chat belongs to a different project"));
            }
            if chat.archived {
                sqlx::query("UPDATE chats SET archived=0 WHERE id=?")
                    .bind(&chat.id)
                    .execute(&mut *tx)
                    .await?;
                event(&mut tx, "chat.updated", Some(&chat.id), None, None, json!({})).await?;
                chat.archived = false;
            }
            (chat, true)
        } else if let Some(pid) = resolved_project_id {
            let (project_title, trusted): (String, bool) =
                sqlx::query_as("SELECT title, workspace_trusted FROM projects WHERE id=?")
                    .bind(&pid)
                    .fetch_one(&mut *tx)
                    .await?;
            if !trusted && !full_access {
                return Err(Fault::invalid(
                    "project workspace is not trusted yet; register/approve it with create_project first",
                ));
            }
            let existing_id: Option<String> = if request.new_chat {
                None
            } else {
                // Prefer an existing persistent hands-on assistant (`mode='quick'`),
                // falling back to the project's most recently active `kind='project'` chat.
                sqlx::query_scalar(
                    "SELECT id FROM chats
                     WHERE project_id=? AND kind='project' AND archived=0
                     ORDER BY (mode='quick') DESC, updated_at DESC, created_at DESC
                     LIMIT 1",
                )
                .bind(&pid)
                .fetch_optional(&mut *tx)
                .await?
            };
            if let Some(cid) = existing_id {
                (require_chat(&mut tx, &cid).await?, true)
            } else {
                let mut settings = child_settings(&mut tx, &source, None, None).await?;
                // Let the project assistant follow the global architecture (e.g. Codex mode)
                // rather than pinning `subwake` from `top`.
                if settings.agent_mode.as_deref() == Some("subwake") {
                    settings.agent_mode = None;
                }
                if let Some(mid) = &request.model_id {
                    settings.model_id = Some(mid.clone());
                }
                if let Some(eff) = &request.effort {
                    settings.effort = Some(eff.clone());
                }
                if let Some(wid) = &resolved_cli_worker_id {
                    settings.acp_worker_id = Some(wid.clone());
                    settings.agent_mode = Some("subwake".into());
                }
                let chat = insert_chat(
                    &mut tx,
                    NewChat {
                        title: Some(
                            request
                                .title
                                .clone()
                                .unwrap_or(project_title),
                        ),
                        project_id: Some(pid),
                        settings,
                        mode: ChatMode::Quick,
                    },
                    None,
                )
                .await?;
                (chat, false)
            }
        } else {
            return Err(Fault::invalid("provide chat_id or project_id"));
        };

        super::project_goals::before_forward(&mut tx, actor, &target).await?;
        let origin: Option<(i64, String)> = if source.kind == "top" {
            sqlx::query_as(
                "SELECT m.seq,json_extract(m.item,'$.text') FROM messages m
                 JOIN inputs i ON i.run_id=m.run_id AND i.message_seq=m.seq
                 WHERE m.chat_id=? AND m.run_id=? AND json_extract(m.item,'$.type')='user'
                   AND i.user_authored=1 AND i.rewound=0 AND i.deleted_item_hash IS NULL
                 ORDER BY m.seq DESC LIMIT 1",
            )
            .bind(&source.id)
            .bind(&actor.id)
            .fetch_optional(&mut *tx)
            .await?
        } else {
            None
        };
        let forward = match (request.forward_user_message, &origin) {
            (Some(explicit), _) => explicit,
            (None, Some((seq, _))) => !already_forwarded(&mut tx, actor, &target.id, *seq).await?,
            (None, None) => false,
        };
        let (effective_text, forwarded_verbatim) = resolve_followup_text(
            origin.as_ref().map(|(_, text)| text.as_str()),
            request.text.as_deref(),
            request.new_chat,
            forward,
        )?;
        nonempty(&effective_text, 96 * 1024, "follow-up text")?;

        let request_key = format!("chat-followup:{call_id}");
        let mut live_run: Option<Run> = sqlx::query_as(
            "SELECT * FROM runs
             WHERE NOT EXISTS(SELECT 1 FROM project_goal_turns d WHERE d.run_id=runs.id OR d.worker_run=runs.id)
             AND chat_id=? AND state NOT IN ('succeeded','failed','cancelled')
             ORDER BY seq DESC LIMIT 1",
        )
        .bind(&target.id)
        .fetch_optional(&mut *tx)
        .await?;

        if let Some(run) = &live_run {
            check_route(&mut tx, &run.id, binding.is_some()).await?;
            let owner = match &run.task_id {
                Some(tid) => Some(require_task(&mut tx, tid).await?),
                None => None,
            };
            // Settlement and reporting follow runs.task_id exclusively. Never attach
            // another task to a delegated run or take over another supervisor's work.
            let mut can_steer = true;
            if let Some(task) = &owner {
                can_steer = task.source_chat_id == source.id
                    && task.target_chat_id == target.id
                    && task.parent_task_id == actor.task_id
                    && task.active_run_id.as_ref() == Some(&run.id)
                    && task.state == "open";
                if let Some(supervisor) = &task.supervisor_run_id
                    && supervisor != &actor.id
                {
                    can_steer &= require_run(&mut tx, supervisor).await?.terminal();
                }
            }
            let worker = owner
                .as_ref()
                .and_then(|task| task.spec.acp_worker_id.as_ref())
                .or(target.settings.acp_worker_id.as_ref());
            // A different worker needs its own queued run and CLI session.
            if !can_steer || resolved_cli_worker_id.as_ref().is_some_and(|id| Some(id) != worker) {
                live_run = None;
            }
        }

        let existing_task_id = if let Some(run) = &live_run {
            run.task_id.clone()
        } else {
            sqlx::query_scalar::<_, String>(
                "SELECT t.id FROM tasks t
                 WHERE t.source_chat_id=?1 AND t.target_chat_id=?2 AND t.parent_task_id IS ?3
                   AND json_extract(t.spec,'$.lightweight')=1
                   AND (?4 IS NULL OR json_extract(t.spec,'$.acp_worker_id')=?4)
                   AND (?5=0 OR json_extract(t.spec,'$.acp_worker_id') IS NULL)
                   AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id=t.active_run_id
                     AND r.state NOT IN ('succeeded','failed','cancelled'))
                 ORDER BY t.updated_at DESC, t.rowid DESC LIMIT 1",
            )
            .bind(&source.id)
            .bind(&target.id)
            .bind(actor.task_id.as_deref())
            .bind(resolved_cli_worker_id.as_deref())
            .bind(binding.is_some())
            .fetch_optional(&mut *tx)
            .await?
        };

        let build_lightweight_spec = |req_id: String| TaskSpec {
            request_id: req_id,
            title: request
                .title
                .clone()
                .unwrap_or_else(|| target.title.clone()),
            brief: effective_text.clone(),
            target_chat_id: Some(target.id.clone()),
            project_id: target.project_id.clone(),
            model_id: request.model_id.clone(),
            effort: request.effort.clone(),
            target_tier: None,
            role_id: None,
            model_intensity: None,
            task_precision: None,
            task_kind: None,
            read_only: false,
            review_round: None,
            high_risk_paths: Vec::new(),
            allow_extra_review_round: false,
            required_capabilities: Vec::new(),
            criteria: Vec::new(),
            checks: Vec::new(),
            artifacts: Vec::new(),
            depends_on: Vec::new(),
            isolation: None,
            cli: request.cli.clone(),
            acp_worker_id: resolved_cli_worker_id.clone(),
            lightweight: true,
        };

        if let Some(live_run) = live_run {
            let task_id = if let Some(tid) = existing_task_id {
                sqlx::query("UPDATE tasks SET supervisor_run_id=?, updated_at=? WHERE id=?")
                    .bind(&actor.id)
                    .bind(now())
                    .bind(&tid)
                    .execute(&mut *tx)
                    .await?;
                tid
            } else {
                let tid = id();
                let spec = build_lightweight_spec(format!("chat:{tid}"));
                let hash = digest(&serde_json::to_vec(&spec)?);
                sqlx::query(
                    "INSERT INTO tasks(id,source_chat_id,target_chat_id,parent_task_id,supervisor_run_id,active_run_id,request_key,request_hash,spec,state,created_at,updated_at)
                     VALUES(?,?,?,?,?,?,?,?,?,'open',?,?)",
                )
                .bind(&tid)
                .bind(&source.id)
                .bind(&target.id)
                .bind(actor.task_id.as_deref())
                .bind(&actor.id)
                .bind(&live_run.id)
                .bind(&spec.request_id)
                .bind(hash)
                .bind(serde_json::to_string(&spec)?)
                .bind(now())
                .bind(now())
                .execute(&mut *tx)
                .await?;
                tid
            };
            if live_run.task_id.is_none() {
                sqlx::query("UPDATE runs SET task_id=? WHERE id=?")
                    .bind(&task_id)
                    .bind(&live_run.id)
                    .execute(&mut *tx)
                    .await?;
            }
            if request.model_id.is_some() || request.effort.is_some() {
                let model = request.model_id.as_deref().unwrap_or(&live_run.model_id);
                set_model(&mut tx, &live_run, model, request.effort.as_deref()).await?;
            }
            steer(
                &mut tx,
                &live_run,
                &request_key,
                Input {
                    text: effective_text,
                    files: Vec::new(),
                    injected_prefix: None,
                },
                false,
            )
            .await?;
            let updated_run = require_run(&mut tx, &live_run.id).await?;
            if let Some(binding) = binding {
                let receiver = Recipient {
                    run: &updated_run, task_id: &task_id, request_key: &request_key, forwarded_verbatim,
                };
                binding.bind(&mut tx, actor, call_id, receiver).await?;
            }
            self.commit(tx).await?;
            return Ok(json!({
                "ok": true,
                "chat_id": target.id,
                "chat_title": target.title,
                "task_id": task_id,
                "run_id": updated_run.id,
                "run_state": updated_run.state,
                "reused_chat": reused_chat,
                "steered": true,
                "forwarded_verbatim": forwarded_verbatim,
            }));
        }

        let submission = Submission {
            request_id: request_key.clone(),
            input: Input {
                text: effective_text.clone(),
                files: Vec::new(),
                injected_prefix: None,
            },
            model_id: request.model_id.clone(),
            effort: request.effort.clone(),
            max_steps: None,
            step_budget: None,
        };

        let (task_id, run) = if let Some(tid) = existing_task_id {
            sqlx::query("UPDATE tasks SET supervisor_run_id=?, updated_at=? WHERE id=?")
                .bind(&actor.id)
                .bind(now())
                .bind(&tid)
                .execute(&mut *tx)
                .await?;
            let task = require_task(&mut tx, &tid).await?;
            let run = insert_submission(&mut tx, &target, Some(&tid), false, submission).await?;
            let wakeup_cause = json!({
                "trigger_rule": "delegation",
                "cause": "follow_up_chat",
                "task_id": tid,
                "parent_run_id": actor.id,
                "source_chat_id": source.id,
                "hop_count": child_hop,
            })
            .to_string();
            sqlx::query("UPDATE runs SET hop_count=?, wakeup_cause=? WHERE id=?")
                .bind(child_hop)
                .bind(&wakeup_cause)
                .bind(&run.id)
                .execute(&mut *tx)
                .await?;
            attach_run(&mut tx, &task, &run).await?;
            (tid, run)
        } else {
            let tid = id();
            let spec = build_lightweight_spec(format!("chat:{tid}"));
            let hash = digest(&serde_json::to_vec(&spec)?);
            sqlx::query(
                "INSERT INTO tasks(id,source_chat_id,target_chat_id,parent_task_id,supervisor_run_id,request_key,request_hash,spec,state,created_at,updated_at)
                 VALUES(?,?,?,?,?,?,?,?,'open',?,?)",
            )
            .bind(&tid)
            .bind(&source.id)
            .bind(&target.id)
            .bind(actor.task_id.as_deref())
            .bind(&actor.id)
            .bind(&spec.request_id)
            .bind(hash)
            .bind(serde_json::to_string(&spec)?)
            .bind(now())
            .bind(now())
            .execute(&mut *tx)
            .await?;
            let run = insert_submission(&mut tx, &target, Some(&tid), false, submission).await?;
            let wakeup_cause = json!({
                "trigger_rule": "delegation",
                "cause": "follow_up_chat",
                "task_id": tid,
                "parent_run_id": actor.id,
                "source_chat_id": source.id,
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
                .bind(&tid)
                .execute(&mut *tx)
                .await?;
            event(
                &mut tx,
                "task.dispatched",
                Some(&source.id),
                Some(&run.id),
                Some(&tid),
                json!({
                    "target_chat_id": target.id,
                    "lightweight": true,
                }),
            )
            .await?;
            (tid, run)
        };

        if let Some(binding) = binding {
            let receiver = Recipient {
                run: &run, task_id: &task_id, request_key: &request_key, forwarded_verbatim,
            };
            binding.bind(&mut tx, actor, call_id, receiver).await?;
        }
        self.commit(tx).await?;
        Ok(json!({
            "ok": true,
            "chat_id": target.id,
            "chat_title": target.title,
            "task_id": task_id,
            "run_id": run.id,
            "run_state": run.state,
            "reused_chat": reused_chat,
            "steered": false,
            "forwarded_verbatim": forwarded_verbatim,
        }))
    }
}

async fn continue_task(
    db: &mut SqliteConnection,
    task: &Task,
    request: Submission,
    user_authored: bool,
) -> Result<Run> {
    let mut chat = require_chat(db, &task.target_chat_id).await?;
    let current = task
        .active_run_id
        .as_deref()
        .ok_or_else(|| Fault::conflict("task has no run"))?;
    let old: Option<String> =
        sqlx::query_scalar("SELECT id FROM runs WHERE chat_id=? AND request_key=?")
            .bind(&chat.id)
            .bind(&request.request_id)
            .fetch_optional(&mut *db)
            .await?;
    if old.is_none() && !require_run(db, current).await?.terminal() {
        return Err(Fault::conflict("steer the active run instead"));
    }
    if old.is_none() && task.state == "completed" && !task.spec.lightweight {
        return Err(Fault::conflict(
            "create a follow-up task for a completed task",
        ));
    }
    if old.is_none() {
        let prior = require_run(db, current).await?;
        chat.settings.model_id = Some(prior.model_id);
        chat.settings.effort = prior.effort;
    }
    let run = insert_submission(db, &chat, Some(&task.id), user_authored, request).await?;
    if old.is_none() {
        attach_run(db, task, &run).await?;
    }
    Ok(run)
}

pub(super) async fn attach_run(db: &mut SqliteConnection, task: &Task, run: &Run) -> Result<()> {
    sqlx::query("UPDATE tasks SET state='open',active_run_id=?,result_message_seq=NULL,updated_at=? WHERE id=?")
        .bind(&run.id).bind(now()).bind(&task.id).execute(&mut *db).await?;
    event(
        db,
        "task.continued",
        Some(&task.source_chat_id),
        Some(&run.id),
        Some(&task.id),
        json!({}),
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::regressions::{assistant, claim, fresh, prompt, task_spec};
    use crate::types::{Call, Item};

    async fn dispatch(store: &Store, top: &Run, args: Value) -> anyhow::Result<Value> {
        let calls = vec![Call {
            id: id(),
            name: "follow_up_chat".into(),
            arguments: args.to_string(),
        }];
        let item = Item::Assistant {
            text: String::new(),
            calls: calls.clone(),
            provider_items: vec![],
        };
        store.record_reply(top, &item, &calls, Value::Null).await?;
        let pending = store.next_call(top).await?.unwrap();
        let output = store
            .follow_up_chat(top, &pending.id, serde_json::from_value(args)?)
            .await?;
        store.finish_call(top, &pending, &output).await?;
        Ok(output)
    }

    #[tokio::test]
    async fn chat_followup_preserves_formal_task_and_its_review() -> anyhow::Result<()> {
        let (_temp, store) = fresh().await?;
        let target = store.create_chat(NewChat::default()).await?;
        store.submit("top", prompt("start", "review draft")).await?;
        let top = claim(&store).await?;
        store.apply_inputs(&top).await?;
        let formal = store
            .delegate("top", Some(&top), task_spec("draft", &target.id))
            .await?;
        let worker = claim(&store).await?;
        store.apply_inputs(&worker).await?;
        let followup = dispatch(&store, &top, json!({"chat_id":target.id,"text":"verify"})).await?;
        assert_eq!(followup["steered"], true);
        assert_eq!(followup["task_id"], formal.id);
        assert_eq!(followup["run_id"], worker.id);
        assistant(&store, &top, None).await?;
        assert!(store.finish_answer(&top).await?);
        assert!(store.run(&top.id).await?.awaiting_reports);
        store.apply_inputs(&worker).await?;
        assistant(&store, &worker, None).await?;
        assert!(store.finish_answer(&worker).await?);
        assert_eq!(store.task(&formal.id).await?.state, "review");
        let owners: Vec<String> = sqlx::query_scalar("SELECT id FROM tasks WHERE active_run_id=?")
            .bind(&worker.id)
            .fetch_all(&store.pool)
            .await?;
        assert_eq!(owners, vec![formal.id]);
        assert_eq!(store.run(&top.id).await?.state, "queued");
        Ok(())
    }

    #[tokio::test]
    async fn explicit_cli_switch_isolates_active_and_idle_worker_sessions() -> anyhow::Result<()> {
        let (_temp, store) = fresh().await?;
        sqlx::query(
            "INSERT INTO acp_workers(id,name,kind,command,updated_at) VALUES
             ('worker-a','A','codex','fixture-a',1), ('worker-b','B','claude','fixture-b',2)",
        )
        .execute(&store.pool)
        .await?;
        store.submit("top", prompt("start", "use a CLI")).await?;
        let top = claim(&store).await?;
        store.apply_inputs(&top).await?;
        for active in [true, false] {
            let mut new = NewChat::default();
            new.settings.acp_worker_id = Some("worker-a".into());
            new.settings.acp_model = Some("old-model".into());
            new.settings.acp_effort = Some("high".into());
            let chat = store.create_chat(new).await?;
            let request = |cli: &str| {
                serde_json::from_value(json!({
                    "chat_id":chat.id, "text":"check", "forward_user_message":false, "cli":cli
                }))
            };
            let a = store.follow_up_chat(&top, &id(), request("worker-a")?).await?;
            let first = claim(&store).await?;
            assert_eq!(first.id, a["run_id"]);
            assert_eq!(first.model_id, "cli:codex:old-model");
            if !active {
                store.apply_inputs(&first).await?;
                assistant(&store, &first, None).await?;
                assert!(store.finish_answer(&first).await?);
            }
            let b = store.follow_up_chat(&top, &id(), request("B")?).await?;
            assert_eq!(b["steered"], false);
            assert_ne!(b["task_id"], a["task_id"]);
            assert_ne!(b["run_id"], a["run_id"]);
            let second = store.run(b["run_id"].as_str().unwrap()).await?;
            assert_eq!(second.model_id, "cli:claude");
            assert_eq!(second.effort, None);
            let task = store.task(b["task_id"].as_str().unwrap()).await?;
            assert_eq!(task.spec.acp_worker_id.as_deref(), Some("worker-b"));
            let repeat = store.follow_up_chat(&top, &id(), request("worker-b")?).await?;
            assert_eq!(repeat["steered"], true);
            assert_eq!(repeat["task_id"], b["task_id"]);
            let old = store.task(a["task_id"].as_str().unwrap()).await?;
            assert_eq!(old.spec.acp_worker_id.as_deref(), Some("worker-a"));
            assert_eq!(old.active_run_id.as_ref(), Some(&first.id));
            if active {
                store.apply_inputs(&first).await?;
                assistant(&store, &first, None).await?;
                assert!(store.finish_answer(&first).await?);
            }
            let queued = claim(&store).await?;
            assert_eq!(queued.id, second.id);
            store.apply_inputs(&queued).await?;
            assistant(&store, &queued, None).await?;
            assert!(store.finish_answer(&queued).await?);
            assert_eq!(store.task(&old.id).await?.state, "completed");
            assert_eq!(store.task(&task.id).await?.state, "completed");
        }
        Ok(())
    }

    #[tokio::test]
    async fn resumed_coordinator_forwards_once_per_user_input_and_destination() -> anyhow::Result<()>
    {
        let (_temp, store) = fresh().await?;
        let a = store.create_chat(NewChat::default()).await?;
        let b = store.create_chat(NewChat::default()).await?;
        store
            .submit("top", prompt("start", "prepare a draft"))
            .await?;
        let top = claim(&store).await?;
        store.apply_inputs(&top).await?;
        let first = dispatch(&store, &top, json!({"chat_id":a.id})).await?;
        assert_eq!(first["forwarded_verbatim"], true);
        assistant(&store, &top, None).await?;
        assert!(store.finish_answer(&top).await?);
        assert!(store.run(&top.id).await?.awaiting_reports);
        let worker = claim(&store).await?;
        store.apply_inputs(&worker).await?;
        assistant(&store, &worker, None).await?;
        assert!(store.finish_answer(&worker).await?);
        store.deliver_pending_reports().await?;
        let resumed = claim(&store).await?;
        assert_eq!(resumed.id, top.id);
        assert!(resumed.turn_start_step > 0);
        store.apply_inputs(&resumed).await?;

        let note = dispatch(
            &store,
            &resumed,
            json!({"chat_id":a.id,"text":"check citations"}),
        )
        .await?;
        assert_eq!(note["forwarded_verbatim"], false);
        assert_eq!(note["task_id"], first["task_id"]);
        let received = store.inputs(&a.id, None, 10).await?;
        assert_eq!(received.len(), 2);
        assert!(matches!(&received[1].item, Item::User { text, .. } if text == "check citations"));
        let other = dispatch(&store, &resumed, json!({"chat_id":b.id})).await?;
        assert_eq!(other["forwarded_verbatim"], true);
        let repeat = dispatch(
            &store,
            &resumed,
            json!({"chat_id":a.id,"forward_user_message":true}),
        )
        .await?;
        assert_eq!(repeat["forwarded_verbatim"], true);

        // Identical words at a new message sequence are still a new request.
        store
            .steer(&top.id, "again", prompt("again", "prepare a draft").input)
            .await?;
        store.apply_inputs(&resumed).await?;
        let next = dispatch(&store, &resumed, json!({"chat_id":a.id})).await?;
        assert_eq!(next["forwarded_verbatim"], true);
        assert_eq!(next["steered"], true);
        let note = dispatch(&store, &resumed, json!({"chat_id":a.id,"text":"verify"})).await?;
        assert_eq!(note["forwarded_verbatim"], false);
        Ok(())
    }

    #[test]
    fn followup_text_forwards_user_verbatim_and_blocks_fresh_chat_rewrites() {
        // 1. Omitted `text` on a direct user turn forwards exact user words verbatim.
        let (msg, verbatim) = resolve_followup_text(
            Some("你新开一个对话接着搞valoranttrainer，交付我能用的程序。"),
            None,
            true,
            true,
        )
        .unwrap();
        assert!(verbatim);
        assert_eq!(msg, "你新开一个对话接着搞valoranttrainer，交付我能用的程序。");

        // 2. Even if Coordinator attempts to rewrite/narrow `text` on `new_chat=true`,
        //    the mechanical passthrough preserves ONLY the user's exact verbatim request.
        let (msg, verbatim) = resolve_followup_text(
            Some("你新开一个对话接着搞valoranttrainer，交付我能用的程序。"),
            Some("只改界面和安装器，独立运行端等用户确认"),
            true,
            true,
        )
        .unwrap();
        assert!(verbatim);
        assert_eq!(msg, "你新开一个对话接着搞valoranttrainer，交付我能用的程序。");

        // 3. Continuing an existing chat prepends the user's verbatim request ahead of note.
        let (msg, verbatim) = resolve_followup_text(
            Some("把阻塞过掉接着做"),
            Some("顺便补一下测试"),
            false,
            true,
        )
        .unwrap();
        assert!(verbatim);
        assert!(msg.starts_with("把阻塞过掉接着做"));
        assert!(msg.contains("顺便补一下测试"));

        // 4. Autonomous wakeup (no direct user message) uses coordinator note directly.
        let (msg, verbatim) =
            resolve_followup_text(None, Some("很好，再补一份简短的发布说明。"), false, true)
                .unwrap();
        assert!(!verbatim);
        assert_eq!(msg, "很好，再补一份简短的发布说明。");

        // 5. Explicit `forward_user_message=false` allows targeted multi-project splitting.
        let (msg, verbatim) = resolve_followup_text(
            Some("修 A 项目登录，再修 B 项目构建"),
            Some("修一下登录问题"),
            true,
            false,
        )
        .unwrap();
        assert!(!verbatim);
        assert_eq!(msg, "修一下登录问题");
        assert!(resolve_followup_text(Some("do not send this"), None, false, false).is_err());
        assert!(resolve_followup_text(None, None, false, true).is_err());
    }
}
