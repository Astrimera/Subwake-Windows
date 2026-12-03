mod context;
mod context_summary;
mod prompt_summary;
mod responsibilities;
pub(crate) mod restart;
mod summary;
mod tool_sessions;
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
    pub(crate) oauth: crate::extensions::oauth::Broker,
    pub(crate) chatgpt: crate::provider::chatgpt::Broker,
    pub(crate) computer: crate::computer::ComputerUse,
    pub(crate) qq_bridge: crate::qq_bridge::QqBridge,
    active: Mutex<HashMap<String, ActiveRun>>,
    suspended_tools: Mutex<HashMap<String, tool_sessions::LoadedTools>>,
    workers: usize,
}

struct ActiveRun {
    cancel: CancellationToken,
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
            store,
            client: provider::client()?,
            shutdown,
            writes: Arc::new(Mutex::new(())),
            oauth: crate::extensions::oauth::Broker::new(loopback),
            chatgpt: crate::provider::chatgpt::Broker::new(),
            active: Mutex::new(HashMap::new()),
            suspended_tools: Mutex::new(HashMap::new()),
            workers,
        })
    }

    pub async fn schedule(self: Arc<Self>) -> anyhow::Result<()> {
        let summaries = tokio::spawn(self.clone().summaries());
        let responsibilities = tokio::spawn(self.clone().schedule_responsibilities());
        let qq_bridge = tokio::spawn(self.qq_bridge.clone().run_loop(self.clone()));
        let mut running = JoinSet::new();
        let mut failed_dispatches = 0;
        let mut failure: anyhow::Result<()> = Ok(());
        while !self.shutdown.is_cancelled() {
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
                _ = self.store.changed.notified() => {},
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
        while running.join_next().await.is_some() {}
        self.suspended_tools.lock().await.clear();
        self.computer.shutdown().await;
        self.qq_bridge.shutdown().await;
        summaries.await?;
        responsibilities.await?;
        qq_bridge.await?;
        failure
    }

    async fn dispatch(self: &Arc<Self>, running: &mut JoinSet<Result<()>>) -> Result<()> {
        self.store.deliver_pending_reports().await?;
        self.store.wake_waiters().await?;
        self.store.reconcile_stalled_supervisors().await?;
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
            active.insert(
                claimed.run.id.clone(),
                ActiveRun {
                    cancel: cancel.clone(),
                    lane: claimed.lane,
                },
            );
            drop(active);
            let svc = self.clone();
            running.spawn(async move { svc.drive(claimed.run, cancel).await });
        }
        Ok(())
    }

    async fn drive(self: Arc<Self>, run: Run, cancel: CancellationToken) -> Result<()> {
        let id = run.id.clone();
        let outcome = tokio::select! {
            biased;
            _ = self.shutdown.cancelled() => Ok(()),
            _ = cancel.cancelled() => self.store.cancel_live(&id).await,
            response = AssertUnwindSafe(self.turn(run)).catch_unwind() => match response {
                Ok(result) => result,
                Err(_) => Err(Fault::internal("run worker panicked")),
            },
        };
        let mut reported = Ok(());
        if let Err(error) = outcome
            && !self.shutdown.is_cancelled()
        {
            reported = self.store.fail_run(&id, &error.message).await;
            if reported.is_err() {
                tokio::time::sleep(Duration::from_millis(200)).await;
                reported = self.store.fail_run(&id, &error.message).await;
            }
        }
        self.active.lock().await.remove(&id);
        reported
    }

    pub async fn cancel(&self, id: &str) -> Result<Run> {
        let run = self.store.request_cancel(id).await?;
        self.suspended_tools.lock().await.remove(id);
        if let Some(active) = self.active.lock().await.get(id) {
            active.cancel.cancel();
        }
        Ok(run)
    }
}
