//! Optional Codex Responses session routing, independent of authentication.
//! Uses Subwake's own grant and local history. No Codex installation is read.
use super::{Prompt, RegistryReply};
use reqwest::header::{HeaderMap, HeaderValue};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use uuid::Uuid;

const VERSION: &str = "codex-compat-v1";
const TURN_STATE: &str = "x-codex-turn-state";
const TURN_TTL: Duration = Duration::from_secs(30 * 60);

#[derive(Deserialize)]
struct Installation {
    app: String,
    install_dir: PathBuf,
    data_dir: PathBuf,
    codex_consent: String,
    codex_consent_at: i64,
    configured_at: i64,
}

fn permitted(exe: &Path, data: &Path) -> Option<()> {
    let backend = exe.parent()?;
    if backend.file_name()? != "backend" {
        return None;
    }
    let root = backend.parent()?;
    let path = root.join("install-config.json");
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 1024 * 1024 {
        return None;
    }
    let body = std::fs::read_to_string(path).ok()?;
    let config: Installation = serde_json::from_str(body.trim_start_matches('\u{feff}')).ok()?;
    if config.app != "Subwake"
        || config.codex_consent != VERSION
        || config.codex_consent_at <= 0
        || config.codex_consent_at > config.configured_at
        || config.codex_consent_at > crate::types::now()
        || !config.install_dir.is_absolute()
        || !config.data_dir.is_absolute()
        || dunce::canonicalize(config.install_dir).ok()? != dunce::canonicalize(root).ok()?
        || dunce::canonicalize(config.data_dir).ok()? != dunce::canonicalize(data).ok()?
    {
        return None;
    }
    Some(())
}

type State = Arc<Mutex<HashMap<(Uuid, String), (Instant, HeaderValue)>>>;

#[derive(Clone, Default)]
pub(crate) struct Compatibility(Option<State>);

impl Compatibility {
    pub(crate) fn installed(data: &Path) -> Self {
        let enabled = std::env::current_exe()
            .ok()
            .and_then(|path| permitted(&path, data));
        Self(enabled.map(|_| State::default()))
    }

    pub(super) fn enabled(&self) -> bool {
        self.0.is_some()
    }

    pub(super) fn clear(&self) {
        if let Some(state) = &self.0 {
            state.lock().unwrap_or_else(|e| e.into_inner()).clear();
        }
    }

    fn session(
        &self,
        account: &str,
        generation: &str,
        binding: &str,
        key: &str,
        turn: Option<&str>,
    ) -> Option<Session> {
        let state = self.0.clone()?;
        if key.is_empty() {
            return None;
        }
        // Stable across app restarts, separated on edits, account and model
        // changes. Never put a local chat name or a credential in a header.
        let mut hash = Sha256::new();
        for field in [VERSION, account, generation, binding, key] {
            hash.update((field.len() as u64).to_be_bytes());
            hash.update(field.as_bytes());
        }
        let mut bytes = [0u8; 16];
        bytes.copy_from_slice(&hash.finalize()[..16]);
        let id = uuid::Builder::from_custom_bytes(bytes).into_uuid();
        Some(Session {
            id,
            turn: turn.filter(|v| !v.is_empty()).map(str::to_owned),
            state,
        })
    }
}

pub(super) struct Session {
    id: Uuid,
    turn: Option<String>,
    state: State,
}

impl Session {
    pub(super) fn for_chat(
        selected: &RegistryReply,
        binding: &str,
        prompt: &Prompt<'_>,
    ) -> Option<Self> {
        if !selected.is_chatgpt() {
            return None;
        }
        let grant = selected.chatgpt.as_ref()?;
        grant.session_store.codex_compat.session(
            &grant.row_id,
            &grant.generation,
            binding,
            prompt.cache_key?,
            prompt.turn_id,
        )
    }

    pub(super) fn id(&self) -> String {
        self.id.to_string()
    }

    // Match codex-rs/codex-api/src/requests/headers.rs and endpoint/responses.rs.
    // Routing identifiers only. Authentication and client identity stay Subwake's.
    pub(super) fn headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::new();
        let id = HeaderValue::from_str(&self.id()).expect("UUID is an ASCII header");
        for name in ["session-id", "thread-id", "x-client-request-id"] {
            headers.insert(name, id.clone());
        }
        if let Some(turn) = &self.turn {
            let mut values = self.state.lock().unwrap_or_else(|e| e.into_inner());
            values.retain(|_, (start, _)| start.elapsed() < TURN_TTL);
            if let Some((_, token)) = values.get(&(self.id, turn.clone())) {
                headers.insert(TURN_STATE, token.clone());
            }
        }
        headers
    }

    // Use only the first hint returned in this run, never across user turns.
    pub(super) fn remember(&self, headers: &HeaderMap) {
        let Some(turn) = &self.turn else { return };
        let Some(token) = headers
            .get(TURN_STATE)
            .filter(|v| !v.is_empty() && v.len() <= 4096)
        else {
            return;
        };
        let mut token = token.clone();
        token.set_sensitive(true);
        let mut values = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if values.len() >= 128 && !values.contains_key(&(self.id, turn.clone())) {
            if let Some(oldest) = values
                .iter()
                .min_by_key(|(_, (start, _))| start)
                .map(|(k, _)| k.clone())
            {
                values.remove(&oldest);
            }
        }
        values
            .entry((self.id, turn.clone()))
            .or_insert_with(|| (Instant::now(), token));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn consent_is_versioned_and_bound_to_paths() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let data = dir.path().join("data");
        let exe = dir.path().join("backend").join("subwake-backend.exe");
        std::fs::create_dir_all(&data)?;
        std::fs::create_dir_all(exe.parent().unwrap())?;
        let file = dir.path().join("install-config.json");
        assert!(permitted(&exe, &data).is_none());
        let cfg = json!({"app":"Subwake","install_dir":dir.path(),"data_dir":data,
            "codex_consent":VERSION,"configured_at":5,"codex_consent_at":2});
        std::fs::write(&file, format!("\u{feff}{cfg}"))?;
        assert!(permitted(&exe, &data).is_some());
        assert!(permitted(&exe, dir.path()).is_none());
        for (field, value) in [
            ("app", json!("other")),
            ("codex_consent", json!(true)),
            ("codex_consent", json!("codex-compat-v0")),
            ("codex_consent_at", json!(0)),
            ("codex_consent_at", json!(6)),
            ("codex_consent_at", json!("2")),
            ("install_dir", json!(data)),
            ("data_dir", json!("data")),
        ] {
            let mut invalid = cfg.clone();
            invalid[field] = value;
            std::fs::write(&file, invalid.to_string())?;
            assert!(permitted(&exe, &data).is_none(), "{field}");
        }
        Ok(())
    }
    #[test]
    fn session_survives_restart_but_never_crosses_an_authorization_or_history_change() {
        let off = Compatibility::default();
        assert!(!off.enabled());
        assert!(
            off.session("a", "g", "model", "chat", Some("run"))
                .is_none()
        );
        let on = Compatibility(Some(State::default()));
        let s = on.session("a", "g", "model", "chat", Some("run")).unwrap();
        let headers = s.headers();
        for key in ["session-id", "thread-id", "x-client-request-id"] {
            assert_eq!(headers[key], s.id());
        }
        assert_eq!(headers.len(), 3);
        let mut returned = HeaderMap::new();
        returned.insert(TURN_STATE, HeaderValue::from_static("test-only"));
        s.remember(&returned);
        returned.insert(TURN_STATE, HeaderValue::from_static("replacement"));
        s.remember(&returned);
        let follow = on.session("a", "g", "model", "chat", Some("run")).unwrap();
        assert_eq!(follow.headers()[TURN_STATE], "test-only");
        assert!(follow.headers()[TURN_STATE].is_sensitive());
        for (account, grant, binding, history) in [
            ("b", "g", "model", "chat"),
            ("a", "g2", "model", "chat"),
            ("a", "g", "other", "chat"),
            ("a", "g", "model", "chat:history:1"),
        ] {
            let other = on
                .session(account, grant, binding, history, Some("run"))
                .unwrap();
            assert_ne!(s.id(), other.id());
            assert!(!other.headers().contains_key(TURN_STATE));
        }
        for mode in [on.clone(), Compatibility(Some(State::default()))] {
            let other = mode
                .session("a", "g", "model", "chat", Some("run2"))
                .unwrap();
            assert_eq!(s.id(), other.id());
            assert!(!other.headers().contains_key(TURN_STATE));
        }
        on.clear();
        assert!(!s.headers().contains_key(TURN_STATE));
    }
}
