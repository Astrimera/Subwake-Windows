use super::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum NativeLogin {
    Resume,
    Scan,
    Reconnect,
}

#[derive(Default)]
pub(super) struct NativeReconnect {
    armed: bool,
    attempts: u32,
    next: Option<Instant>,
}

impl NativeReconnect {
    pub(super) fn arm(&mut self) {
        *self = Self {
            armed: true,
            ..Self::default()
        };
    }

    pub(super) fn schedule(&mut self, now: Instant) {
        if self.armed && self.next.is_none() {
            // Give the SDK time to recover a brief network interruption itself.
            let seconds = (10u64 << self.attempts.min(5)).min(300);
            self.next = Some(now + Duration::from_secs(seconds));
        }
    }

    pub(super) fn observe(&mut self, phase: &str, error: Option<&str>, now: Instant) {
        match (phase, error) {
            ("logged_in", _) => self.arm(),
            ("offline", _)
            | (
                "error",
                Some(
                    "session_initialization_failed"
                    | "session_initialization_timeout"
                    | "native_process_exited"
                    | "native_protocol_error"
                    | "native_event_backlog",
                ),
            ) => self.schedule(now),
            ("error" | "idle" | "generating_qrcode" | "waiting_qrcode" | "qrcode_scanned", _) => {
                *self = Self::default();
            }
            _ => self.next = None,
        }
    }

    pub(super) fn due(&self, now: Instant) -> bool {
        self.next.is_some_and(|next| next <= now)
    }

    fn take_due(&mut self, now: Instant) -> Option<u32> {
        if !self.due(now) {
            return None;
        }
        self.next = None;
        self.attempts = self.attempts.saturating_add(1);
        Some(self.attempts)
    }
}

impl QqBridge {
    pub(super) async fn reconnect_if_due(&self, service: Arc<Service>) -> Result<()> {
        if !self.inner.state.lock().await.reconnect.due(Instant::now()) {
            return Ok(());
        }
        // A stop, manual login or transport change may have won the race with this timer.
        let _apply = self.inner.login_apply_lock.lock().await;
        let cfg = load_config(&service.store).await?;
        let has_recipients = has_any_recipients(&service.store, &cfg).await?;
        let attempt = {
            let mut state = self.inner.state.lock().await;
            if service.shutdown.is_cancelled()
                || !self.inner.client.native.selected()
                || !state.running
                || !cfg.enabled
                || cfg.qq_account.is_empty()
                || !has_recipients
                || !state
                    .login_cancel
                    .as_ref()
                    .is_some_and(|token| !token.is_cancelled())
            {
                state.reconnect = NativeReconnect::default();
                return Ok(());
            }
            let Some(attempt) = state.reconnect.take_due(Instant::now()) else {
                return Ok(());
            };
            attempt
        };
        if let Err(error) = self
            .start_native_login(service.clone(), NativeLogin::Reconnect)
            .await
        {
            self.inner
                .state
                .lock()
                .await
                .reconnect
                .schedule(Instant::now());
            return Err(error);
        }
        let mut tx = service.store.write().await?;
        emit(
            &mut tx,
            "qq_bridge.changed",
            json!({"reason":"native_reconnect","attempt":attempt}),
        )
        .await?;
        service.store.commit(tx).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persistent_failure_retries_once_per_deadline_and_resets_after_recovery() {
        let mut reconnect = NativeReconnect::default();
        let mut now = Instant::now();
        reconnect.observe("logged_in", None, now);
        for (index, seconds) in [10, 20, 40, 80, 160, 300, 300].into_iter().enumerate() {
            reconnect.observe("error", Some("session_initialization_timeout"), now);
            reconnect.observe("offline", None, now + Duration::from_secs(1));
            now += Duration::from_secs(seconds);
            assert!(!reconnect.due(now - Duration::from_millis(1)));
            assert_eq!(reconnect.take_due(now), Some(index as u32 + 1));
            assert_eq!(reconnect.take_due(now), None);
            reconnect.observe("initializing", None, now);
        }
        reconnect.observe("logged_in", None, now);
        reconnect.observe("error", Some("native_process_exited"), now);
        assert_eq!(reconnect.take_due(now + Duration::from_secs(10)), Some(1));
    }

    #[test]
    fn natural_recovery_and_interactive_login_cancel_pending_retries() {
        let mut reconnect = NativeReconnect::default();
        let now = Instant::now();
        for (phase, error) in [
            ("logged_in", None),
            ("waiting_qrcode", None),
            ("qrcode_scanned", None),
            ("error", Some("login_account_mismatch")),
            ("error", Some("qr_session_expired_or_rejected")),
            ("error", Some("password_login_failed")),
        ] {
            reconnect.arm();
            reconnect.observe("offline", None, now);
            reconnect.observe(phase, error, now + Duration::from_secs(2));
            assert!(!reconnect.due(now + Duration::from_secs(60)));
            if phase != "logged_in" {
                reconnect.observe("offline", None, now);
                assert!(!reconnect.due(now + Duration::from_secs(60)));
            }
        }
    }
}
