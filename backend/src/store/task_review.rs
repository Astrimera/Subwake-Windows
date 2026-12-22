use super::{
    Store,
    events::event,
    supervision::{Report, ReportKind, last_reply, report, report_failed_dependencies, run_visible_replies},
    tasks::{Task, require_task},
};
use crate::error::{Fault, Result};
use crate::types::{Run, nonempty, now};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

impl Store {
    pub async fn review_task(
        &self,
        id: &str,
        expected_run: &str,
        actor: Option<&str>,
        note: &str,
    ) -> Result<Task> {
        self.review_task_in_context(id, expected_run, actor, note, None).await
    }

    pub(crate) async fn review_task_in_context(
        &self,
        id: &str,
        expected_run: &str,
        actor: Option<&str>,
        note: &str,
        reviewer: Option<&Run>,
    ) -> Result<Task> {
        nonempty(note, 32 * 1024, "review note")?;
        let mut tx = self.write().await?;
        let task = require_task(&mut tx, id).await?;
        if actor.is_some_and(|chat| chat != task.source_chat_id) && !super::permissions::full_access(&mut tx).await? {
            return Err(Fault::invalid(
                "only the delegating chat can review this task",
            ));
        }
        if task.active_run_id.as_deref() != Some(expected_run) {
            return Err(Fault::conflict("a newer task run needs review"));
        }
        if task.state == "completed" {
            return Ok(task);
        }
        if task.state != "review" {
            return Err(Fault::conflict("task is not ready for review"));
        }
        super::project_goals::review_guard(&mut tx, id, expected_run).await?;
        super::commitments::dispatch::review_authorized(&mut tx, id, expected_run, reviewer).await?;
        let workspace_head = task_workspace_git_head(&mut tx, &task).await?;
        super::findings::apply_resolutions_in_tx(&mut tx, id, note, workspace_head.as_deref())
            .await?;
        let open_blocking = super::findings::open_blocking_findings(&mut tx, id).await?;
        if !open_blocking.is_empty() {
            let codes: Vec<String> = open_blocking
                .iter()
                .map(|f| format!("{} ({})", f.finding_code, f.summary))
                .collect();
            return Err(Fault::conflict(format!(
                "task has unresolved blocking review findings (use `处理：F-XX <resolved|false_positive|deferred> <evidence>`): {}",
                codes.join("; ")
            )));
        }
        let prior_verified_commit: Option<String> =
            sqlx::query_scalar("SELECT verified_commit FROM tasks WHERE id=?")
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?
                .flatten();
        let has_resolved_blocking: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM review_findings
             WHERE task_id=? AND severity='blocking' AND status='resolved'",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        if has_resolved_blocking > 0 && workspace_head.is_none()
            && (prior_verified_commit.is_some() || task.spec.isolation.as_deref() == Some("worktree"))
        {
            return Err(Fault::conflict("cannot verify the Git commit for this task branch"));
        }
        if has_resolved_blocking > 0
            && let (Some(current_head), Some(prev_head)) =
                (workspace_head.as_deref(), prior_verified_commit.as_deref())
            && current_head == prev_head
        {
            return Err(Fault::conflict(format!(
                "blocking review findings were resolved without a new Git commit (HEAD is still {}); commit the fix or mark false_positive/deferred with justification",
                &current_head[..current_head.len().min(10)]
            )));
        }
        let evidence = evidence(&mut tx, &task, expected_run).await?;
        if evidence["missing_checks"]
            .as_array()
            .is_some_and(|l| !l.is_empty())
            || evidence["missing_artifacts"]
                .as_array()
                .is_some_and(|l| !l.is_empty())
        {
            return Err(Fault::conflict(format!(
                "task is missing evidence: {evidence}"
            )));
        }
        sqlx::query(
            "UPDATE tasks SET state='completed', verified_commit=COALESCE(?, verified_commit), updated_at=? WHERE id=?",
        )
        .bind(workspace_head.as_deref())
        .bind(now())
        .bind(id)
        .execute(&mut *tx)
        .await?;
        // A supervisor's text and a task state alone cannot verify work.
        // Pass the checked artifacts and commands of this exact run.
        super::project_goals::on_review(&mut tx, id, &evidence).await?;
        super::commitments::evidence::accept_review(
            &mut tx, id, expected_run, workspace_head.as_deref(), &evidence,
        )
        .await?;
        event(
            &mut tx,
            "task.completed",
            Some(&task.source_chat_id),
            Some(expected_run),
            Some(id),
            json!({"review":note,"reviewer":actor,"evidence":evidence}),
        )
        .await?;
        self.commit(tx).await?;
        self.task(id).await
    }

    pub async fn task_evidence(&self, id: &str) -> Result<Value> {
        let mut tx = self.pool.begin().await?;
        let task = require_task(&mut tx, id).await?;
        let run = task
            .active_run_id
            .as_deref()
            .ok_or_else(|| Fault::conflict("task has no active run"))?;
        evidence(&mut tx, &task, run).await
    }
}

pub(super) async fn missing_evidence(
    db: &mut SqliteConnection,
    task: &Task,
) -> Result<(Vec<String>, Vec<String>)> {
    let Some(run) = task.active_run_id.as_deref() else {
        return Ok((
            task.spec
                .checks
                .iter()
                .map(|c| c.display_summary())
                .collect(),
            task.spec.artifacts.clone(),
        ));
    };
    let ev = evidence(db, task, run).await?;
    let missing_checks = ev["missing_checks"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let missing_artifacts = ev["missing_artifacts"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    Ok((missing_checks, missing_artifacts))
}

#[derive(sqlx::FromRow)]
struct ExecutedCommandRow {
    seq: i64,
    call_id: String,
    run_id: String,
    command: Option<String>,
    check_id: Option<String>,
    exit_code: Option<i64>,
    ok: Option<i64>,
    error: Option<String>,
    outcome_unknown: Option<i64>,
}

impl ExecutedCommandRow {
    fn passed(&self) -> bool {
        self.exit_code == Some(0) && self.ok == Some(1) && self.outcome_unknown != Some(1)
    }
}

pub(super) async fn evidence(db: &mut SqliteConnection, task: &Task, run: &str) -> Result<Value> {
    let workers: Vec<(String, String)> = sqlx::query_as(
        "SELECT child.id, child.active_run_id FROM tasks child
         JOIN chats worker ON worker.id=child.target_chat_id
         JOIN chats parent ON parent.id=?
         WHERE child.parent_task_id=? AND child.supervisor_run_id=?
           AND child.state='completed' AND worker.kind='agent' AND worker.project_id=parent.project_id",
    )
    .bind(&task.target_chat_id)
    .bind(&task.id)
    .bind(run)
    .fetch_all(&mut *db)
    .await?;
    let runs = serde_json::to_string(
        &std::iter::once(run)
            .chain(workers.iter().map(|(_, run)| run.as_str()))
            .collect::<Vec<_>>(),
    )?;
    let executed: Vec<ExecutedCommandRow> = sqlx::query_as(
        "SELECT seq,
                id AS call_id,
                run_id,
                json_extract(CASE WHEN json_valid(call->>'$.arguments') THEN call->>'$.arguments' ELSE '{}' END,'$.command') AS command,
                COALESCE(
                    NULLIF(trim(json_extract(CASE WHEN json_valid(call->>'$.arguments') THEN call->>'$.arguments' ELSE '{}' END,'$.check_id')), ''),
                    NULLIF(trim(json_extract(output,'$.check_id')), '')
                ) AS check_id,
                json_extract(output,'$.exit_code') AS exit_code,
                json_extract(output,'$.ok') AS ok,
                json_extract(output,'$.error') AS error,
                json_extract(output,'$.outcome_unknown') AS outcome_unknown
         FROM calls WHERE run_id IN (SELECT value FROM json_each(?))
           AND state='done' AND json_extract(call,'$.name')='run_command'
         ORDER BY seq DESC",
    )
    .bind(&runs)
    .fetch_all(&mut *db)
    .await?;
    let latest_write_seq: i64 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(seq), 0) FROM calls
         WHERE run_id IN (SELECT value FROM json_each(?))
           AND state='done'
           AND json_extract(call,'$.name') IN ('write_file','apply_patch')
           AND COALESCE(json_extract(output,'$.ok'), 0)=1",
    )
    .bind(&runs)
    .fetch_one(&mut *db)
    .await?;
    let passed_commands: Vec<String> = executed
        .iter()
        .filter(|row| row.passed())
        .filter_map(|row| row.command.clone())
        .collect();
    let artifacts: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT id,workspace_path,sha256 FROM files
         WHERE run_id IN (SELECT value FROM json_each(?)) AND workspace_path IS NOT NULL",
    )
    .bind(&runs)
    .fetch_all(&mut *db)
    .await?;
    let command_results: Vec<String> = sqlx::query_scalar(
        "SELECT json_object('call_id',id,'provider_call_id',json_extract(call,'$.id'),
          'check_id',COALESCE(
              NULLIF(trim(json_extract(CASE WHEN json_valid(call->>'$.arguments') THEN call->>'$.arguments' ELSE '{}' END,'$.check_id')), ''),
              NULLIF(trim(json_extract(output,'$.check_id')), '')
          ),
          'command',substr(json_extract(CASE WHEN json_valid(call->>'$.arguments') THEN call->>'$.arguments' ELSE '{}' END,'$.command'),1,1024),
          'exit_code',json_extract(output,'$.exit_code'),'error',json_extract(output,'$.error'),
          'stdout',substr(json_extract(output,'$.stdout'),1,1400),
          'stderr',substr(json_extract(output,'$.stderr'),1,1400),
          'outcome_unknown',json_extract(output,'$.outcome_unknown'))
         FROM calls WHERE run_id IN (SELECT value FROM json_each(?))
           AND state='done' AND json_extract(call,'$.name')='run_command'
         ORDER BY seq DESC LIMIT 24",
    )
    .bind(&runs)
    .fetch_all(&mut *db)
    .await?;
    let prerequisites: Vec<String> = sqlx::query_scalar(
        "SELECT json_object('id',t.id,'title',json_extract(t.spec,'$.title'),'state',t.state,
           'run_state',t.run_state,'active_run_id',t.active_run_id,'blocked_dependencies',t.blocked_dependencies)
         FROM task_dependencies d JOIN task_records t ON t.id=d.prerequisite WHERE d.task_id=? ORDER BY t.id",
    ).bind(&task.id).fetch_all(&mut *db).await?;
    let decode = |rows: Vec<String>| -> Result<Vec<Value>> {
        rows.into_iter()
            .map(|row| Ok(serde_json::from_str(&row)?))
            .collect()
    };

    let mut check_results = Vec::with_capacity(task.spec.checks.len());
    let mut missing_checks = Vec::new();
    for check in &task.spec.checks {
        let matches_check_id = |row: &ExecutedCommandRow| {
            row.run_id == run
                && !check.id.is_empty()
                && row.check_id.as_deref() == Some(check.id.as_str())
        };
        let latest_match = executed
            .iter()
            .find(|row| row.command.as_deref() == Some(check.command.as_str()))
            .map(|row| (row, if matches_check_id(row) { "check_id" } else { "command" }));
        if let Some((row, matched_by)) = latest_match {
            if row.passed() && row.seq > latest_write_seq {
                check_results.push(json!({
                    "id": check.id,
                    "label": check.label,
                    "command": check.command,
                    "status": "passed",
                    "matched_by": matched_by,
                    "matched_call_id": row.call_id,
                    "executed_command": row.command,
                    "exit_code": row.exit_code,
                }));
            } else if row.passed() {
                missing_checks.push(format!("{} (stale: workspace edited after check)", check.display_summary()));
                check_results.push(json!({
                    "id": check.id,
                    "label": check.label,
                    "command": check.command,
                    "status": "stale",
                    "matched_by": matched_by,
                    "matched_call_id": row.call_id,
                    "executed_command": row.command,
                    "exit_code": row.exit_code,
                    "stale_reason": "files were modified after this check passed; re-run check",
                }));
            } else {
                missing_checks.push(check.display_summary());
                check_results.push(json!({
                    "id": check.id,
                    "label": check.label,
                    "command": check.command,
                    "status": "failed",
                    "matched_by": matched_by,
                    "matched_call_id": row.call_id,
                    "executed_command": row.command,
                    "exit_code": row.exit_code,
                    "error": row.error,
                }));
            }
        } else {
            missing_checks.push(check.display_summary());
            check_results.push(json!({
                "id": check.id,
                "label": check.label,
                "command": check.command,
                "status": "missing",
            }));
        }
    }

    let missing_artifacts: Vec<_> = task
        .spec
        .artifacts
        .iter()
        .filter(|path| !artifacts.iter().any(|file| file.1 == **path))
        .collect();
    let findings = super::findings::task_findings(db, &task.id).await?;
    let verified_commit: Option<String> =
        sqlx::query_scalar("SELECT verified_commit FROM tasks WHERE id=?")
            .bind(&task.id)
            .fetch_optional(&mut *db)
            .await?
            .flatten();
    Ok(json!({
        "run_id": run,
        "criteria": task.spec.criteria,
        "check_results": check_results,
        "passed_commands": passed_commands,
        "command_results": decode(command_results)?,
        "prerequisites": decode(prerequisites)?,
        "accepted_worker_tasks": workers.iter().map(|(id, _)| id).collect::<Vec<_>>(),
        "artifacts": artifacts.iter().map(|(id, path, sha)| json!({"id": id, "path": path, "sha256": sha})).collect::<Vec<_>>(),
        "missing_checks": missing_checks,
        "missing_artifacts": missing_artifacts,
        "findings": findings,
        "verified_commit": verified_commit
    }))
}

async fn task_workspace_git_head(db: &mut SqliteConnection, task: &Task) -> Result<Option<String>> {
    let location: Option<(String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT p.root, w.project_root, w.branch_name
         FROM chats c JOIN projects p ON p.id=c.project_id
         LEFT JOIN task_worktrees w ON w.task_id=(
           SELECT wt.task_id FROM task_worktrees wt JOIN tasks t ON wt.task_id=t.id
           WHERE t.target_chat_id=c.id AND c.kind='agent'
           ORDER BY wt.created_at DESC,wt.task_id DESC LIMIT 1
         ) WHERE c.id=?",
    )
    .bind(&task.target_chat_id)
    .fetch_optional(&mut *db)
    .await?;
    let Some((root, assigned, branch)) = location else { return Ok(None) };
    if assigned.is_some_and(|registered| registered != root)
        || (task.spec.isolation.as_deref() == Some("worktree") && branch.is_none())
    {
        return Ok(None);
    }
    tokio::task::spawn_blocking(move || {
        super::findings::workspace_git_head(std::path::Path::new(&root), branch.as_deref())
    })
    .await
    .map_err(Fault::internal)
}

pub(super) async fn settle_task(db: &mut SqliteConnection, run: &Run, state: &str) -> Result<()> {
    let Some(id) = &run.task_id else {
        return Ok(());
    };
    let task = require_task(db, id).await?;
    if task.active_run_id.as_deref() != Some(&run.id) {
        return Ok(());
    }
    let final_reply: Option<(i64, String)> = if state == "review" {
        last_reply(db, run).await?
    } else {
        None
    };
    let visible_digest: Option<(i64, String)> = if state == "review" {
        run_visible_replies(db, run).await?
    } else {
        None
    };
    let result_seq = final_reply
        .as_ref()
        .or(visible_digest.as_ref())
        .map(|(seq, _)| *seq);
    if state == "review"
        && let Some((_, reply_text)) = final_reply.as_ref().or(visible_digest.as_ref())
    {
        let head = task_workspace_git_head(db, &task).await?;
        if task.spec.task_kind == Some(crate::orchestration::TaskKind::CodeReview) {
            let round = task.spec.review_round.unwrap_or(1) as i64;
            let added = super::findings::record_parsed_findings(db, id, round, reply_text).await?;
            if added > 0
                && !super::findings::open_blocking_findings(db, id)
                    .await?
                    .is_empty()
                && let Some(sha) = head.as_deref()
            {
                // Record the commit SHA on which blocking findings were raised so acceptance
                // requires a fresh commit if blocking items are marked resolved.
                sqlx::query("UPDATE tasks SET verified_commit=? WHERE id=?")
                    .bind(sha)
                    .bind(id)
                    .execute(&mut *db)
                    .await?;
            }
        }
        let _ = super::findings::apply_resolutions_in_tx(db, id, reply_text, head.as_deref()).await?;
    }
    let auto_complete_lightweight = state == "review"
        && task.spec.lightweight
        && task.spec.checks.is_empty()
        && task.spec.artifacts.is_empty()
        && task.spec.task_kind != Some(crate::orchestration::TaskKind::CodeReview);
    let effective_state = if auto_complete_lightweight {
        "completed"
    } else {
        state
    };
    sqlx::query("UPDATE tasks SET state=?,updated_at=?,result_message_seq=? WHERE id=?")
        .bind(effective_state)
        .bind(now())
        .bind(result_seq)
        .bind(id)
        .execute(&mut *db)
        .await?;
    let (kind, text) = match state {
        "review" => (
            ReportKind::Result,
            visible_digest
                .as_ref()
                .or(final_reply.as_ref())
                .map(|(_, text)| text.clone())
                .unwrap_or_default(),
        ),
        "failed" => (
            ReportKind::Failed,
            super::runs::require_run(db, &run.id)
                .await?
                .error
                .unwrap_or_default(),
        ),
        _ => (ReportKind::Cancelled, "执行已取消。".into()),
    };
    report(
        db,
        run,
        Report {
            key: "final",
            kind,
            text: &text,
            message_seq: result_seq,
            approval_id: None,
        },
    )
    .await?;
    event(
        db,
        "task.state",
        Some(&task.source_chat_id),
        Some(&run.id),
        Some(id),
        json!({"state":effective_state,"target_chat_id":task.target_chat_id,"result_message_seq":result_seq}),
    )
    .await?;
    if matches!(state, "failed" | "cancelled") {
        report_failed_dependencies(db, id).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{
        NewChat,
        regressions::{fresh, task_spec},
    };
    use crate::types::{Call, Item};

    #[tokio::test]
    async fn historical_check_id_on_different_command_is_not_evidence() -> anyhow::Result<()> {
        let (_data, store) = fresh().await?;
        let workspace = tempfile::tempdir()?;
        let project = store.create_project("fixture".into(), workspace.path().to_string_lossy().into_owned()).await?;
        let chat = store.create_chat(NewChat { project_id: Some(project.id), ..NewChat::default() }).await?;
        let mut spec = task_spec("verify", &chat.id);
        spec.checks = serde_json::from_value(json!([{"id":"text", "command":"echo 'a  b'"}]))?;
        let task = store.delegate("top", None, spec).await?;
        let run = crate::store::regressions::claim(&store).await?;
        store.apply_inputs(&run).await?;
        let call = Call {
            id: "historical".into(),
            name: "run_command".into(),
            arguments: json!({"command": "echo 'a b'", "check_id": "text"}).to_string(),
        };
        store.record_reply(&run, &Item::Assistant {
            text: String::new(), calls: vec![call.clone()], provider_items: vec![],
        }, &[call], Value::Null).await?;
        let pending = store.next_call(&run).await?.unwrap();
        store.finish_call(&run, &pending, &json!({"ok":true,"exit_code":0,"check_id":"text"})).await?;

        let evidence = store.task_evidence(&task.id).await?;
        assert_eq!(evidence["command_results"][0]["exit_code"], 0);
        assert_eq!(evidence["check_results"][0]["status"], "missing");
        Ok(())
    }

    #[tokio::test]
    async fn malformed_command_arguments_remain_reviewable() -> anyhow::Result<()> {
        let (_temp, store) = fresh().await?;
        let chat = store.create_chat(NewChat::default()).await?;
        let task = store
            .delegate("top", None, task_spec("inspect", &chat.id))
            .await?;
        let run = store
            .claim(std::iter::empty(), &[crate::store::RunLane::Manager])
            .await?
            .unwrap()
            .run;
        store.apply_inputs(&run).await?;
        let call = Call {
            id: "fixture".into(),
            name: "run_command".into(),
            arguments: "{invalid".into(),
        };
        store
            .record_reply(
                &run,
                &Item::Assistant {
                    text: String::new(),
                    calls: vec![call.clone()],
                    provider_items: vec![],
                },
                &[call],
                Value::Null,
            )
            .await?;
        let pending = store.next_call(&run).await?.unwrap();
        store
            .finish_call(
                &run,
                &pending,
                &json!({"ok":false,"error":"invalid command arguments"}),
            )
            .await?;
        store
            .record_reply(
                &run,
                &Item::Assistant {
                    text: "Reported malformed arguments".into(),
                    calls: vec![],
                    provider_items: vec![],
                },
                &[],
                Value::Null,
            )
            .await?;
        assert!(store.finish_answer(&run).await?);
        let evidence = store.task_evidence(&task.id).await?;
        assert_eq!(
            evidence["command_results"][0]["error"],
            "invalid command arguments"
        );
        assert!(evidence["command_results"][0]["command"].is_null());
        assert_eq!(
            store
                .review_task(&task.id, &run.id, None, "Inspected the error receipt")
                .await?
                .state,
            "completed"
        );
        Ok(())
    }
}
