use super::Service;
use crate::error::Result;
use crate::store::Summary;
use crate::types::now;
use serde::Serialize;
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

#[derive(Serialize)]
pub struct PromptSummaryView {
    summary: Option<Summary>,
    target_seq: i64,
    total_prompts: i64,
    covered_prompts: i64,
    partial: bool,
}

impl Service {
    pub(super) async fn summaries(self: Arc<Self>) {
        let mut running = tokio::task::JoinSet::new();
        let mut active = HashSet::new();
        loop {
            tokio::select! {
                _ = self.shutdown.cancelled() => break,
                task = running.join_next(), if !running.is_empty() => {
                    if let Some(Ok(chat)) = task { active.remove(&chat); }
                }
                _ = tokio::time::sleep(Duration::from_millis(850)) => {
                    if active.len()<2 && self.store.summary_settings().await.is_ok_and(|cfg|cfg.automatic) {
                        let due = self.store.summary_due().await.unwrap_or_default();
                        for chat in due {
                            if active.len()>=2 { break; }
                            if !active.insert(chat.clone()) { continue; }
                            let service = self.clone();
                            running.spawn(async move {
                                if let Err(error) = service.update_summary(&chat,"prompt",i64::MAX,None).await {
                                    tracing::warn!(%error,"Subwake summary update failed");
                                }
                                chat
                            });
                        }
                    }
                }
            }
        }
        running.abort_all();
        while running.join_next().await.is_some() {}
    }

    pub async fn prompt_summary(&self, chat: &str) -> Result<PromptSummaryView> {
        self.store.chat(chat).await?;
        let summary = self.store.summary(chat, "prompt").await?;
        let through = summary.as_ref().map_or(0, |summary| summary.through_seq);
        let (target_seq, total_prompts, covered_prompts) =
            self.store.prompt_progress(chat, through).await?;
        Ok(PromptSummaryView {
            summary,
            target_seq,
            total_prompts,
            covered_prompts,
            partial: covered_prompts < total_prompts,
        })
    }

    pub async fn refresh_prompt_summary(&self, chat: &str) -> Result<PromptSummaryView> {
        let history_revision = self.store.chat(chat).await?.history_revision;
        let initial = self.prompt_summary(chat).await?;
        if initial.target_seq == 0 {
            return Ok(initial);
        }
        let model = self.summary_model().await?;
        let revision = initial.summary.as_ref().map(|summary| summary.updated_at);
        let mut draft = initial
            .summary
            .as_ref()
            .filter(|value| {
                value.through_seq < initial.target_seq && value.model_id == model.model.id
            })
            .cloned()
            .unwrap_or_else(|| Summary::empty(chat, "prompt"));
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        for _ in 0..24 {
            let work =
                self.advance_summary(&mut draft, initial.target_seq.saturating_add(1), &model, None);
            match tokio::time::timeout_at(deadline, work).await {
                Ok(Ok(true)) => {}
                Ok(Ok(false)) => break,
                Ok(Err(error)) => return Err(error),
                Err(_) => {
                    draft.error = Some("summary refresh reached its deadline".into());
                    break;
                }
            }
            if draft.error.is_some() || draft.through_seq >= initial.target_seq {
                break;
            }
        }
        let partial = draft.through_seq < initial.target_seq;
        if draft.through_seq == 0
            && draft.through_offset == 0
            && let Some(previous) = initial.summary
        {
            if self.store.chat(chat).await?.history_revision != history_revision {
                return self.prompt_summary(chat).await;
            }
            let mut visible = previous;
            visible.error = draft.error;
            return Ok(PromptSummaryView {
                summary: Some(visible),
                target_seq: initial.target_seq,
                total_prompts: initial.total_prompts,
                covered_prompts: initial.covered_prompts,
                partial: true,
            });
        }
        draft.updated_at = now().max(revision.unwrap_or(0) + 1);
        let summary = self.store.write_summary(draft, revision, history_revision).await?;
        if summary.is_none() {
            return self.prompt_summary(chat).await;
        }
        let through = summary.as_ref().map_or(0, |saved| saved.through_seq);
        let (target_seq, total_prompts, covered_prompts) =
            self.store.prompt_progress(chat, through).await?;
        Ok(PromptSummaryView {
            summary,
            target_seq,
            total_prompts,
            covered_prompts,
            partial: partial || covered_prompts < total_prompts,
        })
    }
}
