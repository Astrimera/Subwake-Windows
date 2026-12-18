use anyhow::Result;
use clap::Parser;
use std::net::SocketAddr;
use std::path::PathBuf;
use subwake_backend::{Config, default_data_dir, serve};
use tokio_util::sync::CancellationToken;

#[derive(Parser)]
#[command(name = "subwake-backend", version)]
struct Args {
    /// Let the installed launcher check that a candidate supports restoring the originating run.
    #[arg(long, hide = true)]
    print_restart_protocol: bool,
    /// Serve the Subwake conversation card to a local desktop MCP host over stdio.
    #[arg(long)]
    desktop_mcp: Option<String>,
    #[arg(long, env = "SUBWAKE_DATA_DIR")]
    data_dir: Option<PathBuf>,
    #[arg(long, env = "SUBWAKE_COORDINATOR_NAME")]
    coordinator_name: Option<String>,
    #[arg(long, default_value = "127.0.0.1:0")]
    bind: SocketAddr,
    /// Concurrent execution-agent and quick-chat runs. Supervisors have separate capacity.
    #[arg(long, default_value_t = 6)]
    workers: usize,
    #[arg(long, hide = true, requires = "computer_session_replies")]
    computer_session: Option<PathBuf>,
    #[arg(long, hide = true, requires = "computer_session")]
    computer_session_replies: Option<PathBuf>,
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = Args::parse();
    if let Some(kind) = args.desktop_mcp {
        let root = match args.data_dir {
            Some(root) => root,
            None => default_data_dir()?,
        };
        return subwake_backend::serve_desktop_mcp(&kind, root).await;
    }
    if args.print_restart_protocol {
        println!("SUBWAKE_RESTART_V1");
        return Ok(());
    }
    if let (Some(requests), Some(replies)) =
        (&args.computer_session, &args.computer_session_replies)
    {
        return subwake_backend::serve_computer_session(requests, replies);
    }
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .init();
    let shutdown = CancellationToken::new();
    let signal = shutdown.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            signal.cancel();
        }
    });
    if let Some(name) = args.coordinator_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        // SAFETY: called once on the main thread before spawning worker tasks.
        unsafe {
            std::env::set_var("SUBWAKE_COORDINATOR_NAME", name);
        }
    }
    let data_dir = match args.data_dir {
        Some(path) => path,
        None => default_data_dir()?,
    };
    serve(
        Config {
            data_dir,
            bind: args.bind,
            workers: args.workers,
        },
        shutdown,
    )
    .await
}
