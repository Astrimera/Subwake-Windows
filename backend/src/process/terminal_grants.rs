use std::sync::{Arc, Mutex, Weak};
use tokio_util::sync::CancellationToken;

/// Register before reading the effective policy so a concurrent downgrade can
/// revoke both an established terminal and one still starting.
#[derive(Default)]
pub(crate) struct TerminalGrants(Mutex<Vec<Grant>>);

struct Grant {
    chat_id: String,
    run_id: String,
    token: Weak<CancellationToken>,
}

impl TerminalGrants {
    pub(crate) fn begin(&self, chat_id: &str, run_id: &str) -> Arc<CancellationToken> {
        let token = Arc::new(CancellationToken::new());
        let mut grants = self.0.lock().unwrap_or_else(|e| e.into_inner());
        grants.retain(|g| g.token.strong_count() > 0);
        grants.push(Grant {
            chat_id: chat_id.into(),
            run_id: run_id.into(),
            token: Arc::downgrade(&token),
        });
        token
    }

    pub(crate) fn revoke(&self, chat_id: Option<&str>) {
        self.revoke_matching(|g| chat_id.is_none_or(|id| id == g.chat_id));
    }

    pub(crate) fn revoke_run(&self, run_id: &str) {
        self.revoke_matching(|g| g.run_id == run_id);
    }

    fn revoke_matching(&self, matches: impl Fn(&Grant) -> bool) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|grant| {
                let Some(token) = grant.token.upgrade() else {
                    return false;
                };
                if matches(grant) {
                    token.cancel();
                    return false;
                }
                true
            });
    }
}
