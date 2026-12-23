//! Refresh subscription limits even when no settings window is open. Header
//! updates on active conversations suppress unnecessary background requests.
use super::Service;
use crate::types::now;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::time::{Duration, sleep, timeout};

const MINUTE: i64 = 60_000;
fn due(active: bool, updated: i64, clock: i64) -> bool {
    updated == 0 || clock.saturating_sub(updated) >= if active { 5 * MINUTE } else { 15 * MINUTE }
}
impl Service {
    pub(super) async fn quota_refresh(self: Arc<Self>) {
        let mut retry: HashMap<String, (i64, i64)> = HashMap::new();
        let mut delay = Duration::from_secs(8);
        loop {
            tokio::select! { _=self.shutdown.cancelled()=>return, _=sleep(delay)=>{} }
            delay = Duration::from_secs(60);
            let Ok(accounts)=sqlx::query_as::<_,(String,bool,i64)>(
    "SELECT id,is_active,COALESCE(quota_updated_at,0) FROM chatgpt_accounts ORDER BY is_active DESC,quota_updated_at"
   ).fetch_all(&self.store.pool).await else {continue};
            retry.retain(|id, _| accounts.iter().any(|(i, _, _)| i == id));
            for (id, active, updated) in accounts {
                let clock = now();
                if !due(active, updated, clock)
                    || retry.get(&id).is_some_and(|(next, _)| clock < *next)
                {
                    continue;
                }
                let result = tokio::select! {
                  _=self.shutdown.cancelled()=>return,
                  value=timeout(Duration::from_secs(30),self.store.refresh_chatgpt_quota_for(&self.client,Some(&id)))=>value,
                };
                if matches!(result, Ok(Ok(_))) {
                    retry.remove(&id);
                } else {
                    let wait = retry
                        .get(&id)
                        .map_or(2 * MINUTE, |(_, w)| (w * 2).min(30 * MINUTE));
                    retry.insert(id, (now() + wait, wait));
                }
                tokio::select! { _=self.shutdown.cancelled()=>return, _=sleep(Duration::from_millis(750))=>{} }
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recent_headers_postpone_polling_and_secondary_accounts_are_slower() {
        assert!(due(true, 0, 10));
        assert!(!due(true, 1, 5 * MINUTE));
        assert!(due(true, 1, 5 * MINUTE + 1));
        assert!(!due(false, 1, 5 * MINUTE + 1));
        assert!(due(false, 1, 15 * MINUTE + 1));
    }
}
