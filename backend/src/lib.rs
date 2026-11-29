mod agents;
mod computer;
mod coordinator_profile;
mod engine;
mod error;
mod extensions;
mod files;
mod http;
mod imports;
mod intensity;
mod legacy;
mod orchestration;
mod process;
mod provider;
mod store;
mod tools;
mod types;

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

pub async fn serve(config: Config, shutdown: CancellationToken) -> Result<()> {
    ensure!(
        config.bind.ip().is_loopback(),
        "CodeY binds only to loopback addresses"
    );
    ensure!(
        (1..=32).contains(&config.workers),
        "workers must be in 1..=32"
    );
    std::fs::create_dir_all(&config.data_dir)?;
    let root = dunce::canonicalize(&config.data_dir)?;
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join("backend.lock"))?;
    lock.try_lock()
        .context("a CodeY backend already owns this data directory")?;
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
    store.recover().await?;
    write_connection(&root, listener.local_addr()?, &token)?;
    let mut scheduler = tokio::spawn(app.clone().schedule());
    tracing::info!(address = %listener.local_addr()?, "CodeY backend ready");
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
    drop(lock);
    quit_result?;
    scheduler.context("CodeY scheduler stopped unexpectedly")??;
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
    file.as_file().sync_all()?;
    file.persist(root.join("connection-v1.json"))?;
    Ok(())
}

pub fn default_data_dir() -> Result<PathBuf> {
    #[cfg(windows)]
    let root = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    #[cfg(not(windows))]
    let root = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share")));
    let base = root.context("use --data-dir to select a Subwake data directory")?;
    let modern = base.join("Subwake").join("backend-v1");
    let legacy = base.join("CodeY").join("backend-v1");
    if modern.exists() || !legacy.exists() {
        Ok(modern)
    } else {
        Ok(legacy)
    }
}
