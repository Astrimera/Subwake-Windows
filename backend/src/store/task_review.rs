use super::{
    Store,
    events::event,
    supervision::{Report, ReportKind, last_reply, report, report_failed_dependencies},
    tasks::{Task, normalize_command, require_task},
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
        nonempty(note, 32 * 1024, "review note")?;
        let mut tx = self.write().await?;
        let task = require_task(&mut tx, id).await?;
        if actor.is_some_and(|chat| chat != task.source_chat_id) {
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
        sqlx::query("UPDATE tasks SET state='completed',updated_at=? WHERE id=?")
            .bind(now())
            .bind(id)
            .execute(&mut *tx)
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

    fn matches_command(&self, expected: &str) -> bool {
        let Some(actual) = self.command.as_deref() else {
            return false;
        };
        actual == expected || normalize_command(actual) == normalize_command(expected)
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
        "SELECT id AS call_id,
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
        let latest_match = executed.iter().find_map(|row| {
            if matches_check_id(row) {
                Some((row, "check_id"))
            } else if row.matches_command(&check.command) {
                Some((row, "command"))
            } else {
                None
            }
        });
        if let Some((row, matched_by)) = latest_match {
            if row.passed() {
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
        "missing_artifacts": missing_artifacts
    }))
}

pub(super) async fn settle_task(db: &mut SqliteConnection, run: &Run, state: &str) -> Result<()> {
    let Some(id) = &run.task_id else {
        return Ok(());
    };
    let task = require_task(db, id).await?;
    if task.active_run_id.as_deref() != Some(&run.id) {
        return Ok(());
    }
    let reply: Option<(i64, String)> = if state == "review" {
        last_reply(db, run).await?
    } else {
        None
    };
    let result_seq = reply.as_ref().map(|(seq, _)| *seq);
    sqlx::query("UPDATE tasks SET state=?,updated_at=?,result_message_seq=? WHERE id=?")
        .bind(state)
        .bind(now())
        .bind(result_seq)
        .bind(id)
        .execute(&mut *db)
        .await?;
    let (kind, text) = match state {
        "review" => (
            ReportKind::Result,
            reply
                .as_ref()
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
        json!({"state":state,"target_chat_id":task.target_chat_id,"result_message_seq":result_seq}),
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
