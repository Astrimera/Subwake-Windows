use super::agent_architecture::{AgentArchitectureSettings, read_settings};
use super::{Store, emit};
use crate::error::Result;
use crate::provider;
use crate::types::now;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct Summary {
    pub chat_id: String,
    pub kind: String,
    pub through_seq: i64,
    pub through_offset: i64,
    pub attempted_seq: i64,
    pub text: String,
    pub model_id: String,
    pub error: Option<String>,
    pub updated_at: i64,
}

impl Summary {
    pub fn empty(chat: &str, kind: &str) -> Self {
        Self {
            chat_id: chat.into(),
            kind: kind.into(),
            through_seq: 0,
            through_offset: 0,
            attempted_seq: 0,
            text: String::new(),
            model_id: String::new(),
            error: None,
            updated_at: 0,
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SummarySettings {
    pub model_id: Option<String>,
    pub automatic: bool,
}

impl Store {
    pub async fn summary_settings(&self) -> Result<SummarySettings> {
        let rows: Vec<(String,String)> = sqlx::query_as("SELECT key,value FROM preferences WHERE key IN ('summary_model','automatic_summaries')")
            .fetch_all(&self.pool).await?;
        let map: HashMap<_, _> = rows.into_iter().collect();
        Ok(SummarySettings {
            model_id: map.get("summary_model").cloned(),
            automatic: map.get("automatic_summaries").is_none_or(|v| v == "1"),
        })
    }

    pub async fn set_summary_settings(&self, settings: SummarySettings) -> Result<SummarySettings> {
        let mut tx = self.write().await?;
        if let Some(id) = &settings.model_id {
            provider::registry::select_model(&mut tx, Some(id), None).await?;
        }
        sqlx::query("DELETE FROM preferences WHERE key='summary_model'")
            .execute(&mut *tx)
            .await?;
        if let Some(id) = &settings.model_id {
            sqlx::query("INSERT INTO preferences(key,value) VALUES('summary_model',?)")
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query(
            "INSERT INTO preferences(key,value) VALUES('automatic_summaries',?)
                     ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(if settings.automatic { "1" } else { "0" })
        .execute(&mut *tx)
        .await?;
        emit(&mut tx, "summary.settings", json!({})).await?;
        self.commit(tx).await?;
        Ok(settings)
    }

    pub async fn summary(&self, chat: &str, kind: &str) -> Result<Option<Summary>> {
        Ok(
            sqlx::query_as("SELECT * FROM summaries WHERE chat_id=? AND kind=?")
                .bind(chat)
                .bind(kind)
                .fetch_optional(&self.pool)
                .await?,
        )
    }

    /// Rewinds already invalidate all summaries for the chat. Each provider
    /// binding has a separate cursor so an opaque item never crosses providers.
    pub(crate) async fn save_codex_window(
        &self,
        run: &crate::types::Run,
        history_revision: i64,
        key: &str,
        through: i64,
        encoded: &str,
        data: Value,
    ) -> Result<()> {
        let mut tx = self.write().await?;
        let changed = sqlx::query(
            "INSERT INTO summaries(chat_id,kind,through_seq,through_offset,attempted_seq,text,model_id,error,updated_at)
             SELECT ?,?,?,0,?,?,?,NULL,? WHERE EXISTS (
                 SELECT 1 FROM runs r JOIN chats c ON c.id=r.chat_id
                 WHERE r.id=? AND r.chat_id=? AND r.model_id=? AND r.state='running'
                   AND r.cancel_requested=0 AND c.history_revision=?
             )
             ON CONFLICT(chat_id,kind) DO UPDATE SET
               through_seq=excluded.through_seq,attempted_seq=excluded.attempted_seq,
               text=excluded.text,model_id=excluded.model_id,error=NULL,updated_at=excluded.updated_at",
        )
        .bind(&run.chat_id).bind(key).bind(through).bind(through).bind(encoded)
        .bind(&run.model_id).bind(now()).bind(&run.id).bind(&run.chat_id).bind(&run.model_id)
        .bind(history_revision)
        .execute(&mut *tx).await?;
        if changed.rows_affected() != 1 {
            return Err(crate::error::Fault::conflict(
                "run changed during compaction",
            ));
        }
        // A temporary recovery note never displaces a successful provider
        // checkpoint. Retire that note only after catching up to its cursor.
        if !key.ends_with(":recovery") {
            sqlx::query("DELETE FROM summaries WHERE chat_id=? AND kind=? AND through_seq<=?")
                .bind(&run.chat_id)
                .bind(format!("{key}:recovery"))
                .bind(through)
                .execute(&mut *tx)
                .await?;
        }
        super::events::run_event(&mut tx, run, "context.compacted", data).await?;
        self.commit(tx).await
    }

    // Input sequence numbers are shared across chats and can have gaps after
    // history edits. Count only eligible prompts from this conversation.
    // A queued plan prompt may still need consent to use a different account.
    pub(crate) async fn prompt_progress(&self, chat: &str, through: i64) -> Result<(i64, i64, i64)> {
        Ok(sqlx::query_as(
            "SELECT COALESCE(MAX(i.seq),0), COUNT(*), COUNT(CASE WHEN i.seq<=? THEN 1 END)
             FROM inputs i JOIN runs r ON r.id=i.run_id
             WHERE r.chat_id=? AND i.rewound=0 AND i.user_authored=1
             AND (i.message_seq IS NOT NULL OR NOT EXISTS(SELECT 1 FROM chatgpt_plan_runs p WHERE p.run_id=i.run_id))",
        )
        .bind(through)
        .bind(chat)
        .fetch_one(&self.pool)
        .await?)
    }

    pub(crate) async fn summary_due(&self) -> Result<Vec<String>> {
        let due = sqlx::query_scalar(
            "SELECT c.id FROM chats c
            LEFT JOIN summaries s ON s.chat_id=c.id AND s.kind='prompt'
            WHERE EXISTS(SELECT 1 FROM models) AND EXISTS(SELECT 1 FROM inputs i JOIN runs r ON r.id=i.run_id
            WHERE r.chat_id=c.id AND i.rewound=0 AND i.user_authored=1
            AND (i.message_seq IS NOT NULL OR NOT EXISTS(SELECT 1 FROM chatgpt_plan_runs p WHERE p.run_id=i.run_id))
            AND i.seq>COALESCE(s.through_seq,0)
            AND (s.error IS NULL OR s.updated_at < ?))
            ORDER BY COALESCE(s.updated_at,0), c.updated_at, c.id LIMIT 8",
        )
        .bind(now() - 60_000)
        .fetch_all(&self.pool)
        .await?;
        Ok(due)
    }

    pub(crate) async fn write_summary(
        &self,
        summary: Summary,
        previous_version: Option<i64>,
        history_revision: i64,
    ) -> Result<Option<Summary>> {
        let data = json!({"chat_id":summary.chat_id,"kind":summary.kind});
        self.persist_summary(summary, previous_version, history_revision, ("summary.updated", data), None)
            .await
    }

    pub(crate) async fn write_context_checkpoint(
        &self,
        summary: Summary,
        previous_version: Option<i64>,
        history_revision: i64,
        settings: AgentArchitectureSettings,
        usage: Value,
    ) -> Result<Option<Summary>> {
        let data = json!({
            "chat_id":summary.chat_id, "through_seq":summary.through_seq,
            "model_id":summary.model_id, "error":summary.error, "usage":usage
        });
        self.persist_summary(
            summary,
            previous_version,
            history_revision,
            ("context.checkpoint_updated", data),
            Some(settings),
        )
        .await
    }

    async fn persist_summary(
        &self,
        summary: Summary,
        previous_version: Option<i64>,
        history_revision: i64,
        event: (&str, Value),
        settings: Option<AgentArchitectureSettings>,
    ) -> Result<Option<Summary>> {
        let mut tx = self.write().await?;
        if let Some(expected) = settings
            && read_settings(&mut *tx).await? != expected
        {
            return Ok(None);
        }
        // A summary may have started before the first summary row existed.
        // Comparing only its timestamp cannot detect deletion in that case.
        let current_revision: i64 = sqlx::query_scalar("SELECT history_revision FROM chats WHERE id=?")
            .bind(&summary.chat_id)
            .fetch_one(&mut *tx)
            .await?;
        if current_revision != history_revision {
            return Ok(None);
        }
        let current: Option<Summary> =
            sqlx::query_as("SELECT * FROM summaries WHERE chat_id=? AND kind=?")
                .bind(&summary.chat_id)
                .bind(&summary.kind)
                .fetch_optional(&mut *tx)
                .await?;
        if current.as_ref().map(|value| value.updated_at) != previous_version {
            return Ok(current);
        }
        sqlx::query("INSERT INTO summaries(chat_id,kind,through_seq,through_offset,attempted_seq,text,model_id,error,updated_at)
                    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(chat_id,kind) DO UPDATE SET
                    through_seq=excluded.through_seq,through_offset=excluded.through_offset,attempted_seq=excluded.attempted_seq,
                    text=excluded.text,model_id=excluded.model_id,error=excluded.error,updated_at=excluded.updated_at")
            .bind(&summary.chat_id).bind(&summary.kind).bind(summary.through_seq).bind(summary.through_offset)
            .bind(summary.attempted_seq).bind(&summary.text).bind(&summary.model_id)
            .bind(&summary.error).bind(summary.updated_at).execute(&mut *tx).await?;
        emit(&mut tx, event.0, event.1).await?;
        self.commit(tx).await?;
        Ok(Some(summary))
    }
}
