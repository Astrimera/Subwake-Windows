//! Native 100% Codex-compatible Agent Mode inside Subwake.
//!
//! Switchable globally (`AgentArchitecture::Codex`) or per-chat
//! (`ChatSettings.agent_mode = Some("codex")`), faithfully re-implementing
//! `codex-rs` context management, WorldState diffs, compaction (Remote V2 +
//! Local), Responses API wire protocol, built-in tools (`exec_command`,
//! `write_stdin`, freeform `apply_patch`, `update_plan`, `request_user_input`,
//! `view_image`, `web_search`, V1 multi-agent), Codex MCP (`config.toml`,
//! namespaced tools, schema sanitization/compaction, resource tools, BM25
//! `tool_search`), and Codex progressive-disclosure Skills (`$skill` mentions).

pub mod agents_md;
pub mod apply_patch;
mod chat_media;
pub mod compact;
pub mod config;
pub mod context;
mod directives;
mod history;
mod media;
pub mod environment;
pub mod mcp;
mod mcp_consent;
pub mod prompts;
pub mod skills;
pub mod tools;
pub mod truncate;
pub mod turn;
mod window;

use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::Mutex;
use turn::CodexSession;

/// Thread-safe registry of live per-chat Codex sessions.
#[derive(Default)]
pub struct CodexSessionRegistry {
    sessions: Mutex<HashMap<String, Arc<Mutex<CodexSession>>>>,
    mcp_policy: std::sync::Mutex<tokio_util::sync::CancellationToken>,
}

impl CodexSessionRegistry {
    pub async fn get_or_init(
        &self,
        chat_id: &str,
        base_instructions: &str,
    ) -> Arc<Mutex<CodexSession>> {
        let mut map = self.sessions.lock().await;
        map.entry(chat_id.to_owned())
            .or_insert_with(|| {
                Arc::new(Mutex::new(CodexSession::new(
                    chat_id.to_owned(),
                    base_instructions.to_owned(),
                )))
            })
            .clone()
    }

    pub(crate) fn mcp_policy(&self) -> tokio_util::sync::CancellationToken {
        self.mcp_policy.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub(crate) async fn release_chat_mcp(&self, chat_id: &str) {
        let session = self.sessions.lock().await.get(chat_id).cloned();
        if let Some(session) = session {
            session.lock().await.mcp = mcp::CodexMcpManager::default();
        }
    }

    pub(crate) async fn invalidate_mcp_sessions(&self) {
        {
            let mut policy = self.mcp_policy.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *policy).cancel();
        }
        let sessions: Vec<_> = self.sessions.lock().await.values().cloned().collect();
        for session in sessions {
            session.lock().await.mcp = mcp::CodexMcpManager::default();
        }
    }

    /// Editing history must not tear down terminals or MCP connections. The
    /// next turn will rebuild the context using the retained database rows.
    pub(crate) async fn invalidate_history(&self, chat_id: &str) -> crate::error::Result<()> {
        let session = self.sessions.lock().await.get(chat_id).cloned();
        if let Some(session) = session {
            // The caller holds the database writer. A turn holding the session
            // lock may itself be waiting on the writer, so never wait here.
            let mut session = session.try_lock().map_err(|_| {
                crate::error::Fault::conflict("stop or finish active runs before editing history")
            })?;
            session.invalidate_history();
        }
        Ok(())
    }

    pub async fn reset_chat(&self, chat_id: &str) {
        if let Some(sess) = self.sessions.lock().await.remove(chat_id) {
            let exec_pool = sess.lock().await.exec_pool.clone();
            exec_pool.shutdown_all().await;
        }
    }

    pub async fn shutdown_all(&self) {
        let drained: Vec<Arc<Mutex<CodexSession>>> =
            self.sessions.lock().await.drain().map(|(_, v)| v).collect();
        for sess in drained {
            let exec_pool = sess.lock().await.exec_pool.clone();
            exec_pool.shutdown_all().await;
        }
    }
}
