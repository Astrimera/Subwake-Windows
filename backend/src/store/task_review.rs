use super::{
    Store,
    events::{append, event},
    tasks::{Task, require_task},
};
use crate::error::{Fault, Result};
use crate::types::{Item, Run, nonempty, now};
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

async fn evidence(db: &mut SqliteConnection, task: &Task, run: &str) -> Result<Value> {
    let commands: Vec<String> = sqlx::query_scalar(
        "SELECT json_extract(CASE WHEN json_valid(call->>'$.arguments') THEN call->>'$.arguments' ELSE '{}' END,'$.command')
        FROM calls WHERE run_id=? AND state='done' AND json_extract(call,'$.name')='run_command'
          AND json_extract(output,'$.exit_code')=0 AND json_extract(output,'$.ok')=1",
    )
    .bind(run)
    .fetch_all(&mut *db)
    .await?;
    let artifacts: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT id,workspace_path,sha256 FROM files WHERE run_id=? AND workspace_path IS NOT NULL",
    )
    .bind(run)
    .fetch_all(&mut *db)
    .await?;
    let command_results: Vec<String> = sqlx::query_scalar(
        "SELECT json_object('call_id',id,'provider_call_id',json_extract(call,'$.id'),
          'command',substr(json_extract(CASE WHEN json_valid(call->>'$.arguments') THEN call->>'$.arguments' ELSE '{}' END,'$.command'),1,1024),
          'exit_code',json_extract(output,'$.exit_code'),'error',json_extract(output,'$.error'),
          'stdout',substr(json_extract(output,'$.stdout'),1,1400),
          'stderr',substr(json_extract(output,'$.stderr'),1,1400),
          'outcome_unknown',json_extract(output,'$.outcome_unknown'))
         FROM calls WHERE run_id=? AND state='done' AND json_extract(call,'$.name')='run_command'
         ORDER BY seq DESC LIMIT 24",
    )
    .bind(run)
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
    let missing_checks: Vec<_> = task
        .spec
        .checks
        .iter()
        .filter(|check| !commands.contains(check))
        .collect();
    let missing_artifacts: Vec<_> = task
        .spec
        .artifacts
        .iter()
        .filter(|path| !artifacts.iter().any(|file| file.1 == **path))
        .collect();
    Ok(
        json!({"run_id":run,"passed_commands":commands,"command_results":decode(command_results)?,"prerequisites":decode(prerequisites)?,
        "artifacts":artifacts.iter().map(|(id,path,sha)|json!({"id":id,"path":path,"sha256":sha})).collect::<Vec<_>>(),
        "missing_checks":missing_checks,"missing_artifacts":missing_artifacts}),
    )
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
        sqlx::query_as(
            "SELECT seq,substr(json_extract(item,'$.text'),1,950) FROM messages
            WHERE run_id=? AND json_extract(item,'$.type')='assistant'
                AND json_array_length(item,'$.calls')=0 ORDER BY seq DESC LIMIT 1",
        )
        .bind(&run.id)
        .fetch_optional(&mut *db)
        .await?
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
    let mut notice = format!(
        "任务 {}（{}）已进入 {}，执行记录 {}",
        task.spec.title, id, state, run.id
    );
    if let Some((_, result)) = reply {
        notice.push_str("\n执行代理的回复摘要\n");
        notice.push_str(&result);
    }
    append(
        db,
        &task.source_chat_id,
        None,
        &Item::Notice { text: notice },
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
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{
        NewChat,
        regressions::{fresh, task_spec},
    };
    use crate::types::Call;

    #[tokio::test]
    async fn malformed_command_arguments_remain_reviewable() -> anyhow::Result<()> {
        let (_temp, store) = fresh().await?;
        let chat = store.create_chat(NewChat::default()).await?;
        let task = store
            .delegate("top", None, task_spec("inspect", &chat.id))
            .await?;
        let run = store.claim(std::iter::empty()).await?.unwrap();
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
