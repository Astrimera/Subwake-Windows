use super::{
    Store,
    events::event,
    requests::{Submission, insert_submission, set_model, steer},
    require_chat,
    runs::require_run,
    tasks::{Task, require_task},
};
use crate::agents::Tier;
use crate::error::{Fault, Result};
use crate::orchestration::TaskKind;
use crate::types::{Run, digest, nonempty, now};
use serde_json::json;
use sqlx::SqliteConnection;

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
        nonempty(&request.request_id, 160, "request_id")?;
        let key = if actor.is_some() {
            format!("agent:{}", request.request_id)
        } else {
            format!("user:{}", request.request_id)
        };
        let hash = digest(&serde_json::to_vec(&(&request, allow_extra_review_round))?);
        let mut tx = self.write().await?;
        let mut task = require_task(&mut tx, task_id).await?;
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
            if !Tier::of(&source).supervises() {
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
    if old.is_none() && task.state == "completed" {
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
