mod exchange;
pub(super) use exchange::Identity;

use super::{Mode, help, native};
use crate::error::{Fault, Result};
use crate::types::{id, now};
use exchange::{Bootstrap, Hello, Reply, Request, read_json, write_json};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tempfile::TempDir;
use tokio::{
    process::{Child, Command},
    sync::Mutex,
    time::{Instant, sleep},
};

const START_TIMEOUT: Duration = Duration::from_secs(15);
const CALL_TIMEOUT: Duration = Duration::from_secs(24);
const POLL: Duration = Duration::from_millis(30);
const MAX_RECENT_ACTIONS: usize = 20;

#[derive(Clone, Debug, Serialize)]
pub(crate) struct ActionRecord {
    pub timestamp: i64,
    pub session: Mode,
    pub action: String,
    pub window_id: Option<String>,
    pub window_title: Option<String>,
    pub method: Option<String>,
    pub ok: bool,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default)]
struct ControlState {
    paused: bool,
    allow_foreground_fallback: bool,
    allowed_window_ids: Vec<String>,
    recent_actions: VecDeque<ActionRecord>,
}

pub(crate) struct ComputerUse {
    root: PathBuf,
    foreground: Mutex<Option<Session>>,
    background: Mutex<Option<Session>>,
    control: Mutex<ControlState>,
}

struct Session {
    child: Box<Child>,
    _files: TempDir,
    requests: PathBuf,
    replies: PathBuf,
    hello: Hello,
    token: String,
    sequence: AtomicU64,
}

fn is_mutating_action(action: &str) -> bool {
    matches!(
        action,
        "launch_app"
            | "activate_window"
            | "manage_window"
            | "hover"
            | "click"
            | "drag"
            | "press_key"
            | "type_text"
            | "scroll"
            | "set_value"
            | "secondary_action"
    )
}

fn is_read_only_action(action: &str) -> bool {
    matches!(
        action,
        "list_apps" | "list_windows" | "get_window" | "window_state" | "desktop_state" | "preview_window" | "wait"
    )
}

impl ComputerUse {
    pub(crate) fn new(root: &Path) -> Self {
        Self {
            root: root.join("computer-use-ultra"),
            foreground: Mutex::new(None),
            background: Mutex::new(None),
            control: Mutex::new(ControlState::default()),
        }
    }

    pub(crate) async fn policy_snapshot(&self) -> Value {
        let control = self.control.lock().await;
        json!({
            "paused": control.paused,
            "allow_foreground_fallback": control.allow_foreground_fallback,
            "allowed_window_ids": control.allowed_window_ids,
            "recent_actions": control.recent_actions,
        })
    }

    pub(crate) async fn set_paused(&self, paused: bool) -> Value {
        let mut control = self.control.lock().await;
        control.paused = paused;
        json!({
            "paused": control.paused,
            "allow_foreground_fallback": control.allow_foreground_fallback,
            "allowed_window_ids": control.allowed_window_ids,
            "recent_actions": control.recent_actions,
        })
    }

    pub(crate) async fn update_policy(
        &self,
        allow_foreground_fallback: Option<bool>,
        allowed_window_ids: Option<Vec<String>>,
    ) -> Value {
        let mut control = self.control.lock().await;
        if let Some(val) = allow_foreground_fallback {
            control.allow_foreground_fallback = val;
        }
        if let Some(ids) = allowed_window_ids {
            let mut cleaned = Vec::new();
            for item in ids {
                let trimmed = item.trim();
                if !trimmed.is_empty() && !cleaned.iter().any(|existing| existing == trimmed) {
                    cleaned.push(trimmed.to_owned());
                }
            }
            control.allowed_window_ids = cleaned;
        }
        json!({
            "paused": control.paused,
            "allow_foreground_fallback": control.allow_foreground_fallback,
            "allowed_window_ids": control.allowed_window_ids,
            "recent_actions": control.recent_actions,
        })
    }

    async fn record_action(&self, record: ActionRecord) {
        let mut control = self.control.lock().await;
        control.recent_actions.push_front(record);
        while control.recent_actions.len() > MAX_RECENT_ACTIONS {
            control.recent_actions.pop_back();
        }
    }

    pub(crate) async fn list_host_windows(&self) -> Result<Value> {
        let mut res = self
            .perform(json!({"session": "background", "action": "list_windows"}))
            .await?;
        let policy = self.control.lock().await;
        if let Some(arr) = res.get_mut("windows").and_then(|v| v.as_array_mut()) {
            let restricted = !policy.allowed_window_ids.is_empty();
            for item in arr.iter_mut() {
                let pinned = {
                    let wid = item["window_id"].as_str().unwrap_or("");
                    policy.allowed_window_ids.iter().any(|id| id == wid)
                };
                let allowed = !restricted || pinned;
                item["allowed"] = json!(allowed);
                item["pinned"] = json!(pinned);
            }
        }
        res["restricted"] = json!(!policy.allowed_window_ids.is_empty());
        res["allowed_window_ids"] = json!(policy.allowed_window_ids);
        Ok(res)
    }

    pub(crate) async fn preview_host_window(&self, window_id: String) -> Result<Value> {
        self.perform(json!({
            "session": "background",
            "action": "preview_window",
            "window_id": window_id
        }))
        .await
    }

    pub(crate) async fn perform(&self, mut args: Value) -> Result<Value> {
        let action = args["action"]
            .as_str()
            .ok_or_else(|| Fault::invalid("supply a computer action"))?
            .to_owned();
        if !matches!(
            action.as_str(),
            "help"
                | "status"
                | "start"
                | "stop"
                | "list_apps"
                | "list_windows"
                | "get_window"
                | "launch_app"
                | "desktop_state"
                | "preview_window"
                | "window_state"
                | "activate_window"
                | "manage_window"
                | "wait"
                | "hover"
                | "click"
                | "drag"
                | "press_key"
                | "type_text"
                | "scroll"
                | "set_value"
                | "secondary_action"
        ) {
            return Err(Fault::invalid("unknown computer action"));
        }
        let mode: Mode = serde_json::from_value(args["session"].clone())
            .map_err(|_| Fault::invalid("select background or foreground"))?;
        if action == "help" {
            return Ok(help());
        }

        let target_window_id = args["window_id"].as_str().map(str::to_owned);
        let allow_fallback = {
            let control = self.control.lock().await;
            if is_mutating_action(&action) {
                if control.paused {
                    return Err(Fault::conflict(
                        "desktop background control is paused by the user; resume it in Computer Use Ultra settings first",
                    ));
                }
                if let Some(ref wid) = target_window_id
                    && !control.allowed_window_ids.is_empty()
                    && !control.allowed_window_ids.iter().any(|allowed| allowed == wid)
                {
                    return Err(Fault::conflict(
                        "this window is outside the user's allowed background control scope",
                    ));
                }
            }
            control.allow_foreground_fallback
        };

        args.as_object_mut()
            .expect("tool arguments object")
            .remove("session");
        let selected = match mode {
            Mode::Foreground => &self.foreground,
            Mode::Background => &self.background,
        };
        let mut slot = if action == "status" {
            match selected.try_lock() {
                Ok(slot) => slot,
                Err(_) => {
                    let mut out = json!({
                        "ok": true,
                        "session": mode,
                        "mode": "host_background",
                        "state": "busy",
                        "available": true
                    });
                    if let Some(obj) = self.policy_snapshot().await.as_object() {
                        for (k, v) in obj {
                            out[k] = v.clone();
                        }
                    }
                    return Ok(out);
                }
            }
        } else {
            selected.lock().await
        };

        if action == "stop" {
            if let Some(session) = slot.as_mut() {
                session.stop().await?;
            }
            *slot = None;
            let mut out = json!({
                "ok": true,
                "session": mode,
                "mode": "host_background",
                "state": "stopped",
                "available": true
            });
            if let Some(obj) = self.policy_snapshot().await.as_object() {
                for (k, v) in obj {
                    out[k] = v.clone();
                }
            }
            return Ok(out);
        }

        if let Some(session) = slot.as_mut()
            && !session.ready()
        {
            *slot = None;
        }

        if action == "status" {
            let mut out = match slot.as_ref() {
                Some(session) => session.status(),
                None => json!({
                    "ok": true,
                    "session": mode,
                    "mode": "host_background",
                    "state": "stopped",
                    "available": true
                }),
            };
            if let Some(obj) = self.policy_snapshot().await.as_object() {
                for (k, v) in obj {
                    out[k] = v.clone();
                }
            }
            return Ok(out);
        }

        if slot.is_none() {
            if args["snapshot_id"].is_string() {
                return Err(Fault::conflict(
                    "computer session restarted; observe window_state again before acting",
                ));
            }
            *slot = Some(Session::start(&self.root, mode).await?);
        }

        if action == "start" {
            let mut out = slot.as_ref().expect("open computer session").status();
            if let Some(obj) = self.policy_snapshot().await.as_object() {
                for (k, v) in obj {
                    out[k] = v.clone();
                }
            }
            return Ok(out);
        }

        let call_result = slot.as_ref().expect("open computer session").call(args.clone()).await;
        match call_result {
            Ok(mut result) => {
                let ok = result["ok"].as_bool().unwrap_or(true);
                // Optional focus-guarded foreground fallback when explicitly opted in by user.
                if !ok
                    && mode == Mode::Background
                    && allow_fallback
                    && is_mutating_action(&action)
                    && args["snapshot_id"].is_null()
                {
                    drop(slot);
                    let mut fg_args = args;
                    fg_args["session"] = json!("foreground");
                    fg_args["restore_focus"] = json!(true);
                    if let Ok(mut fg_res) = Box::pin(self.perform(fg_args)).await
                        && fg_res["ok"].as_bool().unwrap_or(false)
                    {
                        fg_res["fallback_used"] = json!(true);
                        return Ok(fg_res);
                    }
                }
                result["session"] = json!(mode);
                if action != "preview_window" && action != "list_windows" && action != "list_apps" {
                    self.record_action(ActionRecord {
                        timestamp: now(),
                        session: mode,
                        action: action.clone(),
                        window_id: target_window_id,
                        window_title: result["window_title"]
                            .as_str()
                            .or_else(|| result["window"]["title"].as_str())
                            .map(str::to_owned),
                        method: result["method"].as_str().map(str::to_owned),
                        ok,
                        error: result["error"].as_str().map(str::to_owned),
                    })
                    .await;
                }
                Ok(result)
            }
            Err(fault) => {
                // Only discard the worker session if the process or heartbeat actually died.
                if let Some(session) = slot.as_mut()
                    && !session.ready()
                {
                    let _ = session.stop().await;
                    *slot = None;
                }
                self.record_action(ActionRecord {
                    timestamp: now(),
                    session: mode,
                    action: action.clone(),
                    window_id: target_window_id,
                    window_title: None,
                    method: None,
                    ok: false,
                    error: Some(fault.message.clone()),
                })
                .await;
                if is_read_only_action(&action) {
                    Err(fault)
                } else {
                    Ok(json!({
                        "ok": false,
                        "outcome_unknown": true,
                        "error": fault.message
                    }))
                }
            }
        }
    }

    pub(crate) async fn shutdown(&self) {
        for slot in [&self.foreground, &self.background] {
            if let Some(mut session) = slot.lock().await.take()
                && let Err(error) = session.stop().await
            {
                tracing::warn!(%error, "Computer Use Ultra session could not stop");
            }
        }
    }
}

impl Session {
    async fn start(root: &Path, mode: Mode) -> Result<Self> {
        tokio::fs::create_dir_all(root)
            .await
            .map_err(Fault::internal)?;
        let files = tempfile::Builder::new()
            .prefix("session-")
            .tempdir_in(root)
            .map_err(Fault::internal)?;
        let requests = files.path().join("in");
        let replies = files.path().join("out");
        tokio::fs::create_dir(&requests)
            .await
            .map_err(Fault::internal)?;
        tokio::fs::create_dir(&replies)
            .await
            .map_err(Fault::internal)?;
        let host = native::identity().map_err(Fault::internal)?;
        let token = format!("{}{}", id(), id());
        write_json(
            &requests,
            "bootstrap.json",
            &Bootstrap {
                mode,
                token: token.clone(),
                host: host.clone(),
            },
        )
        .map_err(Fault::internal)?;
        let executable = std::env::current_exe().map_err(Fault::internal)?;
        let child = Box::new(
            Command::new(executable)
                .arg("--computer-session")
                .arg(&requests)
                .arg("--computer-session-replies")
                .arg(&replies)
                .creation_flags(exchange::NO_CONSOLE)
                .kill_on_drop(true)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(Fault::internal)?,
        );
        let deadline = Instant::now() + START_TIMEOUT;
        loop {
            if let Some(hello) = read_json::<Hello>(&replies.join("ready.json"), 8 * 1024)? {
                if hello.token != token || hello.mode != mode || hello.identity != host {
                    return Err(Fault::conflict(
                        "computer worker connected from an unexpected session",
                    ));
                }
                if let Some(error) = hello.error {
                    return Err(Fault::conflict(error));
                }
                return Ok(Self {
                    child,
                    _files: files,
                    requests,
                    replies,
                    hello,
                    token,
                    sequence: AtomicU64::new(0),
                });
            }
            if let Some(error) = read_json::<String>(&replies.join("startup-error.json"), 8 * 1024)?
            {
                return Err(Fault::conflict(format!("Windows computer worker: {error}")));
            }
            if Instant::now() >= deadline {
                return Err(Fault::conflict(
                    "Windows desktop worker did not become ready in time",
                ));
            }
            sleep(POLL).await;
        }
    }

    fn ready(&mut self) -> bool {
        if !matches!(self.child.try_wait(), Ok(None)) {
            return false;
        }
        let heartbeat = self
            .replies
            .join("heartbeat")
            .metadata()
            .ok()
            .and_then(|file| file.modified().ok());
        heartbeat
            .and_then(|time| time.elapsed().ok())
            .is_some_and(|age| age < CALL_TIMEOUT + Duration::from_secs(6))
    }

    fn status(&self) -> Value {
        json!({
            "ok": true,
            "available": true,
            "session": self.hello.mode,
            "mode": "host_background",
            "state": "ready",
            "machine": self.hello.identity.machine,
            "windows_session_id": self.hello.identity.session
        })
    }

    async fn call(&self, args: Value) -> Result<Value> {
        let sequence = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let request = Request {
            token: self.token.clone(),
            sequence,
            args,
            expires_at: now() + CALL_TIMEOUT.as_millis() as i64,
        };
        let filename = format!("request-{sequence:016x}.json");
        let _pending = exchange::Pending(self.requests.join(&filename));
        write_json(&self.requests, &filename, &request).map_err(Fault::internal)?;
        let deadline = Instant::now() + CALL_TIMEOUT;
        let reply_path = self.replies.join(format!("reply-{sequence:016x}.json"));
        loop {
            if let Some(reply) = read_json::<Reply>(&reply_path, 13 * 1024 * 1024)?
                && reply.sequence == sequence
                && reply.token == self.token
            {
                let _ = std::fs::remove_file(&reply_path);
                return Ok(reply.output);
            }
            if Instant::now() >= deadline {
                return Err(Fault::conflict(
                    "Windows did not confirm the computer action before its deadline",
                ));
            }
            sleep(POLL).await;
        }
    }

    async fn stop(&mut self) -> Result<()> {
        if self.child.try_wait().map_err(Fault::internal)?.is_none() {
            self.child.kill().await.map_err(Fault::internal)?;
        }
        Ok(())
    }
}

pub(crate) fn serve_session(requests: &Path, replies: &Path) -> anyhow::Result<()> {
    let result = run_session(requests, replies);
    if let Err(error) = &result
        && replies.is_absolute()
        && !replies.join("ready.json").is_file()
    {
        let _ = write_json(replies, "startup-error.json", &error.to_string());
    }
    result
}

fn run_session(requests: &Path, replies: &Path) -> anyhow::Result<()> {
    anyhow::ensure!(
        requests.is_absolute() && replies.is_absolute() && requests != replies,
        "computer session paths must be distinct absolute directories"
    );
    let boot: Bootstrap = read_json(&requests.join("bootstrap.json"), 8 * 1024)?
        .ok_or_else(|| anyhow::anyhow!("computer session bootstrap is missing"))?;
    let identity = native::identity()?;
    let initialization = if identity != boot.host {
        Err(anyhow::anyhow!(
            "computer worker is outside the host desktop session"
        ))
    } else {
        native::Desktop::open(boot.mode)
    };
    let hello = Hello {
        mode: boot.mode,
        token: boot.token.clone(),
        identity,
        error: initialization.as_ref().err().map(ToString::to_string),
    };
    let heartbeat_path = replies.join("heartbeat");
    std::fs::write(&heartbeat_path, b"1")?;
    write_json(replies, "ready.json", &hello)?;
    let mut desktop = initialization?;
    let bootstrap_path = requests.join("bootstrap.json");
    let mut completed = 0;
    let mut heartbeat = std::time::Instant::now();
    loop {
        if !bootstrap_path.is_file() {
            return Ok(());
        }
        if heartbeat.elapsed() >= Duration::from_secs(2) {
            let _ = std::fs::write(&heartbeat_path, b"1");
            heartbeat = std::time::Instant::now();
        }
        if let Some((sequence, path)) = exchange::next_request(requests, completed)?
            && let Some(request) = read_json::<Request>(&path, 64 * 1024)?
            && request.sequence == sequence
            && request.token == boot.token
        {
            completed = sequence;
            let output = if request.expires_at <= now() {
                json!({"ok": false, "error": "the computer action expired before execution"})
            } else {
                desktop
                    .perform(request.args)
                    .unwrap_or_else(|error| json!({"ok": false, "error": error.to_string()}))
            };
            write_json(
                replies,
                &format!("reply-{sequence:016x}.json"),
                &Reply {
                    sequence,
                    token: boot.token.clone(),
                    output,
                },
            )?;
        }
        std::thread::sleep(POLL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pause_and_window_allowlist_block_mutating_actions() {
        let dir = tempfile::tempdir().unwrap();
        let cu = ComputerUse::new(dir.path());
        cu.set_paused(true).await;
        let err = cu
            .perform(json!({
                "session": "background",
                "action": "type_text",
                "window_id": "abc-1-2",
                "text": "hello"
            }))
            .await
            .unwrap_err();
        assert!(err.message.contains("paused"));

        cu.set_paused(false).await;
        cu.update_policy(Some(true), Some(vec!["allowed-1".into()]))
            .await;
        let blocked = cu
            .perform(json!({
                "session": "background",
                "action": "type_text",
                "window_id": "other-2",
                "text": "hello"
            }))
            .await
            .unwrap_err();
        assert!(blocked.message.contains("allowed background control scope"));

        let snap = cu.policy_snapshot().await;
        assert_eq!(snap["allow_foreground_fallback"], json!(true));
        assert_eq!(snap["allowed_window_ids"], json!(["allowed-1"]));
    }
}
