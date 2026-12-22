//! Project-level mandates are independent of coordinator commitments. Projection
//! changes and their durable delivery receipts share the caller's write lock.
mod control;
mod dispatch;
mod scheduler;
#[cfg(test)]
mod tests;

use super::{NewChat, Store, Submission, TaskSpec, emit, projects, require_chat, runs, tasks};
use crate::error::{Fault, Result};
use crate::types::{Input, Run, digest, id, nonempty, now};
pub(crate) use control::{before_forward, check_worker_chat, on_input, stop_project};
pub(crate) use dispatch::{
    bind_worker, block_reason, on_report, on_review, reserve_dispatch, review_guard, worker_tool,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

pub(crate) fn enabled() -> bool {
    !matches!(
        std::env::var("SUBWAKE_PROJECT_GOALS").as_deref(),
        Ok("off" | "false" | "0")
    )
}

#[derive(sqlx::FromRow, Debug, Serialize)]
pub(crate) struct Goal {
    pub id: String,
    pub project_id: String,
    pub manager: String,
    #[serde(skip)]
    root: String,
    pub title: String,
    pub objective: String,
    pub scope: String,
    pub acceptance: String,
    #[sqlx(json)]
    pub checks: Vec<String>,
    #[sqlx(json)]
    pub artifacts: Vec<String>,
    source_chat: Option<String>,
    #[serde(skip)]
    reference_after: i64,
    #[sqlx(default)]
    origin_chat: Option<String>,
    #[sqlx(default)]
    origin_message: Option<i64>,
    source_input: Option<i64>,
    source_part: String,
    pub state: String,
    pub reason: String,
    pub summary: String,
    pub version: i64,
    pub epoch: i64,
    pub rev: i64,
    pub priority: i64,
    pub budget: i64,
    pub token_budget: i64,
    pub tokens_used: i64,
    pub rounds: i64,
    pub depth: i64,
    pub stagnant: i64,
    evidence_hash: String,
    pub due_at: Option<i64>,
    resume_state: Option<String>,
    last_turn: i64,
    cursor: i64,
    created_at: i64,
    updated_at: i64,
}

async fn get(db: &mut SqliteConnection, key: &str) -> Result<Goal> {
    sqlx::query_as("SELECT * FROM project_goals WHERE id=?")
        .bind(key)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| Fault::missing("project goal"))
}

fn sanitize(s: &str, limit: usize) -> String {
    super::secret_history::scrub_inline_secrets(s)
        .unwrap_or_else(|| s.to_owned())
        .chars()
        .take(limit)
        .collect()
}

async fn event(
    db: &mut SqliteConnection,
    g: &Goal,
    source: &str,
    kind: &str,
    text: &str,
) -> Result<()> {
    sqlx::query(
        "INSERT OR IGNORE INTO project_goal_events(goal_id,epoch,source,kind,detail,created_at)
          VALUES(?,?,?,?,?,?)",
    )
    .bind(&g.id)
    .bind(g.epoch)
    .bind(source)
    .bind(kind)
    .bind(sanitize(text, 1800))
    .bind(now())
    .execute(&mut *db)
    .await?;
    Ok(())
}

async fn changed(db: &mut SqliteConnection, key: &str) -> Result<()> {
    let g = get(db, key).await?;
    notify_change(db, &g, false).await
}

async fn notify_change(db: &mut SqliteConnection, g: &Goal, notify: bool) -> Result<()> {
    emit(
        db,
        "project_goal.changed",
        json!({"project_id":g.project_id,"goal_id":g.id,"rev":g.rev,"notify":notify,"title":g.title,
        "state":g.state,"manager":g.manager}),
    )
    .await
}

async fn transition(db: &mut SqliteConnection, key: &str, state: &str, reason: &str) -> Result<()> {
    let g: Goal = sqlx::query_as(
        "UPDATE project_goals SET state=?,reason=?,updated_at=?,rev=rev+1,
        due_at=CASE WHEN ? IN ('waiting','deferred') THEN due_at END WHERE id=? RETURNING *",
    )
    .bind(state)
    .bind(sanitize(reason, 700))
    .bind(now())
    .bind(state)
    .bind(key)
    .fetch_one(&mut *db)
    .await?;
    event(db, &g, &format!("state:{}", g.rev), state, reason).await?;
    if state != "waiting" {
        sqlx::query(
            "DELETE FROM project_goal_slots WHERE project_id=?1 AND NOT EXISTS
            (SELECT 1 FROM project_goals WHERE project_id=?1 AND state='waiting')",
        )
        .bind(&g.project_id)
        .execute(&mut *db)
        .await?;
    }
    notify_change(
        db,
        &g,
        matches!(state, "done" | "needs_review" | "dirty" | "blocked"),
    )
    .await
}

async fn valid_source(db: &mut SqliteConnection, g: &Goal) -> Result<bool> {
    Ok(sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM projects p JOIN chats c ON c.id=p.manager_chat_id
      WHERE p.id=?1 AND p.manager_chat_id=?2 AND c.archived=0 AND p.root=?3 AND p.workspace_trusted=1
       AND NOT EXISTS(SELECT 1 FROM preferences WHERE key='project_removed:'||p.id)
       AND (?4 IS NULL OR EXISTS (SELECT 1 FROM inputs i WHERE i.seq=?4 AND i.user_authored=1
           AND i.rewound=0 AND i.deleted_item_hash IS NULL AND i.message_seq IS NOT NULL)))")
        .bind(&g.project_id).bind(&g.manager).bind(&g.root).bind(g.source_input)
        .fetch_one(db).await?)
}

pub(crate) async fn check_card_source(
    db: &mut SqliteConnection,
    seq: i64,
    part: &str,
) -> Result<()> {
    let taken: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM project_goal_actions WHERE source_input=? AND source_part=?)",
    )
    .bind(seq)
    .bind(part)
    .fetch_one(db)
    .await?;
    if taken {
        return Err(Fault::conflict(
            "this request already belongs to a project goal",
        ));
    }
    Ok(())
}

pub(crate) fn can_handoff(chat: &crate::types::Chat) -> bool {
    chat.project_id.is_some()
        && !chat.archived
        && chat.settings.acp_worker_id.is_none()
        && matches!(
            crate::agents::Tier::of(chat),
            crate::agents::Tier::Quick | crate::agents::Tier::Manager
        )
}

fn usage_tokens(usage: &Value) -> i64 {
    let count = |a: &str, b: &str| {
        usage[a]
            .as_u64()
            .or_else(|| usage[b].as_u64())
            .unwrap_or_default()
    };
    let io = count("input_tokens", "prompt_tokens")
        .saturating_add(count("output_tokens", "completion_tokens"));
    io.max(usage["total_tokens"].as_u64().unwrap_or_default())
        .min(i32::MAX as u64) as i64
}

pub(crate) async fn account_worker_reply(
    db: &mut SqliteConnection,
    run: &Run,
    usage: &Value,
    more: bool,
) -> Result<()> {
    let used = usage_tokens(usage);
    if run.task_id.is_none() || used == 0 {
        return Ok(());
    }
    let goal:Option<Goal>=sqlx::query_as("UPDATE project_goals SET tokens_used=tokens_used+?
        WHERE state='working' AND (id,epoch)=(SELECT goal_id,epoch FROM project_goal_turns WHERE worker_run=?) RETURNING *")
        .bind(used).bind(&run.id).fetch_optional(&mut *db).await?;
    if let Some(g) = goal
        && more
        && g.tokens_used >= g.token_budget
    {
        control::invalidate(db, &g, "blocked", "目标用量已达到上限，等待重新授权", false).await?;
    }
    Ok(())
}

impl Store {
    pub(crate) async fn cancelled_goal_runs(&self, key: &str) -> Result<Vec<Run>> {
        Ok(sqlx::query_as(
            "SELECT r.* FROM project_goal_turns d JOIN runs r ON r.id=d.run_id OR r.id=d.worker_run
            WHERE d.goal_id=? AND r.cancel_requested=1 AND r.state='running'",
        )
        .bind(key)
        .fetch_all(&self.pool)
        .await?)
    }

    pub async fn project_goals(&self, project: Option<&str>) -> Result<Value> {
        let rows:Vec<Goal>=sqlx::query_as("SELECT g.*,src.chat_id AS origin_chat,i.message_seq AS origin_message
          FROM project_goals g JOIN projects p ON p.id=g.project_id
          LEFT JOIN project_goal_actions a ON a.goal_id=g.id AND a.action='create'
          LEFT JOIN inputs i ON i.seq=a.source_input AND i.user_authored=1 AND i.rewound=0 AND i.deleted_item_hash IS NULL
          LEFT JOIN runs src ON src.id=i.run_id
          WHERE (?1 IS NULL OR g.project_id=?1) AND NOT EXISTS(SELECT 1 FROM preferences WHERE key='project_removed:'||p.id)
          ORDER BY CASE WHEN g.state IN ('blocked','dirty','needs_review','deferred') THEN 0
            WHEN g.state IN ('done','stopped') THEN 2 ELSE 1 END,g.priority DESC,g.updated_at DESC")
            .bind(project).fetch_all(&self.pool).await?;
        Ok(json!({"enabled":enabled(),"goals":rows}))
    }

    pub async fn goal_detail(&self, key: &str) -> Result<Value> {
        let mut tx = self.pool.begin().await?;
        let g = get(&mut tx, key).await?;
        let events:Vec<(i64,String,String,i64)>=sqlx::query_as("SELECT epoch,kind,detail,created_at FROM project_goal_events WHERE goal_id=? ORDER BY seq DESC LIMIT 50")
            .bind(key).fetch_all(&mut *tx).await?;
        let turns:Vec<(String,String,String,i64,String)>=sqlx::query_as("SELECT d.task_id,d.worker_run,t.target_chat_id,d.epoch,r.state
           FROM project_goal_turns d JOIN tasks t ON t.id=d.task_id JOIN runs r ON r.id=d.worker_run WHERE d.goal_id=? ORDER BY d.created_at DESC LIMIT 20")
            .bind(key).fetch_all(&mut *tx).await?;
        let mut data = json!({"goal":g,"events":events,"tasks":turns});
        if let Some((tid, worker, _, epoch, _)) = turns.first()
            && *epoch == g.epoch
        {
            let task = tasks::require_task(&mut tx, tid).await?;
            data["evidence"] = super::task_review::evidence(&mut tx, &task, worker).await?;
        }
        Ok(data)
    }
}
