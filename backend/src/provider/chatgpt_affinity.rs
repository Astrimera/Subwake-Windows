//! Per-session and per-turn sticky routing affinity for ChatGPT/Codex Responses.
//!
//! ChatGPT's backend derives prompt-cache shard affinity from:
//! - `session-id`, `thread-id`, and `x-client-request-id` HTTP headers
//! - `x-codex-turn-state` (captured once per turn/run from response headers and
//!   replayed for all subsequent steps and retries within that same turn, never
//!   reused across turns)
//! - `__oailb` and `__cflb` load-balancer cookies (scoped strictly to the
//!   matching `(session_id, account_id, origin+path)` and respecting `Max-Age`)

use super::chatgpt::ChatgptAccess;
use reqwest::Url;
use reqwest::header::{COOKIE, HeaderMap, HeaderValue, SET_COOKIE};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const X_CODEX_TURN_STATE_HEADER: &str = "x-codex-turn-state";
const ROUTING_COOKIE_NAMES: [&str; 2] = ["__oailb", "__cflb"];
const MAX_COOKIE_BYTES: usize = 8 * 1024;
const MAX_TURN_STATE_BYTES: usize = 4 * 1024;
const DEFAULT_COOKIE_TTL: Duration = Duration::from_secs(10 * 60);
const MAX_COOKIE_TTL: Duration = Duration::from_secs(30 * 60);
const TURN_STATE_TTL: Duration = Duration::from_secs(2 * 60 * 60);
const MAX_ENTRIES: usize = 512;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct AffinityKey {
    id: String,
    account_id: String,
    scope: String,
}

#[derive(Clone, Debug)]
struct ScopedCookie {
    pair: String,
    expires_at: Instant,
}

#[derive(Default)]
struct State {
    /// Session-scoped `__oailb` / `__cflb` cookies, keyed by `(session_id, account_id, scope)`.
    cookies: HashMap<AffinityKey, (HashMap<String, ScopedCookie>, Instant)>,
    /// Turn-scoped `x-codex-turn-state` tokens, write-once per `(turn_id, account_id, scope)`.
    turn_states: HashMap<AffinityKey, (String, Instant)>,
}

static STATE: OnceLock<Mutex<State>> = OnceLock::new();

fn endpoint_scope(endpoint: &Url) -> String {
    format!("{}://{}{}", endpoint.scheme(), endpoint.authority(), endpoint.path())
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

/// Attach ChatGPT sticky-routing headers and scoped LB cookies to an outgoing request.
pub fn apply_headers(
    mut builder: reqwest::RequestBuilder,
    endpoint: &Url,
    access: &ChatgptAccess,
    session_id: Option<&str>,
    turn_id: Option<&str>,
) -> reqwest::RequestBuilder {
    let scope = endpoint_scope(endpoint);
    let now = Instant::now();
    let state = STATE.get_or_init(Default::default);
    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());

    if let Some(sid) = non_empty(session_id) {
        if let Ok(val) = HeaderValue::from_str(sid) {
            builder = builder
                .header("session_id", val.clone())
                .header("session-id", val.clone())
                .header("thread-id", val.clone())
                .header("x-client-request-id", val);
        }
        let key = AffinityKey {
            id: sid.to_owned(),
            account_id: access.account_id.clone(),
            scope: scope.clone(),
        };
        if let Some((jar, last_used)) = guard.cookies.get_mut(&key) {
            jar.retain(|_, cookie| cookie.expires_at > now);
            if !jar.is_empty() {
                *last_used = now;
                let mut pairs: Vec<&str> = ROUTING_COOKIE_NAMES
                    .iter()
                    .filter_map(|name| jar.get(*name).map(|c| c.pair.as_str()))
                    .collect();
                if !pairs.is_empty() {
                    pairs.sort_unstable();
                    if let Ok(mut value) = HeaderValue::from_str(&pairs.join("; ")) {
                        value.set_sensitive(true);
                        builder = builder.header(COOKIE, value);
                    }
                }
            }
        }
    }

    if let Some(tid) = non_empty(turn_id) {
        let key = AffinityKey {
            id: tid.to_owned(),
            account_id: access.account_id.clone(),
            scope,
        };
        if let Some((token, created_at)) = guard.turn_states.get(&key) {
            if now.saturating_duration_since(*created_at) < TURN_STATE_TTL {
                if let Ok(value) = HeaderValue::from_str(token) {
                    builder = builder.header(X_CODEX_TURN_STATE_HEADER, value);
                }
            } else {
                guard.turn_states.remove(&key);
            }
        }
    }

    builder
}

/// Record a turn-scoped `x-codex-turn-state` value discovered out-of-band
/// (e.g., from a WebSocket handshake response or `response.metadata` event).
pub fn observe_turn_state(
    endpoint: &Url,
    access: &ChatgptAccess,
    turn_id: Option<&str>,
    token: &str,
) {
    let Some(tid) = non_empty(turn_id) else {
        return;
    };
    let token = token.trim();
    if token.is_empty() || token.len() > MAX_TURN_STATE_BYTES {
        return;
    }
    let scope = endpoint_scope(endpoint);
    let now = Instant::now();
    let state = STATE.get_or_init(Default::default);
    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
    let key = AffinityKey {
        id: tid.to_owned(),
        account_id: access.account_id.clone(),
        scope,
    };
    if !guard.turn_states.contains_key(&key) {
        if guard.turn_states.len() >= MAX_ENTRIES {
            evict_oldest(&mut guard.turn_states, |(_, ts)| *ts);
        }
        guard.turn_states.insert(key, (token.to_owned(), now));
    }
}

/// Record sticky-routing cookies (`__oailb`, `__cflb`) and `x-codex-turn-state`
/// returned by a successful ChatGPT response.
pub fn observe_response(
    endpoint: &Url,
    access: &ChatgptAccess,
    session_id: Option<&str>,
    turn_id: Option<&str>,
    headers: &HeaderMap,
) {
    let scope = endpoint_scope(endpoint);
    let now = Instant::now();
    let parsed_cookies = parse_routing_cookies(headers, now);
    let parsed_turn_state = headers
        .get(X_CODEX_TURN_STATE_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= MAX_TURN_STATE_BYTES)
        .map(str::to_owned);

    if parsed_cookies.is_empty() && parsed_turn_state.is_none() {
        return;
    }

    let state = STATE.get_or_init(Default::default);
    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());

    if let (Some(sid), false) = (non_empty(session_id), parsed_cookies.is_empty()) {
        if guard.cookies.len() >= MAX_ENTRIES {
            evict_oldest(&mut guard.cookies, |(_, ts)| *ts);
        }
        let key = AffinityKey {
            id: sid.to_owned(),
            account_id: access.account_id.clone(),
            scope: scope.clone(),
        };
        let (jar, last_used) = guard
            .cookies
            .entry(key)
            .or_insert_with(|| (HashMap::new(), now));
        *last_used = now;
        for (name, cookie) in parsed_cookies {
            match cookie {
                Some(entry) => {
                    jar.insert(name, entry);
                }
                None => {
                    jar.remove(&name);
                }
            }
        }
    }

    if let (Some(tid), Some(token)) = (non_empty(turn_id), parsed_turn_state) {
        if guard.turn_states.len() >= MAX_ENTRIES {
            evict_oldest(&mut guard.turn_states, |(_, ts)| *ts);
        }
        let key = AffinityKey {
            id: tid.to_owned(),
            account_id: access.account_id.clone(),
            scope,
        };
        // Write-once per turn/run, matching Codex's OnceLock contract.
        guard.turn_states.entry(key).or_insert((token, now));
    }
}

/// Drop cached load-balancer cookies (`__oailb`/`__cflb`) and `x-codex-turn-state`
/// for this `(session, turn, account, endpoint)` after an upstream failure so retries
/// are not pinned to an unhealthy backend replica or stale Cloudflare edge cookie.
pub fn clear_turn_affinity(
    endpoint: &Url,
    access: &ChatgptAccess,
    session_id: Option<&str>,
    turn_id: Option<&str>,
) {
    let scope = endpoint_scope(endpoint);
    let state = STATE.get_or_init(Default::default);
    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(sid) = non_empty(session_id) {
        let key = AffinityKey {
            id: sid.to_owned(),
            account_id: access.account_id.clone(),
            scope: scope.clone(),
        };
        guard.cookies.remove(&key);
    }
    if let Some(tid) = non_empty(turn_id) {
        let key = AffinityKey {
            id: tid.to_owned(),
            account_id: access.account_id.clone(),
            scope,
        };
        guard.turn_states.remove(&key);
    }
}

fn evict_oldest<K: Clone + Eq + std::hash::Hash, V>(
    map: &mut HashMap<K, V>,
    timestamp: impl Fn(&V) -> Instant,
) {
    if let Some(oldest) = map
        .iter()
        .min_by_key(|(_, v)| timestamp(v))
        .map(|(k, _)| k.clone())
    {
        map.remove(&oldest);
    }
}

/// Extract `__oailb` and `__cflb` Set-Cookie headers. Returns `None` value if
/// `Max-Age <= 0` cleared the cookie, or skips ambiguous duplicates.
fn parse_routing_cookies(
    headers: &HeaderMap,
    now: Instant,
) -> Vec<(String, Option<ScopedCookie>)> {
    let mut result = Vec::new();
    for target in ROUTING_COOKIE_NAMES {
        let mut matched = headers.get_all(SET_COOKIE).iter().filter_map(|raw| {
            let text = raw.to_str().ok()?;
            let first = text.split(';').next()?.trim();
            let (name, value) = first.split_once('=')?;
            (name.trim() == target).then_some((text, value.trim()))
        });
        let Some((full, value)) = matched.next() else {
            continue;
        };
        // Reject oversized or duplicate headers in the same response.
        if full.len() > MAX_COOKIE_BYTES || matched.next().is_some() {
            continue;
        }
        if value.is_empty() {
            result.push((target.to_owned(), None));
            continue;
        }
        let mut ttl = DEFAULT_COOKIE_TTL;
        let mut clear = false;
        for attr in full.split(';').skip(1) {
            if let Some((k, v)) = attr.trim().split_once('=')
                && k.trim().eq_ignore_ascii_case("max-age")
                && let Ok(secs) = v.trim().parse::<i64>()
            {
                if secs <= 0 {
                    clear = true;
                } else {
                    ttl = Duration::from_secs(secs as u64).min(MAX_COOKIE_TTL);
                }
            }
        }
        if clear {
            result.push((target.to_owned(), None));
        } else {
            result.push((
                target.to_owned(),
                Some(ScopedCookie {
                    pair: format!("{target}={value}"),
                    expires_at: now + ttl,
                }),
            ));
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_access(account: &str) -> ChatgptAccess {
        ChatgptAccess {
            row_id: format!("row-{account}"),
            access_token: "tok".into(),
            account_id: account.into(),
            client_version: "0.177.3".into(),
        }
    }

    #[test]
    fn replays_session_headers_turn_state_and_routing_cookies_with_isolation() {
        let endpoint = Url::parse("https://chatgpt.com/backend-api/codex/responses").unwrap();
        let acc_a = test_access("acc-a-unit");
        let acc_b = test_access("acc-b-unit");
        let client = reqwest::Client::new();

        // First response sets routing cookies + x-codex-turn-state.
        let mut resp = HeaderMap::new();
        resp.append(
            SET_COOKIE,
            HeaderValue::from_static("__oailb=shard-7; Path=/; Max-Age=300; HttpOnly; Secure"),
        );
        resp.append(
            SET_COOKIE,
            HeaderValue::from_static("__cflb=cf-99; Path=/; Max-Age=600"),
        );
        resp.append(
            SET_COOKIE,
            HeaderValue::from_static("other_cookie=ignored; Path=/"),
        );
        resp.insert(
            X_CODEX_TURN_STATE_HEADER,
            HeaderValue::from_static("turn-token-1"),
        );
        observe_response(&endpoint, &acc_a, Some("chat-aff-1"), Some("run-aff-1"), &resp);

        // Second response in same turn cannot overwrite write-once turn_state.
        let mut resp2 = HeaderMap::new();
        resp2.insert(
            X_CODEX_TURN_STATE_HEADER,
            HeaderValue::from_static("turn-token-should-not-replace"),
        );
        observe_response(&endpoint, &acc_a, Some("chat-aff-1"), Some("run-aff-1"), &resp2);

        // Next step in same run gets session-id, thread-id, turn_state, and only __oailb/__cflb.
        let req = apply_headers(
            client.post(endpoint.clone()),
            &endpoint,
            &acc_a,
            Some("chat-aff-1"),
            Some("run-aff-1"),
        )
        .build()
        .unwrap();
        assert_eq!(req.headers()["session-id"], "chat-aff-1");
        assert_eq!(req.headers()["thread-id"], "chat-aff-1");
        assert_eq!(req.headers()["x-client-request-id"], "chat-aff-1");
        assert_eq!(req.headers()[X_CODEX_TURN_STATE_HEADER], "turn-token-1");
        let cookie = req.headers()[COOKIE].to_str().unwrap();
        assert!(cookie.contains("__oailb=shard-7"), "{cookie}");
        assert!(cookie.contains("__cflb=cf-99"), "{cookie}");
        assert!(!cookie.contains("other_cookie"), "{cookie}");

        // A new run in the same chat keeps session cookies, NOT the old turn_state!
        let next_turn = apply_headers(
            client.post(endpoint.clone()),
            &endpoint,
            &acc_a,
            Some("chat-aff-1"),
            Some("run-aff-2"),
        )
        .build()
        .unwrap();
        assert!(next_turn.headers().get(X_CODEX_TURN_STATE_HEADER).is_none());
        assert!(next_turn.headers().get(COOKIE).is_some());

        // Account failover never leaks account A's cookies or turn_state to account B.
        let failover = apply_headers(
            client.post(endpoint.clone()),
            &endpoint,
            &acc_b,
            Some("chat-aff-1"),
            Some("run-aff-1"),
        )
        .build()
        .unwrap();
        assert!(failover.headers().get(X_CODEX_TURN_STATE_HEADER).is_none());
        assert!(failover.headers().get(COOKIE).is_none());

        // Clearing turn affinity drops both LB cookies and turn_state for the failed scope.
        clear_turn_affinity(&endpoint, &acc_a, Some("chat-aff-1"), Some("run-aff-1"));
        let retried = apply_headers(
            client.post(endpoint.clone()),
            &endpoint,
            &acc_a,
            Some("chat-aff-1"),
            Some("run-aff-1"),
        )
        .build()
        .unwrap();
        assert!(retried.headers().get(X_CODEX_TURN_STATE_HEADER).is_none());
        assert!(retried.headers().get(COOKIE).is_none());
    }
}
