mod review_sandbox;
mod acp;
mod agents;
pub(crate) mod browser;
pub(crate) mod codex_mode;
mod computer;
mod coordinator_profile;
mod engine;
mod error;
mod extensions;
mod files;
mod http;
mod im_channels;
mod imports;
mod intensity;
mod legacy;
mod orchestration;
mod process;
mod provider;
mod qq_bridge;
mod store;
mod terminal_sessions;
mod tools;
mod types;
mod untrusted;

use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::future::IntoFuture;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

pub struct Config {
    pub data_dir: PathBuf,
    pub bind: SocketAddr,
    pub workers: usize,
}

pub fn serve_computer_session(requests: &Path, replies: &Path) -> anyhow::Result<()> {
    computer::serve_session(requests, replies)
}

pub async fn serve_desktop_mcp(kind: &str, root: PathBuf) -> Result<()> {
    acp::desktop::stdio(kind, root).await
}

pub async fn serve(config: Config, shutdown: CancellationToken) -> Result<()> {
    ensure!(
        config.bind.ip().is_loopback(),
        "Subwake binds only to loopback addresses"
    );
    ensure!(
        (1..=32).contains(&config.workers),
        "workers must be in 1..=32"
    );
    #[cfg(windows)]
    let _data_directory_handles = store::private_windows::pin_data_directory(&config.data_dir)?;
    #[cfg(not(windows))]
    std::fs::create_dir_all(&config.data_dir)?;
    let root = dunce::canonicalize(&config.data_dir)?;
    #[cfg(windows)]
    store::private_windows::prepare(&root)?;
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join("backend.lock"))?;
    lock.try_lock()
        .context("a Subwake backend already owns this data directory")?;
    let store = store::Store::open(root.clone()).await?;
    let listener = TcpListener::bind(config.bind).await?;
    let token = format!("{}{}", types::id(), types::id());
    let app = Arc::new(engine::Service::new(
        store.clone(),
        config.workers,
        shutdown.clone(),
        &format!("http://{}", listener.local_addr()?),
    )?);
    store.finish_agent_quit().await?;
    let restart_id = std::env::var("SUBWAKE_RESTART_REQUEST_ID").ok();
    let deferred = store.recover_startup(restart_id.as_deref()).await?;
    acp::desktop::configure(&root, listener.local_addr()?)?;
    write_connection(&root, listener.local_addr()?, &token)?;
    let restart_store = store.clone();
    let sync_client = app.client.clone();
    let sync_store = store.clone();
    let sync_stop = shutdown.clone();
    let stopping = shutdown.clone();
    let scheduler_app = app.clone();
    tokio::spawn(async move {
        // The first tick refreshes existing profiles immediately, including catalogs
        // whose saved models already have complete instruction templates.
        let mut refresh = tokio::time::interval(std::time::Duration::from_secs(6 * 60 * 60));
        refresh.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = sync_stop.cancelled() => break,
                _ = refresh.tick() => {}
            }
            if !sync_store.has_chatgpt_account().await.unwrap_or(false) {
                continue;
            }
            tokio::select! {
                _ = sync_stop.cancelled() => break,
                res = sync_store.sync_chatgpt_models(&sync_client) => match res {
                    Ok(val) => tracing::info!(
                        synced = val["synced_count"].as_u64().unwrap_or(0),
                        client_version = val["client_version"].as_str().unwrap_or_default(),
                        "Refreshed ChatGPT model catalog"
                    ),
                    Err(err) => tracing::debug!(%err, "Background ChatGPT catalog refresh skipped"),
                },
            }
        }
    });
    let mut scheduler = tokio::spawn(async move {
        let restart = async move {
            if let Some((run, request)) = deferred {
                tokio::select! {
                    _ = stopping.cancelled() => {},
                    result = restart_store.resume_after_restart(&run, &request) => result?,
                }
            }
            Ok::<(), anyhow::Error>(())
        };
        tokio::try_join!(scheduler_app.schedule(), restart).map(|_| ())
    });
    tracing::info!(address = %listener.local_addr()?, "Subwake backend ready");
    let server = axum::serve(listener, http::router(app, token))
        .with_graceful_shutdown(shutdown.clone().cancelled_owned())
        .into_future();
    tokio::pin!(server);
    let (result, scheduler) = tokio::select! {
        result = &mut server => {
            shutdown.cancel();
            (result, scheduler.await)
        }
        result = &mut scheduler => {
            shutdown.cancel();
            (server.await, result)
        }
    };
    let quit_result = store.finish_agent_quit().await;
    let _ = std::fs::remove_file(root.join("connection-v1.json"));
    let _ = std::fs::remove_file(root.join("desktop-mcp-v1.json"));
    drop(lock);
    quit_result?;
    scheduler.context("Subwake scheduler stopped unexpectedly")??;
    result?;
    Ok(())
}

fn write_connection(root: &Path, address: SocketAddr, token: &str) -> Result<()> {
    let file = tempfile::NamedTempFile::new_in(root)?;
    serde_json::to_writer(
        file.as_file(),
        &json!({
            "api_version": 1, "base_url": format!("http://{address}/api/v1"),
            "token": token, "pid": std::process::id()
        }),
    )?;
    files::persist_state(file, &root.join("connection-v1.json"))?;
    Ok(())
}

pub fn default_data_dir() -> Result<PathBuf> {
    if let Some(legacy_override) = std::env::var_os("CODEY_DATA_DIR").filter(|p| !p.is_empty()) {
        return Ok(PathBuf::from(legacy_override));
    }
    #[cfg(windows)]
    let root = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    #[cfg(not(windows))]
    let root = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share")));
    let base = root.context("use --data-dir to select a Subwake data directory")?;
    let current = base.join("Subwake").join("backend-v1");
    let legacy = base.join("CodeY").join("backend-v1");
    for dir in [&current, &legacy] {
        for name in ["subwake.sqlite3", "codey.sqlite3"] {
            if dir.join(name).try_exists()? {
                return Ok(dir.clone());
            }
        }
    }
    Ok(current)
}
