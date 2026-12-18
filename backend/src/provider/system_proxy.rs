//! Dynamic OS & environment HTTP(S) proxy resolution.
//!
//! `reqwest`'s built-in `system-proxy` snapshots Windows WinINet registry values
//! once inside `ClientBuilder::build()` and does not parse multi-protocol
//! `http=...;https=...` `ProxyServer` strings or recover if a proxy is enabled,
//! disabled, or changes ports after `subwake-backend` starts.
//!
//! This module reads live Windows `Internet Settings` and falls back to the
//! active connection's manual proxy alongside standard proxy environment
//! variables with a short TTL cache (invalidated immediately on transport
//! errors) and exposes both a `reqwest::Proxy::custom` hook and a live proxy
//! fingerprint so pooled HTTP/WebSocket clients automatically drop stale
//! sockets whenever proxy configuration changes.

use reqwest::Url;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const CACHE_TTL: Duration = Duration::from_secs(1);

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ProxySnapshot {
    pub(crate) http: Option<String>,
    pub(crate) https: Option<String>,
    no_proxy: Vec<NoProxyRule>,
    pub(crate) fingerprint: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum NoProxyRule {
    Any,
    Local,
    Ip(IpAddr),
    Ipv4Cidr { net: u32, mask: u32 },
    Ipv6Cidr { net: u128, mask: u128 },
    Glob(String),
    Domain(String),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct RawProxyInputs {
    launcher_system_proxy: bool,
    env_http: Option<String>,
    env_https: Option<String>,
    env_all: Option<String>,
    env_no_proxy: Option<String>,
    win_read_ok: bool,
    win_enabled: bool,
    win_server: Option<String>,
    win_override: Option<String>,
}

#[cfg(any(windows, test))]
impl RawProxyInputs {
    fn with_connection_proxy(
        mut self,
        read_connection: impl FnOnce() -> Option<(String, Option<String>)>,
    ) -> Self {
        let supports_http = |server: &str| parse_windows_proxy_server(server).0.is_some();
        if self.win_read_ok && self.win_enabled {
            if self.win_server.as_deref().is_some_and(supports_http) {
                return self;
            }
            // A partial registry read cannot supersede a usable launcher proxy.
            self.win_read_ok = false;
        }
        if let Some((server, bypass)) = read_connection()
            && supports_http(&server)
        {
            self.win_read_ok = true;
            self.win_enabled = true;
            self.win_server = Some(server);
            self.win_override = bypass;
        }
        self
    }
}

struct CachedSnapshot {
    snapshot: ProxySnapshot,
    captured_at: Instant,
}

static PROXY_CACHE: OnceLock<Mutex<Option<CachedSnapshot>>> = OnceLock::new();

#[cfg(test)]
static TEST_OVERRIDE: OnceLock<Mutex<Option<ProxySnapshot>>> = OnceLock::new();

/// Clear the short-lived proxy snapshot cache so the next request or retry
/// immediately re-reads live Windows Registry and environment settings.
pub(crate) fn invalidate_cache() {
    if let Some(slot) = PROXY_CACHE.get() {
        *slot.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

/// Return a deterministic fingerprint of the current effective proxy state.
/// Changes whenever proxy enable/disable, proxy host/port, or bypass rules change.
pub(crate) fn current_fingerprint() -> String {
    current_snapshot().fingerprint
}

/// Resolve the live proxy URL for `url`, returning `None` for loopback,
/// bypassed hosts, or when no proxy is configured.
pub(crate) fn proxy_for_url(url: &Url) -> Option<String> {
    current_snapshot().proxy_for(url)
}

/// Attach a live dynamic proxy matcher to `builder` instead of `reqwest`'s
/// startup-frozen system proxy snapshot.
pub(crate) fn apply_dynamic_proxy(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    builder.proxy(reqwest::Proxy::custom(proxy_for_url))
}

pub(crate) fn current_snapshot() -> ProxySnapshot {
    #[cfg(test)]
    if let Some(slot) = TEST_OVERRIDE.get()
        && let Some(override_snap) = slot.lock().unwrap_or_else(|e| e.into_inner()).clone()
    {
        return override_snap;
    }

    let slot = PROXY_CACHE.get_or_init(|| Mutex::new(None));
    {
        let guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = guard.as_ref()
            && cached.captured_at.elapsed() < CACHE_TTL
        {
            return cached.snapshot.clone();
        }
    }

    let fresh = build_snapshot(&read_raw_inputs());
    let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(CachedSnapshot {
        snapshot: fresh.clone(),
        captured_at: Instant::now(),
    });
    fresh
}

impl ProxySnapshot {
    pub(crate) fn proxy_for(&self, url: &Url) -> Option<String> {
        let host = url.host_str()?;
        if is_loopback_host(host) {
            return None;
        }
        if self.matches_no_proxy(host) {
            return None;
        }
        match url.scheme() {
            "https" => self.https.clone(),
            "http" => self.http.clone(),
            _ => None,
        }
    }

    fn matches_no_proxy(&self, raw_host: &str) -> bool {
        let host = strip_brackets(raw_host).trim();
        if host.is_empty() {
            return false;
        }
        let host_lower = host.to_ascii_lowercase();
        let parsed_ip = host_lower.parse::<IpAddr>().ok();
        for rule in &self.no_proxy {
            match rule {
                NoProxyRule::Any => return true,
                NoProxyRule::Local => {
                    if parsed_ip.is_none() && !host_lower.contains('.') {
                        return true;
                    }
                }
                NoProxyRule::Ip(ip) => {
                    if parsed_ip == Some(*ip) {
                        return true;
                    }
                }
                NoProxyRule::Ipv4Cidr { net, mask } => {
                    if let Some(IpAddr::V4(v4)) = parsed_ip
                        && (u32::from(v4) & *mask) == *net
                    {
                        return true;
                    }
                }
                NoProxyRule::Ipv6Cidr { net, mask } => {
                    if let Some(IpAddr::V6(v6)) = parsed_ip
                        && (u128::from(v6) & *mask) == *net
                    {
                        return true;
                    }
                }
                NoProxyRule::Glob(pattern) => {
                    if wildcard_match(pattern, &host_lower) {
                        return true;
                    }
                }
                NoProxyRule::Domain(domain) => {
                    if host_lower == *domain
                        || (host_lower.len() > domain.len()
                            && host_lower.ends_with(domain.as_str())
                            && host_lower.as_bytes()[host_lower.len() - domain.len() - 1] == b'.')
                    {
                        return true;
                    }
                }
            }
        }
        false
    }
}

fn is_loopback_host(raw_host: &str) -> bool {
    let host = strip_brackets(raw_host).trim();
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

fn strip_brackets(host: &str) -> &str {
    host.strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host)
}

fn read_raw_inputs() -> RawProxyInputs {
    let launcher_system_proxy = std::env::var("SUBWAKE_LAUNCHER_SYSTEM_PROXY")
        .ok()
        .is_some_and(|v| matches!(v.trim(), "1" | "true" | "TRUE" | "yes" | "YES"));
    let env_http = first_non_empty_env(&["HTTP_PROXY", "http_proxy"]);
    let env_https = first_non_empty_env(&["HTTPS_PROXY", "https_proxy"]);
    let env_all = first_non_empty_env(&["ALL_PROXY", "all_proxy"]);
    let env_no_proxy = first_non_empty_env(&["NO_PROXY", "no_proxy"]);

    let (win_read_ok, win_enabled, win_server, win_override) = read_windows_system_proxy();

    let raw = RawProxyInputs {
        launcher_system_proxy,
        env_http,
        env_https,
        env_all,
        env_no_proxy,
        win_read_ok,
        win_enabled,
        win_server,
        win_override,
    };
    #[cfg(windows)]
    let raw = raw.with_connection_proxy(read_active_connection_proxy);
    raw
}

fn first_non_empty_env(names: &[&str]) -> Option<String> {
    for name in names {
        if let Ok(val) = std::env::var(name) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

/// Normalize a single HTTP(S) proxy specification (e.g. `127.0.0.1:17809`,
/// `http://127.0.0.1:17809`, `http://user:pass@host:port`) into a valid URL
/// supported by `reqwest` without the `socks` feature. Unsupported schemes
/// (such as `socks5://`) or malformed strings return `None` so callers can
/// safely fall back to live OS HTTP(S) proxy settings instead of silently
/// dropping proxy routing.
fn normalize_http_proxy_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.contains("://") {
        trimmed.to_owned()
    } else {
        // Reject scheme=host entries passed directly without splitting.
        if trimmed.contains('=') || trimmed.contains(';') || trimmed.contains(char::is_whitespace) {
            return None;
        }
        format!("http://{trimmed}")
    };
    let parsed = Url::parse(&candidate).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    if parsed.host_str().is_none_or(|h| h.is_empty()) {
        return None;
    }
    Some(parsed.to_string())
}

/// Parse Windows WinINet `ProxyServer` value, supporting both uniform
/// (`127.0.0.1:17809` / `http://127.0.0.1:17809`) and per-protocol
/// (`http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891`) forms.
fn parse_windows_proxy_server(raw: &str) -> (Option<String>, Option<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, None);
    }
    if trimmed.contains('=') {
        let mut http_proxy = None;
        let mut https_proxy = None;
        for segment in trimmed.split(';') {
            let seg = segment.trim();
            if let Some((proto, addr)) = seg.split_once('=') {
                match proto.trim().to_ascii_lowercase().as_str() {
                    "http" => {
                        if http_proxy.is_none() {
                            http_proxy = normalize_http_proxy_url(addr);
                        }
                    }
                    "https" => {
                        if https_proxy.is_none() {
                            https_proxy = normalize_http_proxy_url(addr);
                        }
                    }
                    _ => {}
                }
            }
        }
        if https_proxy.is_none() {
            https_proxy = http_proxy.clone();
        }
        if http_proxy.is_none() {
            http_proxy = https_proxy.clone();
        }
        (http_proxy, https_proxy)
    } else {
        let single = normalize_http_proxy_url(trimmed);
        (single.clone(), single)
    }
}

fn build_snapshot(raw: &RawProxyInputs) -> ProxySnapshot {
    let (win_http, win_https) = if raw.win_read_ok && raw.win_enabled {
        raw.win_server
            .as_deref()
            .map(parse_windows_proxy_server)
            .unwrap_or((None, None))
    } else {
        (None, None)
    };

    let env_all = raw.env_all.as_deref().and_then(normalize_http_proxy_url);
    let env_http = raw
        .env_http
        .as_deref()
        .and_then(normalize_http_proxy_url)
        .or_else(|| env_all.clone());
    let env_https = raw
        .env_https
        .as_deref()
        .and_then(normalize_http_proxy_url)
        .or(env_all);

    // If the launcher copied Windows Registry values into env at startup,
    // prefer the LIVE Windows Registry state so toggling proxy ON/OFF or
    // changing ports takes effect without restarting `subwake-backend`.
    let (http, https, no_proxy_raw) = if raw.launcher_system_proxy && raw.win_read_ok {
        (win_http, win_https, raw.win_override.clone())
    } else {
        let http = env_http.or(win_http);
        let https = env_https.or(win_https);
        let no_proxy_raw = match (&raw.env_no_proxy, &raw.win_override) {
            (Some(e), Some(w)) if !e.is_empty() && !w.is_empty() => Some(format!("{e},{w}")),
            (Some(e), _) => Some(e.clone()),
            (None, Some(w)) => Some(w.clone()),
            (None, None) => None,
        };
        (http, https, no_proxy_raw)
    };

    let no_proxy = no_proxy_raw
        .as_deref()
        .map(parse_no_proxy_rules)
        .unwrap_or_default();

    let proxy_settings = format!(
        "http={}|https={}|no={}",
        http.as_deref().unwrap_or(""),
        https.as_deref().unwrap_or(""),
        no_proxy_raw.as_deref().unwrap_or(""),
    );

    ProxySnapshot {
        http,
        https,
        no_proxy,
        fingerprint: crate::types::digest(proxy_settings.as_bytes()),
    }
}

fn parse_no_proxy_rules(raw: &str) -> Vec<NoProxyRule> {
    let mut rules = Vec::new();
    for token in raw.split([',', ';']) {
        let entry = token.trim();
        if entry.is_empty() {
            continue;
        }
        if entry == "*" {
            rules.push(NoProxyRule::Any);
            continue;
        }
        if entry.eq_ignore_ascii_case("<local>") {
            rules.push(NoProxyRule::Local);
            continue;
        }
        if let Some(cidr) = parse_cidr_rule(entry) {
            rules.push(cidr);
            continue;
        }
        let unbracketed = strip_brackets(entry);
        if let Ok(ip) = unbracketed.parse::<IpAddr>() {
            rules.push(NoProxyRule::Ip(ip));
            continue;
        }
        if let Some(stripped) = unbracketed.strip_prefix("*.") {
            let dom = stripped.trim_start_matches('.').to_ascii_lowercase();
            if !dom.is_empty() && !dom.contains('*') && !dom.contains('?') {
                rules.push(NoProxyRule::Domain(dom));
                continue;
            }
        }
        if unbracketed.contains('*') || unbracketed.contains('?') {
            rules.push(NoProxyRule::Glob(unbracketed.to_ascii_lowercase()));
            continue;
        }
        let dom = unbracketed.trim_start_matches('.').to_ascii_lowercase();
        if !dom.is_empty() {
            rules.push(NoProxyRule::Domain(dom));
        }
    }
    rules
}

fn parse_cidr_rule(entry: &str) -> Option<NoProxyRule> {
    let (addr_part, prefix_part) = entry.split_once('/')?;
    let prefix: u32 = prefix_part.trim().parse().ok()?;
    let ip: IpAddr = strip_brackets(addr_part.trim()).parse().ok()?;
    match ip {
        IpAddr::V4(v4) if prefix <= 32 => {
            let mask = if prefix == 0 {
                0u32
            } else {
                !0u32 << (32 - prefix)
            };
            Some(NoProxyRule::Ipv4Cidr {
                net: u32::from(v4) & mask,
                mask,
            })
        }
        IpAddr::V6(v6) if prefix <= 128 => {
            let mask = if prefix == 0 {
                0u128
            } else {
                !0u128 << (128 - prefix)
            };
            Some(NoProxyRule::Ipv6Cidr {
                net: u128::from(v6) & mask,
                mask,
            })
        }
        _ => None,
    }
}

/// Simple iterative `*` / `?` glob matcher (case-insensitive inputs expected).
fn wildcard_match(pattern: &str, text: &str) -> bool {
    let p = pattern.as_bytes();
    let t = text.as_bytes();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_idx: Option<usize> = None;
    let mut match_idx = 0usize;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == b'?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == b'*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == b'*' {
        pi += 1;
    }
    pi == p.len()
}

#[cfg(windows)]
fn read_windows_system_proxy() -> (bool, bool, Option<String>, Option<String>) {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_READ, REG_DWORD, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW,
    };

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn query_dword(hkey: HKEY, name: &str) -> Option<u32> {
        let wname = to_wide(name);
        let mut kind: REG_VALUE_TYPE = 0;
        let mut data: u32 = 0;
        let mut size: u32 = std::mem::size_of::<u32>() as u32;
        let status = unsafe {
            RegQueryValueExW(
                hkey,
                wname.as_ptr(),
                std::ptr::null(),
                &mut kind,
                (&mut data as *mut u32).cast::<u8>(),
                &mut size,
            )
        };
        if status == ERROR_SUCCESS && kind == REG_DWORD && size == 4 {
            Some(data)
        } else {
            None
        }
    }

    fn query_string(hkey: HKEY, name: &str) -> Option<String> {
        let wname = to_wide(name);
        let mut kind: REG_VALUE_TYPE = 0;
        let mut size: u32 = 0;
        let status = unsafe {
            RegQueryValueExW(
                hkey,
                wname.as_ptr(),
                std::ptr::null(),
                &mut kind,
                std::ptr::null_mut(),
                &mut size,
            )
        };
        if status != ERROR_SUCCESS || size == 0 || (kind != REG_SZ && kind != REG_EXPAND_SZ) {
            return None;
        }
        let mut buf: Vec<u16> = vec![0u16; (size as usize).div_ceil(2)];
        let mut actual_size = (buf.len() * 2) as u32;
        let status2 = unsafe {
            RegQueryValueExW(
                hkey,
                wname.as_ptr(),
                std::ptr::null(),
                &mut kind,
                buf.as_mut_ptr().cast::<u8>(),
                &mut actual_size,
            )
        };
        if status2 != ERROR_SUCCESS {
            return None;
        }
        let len_u16 = (actual_size as usize) / 2;
        let slice = &buf[..len_u16.min(buf.len())];
        let trimmed_len = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        let text = String::from_utf16_lossy(&slice[..trimmed_len]);
        let trimmed = text.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_owned())
        }
    }

    let subkey = to_wide("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings");
    let mut hkey: HKEY = std::ptr::null_mut();
    let status = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_READ, &mut hkey) };
    if status != ERROR_SUCCESS || hkey.is_null() {
        return (false, false, None, None);
    }
    let enabled = query_dword(hkey, "ProxyEnable");
    let server = query_string(hkey, "ProxyServer");
    let override_list = query_string(hkey, "ProxyOverride");
    unsafe {
        RegCloseKey(hkey);
    }
    (
        enabled.is_some(),
        enabled.is_some_and(|value| value != 0),
        server,
        override_list,
    )
}

#[cfg(windows)]
fn read_active_connection_proxy() -> Option<(String, Option<String>)> {
    use windows::core::PCWSTR;
    use windows_sys::Win32::Foundation::GlobalFree;
    use windows_sys::Win32::Networking::WinHttp::{
        WINHTTP_CURRENT_USER_IE_PROXY_CONFIG, WinHttpGetIEProxyConfigForCurrentUser,
    };

    let mut config = WINHTTP_CURRENT_USER_IE_PROXY_CONFIG::default();
    if unsafe { WinHttpGetIEProxyConfigForCurrentUser(&mut config) } == 0 {
        return None;
    }
    // WinHTTP returns NUL-terminated strings that the caller must GlobalFree.
    let copy_string = |value: *mut u16| {
        if value.is_null() {
            None
        } else {
            unsafe { PCWSTR::from_raw(value).to_string() }.ok()
        }
    };
    let proxy = copy_string(config.lpszProxy);
    let bypass = copy_string(config.lpszProxyBypass);
    for value in [
        config.lpszProxy,
        config.lpszProxyBypass,
        config.lpszAutoConfigUrl,
    ] {
        if !value.is_null() {
            unsafe { GlobalFree(value.cast()) };
        }
    }
    proxy.map(|server| (server, bypass))
}

#[cfg(not(windows))]
fn read_windows_system_proxy() -> (bool, bool, Option<String>, Option<String>) {
    (false, false, None, None)
}

// Keep unused-import-free on all platforms.
#[allow(dead_code)]
fn _assert_ip_types(_: Ipv4Addr, _: Ipv6Addr) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_uniform_and_per_protocol_windows_proxy_servers() {
        assert_eq!(
            parse_windows_proxy_server("127.0.0.1:17809"),
            (
                Some("http://127.0.0.1:17809/".into()),
                Some("http://127.0.0.1:17809/".into())
            )
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892"),
            (
                Some("http://127.0.0.1:7890/".into()),
                Some("http://127.0.0.1:7891/".into())
            )
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:7890;socks=127.0.0.1:7892"),
            (
                Some("http://127.0.0.1:7890/".into()),
                Some("http://127.0.0.1:7890/".into())
            )
        );
    }

    #[test]
    fn active_connection_supplies_its_proxy_and_bypass_when_registry_points_direct() {
        let registry = RawProxyInputs {
            win_read_ok: true,
            win_enabled: false,
            win_server: Some("127.0.0.1:8000".into()),
            win_override: Some("model.example".into()),
            ..Default::default()
        };
        let active = || {
            Some((
                "http=127.0.0.1:8001;https=127.0.0.1:8002".into(),
                Some("internal.example".into()),
            ))
        };
        let model = Url::parse("https://model.example/responses").unwrap();
        let internal = Url::parse("https://internal.example").unwrap();
        let snapshot = build_snapshot(&registry.clone().with_connection_proxy(active));
        assert_eq!(
            snapshot.proxy_for(&model).as_deref(),
            Some("http://127.0.0.1:8002/")
        );
        assert_eq!(snapshot.proxy_for(&internal), None);
        let direct = build_snapshot(&registry.with_connection_proxy(|| None));
        assert_eq!(direct.proxy_for(&model), None);
    }

    #[test]
    fn incomplete_windows_read_retains_launcher_proxy_and_explicit_disable_clears_it() {
        let model = Url::parse("https://model.example/responses").unwrap();
        let incomplete = RawProxyInputs {
            launcher_system_proxy: true,
            env_https: Some("http://127.0.0.1:8003".into()),
            win_read_ok: true,
            win_enabled: true,
            ..Default::default()
        };
        let snapshot = build_snapshot(&incomplete.clone().with_connection_proxy(|| None));
        assert_eq!(
            snapshot.proxy_for(&model).as_deref(),
            Some("http://127.0.0.1:8003/")
        );
        let disabled = RawProxyInputs {
            win_enabled: false,
            ..incomplete
        };
        let direct = build_snapshot(&disabled.with_connection_proxy(|| None));
        assert_eq!(direct.proxy_for(&model), None);
    }

    #[test]
    fn windows_override_bypasses_local_and_lan_but_proxies_chatgpt() {
        let snap = build_snapshot(&RawProxyInputs {
            win_read_ok: true,
            win_enabled: true,
            win_server: Some("127.0.0.1:17809".into()),
            win_override: Some(
                "<local>;localhost;127.*;10.*;192.168.*;172.16.*;172.17.*;172.18.*;172.19.*;172.2?.*;172.30.*;172.31.*;[::1]"
                    .into(),
            ),
            ..Default::default()
        });

        let chatgpt = Url::parse("https://chatgpt.com/backend-api/codex/responses").unwrap();
        assert_eq!(
            snap.proxy_for(&chatgpt).as_deref(),
            Some("http://127.0.0.1:17809/")
        );
        assert_eq!(snap.proxy_for(&Url::parse("http://127.0.0.1:59195/api/v1").unwrap()), None);
        assert_eq!(snap.proxy_for(&Url::parse("http://localhost:8080").unwrap()), None);
        assert_eq!(snap.proxy_for(&Url::parse("http://[::1]:8080").unwrap()), None);
        assert_eq!(snap.proxy_for(&Url::parse("http://intranet/api").unwrap()), None);
        assert_eq!(snap.proxy_for(&Url::parse("https://192.168.1.10/").unwrap()), None);
        assert_eq!(snap.proxy_for(&Url::parse("https://172.24.0.1/").unwrap()), None);
        assert_eq!(
            snap.proxy_for(&Url::parse("https://172.32.0.1/").unwrap()).as_deref(),
            Some("http://127.0.0.1:17809/")
        );
    }

    #[test]
    fn launcher_snapshot_yields_to_live_windows_registry_changes() {
        let chatgpt = Url::parse("https://chatgpt.com/backend-api/codex/responses").unwrap();

        // Launcher baked old port 7890 at startup, user later switched system proxy to 17809.
        let switched = build_snapshot(&RawProxyInputs {
            launcher_system_proxy: true,
            env_http: Some("http://127.0.0.1:7890".into()),
            env_https: Some("http://127.0.0.1:7890".into()),
            win_read_ok: true,
            win_enabled: true,
            win_server: Some("127.0.0.1:17809".into()),
            ..Default::default()
        });
        assert_eq!(
            switched.proxy_for(&chatgpt).as_deref(),
            Some("http://127.0.0.1:17809/")
        );

        // User later turned Windows system proxy OFF (e.g. switched to TUN mode).
        let disabled = build_snapshot(&RawProxyInputs {
            launcher_system_proxy: true,
            env_http: Some("http://127.0.0.1:17809".into()),
            env_https: Some("http://127.0.0.1:17809".into()),
            win_read_ok: true,
            win_enabled: false,
            win_server: Some("127.0.0.1:17809".into()),
            ..Default::default()
        });
        assert_eq!(disabled.proxy_for(&chatgpt), None);
        assert_ne!(switched.fingerprint, disabled.fingerprint);
    }

    #[test]
    fn malformed_or_unsupported_env_proxy_falls_back_to_live_windows_proxy() {
        let chatgpt = Url::parse("https://chatgpt.com/backend-api/codex/responses").unwrap();
        let snap = build_snapshot(&RawProxyInputs {
            launcher_system_proxy: false,
            env_https: Some("socks5://127.0.0.1:17808".into()),
            win_read_ok: true,
            win_enabled: true,
            win_server: Some("127.0.0.1:17809".into()),
            ..Default::default()
        });
        assert_eq!(
            snap.proxy_for(&chatgpt).as_deref(),
            Some("http://127.0.0.1:17809/")
        );
    }

    #[test]
    fn explicit_cli_env_proxy_still_works_when_not_launcher_snapshot() {
        let chatgpt = Url::parse("https://chatgpt.com/backend-api/codex/responses").unwrap();
        let snap = build_snapshot(&RawProxyInputs {
            launcher_system_proxy: false,
            env_https: Some("http://127.0.0.1:8888".into()),
            win_read_ok: true,
            win_enabled: true,
            win_server: Some("127.0.0.1:17809".into()),
            ..Default::default()
        });
        assert_eq!(
            snap.proxy_for(&chatgpt).as_deref(),
            Some("http://127.0.0.1:8888/")
        );
    }

    #[tokio::test]
    async fn effective_client_tracks_live_proxy_enable_and_port_switch() -> anyhow::Result<()> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        // Changing the proxy fingerprint intentionally clears every pooled WS
        // connection. Give this test a fresh startup fingerprint and private
        // connection pools so it cannot close another test's socket mid-turn.
        const CHILD: &str = "SUBWAKE_TEST_LIVE_PROXY_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let test = "provider::system_proxy::tests::effective_client_tracks_live_proxy_enable_and_port_switch";
            let child = tokio::process::Command::new(std::env::current_exe()?)
                .args(["--exact", test])
                .env(CHILD, "1")
                .output()
                .await?;
            let stdout = String::from_utf8_lossy(&child.stdout);
            assert!(
                child.status.success() && stdout.contains(test),
                "isolated proxy test did not pass: {stdout}{}",
                String::from_utf8_lossy(&child.stderr)
            );
            return Ok(());
        }

        async fn spawn_mock_proxy(tag: &'static str) -> anyhow::Result<std::net::SocketAddr> {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let addr = listener.local_addr()?;
            tokio::spawn(async move {
                if let Ok((mut stream, _)) = listener.accept().await {
                    let mut buf = [0u8; 2048];
                    let _ = stream.read(&mut buf).await;
                    let body = format!("{{\"proxy\":\"{tag}\"}}");
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    let _ = stream.shutdown().await;
                }
            });
            Ok(addr)
        }

        let slot = TEST_OVERRIDE.get_or_init(|| Mutex::new(None));
        struct ResetOverride;
        impl Drop for ResetOverride {
            fn drop(&mut self) {
                if let Some(slot) = TEST_OVERRIDE.get() {
                    *slot.lock().unwrap_or_else(|e| e.into_inner()) = None;
                }
                invalidate_cache();
            }
        }
        let _guard = ResetOverride;

        // 1. Start with proxy DISABLED at startup (simulating Subwake launched before proxy started).
        *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(build_snapshot(&RawProxyInputs {
            win_read_ok: true,
            win_enabled: false,
            ..Default::default()
        }));
        let startup_client = crate::provider::client()?;

        // 2. The active network connection enables proxy #1 while the registry still says direct.
        let p1 = spawn_mock_proxy("proxy-one").await?;
        let active_connection = RawProxyInputs {
            win_read_ok: true,
            ..Default::default()
        }
        .with_connection_proxy(|| Some((p1.to_string(), None)));
        *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(build_snapshot(&active_connection));
        let target = Url::parse("http://proxy-live-test.invalid/v1/responses")?;
        let c1 = crate::provider::effective_client(&startup_client, &target)?;
        let body1 = c1.get(target.clone()).send().await?.text().await?;
        assert!(body1.contains("proxy-one"), "expected proxy-one, got: {body1}");

        // 3. Switch to proxy #2 dynamically without restarting backend.
        let p2 = spawn_mock_proxy("proxy-two").await?;
        *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(build_snapshot(&RawProxyInputs {
            win_read_ok: true,
            win_enabled: true,
            win_server: Some(format!("127.0.0.1:{}", p2.port())),
            ..Default::default()
        }));
        let c2 = crate::provider::effective_client(&startup_client, &target)?;
        let body2 = c2.get(target).send().await?.text().await?;
        assert!(body2.contains("proxy-two"), "expected proxy-two, got: {body2}");
        Ok(())
    }
}
