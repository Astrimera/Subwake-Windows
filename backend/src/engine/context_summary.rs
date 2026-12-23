use super::Service;
use crate::error::Result;
use crate::provider::RegistryReply;
use crate::types::Run;
use std::time::Duration;

impl Service {
    pub(super) async fn context_summary(
        &self,
        run: &Run,
        before: i64,
        model: &RegistryReply,
    ) -> Result<Option<String>> {
        let chat = run.chat_id.as_str();
        let target: Option<i64> =
            sqlx::query_scalar("SELECT MAX(seq) FROM messages WHERE chat_id=? AND seq<?")
                .bind(chat)
                .bind(before)
                .fetch_one(&self.store.pool)
                .await?;
        let Some(target) = target else {
            return Ok(None);
        };

        let compact = async {
            for _ in 0..3 {
                let Some(summary) = self
                    .update_summary(chat, "context", before, Some((model, run)))
                    .await?
                else {
                    break;
                };
                if summary.through_seq >= target || summary.error.is_some() {
                    break;
                }
            }
            Ok::<_, crate::error::Fault>(())
        };
        let _ = tokio::time::timeout(Duration::from_secs(10), compact).await;
        let summary = self
            .store
            .summary(chat, "context")
            .await?
            .filter(|value| value.through_seq <= target);
        let through = summary.as_ref().map_or(0, |value| value.through_seq);
        let mut text = summary.map_or_else(String::new, |value| value.text);
        if through < target {
            let count: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM messages WHERE chat_id=? AND seq>? AND seq<=?",
            )
            .bind(chat)
            .bind(through)
            .bind(target)
            .fetch_one(&self.store.pool)
            .await?;
            let excerpts: Vec<(i64, String)> = sqlx::query_as(
                "SELECT seq,substr(json_extract(item,'$.text'),1,135) FROM messages
                WHERE chat_id=? AND seq>? AND seq<=? AND json_extract(item,'$.type')='user'
                ORDER BY seq DESC LIMIT 2",
            )
            .bind(chat)
            .bind(through)
            .bind(target)
            .fetch_all(&self.store.pool)
            .await?;
            text.push_str(&format!("\n{count} earlier records through message {target} lack a model summary. Retrieve them via read_chat before_seq={before} for exact details."));
            for (seq, excerpt) in excerpts.into_iter().rev() {
                text.push_str(&format!("\nUser excerpt #{seq}: {excerpt}"));
            }
        }
        Ok(Some(text))
    }
}
