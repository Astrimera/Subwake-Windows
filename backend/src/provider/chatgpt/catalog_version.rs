use crate::provider::{effective_client, stream};
use crate::store::Store;
use reqwest::{Client, Url};
use std::time::Duration;

pub(super) const KEY: &str = "chatgpt_catalog_client_version";
const BUNDLED: &str = "0.177.3";
const NPM: &str = "https://registry.npmjs.org/@openai%2fcodex/latest";
const GITHUB: &str = "https://api.github.com/repos/openai/codex/releases/latest";

// Accept only a stable CLI version, including when reading a previously cached value.
fn stable_version(raw: &str) -> Option<[u32; 3]> {
    let mut parts = raw.split('.');
    let mut version = [0; 3];
    for component in &mut version {
        let part = parts.next()?;
        if !part.bytes().all(|b| b.is_ascii_digit()) || (part.len() > 1 && part.starts_with('0')) {
            return None;
        }
        *component = part.parse().ok()?;
    }
    parts.next().is_none().then_some(version)
}

fn newer<'a>(current: &'a str, candidate: &'a str) -> &'a str {
    if stable_version(candidate) > stable_version(current) {
        candidate
    } else {
        current
    }
}

pub(super) async fn last_good(store: &Store) -> crate::error::Result<String> {
    let cached: Option<String> = sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
        .bind(KEY)
        .fetch_optional(&store.pool)
        .await?;
    Ok(newer(BUNDLED, cached.as_deref().unwrap_or_default()).to_owned())
}

// These public release requests never carry subscription headers. Use the same
// loopback test server as the model catalog to keep integration tests offline.
async fn release(client: &Client, source: &str) -> Option<String> {
    let endpoint = match super::loopback_override("SUBWAKE_TEST_CHATGPT_API_BASE") {
        Some(base) => {
            let feed = if source == NPM { "npm" } else { "github" };
            Url::parse(&format!("{base}/codex-version/{feed}"))
        }
        None => Url::parse(source),
    }
    .ok()?;
    let response = effective_client(client, &endpoint)
        .ok()?
        .get(endpoint)
        .header(
            reqwest::header::USER_AGENT,
            concat!("Subwake/", env!("CARGO_PKG_VERSION")),
        )
        .timeout(Duration::from_secs(3))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let body = stream::json_response(response).await.ok()?;
    let version = if source == NPM {
        if body["name"] != "@openai/codex" {
            return None;
        }
        body["version"].as_str()?
    } else {
        if body["draft"] != false || body["prerelease"] != false {
            return None;
        }
        body["tag_name"].as_str()?.strip_prefix("rust-v")?
    };
    stable_version(version)?;
    Some(version.to_owned())
}

pub(super) async fn latest(client: &Client, previous: &str) -> String {
    for source in [NPM, GITHUB] {
        if let Some(version) = release(client, source).await {
            return newer(previous, &version).to_owned();
        }
    }
    tracing::debug!(
        version = previous,
        "Codex release metadata unavailable, using known catalog version"
    );
    previous.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_stable_numeric_releases_can_advance_the_catalog_version() {
        assert_eq!(newer("0.99.9", "0.100.0"), "0.100.0");
        assert_eq!(newer("0.177.3", "0.167.0"), "0.177.3");
        for invalid in [
            "",
            "1.2",
            "1.002.0",
            "1.2.3.4",
            "1.2.3-alpha.5",
            "1.2.+3",
            "1.2.3&extra",
        ] {
            assert!(stable_version(invalid).is_none());
        }
    }
}
