//! A profile switch moves the CLI binding, never the user's transcript.
//! Keep pending reconnects with their original service so a new gateway cannot
//! receive an earlier handoff just because it is now the default.
use crate::error::{Fault, Result};
use sqlx::SqliteConnection;

pub(super) async fn switch(
    db: &mut SqliteConnection,
    worker: &str,
    old: &str,
    new: &str,
) -> Result<()> {
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM chats c JOIN runs r ON r.chat_id=c.id
         LEFT JOIN tasks t ON t.id=r.task_id
         WHERE COALESCE(json_extract(t.spec,'$.acp_worker_id'),json_extract(c.settings,'$.acp_worker_id'))=? AND
         r.state NOT IN ('failed','succeeded','cancelled'))",
    )
    .bind(worker)
    .fetch_one(&mut *db)
    .await?
    {
        return Err(Fault::conflict("有未结束的 CLI 任务，请稍后切换。"));
    }
    if old == new {
        return Ok(());
    }
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM acp_sessions
            WHERE worker_id=? AND pending_prompt_hash IS NOT NULL)",
    )
    .bind(worker)
    .fetch_one(&mut *db)
    .await?
    {
        return Err(Fault::conflict("CLI 还有未确认的请求，请先核对原会话。"));
    }
    // A saved per-chat model is an override for this provider only.
    let picks: Vec<(String,Option<String>,Option<String>,Option<String>,Option<String>)>=
        sqlx::query_as("SELECT c.id,json_extract(c.settings,'$.acp_model'),json_extract(c.settings,'$.acp_effort'),p.model,p.effort
            FROM chats c LEFT JOIN cli_parked_picks p ON c.id=p.chat_id AND p.worker_id=?1 AND p.scope=?2
            WHERE json_extract(c.settings,'$.acp_worker_id')=?1 AND (p.chat_id IS NOT NULL
                OR json_extract(c.settings,'$.acp_model') IS NOT NULL OR json_extract(c.settings,'$.acp_effort') IS NOT NULL)")
        .bind(worker).bind(new).fetch_all(&mut *db).await?;
    for (chat, model, effort, next_model, next_effort) in picks {
        if model.is_some() || effort.is_some() {
            sqlx::query(
                "INSERT OR REPLACE INTO cli_parked_picks(chat_id,worker_id,scope,model,effort)
                VALUES(?,?,?,?,?)",
            )
            .bind(&chat)
            .bind(worker)
            .bind(old)
            .bind(model)
            .bind(effort)
            .execute(&mut *db)
            .await?;
        }
        sqlx::query("UPDATE chats SET settings=json_set(settings,'$.acp_model',?,'$.acp_effort',?) WHERE id=?")
            .bind(next_model).bind(next_effort).bind(&chat).execute(&mut *db).await?;
        sqlx::query("DELETE FROM cli_parked_picks WHERE chat_id=? AND worker_id=? AND scope=?")
            .bind(&chat)
            .bind(worker)
            .bind(new)
            .execute(&mut *db)
            .await?;
        crate::store::event(
            db,
            "chat.updated",
            Some(&chat),
            None,
            None,
            serde_json::json!({}),
        )
        .await?;
    }
    sqlx::query(
        "INSERT INTO cli_parked_threads(task_id,scope,sid,checkpoint,failed_seq,origin_id,cwd)
        SELECT a.task_id,?,a.external_session_id,a.last_checkpoint,r.failed_seq,o.external_id,o.cwd
        FROM acp_sessions a LEFT JOIN cli_reconnects r USING(task_id)
        LEFT JOIN cli_session_origins o USING(task_id) WHERE a.worker_id=?",
    )
    .bind(old)
    .bind(worker)
    .execute(&mut *db)
    .await?;
    sqlx::query("DELETE FROM cli_reconnects WHERE task_id IN (SELECT task_id FROM acp_sessions WHERE worker_id=?)")
        .bind(worker).execute(&mut *db).await?;
    sqlx::query("DELETE FROM cli_session_origins WHERE task_id IN (SELECT task_id FROM acp_sessions WHERE worker_id=?)")
        .bind(worker).execute(&mut *db).await?;
    sqlx::query("UPDATE acp_sessions SET
        external_session_id=COALESCE((SELECT sid FROM cli_parked_threads p WHERE p.task_id=acp_sessions.task_id AND scope=?),''),
        last_checkpoint=(SELECT checkpoint FROM cli_parked_threads p WHERE p.task_id=acp_sessions.task_id AND scope=?)
        WHERE worker_id=?")
        .bind(new).bind(new).bind(worker).execute(&mut *db).await?;
    sqlx::query(
        "INSERT INTO cli_reconnects(task_id,failed_seq)
        SELECT p.task_id,p.failed_seq FROM cli_parked_threads p JOIN acp_sessions USING(task_id)
        WHERE worker_id=? AND scope=? AND failed_seq IS NOT NULL",
    )
    .bind(worker)
    .bind(new)
    .execute(&mut *db)
    .await?;
    sqlx::query("INSERT INTO cli_session_origins(task_id,external_id,cwd)
        SELECT p.task_id,p.origin_id,p.cwd FROM cli_parked_threads p JOIN acp_sessions USING(task_id)
        WHERE worker_id=? AND scope=? AND origin_id IS NOT NULL")
        .bind(worker).bind(new).execute(&mut *db).await?;
    sqlx::query("DELETE FROM cli_parked_threads WHERE scope=? AND task_id IN (SELECT task_id FROM acp_sessions WHERE worker_id=?)")
        .bind(new).bind(worker).execute(db).await?;
    Ok(())
}
