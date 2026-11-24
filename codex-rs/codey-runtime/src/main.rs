mod account;
mod api;
mod coordinator;
mod history;
mod media;
mod models;
mod prompts;
mod reference;
mod supervisor;
mod svg;

use anyhow::Result;
use clap::Parser;
use serde_json::{Value, json};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[derive(Parser)]
struct Arguments {
    #[arg(long)]
    standalone: bool,
    #[arg(long)]
    native: PathBuf,
    #[arg(long)]
    runtime: PathBuf,
    #[arg(last = true, required = true)]
    command: Vec<String>,
}

fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}

fn id() -> String {
    Uuid::new_v4().to_string()
}

fn key(value: &Value, name: &str) -> Result<String> {
    value[name]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| anyhow::anyhow!("缺少字段 {name}"))
}

fn items(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn str_field<'a>(value: &'a Value, name: &str) -> &'a str {
    value[name].as_str().unwrap_or_default()
}

fn local(name: &str) -> bool {
    matches!(name, "127.0.0.1" | "::1" | "[::1]" | "localhost")
}

fn read_json(path: &Path) -> Result<Value> {
    Ok(serde_json::from_slice(&std::fs::read(path)?)?)
}

fn atomic_json(path: &Path, value: &Value) -> Result<()> {
    let stage = path.with_extension(format!("{}.tmp", Uuid::new_v4().simple()));
    std::fs::write(&stage, serde_json::to_vec(value)?)?;
    let result = (0..20)
        .find_map(|_| match std::fs::rename(&stage, path) {
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                std::thread::sleep(Duration::from_millis(25));
                None
            }
            result => Some(result),
        })
        .unwrap_or_else(|| std::fs::rename(&stage, path));
    if result.is_err() {
        let _ = std::fs::remove_file(stage);
    }
    Ok(result?)
}

async fn database(path: &Path) -> Result<sqlx::SqlitePool> {
    Ok(SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(path)
                .create_if_missing(true)
                .journal_mode(SqliteJournalMode::Wal)
                .foreign_keys(true)
                .busy_timeout(Duration::from_secs(5)),
        )
        .await?)
}

#[tokio::main]
async fn main() -> Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--local-account") {
        return account::run().await;
    }
    let arguments = Arguments::parse();
    let result = run(&arguments).await;
    if arguments.standalone
        && let Err(error) = &result
    {
        use std::io::Write;
        if let Ok(mut log) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(arguments.runtime.join("service.log"))
        {
            let _ = writeln!(log, "CodeY runtime startup failed: {error:#}");
        }
    }
    result
}

async fn run(arguments: &Arguments) -> Result<()> {
    std::fs::create_dir_all(&arguments.runtime)?;
    let lock = if arguments.standalone {
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(arguments.runtime.join("service.lock"))?;
        match file.try_lock() {
            Ok(()) => Some(file),
            Err(std::fs::TryLockError::WouldBlock) => return Ok(()),
            Err(error) => return Err(error.into()),
        }
    } else {
        None
    };
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    let origin = format!("http://{}", listener.local_addr()?);
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let prefix = format!("codey-{}-", Uuid::new_v4().simple());
    let directory = std::path::absolute(&arguments.runtime)?;
    let project = std::env::current_exe()?
        .ancestors()
        .nth(4)
        .filter(|path| path.join("desktop").is_dir())
        .map(Path::to_path_buf)
        .unwrap_or(std::env::current_dir()?);
    let registry = directory
        .parent()
        .unwrap_or(&directory)
        .join("runtime-connections");
    std::fs::create_dir_all(&registry)?;
    let connection = registry.join(format!("{prefix}.json"));
    let address = json!({"url":format!("{origin}/#{token}"),"pid":std::process::id(),"instance":prefix,"runtimeKind":"rust"});
    let stop = CancellationToken::new();
    let runtime = supervisor::Supervisor::new(
        arguments.native.clone(),
        arguments.command.clone(),
        directory.clone(),
        project,
        origin,
        token,
        connection.clone(),
        arguments.standalone,
        stop.clone(),
    )
    .await?;
    atomic_json(&connection, &address)?;
    atomic_json(&directory.join("connection.json"), &address)?;
    let service = axum::serve(listener, api::router(runtime.clone()))
        .with_graceful_shutdown(stop.clone().cancelled_owned());
    let mut server = tokio::spawn(async move { service.await });
    let result = async {
        if arguments.standalone {
            runtime.initialize().await?;
            let coordinator = runtime
                .coordinator
                .as_ref()
                .expect("standalone coordinator");
            tokio::spawn(coordinator.clone().dispatch_loop(runtime.clone()));
            tokio::spawn(prompts::run(runtime.clone()));
            stop.cancelled().await;
        } else {
            let mut input = BufReader::new(tokio::io::stdin()).lines();
            while let Some(line) = input.next_line().await? {
                if let Ok(message) = serde_json::from_str(&line) {
                    runtime.submit(message).await;
                }
            }
        }
        Ok(())
    }
    .await;
    stop.cancel();
    runtime.shutdown().await;
    if tokio::time::timeout(Duration::from_secs(5), &mut server)
        .await
        .is_err()
    {
        server.abort();
    }
    let _ = std::fs::remove_file(connection);
    let connection_path = directory.join("connection.json");
    if read_json(&connection_path).is_ok_and(|current| current["instance"] == prefix) {
        let _ = std::fs::remove_file(connection_path);
    }
    drop(lock);
    result
}
