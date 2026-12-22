//! A dispatch is permission to perform only the current, scoped request.
//! Read the binding in the transaction which claims the tool, independently
//! from what the model saw. Never attribute a write to a whole project/run.
mod outcomes;
#[cfg(test)]
mod tests;

pub(in crate::store) use outcomes::{completed, interrupted, retry, settle_recovery, tighten};

use crate::{
    error::{Fault, Result},
    store::{Store, ToolAccess, recovery::request_cancel_in, runs::require_run},
    types::{Run, now},
};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

/// Input acceptance precedes turn application. A card-specific correction can
/// arrive on a completely different top run while the worker is in a tool loop.
/// A dispatch expressly authorized by that input has already handled the
/// reference. It can start while its coordinator is waiting for its result.
pub(crate) async fn editing(db: &mut SqliteConnection, cid: &str, rev: i64) -> Result<bool> {
    editing_except(db, cid, rev, None).await
}

pub(crate) async fn editing_except(
    db: &mut SqliteConnection,
    cid: &str,
    rev: i64,
    except: Option<&str>,
) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM inputs i JOIN runs r ON r.id=i.run_id
           WHERE i.commitment_ref IS NOT NULL AND i.rewound=0 AND i.user_authored=1
           AND json_extract(i.commitment_ref,'$.cid')=?1
           AND json_extract(i.commitment_ref,'$.bound_rev')=?2
           AND i.deleted_item_hash IS NULL AND r.chat_id='top' AND r.id IS NOT ?3
           AND NOT EXISTS(SELECT 1 FROM commitment_links l
              WHERE l.cid=?1 AND l.bound_rev=?2 AND l.current=1 AND l.source_input_seq=i.seq
                 AND (l.role='recheck' OR (l.role='dispatch' AND l.target_input_seq IS NOT NULL)))
           AND r.state IN ('queued','running','waiting_approval','waiting_workers','needs_recovery'))",
    )
    .bind(cid)
    .bind(rev)
    .bind(except)
    .fetch_one(db)
    .await?)
}

#[derive(sqlx::FromRow)]
struct Assignment {
    cid: String,
    bound_rev: i64,
    request_id: String,
    valid: bool,
    read_only: bool,
    unresolved: bool,
    sole: bool,
}

async fn assigned(db: &mut SqliteConnection, run: &Run) -> Result<Vec<Assignment>> {
    if run.chat_id == "top" {
        return Ok(Vec::new());
    }
    Ok(sqlx::query_as(
        "SELECT l.cid, l.bound_rev, l.request_id,
         (l.current AND c.rev=l.bound_rev AND c.source_removed=0
           AND c.sealed=1 AND l.required=1 AND l.cycle_key=c.cycle_key
           AND c.state IN ('active','waiting','needs_user')
           AND (c.valid_until IS NULL OR c.valid_until>?)
           AND i.seq IS NOT NULL AND i.deleted_item_hash IS NULL AND i.rewound=0
           AND i.message_seq IS NOT NULL AND i.user_authored=0 AND l.target_chat_id=?
           AND (l.task_id IS NULL OR (t.id IS NOT NULL AND t.active_run_id=l.target_run_id
                AND t.target_chat_id=l.target_chat_id))
           AND (c.scope_id IS NULL OR EXISTS(
               SELECT 1 FROM chats h WHERE h.id=l.target_chat_id AND h.project_id=c.scope_id))
           AND EXISTS(SELECT 1 FROM messages m WHERE m.seq=i.message_seq
               AND m.run_id=i.run_id AND m.chat_id=l.target_chat_id)
           AND EXISTS(SELECT 1 FROM inputs src
               WHERE src.seq=c.origin_input_seq AND src.message_seq=c.origin_message_seq
                 AND src.rewound=0 AND src.deleted_item_hash IS NULL)
           AND (c.revision_source IS NULL OR EXISTS(
               SELECT 1 FROM inputs s WHERE s.seq=c.revision_source AND s.rewound=0
                 AND s.deleted_item_hash IS NULL AND s.message_seq IS NOT NULL))
           AND (l.source_input_seq IS NULL OR EXISTS(
               SELECT 1 FROM inputs s WHERE s.seq=l.source_input_seq AND s.rewound=0
                 AND s.deleted_item_hash IS NULL AND s.message_seq IS NOT NULL))) AS valid,
         COALESCE(json_extract(t.spec,'$.read_only') OR json_extract(t.spec,'$.task_kind')
                    IN ('advisor_plan','advisor_copy','code_review'),0) AS read_only,
         COALESCE(l.verdict='uncertain',0) AS unresolved,
         NOT EXISTS(SELECT 1 FROM inputs j WHERE j.run_id=l.target_run_id
                AND j.seq<>l.target_input_seq AND j.rewound=0 AND j.deleted_item_hash IS NULL
                AND (j.user_authored=1 OR json_extract(j.item,'$.type')='user')) AS sole
         FROM commitment_links l JOIN commitments c ON c.id=l.cid
         LEFT JOIN inputs i ON i.seq=l.target_input_seq AND i.run_id=l.target_run_id
         LEFT JOIN tasks t ON t.id=l.task_id
         WHERE l.role='dispatch' AND l.target_run_id=? AND c.kind='work'",
    )
    .bind(now())
    .bind(&run.chat_id)
    .bind(&run.id)
    .fetch_all(db)
    .await?)
}

fn readonly(name: &str, args: &Value) -> bool {
    if crate::tools::Tools::is_parallel_safe_readonly(name) {
        return true;
    }
    let action = args["action"].as_str();
    match name {
        "view_image"
        | "web_fetch"
        | "wait_for_task"
        | "wait_agent"
        | "request_user_input"
        | "report_to_parent"
        | "update_plan"
        | "ask_user"
        | "find_project_folders" => true,
        "long_term_memory" => action == Some("recall"),
        "subwake_app" => matches!(crate::http::agent_app::access(args), ToolAccess::Ordinary),
        crate::browser::TOOL => matches!(
            action,
            Some("status" | "tabs" | "snapshot" | "screenshot" | "wait_for")
        ),
        crate::computer::TOOL => matches!(crate::computer::access(args), ToolAccess::Ordinary),
        crate::qq_bridge::TOOL => action == Some("status"),
        _ => false,
    }
}

fn propagates(name: &str, args: &Value) -> bool {
    match name {
        "delegate_task"
        | "spawn_agent"
        | "start_manager"
        | "follow_up_task"
        | "follow_up_chat"
        | "send_input"
        | "resume_agent"
        | "close_agent"
        | "schedule_followup"
        | "propose_responsibility"
        | "manage_commitment"
        | "restart_subwake" => true,
        "subwake_app" | crate::qq_bridge::TOOL => !readonly(name, args),
        _ => false,
    }
}

// A stale work-card reply must not silently bypass the version check by
// using an unrelated write tool. Explicitly versioned operations have their
// own stronger checks, including batch dispatch and same-turn progress.
async fn stale_reference(
    db: &mut SqliteConnection,
    run: &Run,
    name: &str,
    args: &Value,
) -> Result<bool> {
    if run.chat_id != "top"
        || name == "manage_commitment"
        || readonly(name, args)
        || (matches!(
            name,
            "delegate_task"
                | "spawn_agent"
                | "start_manager"
                | "follow_up_task"
                | "follow_up_chat"
                | "schedule_followup"
        ) && args["commitment"].is_object())
    {
        return Ok(false);
    }
    Ok(sqlx::query_scalar(
        "WITH latest AS (
           SELECT i.commitment_ref AS ref FROM inputs i
            WHERE i.run_id=? AND i.message_seq IS NOT NULL AND i.rewound=0
              AND i.deleted_item_hash IS NULL AND (i.user_authored=1 OR i.request_key GLOB 'delegation-report:*')
            ORDER BY i.message_seq DESC LIMIT 1
         )
         SELECT EXISTS(SELECT 1 FROM latest JOIN commitments c ON c.id=json_extract(ref,'$.cid')
           WHERE c.kind='work' AND (c.source_removed=1 OR c.state IN ('closed','expired','done','paused')
             OR c.rev<>json_extract(ref,'$.bound_rev') OR c.change_seq<>json_extract(ref,'$.change_seq')
             OR c.valid_until<=?))",
    ).bind(&run.id).bind(now()).fetch_one(db).await?)
}

pub(in crate::store) async fn block_reason(
    db: &mut SqliteConnection,
    run: &Run,
    name: &str,
    args: &Value,
) -> Result<Option<&'static str>> {
    if let Some(reason) = crate::store::project_goals::block_reason(db, run, name, args).await? {
        return Ok(Some(reason));
    }
    if stale_reference(db, run, name, args).await? {
        return Ok(Some("stale_work_reference"));
    }
    if run
        .wakeup_cause
        .as_deref()
        .and_then(|v| serde_json::from_str::<Value>(v).ok())
        .is_some_and(|c| c["local_cid"].is_string())
    {
        if !super::recurring::may_start(db, run).await? {
            return Ok(Some("recurring_assignment_inactive"));
        }
        if propagates(name, args) {
            return Ok(Some("local_assignment_only"));
        }
    }
    let links = assigned(db, run).await?;
    if links.is_empty() {
        return Ok(None);
    }
    if propagates(name, args) {
        return Ok(Some("local_assignment_only"));
    }
    let read = readonly(name, args);
    if !read && (links.len() != 1 || !links[0].sole) {
        return Ok(Some("ambiguous_assignment"));
    }
    if !read && links[0].read_only {
        return Ok(Some("read_only_assignment"));
    }
    if !read && links[0].unresolved {
        return Ok(Some("unconfirmed_prior_effect"));
    }
    // Multiple read-only requests can coexist. An obsolete binding may not
    // authorize a new operation, nor block the other active request's reads.
    for link in &links {
        if link.valid && !editing(db, &link.cid, link.bound_rev).await? {
            return Ok(None);
        }
    }
    Ok(Some("assignment_changed"))
}

/// Capture provenance inside the successful pending -> running transition.
/// If more inputs arrive during execution they cannot change this attribution.
pub(in crate::store) async fn claim(
    db: &mut SqliteConnection,
    run: &Run,
    call_id: &str,
    name: &str,
    args: &Value,
) -> Result<()> {
    if run.chat_id == "top" || readonly(name, args) {
        return Ok(());
    }
    let links = assigned(db, run).await?;
    if let [link] = links.as_slice() {
        sqlx::query(
            "UPDATE calls SET work_link=?, work_started_at=?, work_attempt=work_attempt+1
                     WHERE id=? AND run_id=? AND state='running'",
        )
        .bind(&link.request_id)
        .bind(now())
        .bind(call_id)
        .bind(&run.id)
        .execute(db)
        .await?;
    }
    Ok(())
}

pub(in crate::store) fn skipped(reason: &str) -> Value {
    json!({"ok":false, "skipped":true, "reason":reason,
       "error":"This action was not started. The assignment changed, lacks a unique current scope, or does not allow this action. Do not retry or delegate it automatically. Report the reason."})
}

impl Store {
    /// A hook is itself a process. Recheck between rules, including parallel
    /// read batches and the Codex engine which do not use skip_before_hook.
    pub(crate) async fn guard_tool_hook(
        &self,
        run_id: &str,
        name: &str,
        args: &Value,
    ) -> Result<Option<&'static str>> {
        let mut tx = self.pool.begin().await?;
        let run = require_run(&mut tx, run_id).await?;
        if run.cancel_requested || run.terminal() {
            return Ok(Some("run_stopped"));
        }
        let reason = block_reason(&mut tx, &run, name, args).await?;
        tx.commit().await?;
        Ok(reason)
    }
}

async fn exclusive(db: &mut SqliteConnection, id: &str, cid: &str, old_rev: i64) -> Result<bool> {
    Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM inputs i WHERE i.run_id=?1 AND i.rewound=0
               AND i.deleted_item_hash IS NULL AND json_extract(i.item,'$.type')='user')
             AND NOT EXISTS(SELECT 1 FROM inputs i WHERE i.run_id=?1 AND i.rewound=0
               AND i.deleted_item_hash IS NULL AND (i.user_authored=1 OR
                  (json_extract(i.item,'$.type')='user' AND NOT EXISTS(
                    SELECT 1 FROM commitment_links l WHERE l.target_run_id=?1
                    AND l.target_input_seq=i.seq AND l.role='dispatch' AND l.cid=?2 AND l.bound_rev=?3))))
             AND NOT EXISTS(SELECT 1 FROM commitment_links l WHERE l.target_run_id=?1
                  AND l.role='dispatch' AND (l.cid<>?2 OR l.bound_rev<>?3))",
    ).bind(id).bind(cid).bind(old_rev).fetch_one(db).await?)
}

/// A stop request never cancels a whole shared worker. The caller has already
/// retired this revision in the same writer transaction.
pub(crate) async fn stop_execution(
    db: &mut SqliteConnection,
    cid: &str,
    old_rev: i64,
) -> Result<Value> {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT target_run_id FROM commitment_links
         WHERE cid=? AND bound_rev=? AND role='dispatch' AND target_run_id IS NOT NULL
         ORDER BY target_run_id",
    )
    .bind(cid)
    .bind(old_rev)
    .fetch_all(&mut *db)
    .await?;
    let mut result = json!({"requested":[],"stopped":[],"shared":[],"finished":[],"uncertain":[]});
    for id in ids {
        let run = require_run(db, &id).await?;
        let outcome = if run.terminal() {
            "finished"
        } else if run.chat_id == "top" || !exclusive(db, &id, cid, old_rev).await? {
            "shared"
        } else if run.state == "needs_recovery" {
            // Keep the unresolved call and its evidence. A closed assignment
            // cannot be retried even with an old approval.
            "uncertain"
        } else {
            request_cancel_in(db, &run).await?;
            if run.state == "running" {
                "requested"
            } else {
                "stopped"
            }
        };
        result[outcome]
            .as_array_mut()
            .expect("execution status array")
            .push(json!(id));
    }
    Ok(result)
}
