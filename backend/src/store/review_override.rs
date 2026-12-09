use crate::error::{Fault, Result};
use crate::types::Run;
use serde_json::{Value, json};
use sqlx::SqliteConnection;

pub(super) async fn next_round(db: &mut SqliteConnection, task: &str) -> Result<i64> {
    Ok(sqlx::query_scalar(
        "SELECT MAX((SELECT COUNT(*) FROM runs WHERE task_id=t.id),
                    COALESCE(json_extract(t.spec,'$.review_round'), 1)) + 1
         FROM tasks t WHERE t.id=?",
    )
    .bind(task)
    .fetch_optional(db)
    .await?
    .ok_or_else(|| Fault::missing("review task"))?)
}

pub(super) async fn binding(db: &mut SqliteConnection, tool: &str, args: &Value) -> Result<Value> {
    if tool == "follow_up_task" {
        let task = args["task_id"]
            .as_str()
            .ok_or_else(|| Fault::invalid("missing task_id"))?;
        Ok(json!({"task_id":task,"round":next_round(db, task).await?}))
    } else {
        Ok(json!({"round":args["review_round"].as_i64().unwrap_or(1)}))
    }
}

pub(super) async fn require_grant(
    db: &mut SqliteConnection,
    actor: &Run,
    call_id: Option<&str>,
    task: Option<&str>,
    round: i64,
) -> Result<()> {
    let approved: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM approvals
         WHERE run_id=? AND call_id=? AND state='approved'
           AND json_extract(detail,'$.source')='user'
           AND json_extract(detail,'$.review_override.round')=?
           AND json_extract(detail,'$.review_override.task_id') IS ?)",
    )
    .bind(&actor.id)
    .bind(call_id)
    .bind(round)
    .bind(task)
    .fetch_one(db)
    .await?;
    if !approved {
        return Err(Fault::conflict(
            "this extra review round needs explicit user approval for this task and call",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::regressions::{assistant, claim, fresh, prompt};

    #[tokio::test]
    async fn manual_review_grant_is_bound_to_call_task_and_round() -> anyhow::Result<()> {
        let (_temp, store) = fresh().await?;
        store.submit("top", prompt("review", "fixture")).await?;
        let run = claim(&store).await?;
        store.apply_inputs(&run).await?;
        assistant(&store, &run, Some("follow_up_task")).await?;
        let call = store.next_call(&run).await?.unwrap();
        let card = store
            .ask(
                &run,
                &call,
                json!({
                    "kind":"permission","tool":"follow_up_task",
                    "review_override":{"task_id":"task-a","round":3}
                }),
            )
            .await?;
        {
            let mut db = store.pool.acquire().await?;
            assert!(
                require_grant(&mut db, &run, Some(&call.id), Some("task-a"), 3)
                    .await
                    .is_err()
            );
        }
        store.decide(&card, true).await?;
        let mut db = store.pool.acquire().await?;
        require_grant(&mut db, &run, Some(&call.id), Some("task-a"), 3).await?;
        for (call_id, task, round) in [
            (call.id.as_str(), "task-a", 4),
            (call.id.as_str(), "task-b", 3),
            ("other", "task-a", 3),
        ] {
            assert!(
                require_grant(&mut db, &run, Some(call_id), Some(task), round)
                    .await
                    .is_err()
            );
        }
        Ok(())
    }
}
