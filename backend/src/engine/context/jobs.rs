//! Process-local guard for background context jobs, one per key.

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

static ACTIVE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

pub(super) struct Guard(String);

/// Claim `key`. Returns `None` while another job holds it.
pub(super) fn begin(key: String) -> Option<Guard> {
    let active = ACTIVE.get_or_init(Default::default);
    let mut active = active.lock().unwrap_or_else(|error| error.into_inner());
    if active.insert(key.clone()) {
        Some(Guard(key))
    } else {
        None
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        if let Some(active) = ACTIVE.get() {
            active
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .remove(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_key_admits_one_job_at_a_time() {
        let first = super::begin("jobs-test".into());
        assert!(first.is_some());
        assert!(super::begin("jobs-test".into()).is_none());
        drop(first);
        assert!(super::begin("jobs-test".into()).is_some());
    }
}
