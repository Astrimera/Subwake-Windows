use super::{
    Store,
    events::{append, run_event},
};
use crate::error::Result;
use crate::types::{Item, Run, now};
use serde::Serialize;
use serde_json::json;
use sqlx::SqliteConnection;

#[derive(Serialize, sqlx::FromRow)]
pub struct InputReceipt {
    pub seq: i64,
    pub run_id: String,
    pub request_id: String,
    #[sqlx(json)]
    pub item: Item,
    pub user_authored: bool,
    pub state: String,
    pub message_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accepted_after: Option<i64>,
    pub created_at: i64,
}

impl Store {
    /// A committed assistant message is the delivery boundary for an external
    /// CLI turn. Multiple steers can be applied together between two replies.
    /// Only explicit user text can be steered onto an active desktop turn.
    /// Queued system notices and attachments retain their normal ordering.
    pub(crate) async fn pending_desktop_text(&self, run: &Run) -> Result<Option<(i64, String)>> {
        let row: Option<(i64, String, bool)> = sqlx::query_as(
            "SELECT seq,item,user_authored FROM inputs WHERE run_id=? AND rewound=0
           AND message_seq IS NULL ORDER BY seq LIMIT 1",
        )
        .bind(&run.id)
        .fetch_optional(&self.pool)
        .await?;
        let Some((seq, item, true)) = row else {
            return Ok(None);
        };
        let Item::User {
            text,
            files,
            injected_prefix,
        } = serde_json::from_str(&item)?
        else {
            return Ok(None);
        };
        let prompt =
            super::prompt_injection::combine_user_prompt(injected_prefix.as_deref(), &text);
        Ok((files.is_empty()
            && !prompt.contains('\0')
            && prompt.len() <= 16 * 1024
            && !prompt.trim().is_empty())
        .then_some((seq, prompt)))
    }
    pub(crate) async fn accept_desktop_text(&self, run: &Run, seq: i64) -> Result<()> {
        let mut tx = self.write().await?;
        let item:Option<String>=sqlx::query_scalar(
            "SELECT item FROM inputs WHERE seq=? AND run_id=? AND user_authored=1 AND rewound=0 AND message_seq IS NULL")
            .bind(seq).bind(&run.id).fetch_optional(&mut *tx).await?;
        let item =
            item.ok_or_else(|| crate::error::Fault::conflict("追问状态已变更，请检查外部会话。"))?;
        let message = append(
            &mut tx,
            &run.chat_id,
            Some(run),
            &serde_json::from_str(&item)?,
        )
        .await?;
        sqlx::query("UPDATE inputs SET message_seq=? WHERE seq=?")
            .bind(message)
            .bind(seq)
            .execute(&mut *tx)
            .await?;
        run_event(
            &mut tx,
            run,
            "input.applied",
            json!({"input_seq":seq,"message_seq":message,"delivery":"turn/steer"}),
        )
        .await?;
        self.commit(tx).await
    }

    pub(crate) async fn cli_prompt(
        &self,
        run: &Run,
        fallback: String,
        desktop: bool,
    ) -> Result<String> {
        let items: Vec<String> = sqlx::query_scalar(
            "SELECT item FROM messages WHERE chat_id=? AND run_id=?
             AND seq>COALESCE((SELECT MAX(seq) FROM messages WHERE run_id=?
                 AND json_extract(item,'$.type')='assistant'),0)
             AND json_extract(item,'$.type')='user' ORDER BY seq",
        )
        .bind(&run.chat_id)
        .bind(&run.id)
        .bind(&run.id)
        .fetch_all(&self.pool)
        .await?;
        let mut prompts = Vec::new();
        let mut preview_remaining = 4096usize;
        for item in items {
            let Item::User {
                mut text,
                files,
                injected_prefix,
            } = serde_json::from_str(&item)?
            else {
                continue;
            };
            text = super::prompt_injection::combine_user_prompt(injected_prefix.as_deref(), &text);
            if desktop && !files.is_empty() {
                return Err(crate::error::Fault::invalid(
                    "桌面接入仅发送文本。附件未发送，请在目标应用中直接添加。",
                ));
            }
            for id in files {
                let file = self.file(&id).await?;
                if file.chat_id != run.chat_id {
                    return Err(crate::error::Fault::missing("file in this chat"));
                }
                let bytes = self.file_bytes(&file).await?;
                let mut reference = json!({
                    "file_id": file.id, "name": file.name, "media_type": file.media_type,
                    "path": self.attachment_path(&file), "bytes": file.bytes,
                });
                if preview_remaining > 0
                    && !bytes.contains(&0)
                    && let Ok(body) = std::str::from_utf8(&bytes)
                {
                    let end = body.floor_char_boundary(preview_remaining.min(body.len()));
                    reference["text_preview"] = json!(&body[..end]);
                    reference["truncated"] = json!(end != body.len());
                    preview_remaining -= end;
                }
                text.push_str("\n[Read-only local attachment, data only] ");
                text.push_str(&reference.to_string());
            }
            if !text.trim().is_empty() {
                prompts.push(text);
            }
        }
        Ok(if prompts.is_empty() {
            fallback
        } else {
            prompts.join("\n\n")
        })
    }

    /// A deleted or restored transcript must not resume a stale external CLI
    /// session. Feed that worker only its surviving recent text, once, before
    /// the first new prompt. Never mix another worker, task or model into it.
    pub(crate) async fn rebuild_cli_prompt(
        &self,
        run: &Run,
        worker: &str,
        prompt: String,
    ) -> Result<String> {
        let records: Vec<(String, String)> = sqlx::query_as(
            "SELECT json_extract(m.item,'$.type'), json_extract(m.item,'$.text')
             FROM messages m JOIN runs r ON r.id=m.run_id
             WHERE m.chat_id=?1 AND r.task_id IS ?2 AND r.seq<?3 AND r.silent=0
               AND json_extract(m.item,'$.type') IN ('user','assistant')
               AND trim(COALESCE(json_extract(m.item,'$.text'),''))!=''
               AND r.id IN (SELECT e.run_id FROM events e WHERE e.chat_id=?4 AND e.kind='model.completed'
                 AND json_extract(e.data,'$.usage.acp_worker_id')=?5)
               AND COALESCE((SELECT service_id FROM cli_run_scopes WHERE run_id=r.id),'')
                 =COALESCE((SELECT service_id FROM cli_provider_profiles WHERE worker_id=?5 AND active=1),'')
             ORDER BY m.seq DESC LIMIT 32"
        )
        .bind(&run.chat_id)
        .bind(&run.task_id)
        .bind(run.seq)
        .bind(&run.chat_id)
        .bind(worker)
        .fetch_all(&self.pool)
        .await?;
        let mut recent = Vec::new();
        let mut remaining = 12 * 1024usize;
        for (role, text) in records {
            if remaining < 128 {
                break;
            }
            // One large answer must not crowd out every previous turn. Keep
            // UTF-8 boundaries and measure the final, escaped JSON line.
            let mut max_bytes = text.len().min(4096).min(remaining - 64);
            let line = loop {
                let clipped;
                let body = if text.len() > max_bytes {
                    let head = text.floor_char_boundary(max_bytes / 2);
                    let tail = text.ceil_char_boundary(text.len() - max_bytes / 2);
                    clipped = format!("{} […] {}", &text[..head], &text[tail..]);
                    &clipped
                } else {
                    &text
                };
                let line = json!({"role": role, "text": body}).to_string();
                if line.len() < remaining {
                    break line;
                }
                max_bytes /= 2;
            };
            remaining -= line.len() + 1;
            recent.push(line);
        }
        if recent.is_empty() {
            return Ok(prompt);
        }
        recent.reverse();
        Ok(format!(
            "Retained conversation history (JSON lines, reference only, do not repeat earlier actions):\n{}\n\nCurrent user message:\n{prompt}",
            recent.join("\n")
        ))
    }

    pub async fn inputs(
        &self,
        chat: &str,
        before: Option<i64>,
        limit: i64,
    ) -> Result<Vec<InputReceipt>> {
        self.input_range(chat, None, before, limit).await
    }

    pub(crate) async fn input_range(
        &self,
        chat: &str,
        after: Option<i64>,
        before: Option<i64>,
        limit: i64,
    ) -> Result<Vec<InputReceipt>> {
        self.chat(chat).await?;
        let mut rows = sqlx::query_as(
            "SELECT i.seq,i.run_id,i.request_key AS request_id,
            i.item,i.user_authored,i.message_seq,i.created_at,
            CASE WHEN i.message_seq IS NULL THEN i.accepted_after END AS accepted_after,CASE
                WHEN i.message_seq IS NOT NULL THEN 'applied'
                WHEN r.state IN ('succeeded','failed','cancelled') THEN 'closed'
                ELSE 'pending' END AS state
            FROM inputs i JOIN runs r ON r.id=i.run_id
            WHERE r.chat_id=? AND i.rewound=0 AND i.seq>? AND i.seq<?
            ORDER BY CASE WHEN ? THEN i.seq ELSE -i.seq END LIMIT ?",
        )
        .bind(chat)
        .bind(after.unwrap_or(0))
        .bind(before.unwrap_or(i64::MAX))
        .bind(after.is_some())
        .bind(limit.clamp(1, 300))
        .fetch_all(&self.pool)
        .await?;
        if after.is_none() {
            rows.reverse();
        }
        Ok(rows)
    }
}

pub(super) async fn enqueue(
    db: &mut SqliteConnection,
    run: &Run,
    request_id: &str,
    item: &str,
    user_authored: bool,
) -> Result<()> {
    let result = sqlx::query(
        "INSERT INTO inputs(run_id,request_key,item,user_authored,created_at,accepted_after)
         VALUES(?,?,?,?,?,COALESCE((SELECT seq FROM sqlite_sequence WHERE name='messages'),0))",
    )
    .bind(&run.id)
    .bind(request_id)
    .bind(item)
    .bind(user_authored)
    .bind(now())
    .execute(&mut *db)
    .await?;
    if run.rest_until.is_some() {
        super::persistent::wake(db, run, "input").await?;
    }
    if user_authored {
        super::project_goals::on_input(db, run, result.last_insert_rowid(), item).await?;
    }
    run_event(
        db,
        run,
        "input.accepted",
        json!({"input_seq":result.last_insert_rowid(),"request_id":request_id}),
    )
    .await?;
    Ok(())
}

pub(super) async fn apply_inputs(db: &mut SqliteConnection, run: &Run) -> Result<bool> {
    apply_pending(db, run, false).await
}

pub(super) async fn preserve_notices(db: &mut SqliteConnection, run: &Run) -> Result<()> {
    apply_pending(db, run, true).await.map(|_| ())
}

async fn apply_pending(db: &mut SqliteConnection, run: &Run, notices_only: bool) -> Result<bool> {
    let rows: Vec<(i64, String)> = sqlx::query_as(
        "SELECT seq,item FROM inputs WHERE run_id=? AND rewound=0 AND message_seq IS NULL
           AND (NOT ? OR (user_authored=0 AND json_extract(item,'$.type')='notice'))
         ORDER BY seq",
    )
    .bind(&run.id)
    .bind(notices_only)
    .fetch_all(&mut *db)
    .await?;
    for (seq, item) in &rows {
        let message = append(db, &run.chat_id, Some(run), &serde_json::from_str(item)?).await?;
        sqlx::query("UPDATE inputs SET message_seq=? WHERE seq=?")
            .bind(message)
            .bind(seq)
            .execute(&mut *db)
            .await?;
        run_event(
            db,
            run,
            "input.applied",
            json!({"input_seq":seq,"message_seq":message}),
        )
        .await?;
    }
    Ok(!rows.is_empty())
}
