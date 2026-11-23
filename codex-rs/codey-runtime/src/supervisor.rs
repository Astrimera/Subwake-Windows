use crate::coordinator::Coordinator;
use crate::history::History;
use crate::models::Models;
use crate::{id, items, now, read_json, str_field};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, Notify, RwLock, oneshot};
use tokio_util::sync::CancellationToken;

const HEARTBEAT: Duration = Duration::from_secs(15);
const RPC_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug)]
pub struct Rejection(pub Value);
impl std::fmt::Display for Rejection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(
            self.0["message"]
                .as_str()
                .unwrap_or("Native app-server rejected the request"),
        )
    }
}
impl std::error::Error for Rejection {}

struct Worker {
    run: String,
    child: Child,
    input: Arc<Mutex<ChildStdin>>,
    reader: Option<tokio::task::JoinHandle<()>>,
    started: Instant,
    write_failed: bool,
}

struct Pending {
    method: String,
    params: Value,
    reply: Option<oneshot::Sender<Value>>,
}

struct State {
    worker: Option<Worker>,
    pending: HashMap<String, Pending>,
    threads: HashMap<String, Value>,
    models: Vec<Value>,
    initialize: Option<Value>,
    status: &'static str,
    error: Option<String>,
    restarts: u64,
    recovered_runs: Vec<String>,
}

pub struct Supervisor {
    pub directory: PathBuf,
    pub project: PathBuf,
    pub origin: String,
    pub token: String,
    pub inference_token: String,
    pub stop: CancellationToken,
    pub coordinator: Option<Arc<Coordinator>>,
    pub history: History,
    pub registry: Models,
    native: PathBuf,
    args: Vec<String>,
    connection: PathBuf,
    standalone: bool,
    api_only: bool,
    state: Mutex<State>,
    output: Mutex<tokio::io::Stdout>,
    restart_lock: Mutex<()>,
    model_refresh: Mutex<()>,
    watchdog: Notify,
    pub summary_threads: RwLock<HashMap<String, tokio::sync::mpsc::UnboundedSender<Value>>>,
}

impl Supervisor {
    #[allow(clippy::too_many_arguments)]
    pub async fn new(
        native: PathBuf,
        args: Vec<String>,
        directory: PathBuf,
        project: PathBuf,
        origin: String,
        token: String,
        connection: PathBuf,
        standalone: bool,
        stop: CancellationToken,
    ) -> Result<Arc<Self>> {
        let registry = if standalone {
            directory.clone()
        } else if let Some(directory) = std::env::var_os("CODEY_COORDINATOR_DIR") {
            directory.into()
        } else {
            directory
                .parent()
                .context("runtime must have a parent")?
                .join("coordinator-runtime")
        };
        let coordinator = if standalone {
            Some(Arc::new(Coordinator::open(&directory).await?))
        } else {
            None
        };
        let runtime = Arc::new(Self {
            registry: Models::new(registry.join("custom-models.json"))?,
            history: History::open(&directory).await?,
            directory,
            project,
            origin,
            token,
            inference_token: format!("{}{}", id(), id()),
            stop,
            coordinator,
            native,
            args,
            connection,
            standalone,
            api_only: std::env::var("CODEY_API_ONLY").as_deref() == Ok("1"),
            state: Mutex::new(State {
                worker: None,
                pending: HashMap::new(),
                threads: HashMap::new(),
                models: Vec::new(),
                initialize: None,
                status: "starting",
                error: None,
                restarts: 0,
                recovered_runs: Vec::new(),
            }),
            output: Mutex::new(tokio::io::stdout()),
            restart_lock: Mutex::new(()),
            model_refresh: Mutex::new(()),
            watchdog: Notify::new(),
            summary_threads: RwLock::new(HashMap::new()),
        });
        runtime.spawn().await?;
        tokio::spawn(runtime.clone().monitor());
        Ok(runtime)
    }

    async fn spawn(self: &Arc<Self>) -> Result<()> {
        let run = id().replace('-', "");
        let mut state = self.state.lock().await;
        let bypass = std::env::var("NO_PROXY")
            .or_else(|_| std::env::var("no_proxy"))
            .unwrap_or_default();
        let mut command = Command::new(&self.native);
        command
            .args(&self.args)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("NO_PROXY", format!("{bypass},127.0.0.1,localhost,::1"))
            .env("CODEY_RUN_ID", &run)
            .env("CODEY_RUNTIME_DIR", &self.directory)
            .env(
                "CODEY_AGENT_DIR",
                std::env::var_os("CODEY_AGENT_DIR").map_or_else(
                    || self.project.join("desktop").join("agents"),
                    PathBuf::from,
                ),
            )
            .env("CODEY_HISTORY_CONNECTION_FILE", &self.connection)
            .env("CODEY_RECOVERED_RUNS", state.recovered_runs.join(","))
            .env("CODEY_CUSTOM_MODELS_FILE", self.registry.path())
            .env(
                "CODEY_CUSTOM_MODELS_RELAY",
                format!("{}/custom-models", self.origin),
            )
            .env("CODEY_CUSTOM_MODELS_TOKEN", &self.inference_token);
        if self.standalone {
            command.env("CODEY_COORDINATOR_CONNECTED_MODELS_ONLY", "1");
        }
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command.spawn().context("start native app-server")?;
        let input = child.stdin.take().context("native stdin missing")?;
        let stdout = child.stdout.take().context("native stdout missing")?;
        let stderr = child.stderr.take().context("native stderr missing")?;
        let runtime = self.clone();
        let read_run = run.clone();
        let reader = tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if runtime.run_id().await != read_run {
                    break;
                }
                if let Ok(message) = serde_json::from_str(&line) {
                    runtime.receive(message).await;
                }
            }
        });
        state.worker = Some(Worker {
            run,
            child,
            input: Arc::new(Mutex::new(input)),
            reader: Some(reader),
            started: Instant::now(),
            write_failed: false,
        });
        drop(state);
        let log = self.directory.join("service.log");
        let standalone = self.standalone;
        tokio::spawn(async move {
            let mut stderr = BufReader::new(stderr);
            if standalone {
                if let Ok(mut output) = tokio::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(log)
                    .await
                {
                    let _ = tokio::io::copy(&mut stderr, &mut output).await;
                }
            } else {
                let _ = tokio::io::copy(&mut stderr, &mut tokio::io::stderr()).await;
            }
        });
        Ok(())
    }

    async fn send(&self, message: &Value) -> Result<()> {
        self.send_to(message, None).await
    }

    async fn send_to(&self, message: &Value, expected: Option<&str>) -> Result<()> {
        let mut bytes = serde_json::to_vec(message)?;
        bytes.push(b'\n');
        let (run, input) = {
            let state = self.state.lock().await;
            let worker = state
                .worker
                .as_ref()
                .filter(|worker| {
                    !worker.write_failed && expected.is_none_or(|run| run == worker.run)
                })
                .context("Native app-server is disconnected")?;
            (worker.run.clone(), worker.input.clone())
        };
        let result = tokio::time::timeout(Duration::from_secs(5), async {
            input.lock().await.write_all(&bytes).await
        })
        .await;
        if !matches!(result, Ok(Ok(()))) {
            if let Some(worker) = self
                .state
                .lock()
                .await
                .worker
                .as_mut()
                .filter(|worker| worker.run == run)
            {
                worker.write_failed = true;
                self.watchdog.notify_one();
            }
        }
        result??;
        Ok(())
    }

    async fn emit(&self, message: &Value) {
        if self.standalone {
            return;
        }
        if let Ok(mut bytes) = serde_json::to_vec(message) {
            bytes.push(b'\n');
            let mut out = self.output.lock().await;
            let _ = out.write_all(&bytes).await;
            let _ = out.flush().await;
        }
    }

    pub async fn submit(self: &Arc<Self>, mut message: Value) {
        let method = str_field(&message, "method").to_owned();
        if method == "initialize" {
            if !message["params"].is_object() {
                message["params"] = json!({});
            }
            if !message["params"]["capabilities"].is_object() {
                message["params"]["capabilities"] = json!({});
            }
            message["params"]["capabilities"]["experimentalApi"] = Value::Bool(true);
        }
        if method == "turn/start" && std::env::var("CODEY_UNCONFIGURED").as_deref() == Ok("1") {
            self.emit(&json!({"id":message["id"],"error":{"code":-32602,"message":"请先在 CodeY 中配置至少一个模型。"}})).await;
            return;
        }
        let request_id = message.get("id").map(Value::to_string);
        let run = {
            let mut state = self.state.lock().await;
            if method == "initialize" {
                state.initialize = Some(message["params"].clone());
            }
            let run = state
                .worker
                .as_ref()
                .map(|worker| worker.run.clone())
                .unwrap_or_default();
            if let Some(request_id) = &request_id
                && !method.is_empty()
            {
                state.pending.insert(
                    request_id.clone(),
                    Pending {
                        method,
                        params: message["params"].clone(),
                        reply: None,
                    },
                );
            }
            run
        };
        if let Err(error) = self.send_to(&message, Some(&run)).await
            && let Some(request_id) = request_id
        {
            self.state.lock().await.pending.remove(&request_id);
            self.emit(
                &json!({"id":message["id"],"error":{"code":-32001,"message":error.to_string()}}),
            )
            .await;
        }
    }

    pub async fn rpc(&self, method: &str, params: Value) -> Result<Value> {
        self.rpc_timeout(method, params, RPC_TIMEOUT).await
    }

    pub async fn rpc_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value> {
        let request_id = Value::String(format!("codey-{}", id()));
        let index = request_id.to_string();
        let (tx, rx) = oneshot::channel();
        let run = {
            let mut state = self.state.lock().await;
            let run = state
                .worker
                .as_ref()
                .context("Native app-server is disconnected")?
                .run
                .clone();
            state.pending.insert(
                index.clone(),
                Pending {
                    method: method.into(),
                    params: params.clone(),
                    reply: Some(tx),
                },
            );
            run
        };
        let result = async {
            self.send_to(
                &json!({"id":request_id,"method":method,"params":params}),
                Some(&run),
            )
            .await?;
            let response = tokio::time::timeout(timeout, rx)
                .await
                .with_context(|| format!("Backend did not answer {method}"))??;
            if let Some(error) = response.get("error") {
                return Err(Rejection(error.clone()).into());
            }
            Ok(response["result"].clone())
        }
        .await;
        self.state.lock().await.pending.remove(&index);
        result
    }

    async fn receive(self: &Arc<Self>, mut message: Value) {
        let method = str_field(&message, "method").to_owned();
        let pending = if method.is_empty() {
            self.state
                .lock()
                .await
                .pending
                .remove(&message["id"].to_string())
        } else {
            None
        };
        if let Some(Pending {
            method,
            params,
            reply,
        }) = pending
        {
            if method == "model/list"
                && self.api_only
                && let Some(models) = message
                    .get_mut("result")
                    .and_then(|result| result.get_mut("data"))
                    .and_then(Value::as_array_mut)
            {
                models.retain(|model| str_field(model, "id").starts_with("codey-custom-"));
            }
            self.observe(&method, &params, &message, false).await;
            if let Some(reply) = reply {
                let _ = reply.send(message);
                return;
            }
            if method == "initialize" && message.get("result").is_some() {
                self.state.lock().await.status = "running";
                let runtime = self.clone();
                tokio::spawn(async move {
                    let _ = runtime.refresh_models().await;
                });
            }
        } else if !method.is_empty() {
            let params = &message["params"];
            let summary = self
                .summary_threads
                .read()
                .await
                .get(str_field(params, "threadId"))
                .cloned();
            if let Some(channel) = summary {
                if matches!(method.as_str(), "turn/started" | "turn/completed") {
                    self.observe(&method, params, &message, true).await;
                }
                if matches!(method.as_str(), "item/completed" | "turn/completed") {
                    let _ = channel.send(message);
                }
                return;
            }
            if method == "item/tool/call"
                && str_field(params, "tool") == "read_codey_reference"
                && self.standalone
            {
                let (success, text) = crate::reference::read(&self.project, &params["arguments"]);
                let _ = self
                    .send(&json!({"id":message["id"],"result":{"success":success,
                    "contentItems":[{"type":"inputText","text":text}]}}))
                    .await;
                return;
            }
            self.observe(&method, params, &message, true).await;
            if method == "account/updated" {
                let runtime = self.clone();
                tokio::spawn(async move {
                    let _ = runtime.refresh_models().await;
                });
            }
            if let Some(coordinator) = &self.coordinator {
                if let Err(error) = coordinator
                    .observe(self, &method, params, message.get("id"))
                    .await
                {
                    self.log(&format!(
                        "Unable to record a {method} notification: {error}"
                    ))
                    .await;
                }
            }
            self.history.observe(self, &message).await;
        }
        self.emit(&message).await;
    }

    async fn observe(&self, method: &str, params: &Value, message: &Value, notification: bool) {
        if message.get("error").is_some() {
            return;
        }
        let result = &message["result"];
        let mut state = self.state.lock().await;
        if method == "model/list"
            && result["data"].is_array()
            && result["nextCursor"].is_null()
            && params["cursor"].is_null()
            && params["includeHidden"] != true
            && params["modelProvider"].is_null()
        {
            state.models = items(&result["data"]).to_vec();
        }
        let thread = result.get("thread").unwrap_or(&params["thread"]);
        let thread_id = params["threadId"].as_str().or(thread["id"].as_str());
        let Some(thread_id) = thread_id else {
            return;
        };
        if matches!(method, "thread/unsubscribe" | "thread/closed") {
            state.threads.remove(thread_id);
            return;
        }
        if !state.threads.contains_key(thread_id)
            && !matches!(
                method,
                "thread/start"
                    | "thread/resume"
                    | "thread/started"
                    | "turn/start"
                    | "turn/started"
                    | "thread/settings/update"
                    | "turn/settings/update"
            )
        {
            return;
        }
        let entry = state
            .threads
            .entry(thread_id.into())
            .or_insert_with(|| json!({"id":thread_id}));
        for name in [
            "name",
            "cwd",
            "agentPath",
            "agentRole",
            "source",
            "model",
            "reasoningEffort",
            "ephemeral",
        ] {
            if let Some(value) = thread.get(name).or_else(|| result.get(name)) {
                entry[name] = value.clone();
            }
        }
        if matches!(method, "thread/settings/update" | "turn/settings/update") {
            for name in ["model", "effort"] {
                if let Some(value) = params.get(name) {
                    entry[name] = value.clone();
                }
            }
        }
        entry["updated_at"] = json!(now() * 1000.0);
        let current = params["turnId"].is_null() || params["turnId"] == entry["turn"]["id"];
        if notification
            && (matches!(method, "turn/started" | "turn/completed")
                || current && (method.starts_with("item/") || method == "error"))
        {
            entry["last_progress_at"] = entry["updated_at"].clone();
        }
        match method {
            "turn/started" => {
                entry["turn"] = params["turn"].clone();
                entry["status"] = json!("model");
                entry["started_at"] = entry["updated_at"].clone();
                entry["retries"] = json!(0);
                entry["retrying"] = json!(false);
                entry["activity"] = Value::Null;
            }
            "turn/completed" => {
                entry["turn"] = params["turn"].clone();
                entry["status"] = params["turn"]["status"].clone();
                entry["retrying"] = json!(false);
            }
            "item/started" if current && entry["turn"]["status"] == "inProgress" => {
                let item = &params["item"];
                let status = match (str_field(item, "type"), str_field(item, "tool")) {
                    (_, "wait" | "waitAgent" | "wait_agent") => "waiting_agents",
                    ("agentMessage" | "reasoning", _) => "model",
                    _ => "tool",
                };
                entry["status"] = json!(status);
                entry["tool"] = item["type"].clone();
                entry["activity"] = item
                    .get("command")
                    .or(item.get("tool"))
                    .unwrap_or(&item["type"])
                    .clone();
                entry["retrying"] = json!(false);
            }
            "item/completed" if current && entry["turn"]["status"] == "inProgress" => {
                entry["status"] = json!("model");
                entry["retrying"] = json!(false);
            }
            "serverRequest/resolved" if entry["status"] == "waiting_user" => {
                entry["status"] = json!("model")
            }
            "error" if current && params["willRetry"] == true => {
                entry["retries"] = json!(entry["retries"].as_u64().unwrap_or_default() + 1);
                entry["retrying"] = json!(true);
                entry["retry_error"] = params["error"]["message"].clone();
            }
            _ if method.contains("requestApproval") || method.ends_with("requestUserInput") => {
                entry["status"] = json!("waiting_user")
            }
            _ => {}
        }
    }

    pub async fn initialize(&self) -> Result<()> {
        let params = json!({"clientInfo":{"name":"codey_coordinator","version":"1"},"capabilities":{"experimentalApi":true}});
        self.state.lock().await.initialize = Some(params.clone());
        self.rpc_timeout("initialize", params, Duration::from_secs(40))
            .await?;
        self.send(&json!({"method":"initialized"})).await?;
        let _ = self.refresh_models().await;
        self.state.lock().await.status = "running";
        Ok(())
    }

    pub async fn refresh_models(&self) -> Result<Vec<Value>> {
        let _refresh = self.model_refresh.lock().await;
        let mut cursor = Value::Null;
        let mut models = Vec::new();
        for _ in 0..10 {
            let result = self
                .rpc_timeout(
                    "model/list",
                    json!({"cursor":cursor,"includeHidden":false}),
                    Duration::from_secs(10),
                )
                .await?;
            models.extend(items(&result["data"]).iter().cloned());
            cursor = result["nextCursor"].clone();
            if cursor.is_null() {
                break;
            }
        }
        self.state.lock().await.models = models.clone();
        if let Some(coordinator) = &self.coordinator {
            coordinator.touch();
        }
        Ok(models)
    }

    pub async fn models(&self) -> Vec<Value> {
        self.state.lock().await.models.clone()
    }
    pub async fn threads(&self) -> HashMap<String, Value> {
        self.state.lock().await.threads.clone()
    }
    pub async fn run_id(&self) -> String {
        self.state
            .lock()
            .await
            .worker
            .as_ref()
            .map_or(String::new(), |worker| worker.run.clone())
    }
    pub async fn ready(&self) -> bool {
        self.state.lock().await.status == "running"
    }
    pub async fn account(&self) -> Result<String> {
        let value = self
            .rpc_timeout(
                "account/read",
                json!({"refreshToken":false}),
                Duration::from_secs(3),
            )
            .await?;
        Ok(str_field(&value["account"], "type").to_owned())
    }

    pub async fn preference_models(&self, native: bool) -> Result<Vec<Value>> {
        let mut options = self.registry.list()?;
        for model in &mut options {
            model["source"] = json!("api");
        }
        if native {
            for model in self.models().await {
                let identifier = str_field(&model, "id");
                if identifier.is_empty()
                    || identifier == "codey-unconfigured"
                    || identifier.starts_with("codey-custom-")
                    || model["hidden"] == true
                {
                    continue;
                }
                let name = model["displayName"].as_str().unwrap_or(identifier);
                let efforts: Vec<_> = items(&model["supportedReasoningEfforts"])
                    .iter()
                    .filter_map(|effort| {
                        effort["reasoningEffort"]
                            .as_str()
                            .or(effort["effort"].as_str())
                    })
                    .collect();
                options.push(
                    json!({"id":identifier,"name":name,"model":identifier,"source":"openai",
                    "efforts":efforts,"context_window":model["contextWindow"]}),
                );
            }
        }
        Ok(options)
    }

    pub fn loose_workspace(&self) -> Result<PathBuf> {
        let path = self.directory.join("loose-workspace");
        std::fs::create_dir_all(&path)?;
        Ok(path)
    }

    pub async fn health(&self) -> Value {
        let state = self.state.lock().await;
        json!({"runtime":state.status,"pid":state.worker.as_ref().and_then(|worker| worker.child.id()),"runtimeKind":"rust"})
    }

    async fn log(&self, message: &str) {
        if self.standalone {
            if let Ok(mut file) = tokio::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(self.directory.join("service.log"))
                .await
            {
                let _ = file.write_all(format!("{message}\n").as_bytes()).await;
            }
        } else {
            eprintln!("{message}");
        }
    }

    pub async fn snapshot(&self) -> Value {
        let (mut threads, status, error, restarts, pid, run, models) = {
            let state = self.state.lock().await;
            let threads: Vec<_> = state
                .threads
                .values()
                .filter(|thread| {
                    thread["ephemeral"] != true
                        || thread["cwd"].as_str().is_none_or(|cwd| {
                            PathBuf::from(cwd) != self.directory.join("summary-workspace")
                        })
                })
                .cloned()
                .collect();
            (
                threads,
                state.status,
                state.error.clone(),
                state.restarts,
                state.worker.as_ref().and_then(|w| w.child.id()),
                state.worker.as_ref().map(|w| w.run.clone()),
                state.models.clone(),
            )
        };
        for thread in &mut threads {
            let since = thread["last_progress_at"]
                .as_f64()
                .or(thread["updated_at"].as_f64())
                .unwrap_or(now() * 1000.0);
            let silent = (now() - since / 1000.0).max(0.0) as u64;
            thread["silent_seconds"] = json!(silent);
            thread["stalled"] = json!(thread["status"] == "model" && silent >= 60);
        }
        let artifacts = |folder: &str| -> Vec<Value> {
            std::fs::read_dir(self.directory.join(folder))
                .into_iter()
                .flatten()
                .flatten()
                .filter(|entry| entry.path().extension().and_then(|s| s.to_str()) == Some("json"))
                .filter_map(|entry| {
                    let mut value = read_json(&entry.path()).ok()?;
                    if folder == "tasks" {
                        let root = entry.path().file_stem()?.to_string_lossy().into_owned();
                        for task in value["tasks"].as_array_mut()? {
                            task["root_thread_id"] = json!(root);
                        }
                        return value["tasks"].as_array().cloned();
                    }
                    Some(vec![value])
                })
                .flatten()
                .collect()
        };
        json!({"status":status,"error":error,"restarts":restarts,"pid":pid,"run_id":run,
            "threads":threads,"models":models,"tasks":artifacts("tasks"),"agents":artifacts("agents")})
    }

    pub async fn answer(&self, request_id: Value, result: Value) -> Result<()> {
        self.send(&json!({"id":request_id,"result":result})).await
    }

    pub async fn restart(self: &Arc<Self>, reason: &str) -> Result<()> {
        let Ok(_guard) = self.restart_lock.try_lock() else {
            return Ok(());
        };
        if self.stop.is_cancelled() {
            return Ok(());
        }
        let result = self.replace_worker(reason).await;
        if let Err(error) = &result {
            let mut state = self.state.lock().await;
            state.status = "recovery_failed";
            state.error = Some(error.to_string());
        }
        result
    }

    async fn replace_worker(self: &Arc<Self>, reason: &str) -> Result<()> {
        let (old, initialize, pending, threads) = {
            let mut state = self.state.lock().await;
            state.status = "recovering";
            state.error = Some(reason.into());
            let old = state.worker.take();
            if let Some(worker) = &old {
                state.recovered_runs.push(worker.run.clone());
                let stale = state.recovered_runs.len().saturating_sub(128);
                state.recovered_runs.drain(..stale);
            }
            let pending = std::mem::take(&mut state.pending);
            let threads = std::mem::take(&mut state.threads);
            (old, state.initialize.clone(), pending, threads)
        };
        if let Some(mut worker) = old {
            worker.stop().await;
        }
        if let Some(coordinator) = &self.coordinator {
            coordinator.interrupt_pending().await?;
        }
        self.summary_threads.write().await.clear();
        let mut initialize_waiters = Vec::new();
        for (request_id, entry) in pending {
            let id = serde_json::from_str::<Value>(&request_id).unwrap_or(Value::Null);
            let error = json!({"id":id,"error":{"code":-32001,"message":"CodeY backend restarted. Check current turn state before retrying."}});
            if entry.reply.is_some() {
                // Without a native reply the operation may have reached the server.
                drop(entry.reply);
            } else if entry.method == "initialize" {
                initialize_waiters.push(id);
            } else {
                self.emit(&error).await;
            }
        }
        self.spawn().await?;
        if let Some(params) = initialize {
            let initialized = self.rpc("initialize", params).await?;
            if initialize_waiters.is_empty() {
                self.send(&json!({"method":"initialized"})).await?;
            }
            for id in initialize_waiters {
                self.emit(&json!({"id":id,"result":initialized})).await;
            }
        }
        let _ = self.refresh_models().await;
        if !self.standalone {
            for (id, entry) in threads {
                let active = entry["turn"]["status"] == "inProgress";
                if active {
                    let mut turn = entry["turn"].clone();
                    turn["status"] = json!("interrupted");
                    turn["error"] = Value::Null;
                    self.emit(
                        &json!({"method":"turn/completed","params":{"threadId":id,"turn":turn}}),
                    )
                    .await;
                }
                if entry["ephemeral"] == true
                    || entry["source"].get("subagent").is_some()
                    || entry["agentPath"].as_str().is_some_and(|p| p != "/root")
                {
                    continue;
                }
                if let Ok(resumed) = self.rpc("thread/resume", json!({"threadId":id})).await {
                    self.emit(
                        &json!({"method":"thread/started","params":{"thread":resumed["thread"]}}),
                    )
                    .await;
                    if active {
                        let _ = self
                            .rpc(
                                "turn/start",
                                json!({"threadId":id,"input":[{"type":"text",
                        "text":crate::coordinator::RECOVERY_MESSAGE,"text_elements":[]}]}),
                            )
                            .await;
                    } else if let Some(thread) = self.state.lock().await.threads.get_mut(&id) {
                        thread["status"] = json!("idle");
                    }
                }
            }
        }
        let mut state = self.state.lock().await;
        state.status = "running";
        state.error = None;
        state.restarts += 1;
        if let Some(coordinator) = &self.coordinator {
            coordinator.touch();
        }
        Ok(())
    }

    async fn monitor(self: Arc<Self>) {
        loop {
            tokio::select! { _ = self.stop.cancelled() => return, _ = self.watchdog.notified() => {},
            _ = tokio::time::sleep(HEARTBEAT) => {} }
            let (dead, write_failed, unresponsive_start, failed) = {
                let mut state = self.state.lock().await;
                let starting = state.status == "starting" && state.initialize.is_some();
                let failed = state.status == "recovery_failed";
                let dead = state
                    .worker
                    .as_mut()
                    .is_none_or(|worker| !matches!(worker.child.try_wait(), Ok(None)));
                let write_failed = state
                    .worker
                    .as_ref()
                    .is_some_and(|worker| worker.write_failed);
                let unresponsive_start = starting
                    && state
                        .worker
                        .as_ref()
                        .is_some_and(|worker| worker.started.elapsed() >= Duration::from_secs(45));
                (dead, write_failed, unresponsive_start, failed)
            };
            let stalled = !dead
                && !write_failed
                && self.ready().await
                && self
                    .rpc_timeout("thread/list", json!({"limit":1}), Duration::from_secs(45))
                    .await
                    .is_err();
            let reason = match (dead, write_failed, unresponsive_start, failed, stalled) {
                (true, _, _, _, _) => "Native backend exited",
                (_, true, _, _, _) => "Native input stopped accepting requests",
                (_, _, true, _, _) => "Native initialization timed out",
                (_, _, _, true, _) => "Retrying native recovery",
                (_, _, _, _, true) => "Native heartbeat timed out",
                _ => continue,
            };
            if let Err(error) = self.restart(reason).await {
                self.log(&format!("CodeY recovery attempt failed: {error}"))
                    .await;
            }
        }
    }

    pub async fn shutdown(&self) {
        let mut state = self.state.lock().await;
        state.pending.clear();
        let worker = state.worker.take();
        drop(state);
        if let Some(mut worker) = worker {
            worker.stop().await;
        }
    }
}

impl Worker {
    async fn stop(&mut self) {
        if let Some(reader) = self.reader.take() {
            reader.abort();
            let _ = reader.await;
        }
        stop_child(&mut self.child).await;
    }
}

async fn stop_child(child: &mut Child) {
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        let _ = tokio::time::timeout(
            Duration::from_secs(8),
            Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .creation_flags(0x08000000)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status(),
        )
        .await;
    }
    let _ = child.kill().await;
    let _ = child.wait().await;
}
