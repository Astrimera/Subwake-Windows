mod actions;
mod events;
mod prepare;
mod protocol;
mod reader;
mod worker;

use crate::engine::Service;
use crate::error::{Fault, Result};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    process::Stdio,
    sync::{
        Arc, Mutex as SyncMutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::AsyncWriteExt,
    process::{Child, ChildStdin, Command},
    sync::{Mutex, oneshot},
};

type Pending = Arc<SyncMutex<HashMap<u64, oneshot::Sender<std::result::Result<Value, String>>>>>;

pub(super) fn downloads_dir(root: &std::path::Path) -> std::path::PathBuf {
    root.join("qq-bridge").join("native").join("account").join("downloads")
}

#[derive(Clone, Default)]
pub(crate) struct NativeClient {
    inner: Arc<Inner>,
}
#[derive(Default)]
struct Inner {
    lifecycle: Mutex<()>,
    state: Mutex<State>,
    sequence: AtomicU64,
    generation: AtomicU64,
    pending: Pending,
    selected: AtomicBool,
}
#[derive(Default)]
struct State {
    child: Option<Child>,
    input: Option<Arc<Mutex<ChildStdin>>>,
    directory: Option<tempfile::TempDir>,
    snapshot: Value,
    store: Option<crate::store::Store>,
}

impl NativeClient {
    pub(crate) fn select(&self) {
        self.inner.selected.store(true, Ordering::SeqCst);
    }
    pub(crate) fn selected(&self) -> bool {
        self.inner.selected.load(Ordering::SeqCst)
    }
    pub(in crate::qq_bridge) fn generation(&self) -> u64 {
        self.inner.generation.load(Ordering::SeqCst)
    }
    pub(crate) fn matches_generation(&self, generation: u64) -> bool {
        self.inner.generation.load(Ordering::SeqCst) == generation
    }
    pub(crate) async fn use_legacy(&self) {
        self.stop().await;
        self.inner.selected.store(false, Ordering::SeqCst);
    }
    pub(crate) async fn active(&self) -> bool {
        self.inner.state.lock().await.input.is_some()
    }
    pub(crate) async fn snapshot(&self) -> Value {
        self.inner.state.lock().await.snapshot.clone()
    }
    pub(crate) async fn stop(&self) {
        let _lifecycle = self.inner.lifecycle.lock().await;
        self.stop_locked().await;
    }
    async fn stop_locked(&self) {
        self.inner.generation.fetch_add(1, Ordering::SeqCst);
        let mut state = self.inner.state.lock().await;
        state.input = None;
        if let Some(mut child) = state.child.take() {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(5), child.wait()).await;
        }
        state.directory = None;
        state.snapshot = json!({"phase":"idle","online":false});
        self.fail_pending("原生 QQ 连接器已停止");
    }
    fn fail_pending(&self, message: &str) {
        for (_, pending) in self.inner.pending.lock().unwrap().drain() {
            let _ = pending.send(Err(message.into()));
        }
    }
    pub(crate) async fn start(&self, service: Arc<Service>) -> Result<()> {
        self.select();
        let _lifecycle = self.inner.lifecycle.lock().await;
        {
            let mut state = self.inner.state.lock().await;
            if state.input.is_some()
                && state
                    .child
                    .as_mut()
                    .is_some_and(|child| child.try_wait().ok() == Some(None))
            {
                return Ok(());
            }
        }
        self.stop_locked().await;
        let store = service.store.clone();
        let prepared = tokio::task::spawn_blocking(move || prepare::prepare(&store))
            .await
            .map_err(Fault::internal)??;
        let root = prepared.directory.path();
        let mut command = Command::new(root.join("node.exe"));
        command
            .arg(root.join("driver.cjs"))
            .arg(root.join("wrapper.node"))
            .arg(&prepared.profile)
            .current_dir(root)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let (child, input, output) = worker::spawn(&mut command).await?;
        let generation = self.inner.generation.load(Ordering::SeqCst);
        {
            let mut state = self.inner.state.lock().await;
            state.child = Some(child);
            state.input = Some(Arc::new(Mutex::new(input)));
            state.directory = Some(prepared.directory);
            state.store = Some(service.store.clone());
            state.snapshot = json!({"phase":"starting","online":false});
        }
        self.spawn_reader(output, Arc::downgrade(&service), generation);
        if let Err(error) = self.call("initialize", json!({})).await {
            self.stop_locked().await;
            return Err(error);
        }
        Ok(())
    }
    pub(crate) async fn call(&self, method: &str, mut params: Value) -> Result<Value> {
        let (input, generation) = {
            let state = self.inner.state.lock().await;
            (
                state
                    .input
                    .clone()
                    .ok_or_else(|| Fault::conflict("原生 QQ 连接器尚未启动"))?,
                self.inner.generation.load(Ordering::SeqCst),
            )
        };
        let id = self.inner.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let (sender, receiver) = oneshot::channel();
        {
            let mut pending = self.inner.pending.lock().unwrap();
            if pending.len() >= 24 {
                return Err(Fault::conflict("原生 QQ 连接器当前请求过多"));
            }
            pending.insert(id, sender);
        }
        let _guard = PendingGuard {
            id,
            pending: self.inner.pending.clone(),
        };
        if !self.matches_generation(generation) {
            return Err(Fault::upstream("原生 QQ 连接已切换"));
        }
        // Keep short requests responsive. Allow extra time for a slow upload
        // or download (256 KiB/s), with a separate guard for a stalled SDK.
        let timeout = if matches!(method, "send_file" | "send_image" | "download") {
            let bytes = params["expected_bytes"].as_u64().unwrap_or_default();
            let transfer_secs = (120 + bytes.div_ceil(256 * 1024)).min(1800);
            params["timeout_ms"] = (transfer_secs * 1000).into();
            transfer_secs + 30
        } else {
            35
        };
        let mut request = serde_json::to_vec(&json!({"id":id,"method":method,"params":params}))?;
        if request.len() >= protocol::MAX_FRAME {
            return Err(Fault::invalid("原生 QQ 请求超过大小限制"));
        }
        request.push(b'\n');
        let operation = async {
            {
                let mut input = input.lock().await;
                input.write_all(&request).await.map_err(Fault::internal)?;
                input.flush().await.map_err(Fault::internal)?;
            }
            receiver
                .await
                .map_err(|_| Fault::upstream("原生 QQ 连接器已断开"))?
                .map_err(|error| Fault::upstream(format!("原生 QQ: {error}")))
        };
        tokio::time::timeout(Duration::from_secs(timeout), operation)
            .await
            .map_err(|_| Fault::upstream("原生 QQ 请求超时，发送结果需核对"))?
    }
}
struct PendingGuard {
    id: u64,
    pending: Pending,
}
impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.pending.lock().unwrap().remove(&self.id);
    }
}
