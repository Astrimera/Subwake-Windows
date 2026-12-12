mod exchange;
mod policy;
use policy::SavedPolicy;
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
const CALL_TIMEOUT: Duration = Duration::from_secs(28);
const IDLE_EXIT_TIMEOUT: Duration = Duration::from_secs(600);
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
    policy: SavedPolicy,
    allowed_window_ids: Vec<String>,
    recent_actions: VecDeque<ActionRecord>,
}

pub(crate) struct ComputerUse {
    root: PathBuf,
    /// Unified desktop helper worker shared across `background` and `foreground` calls
    /// so snapshots, element caches, and child-HWND history seamlessly survive mode switches.
    worker: Mutex<Option<Session>>,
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
            | "batch"
    )
}

fn is_read_only_action(action: &str) -> bool {
    matches!(
        action,
        "list_apps"
            | "list_windows"
            | "get_window"
            | "window_state"
            | "find_elements"
            | "desktop_state"
            | "preview_window"
            | "wait"
    )
}

impl ComputerUse {
    pub(crate) fn new(root: &Path) -> Self {
        let root = root.join("computer-use-ultra");
        let mut policy = SavedPolicy::load(&root).unwrap_or_else(|_| SavedPolicy {
            paused: true, restricted: true, ..Default::default()
        });
        // On restart HWNDs must be pinned again and any old helper requests must expire.
        policy.revision = id();
        if policy.save(&root).is_err() {
            policy.paused = true;
            policy.restricted = true;
        }
        Self {
            root,
            worker: Mutex::new(None),
            control: Mutex::new(ControlState { policy, ..Default::default() }),
        }
    }

    pub(crate) async fn policy_snapshot(&self) -> Value {
        let control = self.control.lock().await;
        json!({
            "paused": control.policy.paused,
            "restricted": control.policy.restricted,
            "allow_foreground_fallback": control.policy.allow_foreground_fallback,
            "allowed_window_ids": control.allowed_window_ids,
            "recent_actions": control.recent_actions.iter().filter(|action| !control.policy.restricted || action.window_id.as_ref().is_some_and(|id| control.allowed_window_ids.contains(id))).collect::<Vec<_>>(),
        })
    }

    pub(crate) async fn set_paused(&self, paused: bool) -> Result<()> {
        let mut control = self.control.lock().await;
        let mut policy = control.policy.clone();
        policy.paused = paused;
        policy.revision = id();
        policy.save(&self.root)?;
        control.policy = policy;
        Ok(())
    }

    pub(crate) async fn update_policy(
        &self,
        allow_foreground_fallback: Option<bool>,
        allowed_window_ids: Option<Vec<String>>,
    ) -> Result<()> {
        let mut control = self.control.lock().await;
        let mut policy = control.policy.clone();
        let mut windows = control.allowed_window_ids.clone();
        if let Some(val) = allow_foreground_fallback {
            policy.allow_foreground_fallback = val;
        }
        if let Some(ids) = allowed_window_ids {
            let mut cleaned = Vec::new();
            for item in ids {
                let trimmed = item.trim();
                if !trimmed.is_empty() && !cleaned.iter().any(|existing| existing == trimmed) {
                    cleaned.push(trimmed.to_owned());
                }
            }
            policy.restricted = !cleaned.is_empty();
            windows = cleaned;
        }
        policy.revision = id();
        policy.save(&self.root)?;
        control.policy = policy;
        control.allowed_window_ids = windows;
        Ok(())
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
            .perform_internal(json!({"session": "background", "action": "list_windows"}), true, None)
            .await?;
        let policy = self.control.lock().await;
        if let Some(arr) = res.get_mut("windows").and_then(|v| v.as_array_mut()) {
            let restricted = policy.policy.restricted;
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
        res["restricted"] = json!(policy.policy.restricted);
        res["allowed_window_ids"] = json!(policy.allowed_window_ids);
        Ok(res)
    }

    pub(crate) async fn preview_host_window(&self, window_id: String) -> Result<Value> {
        self.perform_internal(json!({
            "session": "background",
            "action": "preview_window",
            "window_id": window_id
        }), true, None)
        .await
    }

    pub(crate) async fn perform(&self, args: Value) -> Result<Value> {
        self.perform_internal(args, false, None).await
    }

    async fn perform_internal(&self, mut args: Value, management: bool, expected: Option<&str>) -> Result<Value> {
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
                | "find_elements"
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
                | "batch"
        ) {
            return Err(Fault::invalid("unknown computer action"));
        }
        let mode: Mode = serde_json::from_value(args["session"].clone())
            .map_err(|_| Fault::invalid("select background or foreground"))?;
        if action == "help" {
            return Ok(help());
        }

        let target_window_id = args["window_id"].as_str().map(str::to_owned);
        let revision = {
            let control = self.control.lock().await;
            control.check(&action, &args, management)?;
            if expected.is_some_and(|r| r != control.policy.revision) {
                return Err(Fault::conflict("computer control policy changed"));
            }
            control.policy.revision.clone()
        };

        let mut slot = if action == "status" {
            match self.worker.try_lock() {
                Ok(slot) => slot,
                Err(_) => {
                    let mut out = json!({
                        "ok": true,
                        "session": mode,
                        "mode": "host_background",
                        "worker_shared": true,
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
            self.worker.lock().await
        };

        if !management {
            let control = self.control.lock().await;
            control.check(&action, &args, false)?;
            if revision != control.policy.revision { return Err(Fault::conflict("computer control policy changed while queued")); }
        }
        if action == "stop" {
            if let Some(session) = slot.as_mut() {
                session.stop().await?;
            }
            *slot = None;
            let mut out = json!({
                "ok": true,
                "session": mode,
                "mode": "host_background",
                "worker_shared": true,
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
                Some(session) => session.status(mode),
                None => json!({
                    "ok": true,
                    "session": mode,
                    "mode": "host_background",
                    "worker_shared": true,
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
            *slot = Some(Session::start(&self.root).await?);
        }

        if action == "start" {
            let mut out = slot.as_ref().expect("open computer session").status(mode);
            if let Some(obj) = self.policy_snapshot().await.as_object() {
                for (k, v) in obj {
                    out[k] = v.clone();
                }
            }
            return Ok(out);
        }

        // Keep `session` in `args` so the unified helper dispatches background vs foreground per call.
        args["session"] = json!(mode);
        let control = self.control.lock().await;
        control.check(&action, &args, management)?;
        if !management && revision != control.policy.revision {
            return Err(Fault::conflict("computer control policy changed while queued"));
        }
        let allow_fallback = control.policy.allow_foreground_fallback;
        let call_result = slot.as_ref().expect("open computer session").call(args.clone(), control, management).await;
        match call_result {
            Ok(mut result) => {
                if !management {
                    let control = self.control.lock().await;
                    if revision != control.policy.revision { return Err(Fault::conflict("computer control policy changed")); }
                    if action == "list_windows" && control.policy.restricted
                        && let Some(windows) = result["windows"].as_array_mut() {
                        windows.retain(|w| w["window_id"].as_str().is_some_and(|id| control.allowed_window_ids.iter().any(|allowed| allowed == id)));
                    }
                }
                let ok = result["ok"].as_bool().unwrap_or(true);
                let partial_batch = action == "batch"
                    && result["completed_steps"].as_u64().unwrap_or(0) > 0;
                let bg_unavailable = result["background_unavailable"].as_bool().unwrap_or(false);
                // Optional focus-guarded foreground fallback ONLY when the worker explicitly
                // reports `background_unavailable: true` (never re-run stale-snapshot, offscreen,
                // or partially-mutated calls), executing directly on the held worker lock so no
                // concurrent call can interleave or mutate window state between attempts.
                if !ok
                    && bg_unavailable
                    && mode == Mode::Background
                    && allow_fallback
                    && is_mutating_action(&action)
                    && !partial_batch
                {
                    let mut fg_args = args;
                    fg_args["session"] = json!("foreground");
                    fg_args["restore_focus"] = json!(true);
                    let fg_control = self.control.lock().await;
                    let policy_ok = fg_control.check(&action, &fg_args, false).is_ok()
                        && revision == fg_control.policy.revision;
                    if policy_ok {
                        match slot
                            .as_ref()
                            .expect("open computer session")
                            .call(fg_args, fg_control, false)
                            .await
                        {
                            Ok(mut fg_res) => {
                                let fg_ok = fg_res["ok"].as_bool().unwrap_or(false);
                                if !management {
                                    let check_ctrl = self.control.lock().await;
                                    if revision != check_ctrl.policy.revision {
                                        return Err(Fault::conflict(
                                            "computer control policy changed",
                                        ));
                                    }
                                }
                                if fg_ok {
                                    fg_res["fallback_used"] = json!(true);
                                    fg_res["session"] = json!(Mode::Foreground);
                                    self.record_action(ActionRecord {
                                        timestamp: now(),
                                        session: Mode::Foreground,
                                        action: action.clone(),
                                        window_id: target_window_id,
                                        window_title: fg_res["window_title"]
                                            .as_str()
                                            .or_else(|| fg_res["window"]["title"].as_str())
                                            .map(str::to_owned),
                                        method: fg_res["method"].as_str().map(str::to_owned),
                                        ok: true,
                                        error: None,
                                    })
                                    .await;
                                    return Ok(fg_res);
                                }
                            }
                            Err(_) => {
                                if let Some(session) = slot.as_mut() {
                                    let _ = session.stop().await;
                                }
                                *slot = None;
                            }
                        }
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
                // Always terminate and discard the worker on IPC/timeout fault so a hung or
                // slow foreground/background input sequence cannot keep injecting input after
                // the caller's deadline has expired.
                if let Some(session) = slot.as_mut() {
                    let _ = session.stop().await;
                }
                *slot = None;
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
        if let Some(mut session) = self.worker.lock().await.take()
            && let Err(error) = session.stop().await
        {
            tracing::warn!(%error, "Computer Use Ultra session could not stop");
        }
    }
}

impl Session {
    async fn start(root: &Path) -> Result<Self> {
        let mode = Mode::Background;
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

    fn status(&self, mode: Mode) -> Value {
        json!({
            "ok": true,
            "available": true,
            "session": mode,
            "mode": "host_background",
            "worker_shared": true,
            "state": "ready",
            "machine": self.hello.identity.machine,
            "windows_session_id": self.hello.identity.session
        })
    }

    async fn call(&self, args: Value, policy: tokio::sync::MutexGuard<'_, ControlState>, management: bool) -> Result<Value> {
        let sequence = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let request = Request {
            token: self.token.clone(),
            sequence,
            args,
            policy_revision: (!management).then(|| policy.policy.revision.clone()),
            expires_at: now() + CALL_TIMEOUT.as_millis() as i64,
        };
        let filename = format!("request-{sequence:016x}.json");
        let _pending = exchange::Pending(self.requests.join(&filename));
        write_json(&self.requests, &filename, &request).map_err(Fault::internal)?;
        drop(policy);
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
        native::Desktop::open()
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
    let mut last_activity = std::time::Instant::now();
    loop {
        if !bootstrap_path.is_file() || last_activity.elapsed() >= IDLE_EXIT_TIMEOUT {
            return Ok(());
        }
        if heartbeat.elapsed() >= Duration::from_secs(2) {
            let _ = std::fs::write(&heartbeat_path, b"1");
            heartbeat = std::time::Instant::now();
        }
        if let Some((sequence, path)) = exchange::next_request(requests, completed)?
            && let Some(request) = read_json::<Request>(&path, 256 * 1024)?
            && request.sequence == sequence
            && request.token == boot.token
        {
            completed = sequence;
            last_activity = std::time::Instant::now();
            let current = request.policy_revision.as_ref().is_none_or(|revision| {
                requests.parent().and_then(Path::parent).and_then(|root| SavedPolicy::load(root).ok())
                    .is_some_and(|policy| policy.revision == *revision)
            });
            let output = if !current {
                json!({"ok": false, "error": "computer control policy changed before dispatch"})
            } else if request.expires_at <= now() {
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
    async fn revoked_queued_input_never_starts_a_worker_and_restart_requires_repin() {
        let tmp = tempfile::tempdir().unwrap();
        let cu = ComputerUse::new(tmp.path());
        let slot = cu.worker.lock().await;
        let action = cu.perform(json!({"session":"background","action":"click","window_id":"one"}));
        tokio::pin!(action);
        assert!(futures::poll!(&mut action).is_pending());
        cu.set_paused(true).await.unwrap();
        cu.set_paused(false).await.unwrap();
        drop(slot);
        assert!(action.await.unwrap_err().message.contains("policy changed"));
        cu.update_policy(None, Some(vec!["one".into()])).await.unwrap();
        for args in [json!({"action":"desktop_state"}), json!({"action":"preview_window","window_id":"other"}),
                     json!({"action":"wait","window_id":"one","title_contains":"outside"})] {
            let mut args = args; args["session"] = json!("background");
            assert!(cu.perform(args).await.is_err());
        }
        cu.set_paused(true).await.unwrap();
        let after = ComputerUse::new(tmp.path());
        let state = after.policy_snapshot().await;
        assert_eq!(state["paused"], true);
        assert_eq!(state["restricted"], true);
        assert_eq!(state["allowed_window_ids"], json!([]));
        assert!(after.perform(json!({"session":"background","action":"window_state","window_id":"one"})).await.is_err());
    }

    #[tokio::test]
    async fn pause_and_window_allowlist_block_mutating_actions() {
        let dir = tempfile::tempdir().unwrap();
        let cu = ComputerUse::new(dir.path());
        cu.set_paused(true).await.unwrap();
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

        cu.set_paused(false).await.unwrap();
        cu.update_policy(Some(true), Some(vec!["allowed-1".into()]))
            .await.unwrap();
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

    #[tokio::test]
    async fn batch_and_find_elements_enforce_policy_and_prevent_nesting() {
        let dir = tempfile::tempdir().unwrap();
        let cu = ComputerUse::new(dir.path());
        cu.set_paused(true).await.unwrap();
        let paused_err = cu
            .perform(json!({
                "session": "background",
                "action": "batch",
                "window_id": "win-1",
                "steps": [{"action": "press_key", "key": "Enter"}]
            }))
            .await
            .unwrap_err();
        assert!(paused_err.message.contains("paused"));

        cu.set_paused(false).await.unwrap();
        cu.update_policy(None, Some(vec!["win-1".into()])).await.unwrap();

        // Nested batch is rejected before touching worker
        let nested_err = cu
            .perform(json!({
                "session": "background",
                "action": "batch",
                "window_id": "win-1",
                "steps": [{"action": "batch", "window_id": "win-1", "steps": []}]
            }))
            .await
            .unwrap_err();
        assert!(nested_err.message.contains("nested batch"));

        // Sub-step attempting to target a different window is rejected
        let escape_err = cu
            .perform(json!({
                "session": "background",
                "action": "batch",
                "window_id": "win-1",
                "steps": [{"action": "press_key", "window_id": "win-2", "key": "Enter"}]
            }))
            .await
            .unwrap_err();
        assert!(escape_err.message.contains("must match"));

        // find_elements is blocked for unpinned window when restricted
        let find_err = cu
            .perform(json!({
                "session": "background",
                "action": "find_elements",
                "window_id": "win-2",
                "name_contains": "Save"
            }))
            .await
            .unwrap_err();
        assert!(find_err.message.contains("allowed background control scope"));
    }
}
