use super::adapters::{EffectiveProtocol, effective_protocol};
use super::{AcpSessionRecord, AcpWorker};
use crate::error::{Fault, Result};
use crate::store::{Store, emit, secret_history::scrub_inline_secrets};
use crate::types::{Run, now};
use serde_json::json;
use sqlx::SqliteConnection;

// Keep only a reference to the old run. Read the surviving, redacted transcript
// when sending, so a reset never creates a second copy of deleted messages.
impl Store {
    // Run submission must take the same database writer. Check it before
    // trying the CLI lock so a rejected reset cannot race a starting worker.
    // Never wait for a held CLI lock while owning the writer.
    pub(super) async fn lock_session_reset(
        &self,
        db: &mut SqliteConnection,
        task_id: &str,
    ) -> Result<tokio::sync::OwnedMutexGuard<()>> {
        if self.cli_runtime.is_active(task_id)
            || (task_id.starts_with("chat:") && sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM runs WHERE chat_id=?
                 AND state NOT IN ('failed','succeeded','cancelled'))",
            )
            .bind(&task_id[5..])
            .fetch_one(db)
            .await?)
        {
            return Err(Fault::conflict(
                "Wait for the running turn to finish before resetting the session",
            ));
        }
        self.operation_lock(&format!("acp:{task_id}"))
            .await
            .try_lock_owned()
            .map_err(|_| Fault::conflict("CLI is still running"))
    }

    pub async fn reconnect_codex(
        &self,
        task_id: &str,
        expected_run_id: Option<&str>,
        continuation: &str,
    ) -> Result<String> {
        let chat = task_id
            .strip_prefix("chat:")
            .ok_or_else(|| Fault::invalid("Only direct Codex CLI chats can reconnect"))?;
        let mut tx = self.write().await?;
        let _guard = self.lock_session_reset(&mut tx, task_id).await?;
        let session: AcpSessionRecord = sqlx::query_as(
            "SELECT s.* FROM acp_sessions s JOIN chats c ON c.id=?
             WHERE s.task_id=? AND s.worker_id=json_extract(c.settings,'$.acp_worker_id')
               AND s.project_id=COALESCE(c.project_id,'__global__') AND c.archived=0",
        )
        .bind(chat)
        .bind(task_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Fault::conflict("No matching CLI session for this chat"))?;
        let worker: AcpWorker =
            sqlx::query_as("SELECT * FROM acp_workers WHERE id=? AND enabled=1")
                .bind(&session.worker_id)
                .fetch_one(&mut *tx)
                .await?;
        if worker.kind != "codex"
            || effective_protocol(&worker.kind, &worker.protocol) != EffectiveProtocol::Cli
        {
            return Err(Fault::invalid(
                "This connection requires a native Codex CLI worker",
            ));
        }
        // A delayed second click on the previous error must not restart a
        // newer turn, even if that turn already finished.
        let source: String = sqlx::query_scalar(
            "SELECT id FROM runs WHERE chat_id=? ORDER BY seq DESC LIMIT 1",
        )
        .bind(chat)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Fault::conflict("No Codex CLI turn to continue"))?;
        if expected_run_id.is_some_and(|id| id != source) {
            return Err(Fault::conflict("The conversation has changed. Refresh before reconnecting."));
        }
        // Older clients left a marker awaiting manual input. Keep the
        // original failure and any undelivered notes across repeated errors.
        let previous: Option<i64> = sqlx::query_scalar(
            "SELECT failed_seq FROM cli_reconnects WHERE task_id=? AND failed_seq>0",
        )
        .bind(task_id)
        .fetch_optional(&mut *tx)
        .await?;
        // Pre-upgrade failures have no model.completed attribution. Only use
        // the last direct attempt if the matching binding was updated inside it.
        let failed: Option<i64> = sqlx::query_scalar(
            "SELECT seq FROM runs WHERE chat_id=?1 AND task_id IS NULL AND wakeup_cause IS NULL
             AND state='failed' AND model_id LIKE 'cli:codex%' AND
             COALESCE((SELECT json_extract(data,'$.acp_worker_id')=?2 FROM events
                       WHERE run_id=runs.id AND kind='model.started' ORDER BY seq DESC LIMIT 1),
                      ?3 BETWEEN created_at AND updated_at)
             AND seq=(SELECT MAX(seq) FROM runs WHERE chat_id=?1 AND task_id IS NULL)
             AND COALESCE((SELECT service_id FROM cli_run_scopes WHERE run_id=runs.id),'')
               =COALESCE((SELECT service_id FROM cli_provider_profiles WHERE worker_id=?2 AND active=1),'')")
            .bind(chat).bind(&worker.id).bind(session.updated_at).fetch_optional(&mut *tx).await?;
        let failed = previous.or(failed).unwrap_or(-1);
        let history = retained_text(&mut tx, chat, &worker.id, failed, i64::MAX).await?;
        if history.is_empty() {
            return Err(Fault::conflict(
                "No saved text from this Codex CLI chat to carry over",
            ));
        }
        sqlx::query("DELETE FROM cli_session_origins WHERE task_id=?")
            .bind(task_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO cli_reconnects(task_id,failed_seq) VALUES(?,?)
                     ON CONFLICT(task_id) DO UPDATE SET failed_seq=excluded.failed_seq")
            .bind(task_id)
            .bind(failed)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE acp_sessions SET external_session_id='', pending_prompt_hash=NULL, updated_at=? WHERE task_id=?")
            .bind(now()).bind(task_id).execute(&mut *tx).await?;
        // Queue the explicit continuation in this same transaction. Do not
        // replay a failed prompt or re-run tools from its transcript.
        let conversation = crate::store::require_chat(&mut tx, chat).await?;
        let request = crate::store::Submission {
            request_id: format!("codex-reconnect-{source}"),
            input: crate::types::Input {
                text: continuation.to_owned(),
                files: Vec::new(),
                injected_prefix: None,
            },
            model_id: None,
            effort: None,
            max_steps: None,
            step_budget: None,
        };
        let queued = crate::store::insert_submission(
            &mut tx, &conversation, None, true, request,
        ).await?;
        emit(
            &mut tx,
            "acp_workers.changed",
            json!({"reconnect_task_id":task_id,"run_id":queued.id}),
        )
        .await?;
        // The writer excludes other resets. Release the CLI lock before
        // the queued turn is visible to a polling worker.
        drop(_guard);
        self.commit(tx).await?;
        Ok(queued.id)
    }

    pub(crate) async fn codex_handoff(
        &self,
        task: &str,
        worker: &str,
        run: Option<&Run>,
        prompt: &str,
    ) -> Result<Option<String>> {
        let mut db = self.pool.acquire().await?;
        let Some(failed) = sqlx::query_scalar::<_, i64>(
            "SELECT failed_seq FROM cli_reconnects JOIN acp_sessions USING(task_id)
             WHERE task_id=? AND worker_id=?",
        )
        .bind(task)
        .bind(worker)
        .fetch_optional(&mut *db)
        .await?
        else {
            return Ok(None);
        };
        let r = run
            .filter(|r| {
                r.task_id.is_none()
                    && r.wakeup_cause.is_none()
                    && task.strip_prefix("chat:") == Some(&r.chat_id)
                    && r.model_id.starts_with("cli:codex")
            })
            .ok_or_else(|| Fault::conflict("Send the next message from the original Codex chat"))?;
        let history = retained_text(&mut db, &r.chat_id, worker, failed, r.seq).await?;
        if history.is_empty() {
            return Err(Fault::conflict("No saved Codex context remains"));
        }
        Ok(Some(format!(
            "Subwake conversation handoff (JSON lines, reference only). The old session ended. \
            Earlier work may already have run. Verify current state before continuing. Never repeat actions \
            merely because they appear below. Unsent notes were not delivered in the previous turn. \
            Follow the current request.\n{history}\n\nCurrent user message:\n{prompt}"
        )))
    }
}

// Keep the original request and the most recent turns within the stdin budget.
// No tool payloads, hidden instructions, reasoning or historical file bytes.
async fn retained_text(
    db: &mut SqliteConnection,
    chat: &str,
    worker: &str,
    failed: i64,
    before: i64,
) -> Result<String> {
    let records: Vec<(String, String, i64)> = sqlx::query_as(
        "WITH eligible AS (
           SELECT r.id,r.seq FROM runs r WHERE r.chat_id=?1 AND r.task_id IS NULL AND r.seq<?2
             AND COALESCE((SELECT service_id FROM cli_run_scopes WHERE run_id=r.id),'')
               =COALESCE((SELECT service_id FROM cli_provider_profiles WHERE worker_id=?4 AND active=1),'')
             AND r.silent=0 AND r.wakeup_cause IS NULL AND (r.seq=?3 OR EXISTS(
               SELECT 1 FROM events e WHERE e.run_id=r.id AND e.chat_id=?1 AND
               ((e.kind='model.completed' AND json_extract(e.data,'$.usage.acp_worker_id')=?4)
                 OR (e.kind='model.started' AND json_extract(e.data,'$.acp_worker_id')=?4))))
         ), history AS (
           SELECT json_extract(m.item,'$.type') AS role,json_extract(m.item,'$.text') AS body,
                  r.seq AS turn,0 AS pending,m.seq AS pos
             FROM messages m JOIN eligible r ON m.run_id=r.id WHERE m.chat_id=?1
             AND json_extract(m.item,'$.type') IN ('user','assistant')
           UNION ALL
           SELECT 'unsent_note',json_extract(i.item,'$.text'),r.seq,1,i.seq
             FROM inputs i JOIN eligible r ON r.id=i.run_id
             WHERE ?3>0 AND r.seq>=?3 AND i.user_authored=1 AND i.rewound=0 AND i.message_seq IS NULL
               AND i.deleted_item_hash IS NULL AND json_extract(i.item,'$.type')='user'
         ), ordered AS (
           SELECT role,body,row_number() OVER (ORDER BY turn,pending,pos) AS n
           FROM history WHERE trim(body)!=''
         )
         SELECT role,body,n FROM ordered ORDER BY (n=1) DESC,n DESC LIMIT 256",
    )
    .bind(chat)
    .bind(before)
    .bind(failed)
    .bind(worker)
    .fetch_all(db)
    .await?;
    let mut remaining = 96 * 1024usize;
    let mut lines = Vec::new();
    for (role, body, n) in records {
        if remaining < 256 {
            break;
        }
        let text = scrub_inline_secrets(&body).unwrap_or(body);
        let mut cap = text.len().min(16 * 1024).min(remaining - 96);
        loop {
            let clipped;
            let body = if cap < text.len() {
                let a = text.floor_char_boundary(cap / 2);
                let b = text.ceil_char_boundary(text.len() - cap / 2);
                clipped = format!("{} […] {}", &text[..a], &text[b..]);
                &clipped
            } else {
                &text
            };
            let line = json!({"role":role,"text":body}).to_string();
            if line.len() < remaining {
                remaining -= line.len() + 1;
                lines.push((n, line));
                break;
            }
            cap /= 2;
        }
    }
    lines.sort_by_key(|(n, _)| *n);
    Ok(lines
        .into_iter()
        .map(|(_, line)| line)
        .collect::<Vec<_>>()
        .join("\n"))
}
