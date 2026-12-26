#![allow(dead_code)]

use anyhow::{Context, Result, bail, ensure};
use axum::{Router, http::header, response::IntoResponse};
use serde_json::{Value, json};
use std::path::Path;
use std::time::{Duration, Instant};
use tokio::process::{Child, Command};

pub struct Server {
    pub url: String,
    task: tokio::task::JoinHandle<()>,
}

impl Server {
    pub async fn start(router: Router) -> Result<Self> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        Ok(Self {
            url,
            task: tokio::spawn(async move {
                axum::serve(listener, router).await.unwrap();
            }),
        })
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub struct Backend {
    pub url: String,
    pub token: String,
    pub client: reqwest::Client,
    child: Child,
}

impl Backend {
    pub async fn start(root: &Path, excluded_home: &Path) -> Result<Self> {
        Self::start_with_env(root, excluded_home, &[]).await
    }

    pub async fn start_with_env(
        root: &Path,
        excluded_home: &Path,
        extra_env: &[(&str, &str)],
    ) -> Result<Self> {
        Self::start_with_workers(root, excluded_home, extra_env, 3).await
    }

    pub async fn start_with_workers(
        root: &Path,
        excluded_home: &Path,
        extra_env: &[(&str, &str)],
        workers: usize,
    ) -> Result<Self> {
        Self::start_binary(Path::new(env!("CARGO_BIN_EXE_subwake-backend")), root, excluded_home, extra_env, workers).await
    }

    pub async fn start_binary(
        exe: &Path,
        root: &Path,
        excluded_home: &Path,
        extra_env: &[(&str, &str)],
        workers: usize,
    ) -> Result<Self> {
        let mut cmd = Command::new(exe);
        cmd.env_clear()
            .kill_on_drop(true)
            .env("CODEX_HOME", excluded_home)
            .env("SUBWAKE_HOME", excluded_home)
            .arg("--data-dir")
            .arg(root)
            .args(["--workers", &workers.to_string()])
            .stdout(std::process::Stdio::null());
        for name in ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"] {
            if let Some(value) = std::env::var_os(name) {
                cmd.env(name, value);
            }
        }
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn()?;
        let started = Instant::now();
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()?;
        loop {
            if let Some(status) = child.try_wait()? {
                bail!("backend exited during startup: {status}");
            }
            if let Ok(bytes) = tokio::fs::read(root.join("connection-v1.json")).await {
                let connection: Value = serde_json::from_slice(&bytes)?;
                if let (Some(url), Some(token)) = (
                    connection["base_url"].as_str(),
                    connection["token"].as_str(),
                ) && client
                    .get(format!("{url}/health"))
                    .bearer_auth(token)
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success())
                {
                    return Ok(Self {
                        url: url.into(),
                        token: token.into(),
                        client,
                        child,
                    });
                }
            }
            ensure!(
                started.elapsed() < Duration::from_secs(12),
                "backend readiness deadline"
            );
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }

    pub async fn get(&self, path: &str) -> Result<Value> {
        self.send(reqwest::Method::GET, path, None).await
    }
    pub async fn post(&self, path: &str, body: Value) -> Result<Value> {
        self.send(reqwest::Method::POST, path, Some(body)).await
    }
    pub async fn put(&self, path: &str, body: Value) -> Result<Value> {
        self.send(reqwest::Method::PUT, path, Some(body)).await
    }
    pub async fn patch(&self, path: &str, body: Value) -> Result<Value> {
        self.send(reqwest::Method::PATCH, path, Some(body)).await
    }
    pub async fn delete(&self, path: &str) -> Result<Value> {
        self.send(reqwest::Method::DELETE, path, None).await
    }

    async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value> {
        let mut request = self
            .client
            .request(method, format!("{}{path}", self.url))
            .bearer_auth(&self.token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let result = request
            .send()
            .await
            .with_context(|| format!("send {path}"))?;
        let status = result.status();
        let data: Value = result
            .json()
            .await
            .with_context(|| format!("read {path} {status}"))?;
        ensure!(status.is_success(), "{path}: {status} {data}");
        Ok(data)
    }

    pub async fn poll(&self, path: &str, predicate: impl Fn(&Value) -> bool) -> Result<Value> {
        let deadline = Instant::now() + Duration::from_secs(16);
        loop {
            let result = self.get(path).await?;
            if predicate(&result) {
                return Ok(result);
            }
            ensure!(Instant::now() < deadline, "timed out on {path}: {result}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Replay one already-completed run through the desktop's SSE route.
    /// The client timeout also bounds a missing completion event.
    pub async fn replay_successful_run(&self, run_id: &str) -> Result<Vec<Value>> {
        let mut stream = self
            .client
            .get(format!("{}/events?after=0", self.url))
            .bearer_auth(&self.token)
            .send()
            .await?
            .error_for_status()?;
        let mut events = Vec::new();
        let mut pending = Vec::new();
        while let Some(chunk) = stream.chunk().await? {
            pending.extend_from_slice(&chunk);
            while let Some(end) = pending.iter().position(|&b| b == b'\n') {
                let line = pending.drain(..=end).collect::<Vec<_>>();
                let Some(data) = line.strip_prefix(b"data:") else {
                    continue;
                };
                let event: Value = serde_json::from_slice(data)?;
                if event["run_id"] != run_id {
                    continue;
                }
                let done = event["kind"] == "run.state" && event["data"]["state"] == "succeeded";
                events.push(event);
                if done {
                    return Ok(events);
                }
            }
        }
        bail!("missing successful completion for run {run_id}")
    }

    pub async fn stop(self) -> Result<()> {
        self.post("/admin/shutdown", json!({})).await?;
        self.wait_for_exit().await
    }

    pub async fn wait_for_exit(mut self) -> Result<()> {
        ensure!(
            tokio::time::timeout(Duration::from_secs(6), self.child.wait())
                .await??
                .success(),
            "backend shutdown failed"
        );
        Ok(())
    }

    pub async fn kill(mut self) -> Result<()> {
        self.child.kill().await?;
        Ok(())
    }

    pub async fn add_model(&self, url: &str, name: &str, wire: &str) -> Result<String> {
        let value=self.post("/models",json!({"spec":{"name":name,"model":name,
            "url":format!("{url}/v1"),"wire":wire,"efforts":["low","high"],"input_price":0.0,"output_price":0.0}})).await?;
        Ok(id(&value).into())
    }
    pub async fn project_chat(&self, root: &Path, settings: Value) -> Result<String> {
        let project = self
            .post("/projects", json!({"title":"Test project","root":root}))
            .await?;
        let chat=self.post("/chats",json!({"title":"Original project chat","project_id":id(&project),"settings":settings})).await?;
        Ok(id(&chat).into())
    }
}

pub fn id(value: &Value) -> &str {
    value["id"].as_str().expect("expected Subwake ID")
}
pub fn array(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

pub fn last_chat_tool(body: &Value) -> Option<(&str, Value)> {
    array(&body["messages"])
        .iter()
        .rev()
        .find(|item| item["role"] == "tool")
        .map(|item| {
            let id = item["tool_call_id"].as_str().unwrap();
            (
                id,
                serde_json::from_str(item["content"].as_str().unwrap()).unwrap(),
            )
        })
}

pub enum Answer {
    Call(&'static str, String, Value),
    Text(&'static str),
}

pub fn chat_sse(answer: Answer) -> axum::response::Response {
    let values = match answer {
        Answer::Call(id, name, args) => vec![
            json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":id,"type":"function",
                "function":{"name":name,"arguments":""}}]}}]}),
            json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":args.to_string()}}]},
                "finish_reason":"tool_calls"}]}),
        ],
        Answer::Text(text) => vec![
            json!({"choices":[{"index":0,"delta":{"content":text},"finish_reason":null}]}),
            json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":6,"completion_tokens":3}}),
        ],
    };
    stream(values, true)
}

pub fn responses_sse(answer: Answer) -> axum::response::Response {
    let item = match answer {
        Answer::Call(id, name, args) => {
            json!({"type":"function_call","call_id":id,"name":name,"arguments":args.to_string()})
        }
        Answer::Text(text) => {
            json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":text}]})
        }
    };
    stream(
        vec![
            json!({"type":"response.output_item.done","item":item}),
            json!({"type":"response.completed","response":{"status":"completed","output":[item],"usage":{"input_tokens":9,"output_tokens":2}}}),
        ],
        false,
    )
}

pub fn stream(values: Vec<Value>, done: bool) -> axum::response::Response {
    let mut events = values
        .iter()
        .map(|value| format!("data: {value}\r\n\r\n"))
        .collect::<String>();
    if done {
        events.push_str("data: [DONE]\r\n\r\n");
    }
    ([(header::CONTENT_TYPE, "text/event-stream")], events).into_response()
}

pub fn call(id: &'static str, name: &str, args: Value) -> Answer {
    Answer::Call(id, name.into(), args)
}
