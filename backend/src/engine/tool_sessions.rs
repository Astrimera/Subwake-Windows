use super::Service;
use crate::error::Result;
use crate::tools::Tools;
use crate::types::{Chat, Decision, Run};
use serde_json::json;
use std::time::Instant;

pub(super) struct LoadedTools {
    pub tools: Tools,
    configuration: Vec<u8>,
    loaded_at: Instant,
}

impl Service {
    pub(super) async fn load_tools(
        &self,
        run: &Run,
        chat: &Chat,
        previous: Option<LoadedTools>,
    ) -> Result<LoadedTools> {
        let (permissions, scopes) = self.store.execution_policy(run).await?;
        let mcp_access = permissions.mcp;
        let revision = self.store.extension_revision().await?;
        let configuration = serde_json::to_vec(&(
            &chat.settings.skills,
            &chat.settings.mcp_servers,
            &chat.settings.plugins,
            mcp_access == Decision::Deny,
            &scopes,
            revision,
        ))?;
        if let Some(existing) = previous.filter(|state| state.configuration == configuration) {
            return Ok(existing);
        }
        let tools = Tools::load(
            &self.store,
            &self.client,
            chat,
            run.task_id.is_some(),
            mcp_access,
            &scopes,
        )
        .await?;
        if !tools.unavailable.is_empty() {
            self.store
                .emit_run(
                    run,
                    "extensions.unavailable",
                    json!({"mcp_servers":tools.unavailable}),
                )
                .await?;
        }
        Ok(LoadedTools {
            tools,
            configuration,
            loaded_at: Instant::now(),
        })
    }

    pub(super) async fn park_tools(&self, run: &Run, state: LoadedTools) -> Result<()> {
        if !state.tools.has_sessions() {
            return Ok(());
        }
        let mut suspended = self.suspended_tools.lock().await;
        if self.store.run(&run.id).await?.terminal() {
            return Ok(());
        }
        if suspended.len() >= 16 {
            let oldest = suspended
                .iter()
                .min_by_key(|(_, v)| v.loaded_at)
                .map(|(id, _)| id.clone());
            if let Some(id) = oldest {
                suspended.remove(&id);
                let evicted = self.store.run(&id).await?;
                self.store
                    .emit_run(
                        &evicted,
                        "extensions.session_released",
                        json!({"reason":"session capacity"}),
                    )
                    .await?;
            }
        }
        suspended.insert(run.id.clone(), state);
        Ok(())
    }

    pub async fn reconcile_tool_sessions(&self) -> Result<()> {
        let candidates: Vec<_> = self
            .suspended_tools
            .lock()
            .await
            .iter()
            .map(|(id, v)| (id.clone(), v.loaded_at))
            .collect();
        for (id, loaded_at) in candidates {
            let run = self.store.run(&id).await?;
            let chat = self.store.chat(&run.chat_id).await?;
            let (permissions, scopes) = self.store.execution_policy(&run).await?;
            let revision = self.store.extension_revision().await?;
            let config = serde_json::to_vec(&(
                &chat.settings.skills,
                &chat.settings.mcp_servers,
                &chat.settings.plugins,
                permissions.mcp == Decision::Deny,
                &scopes,
                revision,
            ))?;
            let mut suspended = self.suspended_tools.lock().await;
            if suspended
                .get(&id)
                .is_some_and(|v| v.loaded_at == loaded_at && v.configuration != config)
            {
                suspended.remove(&id);
            }
        }
        Ok(())
    }
}
