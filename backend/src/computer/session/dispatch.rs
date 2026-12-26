use super::{Request, SavedPolicy, is_mutating_action, now};
use anyhow::{Result, bail};
use serde_json::{Value, json};
use std::cell::Cell;
use std::path::Path;
use std::time::{Duration, Instant};

// Leave the worker time to unwind input guards and send a reply before the host kills it.
const CLEANUP_MS: i64 = 250;
const CHECK_INTERVAL: Duration = Duration::from_millis(20);

pub(super) fn cancelled_result(action: &str, result: &Value, reason: &str) -> Value {
    let mut out = json!({"ok": false, "cancelled": true, "error": reason});
    if action == "batch" {
        out["method"] = json!("batch");
        out["completed_steps"] = json!(result["completed_steps"].as_u64().unwrap_or(0));
    }
    out
}

/// Shared by all steps of one synchronous worker request. A paused and then resumed
/// policy has a new revision, so it cannot silently restart an interrupted batch.
pub(in crate::computer) struct Dispatch<'a> {
    path: &'a Path,
    revision: Option<String>,
    action: String,
    expires_at: i64,
    cancelled: Cell<Option<&'static str>>,
}

impl<'a> Dispatch<'a> {
    pub(super) fn new(path: &'a Path, request: &Request) -> Self {
        Self {
            path,
            revision: request.policy_revision.clone(),
            action: request.args["action"].as_str().unwrap_or_default().to_owned(),
            expires_at: request.expires_at,
            cancelled: Cell::new(None),
        }
    }

    fn cancellation_reason(&self) -> Option<&'static str> {
        if now() + CLEANUP_MS >= self.expires_at {
            return Some("the computer action expired");
        }
        // Pending removes the request file when the caller abandons the IPC call.
        if !self.path.is_file() {
            return Some("computer action cancelled by caller");
        }
        let Some(revision) = self.revision.as_ref() else {
            // Only the host's window picker and preview are management calls.
            return (!matches!(self.action.as_str(), "list_windows" | "preview_window"))
                .then_some("computer control policy revision is missing");
        };
        let current = self.path.ancestors().nth(3)
            .and_then(|root| SavedPolicy::load(root).ok());
        match current {
            Some(policy) if policy.paused && is_mutating_action(&self.action) => {
                Some("computer control is paused by the user")
            }
            Some(policy) if policy.revision == *revision => None,
            _ => Some("computer control policy changed"),
        }
    }

    pub(in crate::computer) fn check(&self) -> Result<()> {
        if let Some(reason) = self.cancelled.get().or_else(|| self.cancellation_reason()) {
            self.cancelled.set(Some(reason));
            bail!("{reason}");
        }
        Ok(())
    }

    pub(in crate::computer) fn was_cancelled(&self) -> bool {
        self.cancelled.get().is_some()
    }

    pub(in crate::computer) fn wait(&self, duration: Duration) -> Result<()> {
        let deadline = Instant::now() + duration;
        loop {
            self.check()?;
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(());
            }
            std::thread::sleep(remaining.min(CHECK_INTERVAL));
        }
    }

    pub(super) fn run(&self, perform: impl FnOnce() -> Result<Value>) -> Value {
        let out = self.check().and_then(|_| perform())
            .unwrap_or_else(|error| json!({"ok": false, "error": error.to_string()}));
        if let Some(reason) = self.cancelled.get().or_else(|| self.cancellation_reason()) {
            return cancelled_result(&self.action, &out, reason);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::computer::{Mode, native::Desktop};
    use std::fs;
    use tempfile::TempDir;

    fn fixture() -> (TempDir, std::path::PathBuf, Request) {
        let root = tempfile::tempdir().unwrap();
        let inbox = root.path().join("session-test").join("in");
        fs::create_dir_all(&inbox).unwrap();
        let path = inbox.join("request-test.json");
        fs::write(&path, b"{}").unwrap();
        let policy = SavedPolicy { revision: "before".into(), ..Default::default() };
        policy.save(root.path()).unwrap();
        let request = Request {
            token: "test".into(),
            sequence: 1,
            args: json!({"action":"batch"}),
            policy_revision: Some(policy.revision),
            expires_at: now() + 20_000,
        };
        (root, path, request)
    }

    #[test]
    fn pause_during_batch_wait_stops_before_next_input_and_preserves_progress() {
        let (root, path, request) = fixture();
        let dispatch = Dispatch::new(&path, &request);
        let (start, ready) = std::sync::mpsc::channel();
        let policy_root = root.path().to_owned();
        let pauser = std::thread::spawn(move || {
            ready.recv_timeout(Duration::from_secs(3)).unwrap();
            std::thread::sleep(Duration::from_millis(50));
            SavedPolicy { paused: true, revision: "after".into(), ..Default::default() }
                .save(&policy_root).unwrap();
        });
        let mut seen = Vec::new();
        let started = Instant::now();
        let result = dispatch.run(|| {
            let steps = vec![json!({"action":"hover"}), json!({"action":"wait"}), json!({"action":"click"})];
            let (done, failure) = Desktop::run_batch_steps(
                "fake", Mode::Background, false, false, steps, &dispatch, |step| {
                    seen.push(step["action"].as_str().unwrap().to_owned());
                    if step["action"] == "wait" {
                        start.send(()).unwrap();
                        dispatch.wait(Duration::from_secs(10))?;
                    }
                    Ok(json!({"ok":true, "method":"fake"}))
                },
            );
            assert_eq!(failure.unwrap().0, 1);
            Ok(json!({"completed_steps":done.len(), "window_title":"private", "image_png":"private"}))
        });
        pauser.join().unwrap();
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(seen, ["hover", "wait"]);
        assert_eq!(result["ok"], false);
        assert_eq!(result["cancelled"], true);
        assert_eq!(result["completed_steps"], 1);
        assert!(result.get("window_title").is_none() && result.get("image_png").is_none());
    }

    #[test]
    fn pause_then_resume_between_steps_does_not_revive_an_old_batch() {
        let (root, path, request) = fixture();
        let dispatch = Dispatch::new(&path, &request);
        let mut calls = 0;
        let steps = vec![json!({"action":"wait"}), json!({"action":"press_key"})];
        let (done, failure) = Desktop::run_batch_steps(
            "fake", Mode::Foreground, false, false, steps, &dispatch, |_| {
                calls += 1;
                for (paused, revision) in [(true, "paused"), (false, "resumed")] {
                    SavedPolicy { paused, revision: revision.into(), ..Default::default() }
                        .save(root.path()).unwrap();
                }
                Ok(json!({"ok":true}))
            },
        );
        assert_eq!(calls, 1);
        assert_eq!(done.len(), 1);
        assert_eq!(failure.unwrap().0, 1);
    }

    #[test]
    fn missing_request_unreadable_policy_and_expiry_fail_closed() {
        let (root, path, mut request) = fixture();
        let deadline = request.expires_at;
        request.expires_at = now() - 1;
        assert!(Dispatch::new(&path, &request).check().is_err());
        request.expires_at = deadline;
        fs::write(root.path().join("policy.json"), b"invalid").unwrap();
        let dispatch = Dispatch::new(&path, &request);
        let out = dispatch.run(|| panic!("must not dispatch"));
        assert_eq!(out["completed_steps"], 0);
        assert_eq!(out["cancelled"], true);
        request.policy_revision = None;
        assert!(Dispatch::new(&path, &request).check().is_err());
        request.args = json!({"action":"list_windows"});
        assert!(Dispatch::new(&path, &request).check().is_ok());
        fs::remove_file(&path).unwrap();
        assert!(Dispatch::new(&path, &request).check().is_err());
    }
}
