use super::Service;
use crate::error::Result;
use crate::extensions::roles::RoleScope;
use crate::tools::Tools;
use crate::types::{Chat, Decision, Run};
use serde_json::json;
use std::path::Path;
use std::time::{Duration, Instant};

const IDLE_POOL_MAX: usize = 16;
const IDLE_POOL_TTL: Duration = Duration::from_secs(600);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pool_key_separates_chats_tasks_roots_and_permissions() {
        let chat: Chat = serde_json::from_value(json!({
            "id":"a","kind":"agent","mode":"codey","title":"fixture","project_id":"project",
            "depth":1,"settings":{},"archived":false,"pinned":false,"read_seq":0,
            "created_at":0,"updated_at":0
        }))
        .unwrap();
        let scopes = RoleScope::full_access();
        let key = |chat: &Chat, task: &str, root: &str, permission| {
            session_configuration(
                Some(task),
                chat,
                Some(Path::new(root)),
                &scopes,
                permission,
                1,
            )
            .unwrap()
        };
        let original = key(&chat, "t", "tree1", Decision::Allow);
        let mut assigned = chat.clone();
        assigned.settings.role_id = Some("checker".into());
        assert_ne!(original, key(&assigned, "t", "tree1", Decision::Allow));
        let mut manual = chat.clone();
        manual.settings.manual_mcp_servers = true;
        assert_ne!(original, key(&manual, "t", "tree1", Decision::Allow));
        manual.settings.manual_mcp_servers = false;
        manual.settings.manual_skills = true;
        assert_ne!(original, key(&manual, "t", "tree1", Decision::Allow));
        let mut other = chat.clone();
        other.id = "b".into();
        assert_eq!(original, key(&chat, "t", "tree1", Decision::Allow));
        assert_ne!(original, key(&other, "t", "tree1", Decision::Allow));
        assert_ne!(original, key(&chat, "t2", "tree1", Decision::Allow));
        assert_ne!(original, key(&chat, "t", "tree2", Decision::Allow));
        assert_ne!(original, key(&chat, "t", "tree1", Decision::Deny));
    }
}

pub(super) struct LoadedTools {
    pub tools: Tools,
    configuration: Vec<u8>,
    loaded_at: Instant,
}

pub(super) struct PooledTools {
    state: LoadedTools,
    parked_at: Instant,
}

fn session_configuration(
    task_id: Option<&str>,
    chat: &Chat,
    workspace: Option<&Path>,
    scopes: &RoleScope,
    mcp_access: Decision,
    revision: i64,
) -> Result<Vec<u8>> {
    Ok(serde_json::to_vec(&(
        &chat.id,
        &chat.kind,
        task_id,
        &chat.project_id,
        workspace,
        &chat.settings.role_id,
        &chat.settings.skills,
        &chat.settings.mcp_servers,
        chat.settings.manual_skills,
        chat.settings.manual_mcp_servers,
        &chat.settings.plugins,
        mcp_access,
        scopes,
        revision,
    ))?)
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
        let workspace = if chat.project_id.is_some() {
            Some(self.store.workspace(chat).await?)
        } else {
            None
        };
        let configuration = session_configuration(
            run.task_id.as_deref(),
            chat,
            workspace.as_deref(),
            &scopes,
            mcp_access,
            revision,
        )?;
        if let Some(existing) = previous.filter(|state| state.configuration == configuration) {
            return Ok(existing);
        }
        // Only the same conversation, task, workspace and effective policy can resume a stateful peer.
        {
            let mut pool = self.idle_tool_pool.lock().await;
            let now = Instant::now();
            pool.retain(|entry| now.duration_since(entry.parked_at) < IDLE_POOL_TTL);
            if let Some(pos) = pool
                .iter()
                .position(|entry| entry.state.configuration == configuration)
            {
                let mut reused = pool.remove(pos).state;
                reused.loaded_at = now;
                return Ok(reused);
            }
        }
        let tools = Tools::load(
            &self.store,
            &self.client,
            chat,
            workspace,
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

    /// Return warm MCP sessions to the cross-run idle pool when a turn completes.
    pub(super) async fn release_tools(&self, state: LoadedTools) {
        if !state.tools.has_sessions() {
            return;
        }
        let mut pool = self.idle_tool_pool.lock().await;
        let now = Instant::now();
        pool.retain(|entry| now.duration_since(entry.parked_at) < IDLE_POOL_TTL);
        if pool.len() >= IDLE_POOL_MAX {
            pool.remove(0);
        }
        pool.push(PooledTools {
            state,
            parked_at: now,
        });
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

    /// Cleanup holds the checkout lock and has already ruled out active runs.
    /// Leave peers in other worktrees and interactive terminals untouched.
    pub(crate) async fn release_checkout_tools(&self, chat_id: &str, checkout: &Path) {
        self.idle_tool_pool
            .lock()
            .await
            .retain(|entry| !entry.state.tools.uses_workspace(checkout));
        self.suspended_tools
            .lock()
            .await
            .retain(|_, entry| !entry.tools.uses_workspace(checkout));
        self.codex.release_chat_mcp(chat_id).await;
    }

    pub async fn reconcile_tool_sessions(&self) -> Result<()> {
        self.codex.invalidate_mcp_sessions().await;
        self.idle_tool_pool.lock().await.clear();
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
            let workspace = if chat.project_id.is_some() {
                self.store.workspace(&chat).await.map(Some)
            } else {
                Ok(None)
            };
            let config = workspace
                .and_then(|path| {
                    session_configuration(
                        run.task_id.as_deref(),
                        &chat,
                        path.as_deref(),
                        &scopes,
                        permissions.mcp,
                        revision,
                    )
                })
                .ok();
            let mut suspended = self.suspended_tools.lock().await;
            if suspended.get(&id).is_some_and(|v| {
                v.loaded_at == loaded_at && Some(&v.configuration) != config.as_ref()
            }) {
                suspended.remove(&id);
            }
        }
        Ok(())
    }
}
