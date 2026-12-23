pub(crate) mod context;
mod context_summary;
pub(crate) mod dream;
pub(crate) mod group;
mod prompt_summary;
mod project_goals;
mod responsibilities;
pub(crate) mod restart;
mod summary;
mod tool_sessions;
mod quota;
mod turn;

pub use crate::store::SummarySettings;

use crate::error::{Fault, Result};
use crate::provider;
use crate::store::{RunLane, Store};
use crate::types::Run;
use futures::FutureExt;
use std::collections::HashMap;
use std::panic::AssertUnwindSafe;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

pub struct Service {
    pub store: Store,
    pub(crate) client: reqwest::Client,
    pub(crate) shutdown: CancellationToken,
    pub(crate) writes: Arc<Mutex<()>>,
    pub(super) dream_lock: Arc<Mutex<()>>,
    pub(crate) oauth: crate::extensions::oauth::Broker,
    pub(crate) chatgpt: crate::provider::chatgpt::Broker,
    pub(crate) computer: crate::computer::ComputerUse,
    pub(crate) qq_bridge: crate::qq_bridge::QqBridge,
    pub(crate) terminals: crate::terminal_sessions::TerminalManager,
    pub(crate) world_state: context::world_state::WorldStateRegistry,
    pub(crate) codex: crate::codex_mode::CodexSessionRegistry,
    active: Mutex<HashMap<String, ActiveRun>>,
    suspended_tools: Mutex<HashMap<String, tool_sessions::LoadedTools>>,
    idle_tool_pool: Mutex<Vec<tool_sessions::PooledTools>>,
    workers: usize,
}

struct ActiveRun {
    cancel: CancellationToken,
    preempt: Arc<tokio::sync::Notify>,
    lane: RunLane,
}

impl Service {
    pub fn new(
        store: Store,
        workers: usize,
        shutdown: CancellationToken,
        loopback: &str,
    ) -> anyhow::Result<Self> {
        Ok(Self {
            computer: crate::computer::ComputerUse::new(&store.root),
            qq_bridge: crate::qq_bridge::QqBridge::new()?,
            terminals: crate::terminal_sessions::TerminalManager::new(),
            store,
            client: provider::client()?,
            shutdown,
            writes: Arc::new(Mutex::new(())),
            dream_lock: Arc::new(Mutex::new(())),
            oauth: crate::extensions::oauth::Broker::new(loopback),
            chatgpt: crate::provider::chatgpt::Broker::new(),
            world_state: context::world_state::WorldStateRegistry::default(),
            codex: crate::codex_mode::CodexSessionRegistry::default(),
            active: Mutex::new(HashMap::new()),
            suspended_tools: Mutex::new(HashMap::new()),
            idle_tool_pool: Mutex::new(Vec::new()),
            workers,
        })
    }

    pub async fn schedule(self: Arc<Self>) -> anyhow::Result<()> {
        let log_retention = tokio::spawn({
            let service = self.clone();
            async move {
                let mut timer = tokio::time::interval(Duration::from_secs(3600));
                loop {
                    tokio::select! {
                        _ = service.shutdown.cancelled() => break,
                        _ = timer.tick() => {
                            let root = service.store.root.clone();
                            if let Ok(Err(err)) = tokio::task::spawn_blocking(move ||
                                crate::process::output_logs::cleanup(&root)).await {
                                tracing::warn!(%err, "could not prune command logs");
                            }
                        }
                    }
                }
            }
        });
        let quota = tokio::spawn(self.clone().quota_refresh());
        let summaries = tokio::spawn(self.clone().summaries());
        let dream = tokio::spawn(self.clone().dream_loop());
        let responsibilities = tokio::spawn(self.clone().schedule_responsibilities());
        let qq_bridge = tokio::spawn(self.qq_bridge.clone().run_loop(self.clone()));
        let mut running = JoinSet::new();
        let mut failed_dispatches = 0;
        let mut failure: anyhow::Result<()> = Ok(());
        while !self.shutdown.is_cancelled() {
            // Subscribe before reading the queues. A commit between a negative
            // preflight and select must wake us immediately, not one tick later.
            let changed = self.store.changed.notified();
            if let Err(error) = self.dispatch(&mut running).await {
                tracing::error!(%error,"Subwake could not claim work");
                failed_dispatches += 1;
                if failed_dispatches >= 3 {
                    failure = Err(error.into());
                    break;
                }
                tokio::select! {
                    _ = self.shutdown.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {},
                }
            } else {
                failed_dispatches = 0;
            }
            tokio::select! {
                _ = self.shutdown.cancelled() => break,
                _ = changed => {},
                result = running.join_next(), if !running.is_empty() => {
                    match result {
                        Some(Ok(Err(error))) => { failure = Err(error.into()); break; }
                        Some(Err(error)) => { failure = Err(error.into()); break; }
                        _ => {}
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(250)) => {},
            }
        }
        self.shutdown.cancel();
        self.store.terminal_grants.revoke(None);
        log_retention.await?;
        while running.join_next().await.is_some() {}
        self.suspended_tools.lock().await.clear();
        self.idle_tool_pool.lock().await.clear();
        self.terminals.shutdown_all().await;
        self.codex.shutdown_all().await;
        self.computer.shutdown().await;
        self.qq_bridge.shutdown().await;
        quota.await?;
        summaries.await?;
        dream.await?;
        responsibilities.await?;
        qq_bridge.await?;
        failure
    }

    async fn dispatch(self: &Arc<Self>, running: &mut JoinSet<Result<()>>) -> Result<()> {
        if !self.store.prepare_dispatch().await? {
            return Ok(());
        }
        let slots = [
            (RunLane::Coordinator, 1),
            (RunLane::Manager, self.workers.min(4)),
            (RunLane::Execution, self.workers),
        ];
        let limit: usize = slots.iter().map(|(_, count)| count).sum();
        while !self.shutdown.is_cancelled() && running.len() < limit {
            let mut active = self.active.lock().await;
            let available: Vec<_> = slots
                .iter()
                .filter(|(lane, limit)| {
                    active.values().filter(|run| run.lane == *lane).count() < *limit
                })
                .map(|(lane, _)| *lane)
                .collect();
            if available.is_empty() {
                break;
            }
            let Some(claimed) = self
                .store
                .claim(active.keys().map(String::as_str), &available)
                .await?
            else {
                break;
            };
            let cancel = CancellationToken::new();
            let preempt = Arc::new(tokio::sync::Notify::new());
            active.insert(
                claimed.run.id.clone(),
                ActiveRun {
                    cancel: cancel.clone(),
                    preempt: preempt.clone(),
                    lane: claimed.lane,
                },
            );
            drop(active);
            let svc = self.clone();
            running.spawn(async move { svc.drive(claimed.run, cancel, preempt).await });
        }
        Ok(())
    }

    async fn drive(
        self: Arc<Self>,
        run: Run,
        cancel: CancellationToken,
        preempt: Arc<tokio::sync::Notify>,
    ) -> Result<()> {
        let id = run.id.clone();
        let outcome = tokio::select! {
            biased;
            _ = self.shutdown.cancelled() => Ok(()),
            _ = cancel.cancelled() => self.store.cancel_live(&id).await,
            // A turn holds the selected engine, model stream and tool future.
            // Keep it off the scheduler's cancellation/select stack. Dropping
            // this future still cancels work synchronously on either signal.
            response = AssertUnwindSafe(Box::pin(self.turn(run, preempt))).catch_unwind() => match response {
                Ok(result) => result,
                Err(_) => Err(Fault::internal("run worker panicked")),
            },
        };
        let mut reported = Ok(());
        if let Err(error) = outcome
            && error.code != "usage_paused"
            && !self.shutdown.is_cancelled()
        {
            reported = self.store.fail_run_from_error(&id, &error).await;
            if reported.is_err() {
                tokio::time::sleep(Duration::from_millis(200)).await;
                reported = self.store.fail_run_from_error(&id, &error).await;
            }
        }
        self.active.lock().await.remove(&id);
        reported
    }

    pub async fn cancel(&self, id: &str) -> Result<Run> {
        let run = self.store.request_cancel(id).await?;
        self.interrupt_cancelled_run(id).await;
        Ok(run)
    }

    pub(crate) async fn interrupt_cancelled_run(&self, id: &str) {
        self.store.terminal_grants.revoke_run(id);
        self.suspended_tools.lock().await.remove(id);
        if let Some(active) = self.active.lock().await.get(id) {
            active.cancel.cancel();
        }
    }

    /// Wake and preempt an in-flight model stream when the user steers with `interrupt=true`.
    pub async fn notify_steer_preempt(&self, run_id: &str) {
        if let Some(active) = self.active.lock().await.get(run_id) {
            active.preempt.notify_one();
        }
    }

    /// Returns true if `chat` should execute using the 100% Codex-compatible native agent runtime.
    pub async fn is_codex_mode(&self, chat: &crate::types::Chat) -> Result<bool> {
        // Always keep the Global Coordinator (`top`) and isolated background responsibility
        // runners (`responsibility`) in native Subwake runtime even when the global
        // architecture is `Codex` or `agent_mode = "codex"` was accidentally persisted on
        // the chat, so they NEVER lose encrypted credentials, personal memory/dreaming,
        // `subwake_app`, or cross-project supervision.
        if chat.kind == "top" || chat.is_responsibility {
            return Ok(false);
        }
        match chat.settings.agent_mode.as_deref().map(str::trim) {
            Some(m) if m.eq_ignore_ascii_case("codex") => Ok(true),
            Some(m) if m.eq_ignore_ascii_case("subwake") => Ok(false),
            _ => Ok(self.store.agent_architecture().await?.architecture
                == crate::store::agent_architecture::AgentArchitecture::Codex),
        }
    }
}
