//! SSRF-safe `web_fetch` tool with HTML-to-text cleanup and `<untrusted_external_data>` fencing.

use crate::error::{Fault, Result};
use reqwest::Url;
use serde_json::{Value, json};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

const MAX_RESPONSE_BYTES: usize = 512 * 1024;
const MAX_OUTPUT_CHARS: usize = 32 * 1024;

pub async fn fetch(raw_url: &str, max_chars: usize) -> Result<Value> {
    let url = Url::parse(raw_url.trim())
        .map_err(|_| Fault::invalid("web_fetch requires a valid http:// or https:// URL"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(Fault::invalid(
            "web_fetch supports only http and https URLs",
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(Fault::invalid(
            "web_fetch rejects URLs with embedded credentials",
        ));
    }
    let host = url
        .host_str()
        .ok_or_else(|| Fault::invalid("URL is missing a host"))?;
    if is_blocked_hostname(host) {
        return Err(Fault::invalid(
            "web_fetch blocks localhost and internal hostnames",
        ));
    }
    let port = url.port_or_known_default().unwrap_or(443);
    let addrs: Vec<SocketAddr> = match host.trim_matches(['[', ']']).parse::<IpAddr>() {
        Ok(ip) => vec![SocketAddr::new(ip, port)],
        Err(_) => tokio::time::timeout(
            Duration::from_secs(8),
            tokio::net::lookup_host((host, port)),
        )
        .await
        .map_err(|_| Fault::upstream("web_fetch DNS lookup timed out"))?
        .map_err(|_| Fault::upstream("could not resolve target hostname"))?
        .collect(),
    };
    let client = public_client(host, &addrs)?;

    let response = tokio::time::timeout(
        Duration::from_secs(25),
        client
            .get(url.clone())
            .header(reqwest::header::USER_AGENT, "Subwake-Agent/1.0")
            .header(
                reqwest::header::ACCEPT,
                "text/markdown, text/plain, text/html;q=0.9, application/json;q=0.8",
            )
            .send(),
    )
    .await
    .map_err(|_| Fault::upstream("web_fetch request timed out"))?
    .map_err(|e| Fault::upstream(format!("web_fetch request failed: {}", e.without_url())))?;
    if !response
        .remote_addr()
        .is_some_and(|peer| addrs.contains(&peer))
    {
        return Err(Fault::upstream(
            "web_fetch could not verify the connection address",
        ));
    }

    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_owned();

    let mut body = Vec::new();
    let mut stream = response.bytes_stream();
    let mut truncated = false;
    use futures::StreamExt;
    while let Some(chunk) = stream.next().await {
        let bytes = chunk
            .map_err(|e| Fault::upstream(format!("web_fetch stream error: {}", e.without_url())))?;
        if body.len() + bytes.len() > MAX_RESPONSE_BYTES {
            let take = MAX_RESPONSE_BYTES.saturating_sub(body.len());
            body.extend_from_slice(&bytes[..take]);
            truncated = true;
            break;
        }
        body.extend_from_slice(&bytes);
    }

    let raw_text = String::from_utf8_lossy(&body);
    let cleaned = if content_type.to_ascii_lowercase().contains("html") {
        strip_html(&raw_text)
    } else {
        raw_text.into_owned()
    };
    let cap = max_chars.clamp(1_000, MAX_OUTPUT_CHARS);
    let mut preview: String = cleaned.chars().take(cap).collect();
    if cleaned.chars().count() > cap {
        truncated = true;
        preview.push_str("\n...[content truncated]...");
    }
    let fenced = format!(
        "<untrusted_external_data source=\"web_fetch\" url=\"{}\">\n{}\n</untrusted_external_data>",
        url.as_str(),
        crate::untrusted::neutralize_fence(&preview)
    );
    Ok(json!({
        "ok": (200..300).contains(&status),
        "url": url.as_str(),
        "status": status,
        "content_type": content_type,
        "truncated": truncated,
        "content": fenced,
    }))
}

fn public_client(host: &str, addrs: &[SocketAddr]) -> Result<reqwest::Client> {
    if addrs.is_empty() || addrs.iter().any(|addr| is_non_public_ip(addr.ip())) {
        return Err(Fault::invalid(
            "web_fetch requires a public destination and blocks private addresses",
        ));
    }
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(25))
        .resolve_to_addrs(host, addrs)
        .build()
        .map_err(Fault::internal)
}

fn is_blocked_hostname(host: &str) -> bool {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "localhost" | "metadata.google.internal" | "metadata" | "instance-data"
    ) || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
}

fn is_non_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_non_public_v4(v4),
        IpAddr::V6(v6) => is_non_public_v6(v6),
    }
}

fn is_non_public_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 0 || o[0] >= 240
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        || ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_unspecified()
        || ip.is_multicast()
        // Carrier-grade NAT 100.64.0.0/10
        || (o[0] == 100 && (o[1] & 0b1100_0000) == 64)
        // Cloud metadata 169.254.169.254 already covered by is_link_local(), kept explicit
        || o == [169, 254, 169, 254]
}

fn is_non_public_v6(ip: Ipv6Addr) -> bool {
    let [first, second, ..] = ip.segments();
    // Accept global unicast only. Exclude transition and documentation ranges.
    (first & 0xe000) != 0x2000
        || first == 0x2002
        || (first == 0x2001 && (second <= 0x01ff || second == 0x0db8))
        || (first == 0x3fff && (second & 0xf000) == 0)
}

fn strip_html(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let bytes = html.as_bytes();
    let mut out = String::with_capacity(html.len() / 2);
    let mut i = 0usize;
    let mut in_tag = false;
    let mut skip_until: Option<&str> = None;

    while i < bytes.len() {
        if let Some(end_tag) = skip_until {
            if let Some(pos) = lower[i..].find(end_tag) {
                i += pos + end_tag.len();
                skip_until = None;
                continue;
            } else {
                break;
            }
        }
        let rest = &html[i..];
        let rest_lower = &lower[i..];
        if !in_tag {
            if rest_lower.starts_with("<script") {
                skip_until = Some("</script>");
                i += 7;
                continue;
            }
            if rest_lower.starts_with("<style") {
                skip_until = Some("</style>");
                i += 6;
                continue;
            }
            if rest.starts_with('<') {
                in_tag = true;
                if rest_lower.starts_with("<br")
                    || rest_lower.starts_with("<p")
                    || rest_lower.starts_with("<div")
                    || rest_lower.starts_with("<li")
                    || rest_lower.starts_with("<h1")
                    || rest_lower.starts_with("<h2")
                    || rest_lower.starts_with("<h3")
                    || rest_lower.starts_with("<tr")
                {
                    out.push('\n');
                }
                i += 1;
                continue;
            }
            let ch = rest.chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        } else {
            if rest.starts_with('>') {
                in_tag = false;
            }
            let ch = rest.chars().next().unwrap();
            i += ch.len_utf8();
        }
    }

    let decoded = out
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ");

    let mut compact = String::with_capacity(decoded.len());
    let mut blank_streak = 0usize;
    for line in decoded.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            blank_streak += 1;
            if blank_streak <= 1 {
                compact.push('\n');
            }
        } else {
            blank_streak = 0;
            compact.push_str(trimmed);
            compact.push('\n');
        }
    }
    compact
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_ssrf_hostnames_and_private_ips() {
        assert!(is_blocked_hostname("localhost"));
        assert!(is_blocked_hostname("metadata.google.internal"));
        assert!(is_non_public_ip(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))));
        assert!(is_non_public_ip(IpAddr::V4(Ipv4Addr::new(
            169, 254, 169, 254
        ))));
        assert!(is_non_public_ip(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5))));
        assert!(is_non_public_ip(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 1))));
        assert!(!is_non_public_ip(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1))));
    }

    #[test]
    fn strips_scripts_styles_and_html_tags() {
        let html = "<html><head><style>body{color:red}</style></head><body><h1>Title</h1><script>alert(1)</script><p>Hello &amp; world</p></body></html>";
        let text = strip_html(html);
        assert!(text.contains("Title"));
        assert!(text.contains("Hello & world"));
        assert!(!text.contains("alert(1)"));
        assert!(!text.contains("color:red"));
    }

    #[test]
    fn public_client_requires_an_entirely_public_resolution() {
        let public = SocketAddr::from(([1, 1, 1, 1], 443));
        let private = SocketAddr::from(([10, 0, 0, 1], 443));
        assert!(public_client("example.org", &[]).is_err());
        assert!(public_client("example.org", &[public, private]).is_err());
        assert!(public_client("example.org", &[public]).is_ok());
    }
}
