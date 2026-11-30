use super::Service;
use crate::error::{Fault, Result};
use crate::store::responsibilities::{ProbeObservation, WorkTrigger};
use crate::types::{digest, now};
use futures::{StreamExt, stream};
use reqwest::{Client, Url, header};
use serde::Deserialize;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::MissedTickBehavior;

const MAX_PROBE_BODY_BYTES: usize = 512 * 1024;

impl Service {
    pub(super) async fn schedule_responsibilities(self: Arc<Self>) {
        let mut timer = tokio::time::interval(Duration::from_secs(2));
        timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = self.shutdown.cancelled() => break,
                _ = timer.tick() => {}
            }
            tokio::select! {
                _ = self.shutdown.cancelled() => break,
                result = self.poll_responsibilities() => if let Err(error) = result {
                    tracing::warn!(%error, "could not poll Subwake responsibilities");
                }
            }
        }
    }

    async fn poll_responsibilities(&self) -> Result<()> {
        let ts = now();

        // 1. Drain any lane-coalesced events whose active run has now finished.
        if let Err(err) = self.store.drain_coalesced_responsibilities(ts).await {
            tracing::warn!(%err, "could not drain coalesced responsibility events");
        }

        // 2. Fire due one-shot `schedule_followup` (`later`) re-checks.
        let followups = self.store.due_followups(ts).await?;
        for fu in followups {
            if let Err(err) = self.store.fire_followup(fu, now()).await {
                tracing::warn!(%err, "could not fire scheduled followup");
            }
        }

        // 3. Evaluate due responsibilities (with low-cost external probes before waking LLM).
        let due = self.store.due_responsibilities(ts).await?;
        stream::iter(due)
            .for_each_concurrent(4, |item| async move {
                let observation = match &item.plan.trigger {
                    WorkTrigger::Github {
                        owner,
                        repo,
                        branch,
                        ..
                    } => {
                        let token = std::env::var("SUBWAKE_GITHUB_TOKEN").ok();
                        Some(ProbeObservation::GithubHead(
                            github_head(
                                &self.client,
                                "https://api.github.com",
                                owner,
                                repo,
                                branch,
                                token.as_deref().filter(|value| !value.is_empty()),
                            )
                            .await,
                        ))
                    }
                    WorkTrigger::HttpProbe { url, .. } => {
                        match http_probe(&self.client, url).await {
                            Ok((fp, body)) => Some(ProbeObservation::Fingerprint {
                                fingerprint: fp,
                                source_url: Some(url.clone()),
                                raw_body: body,
                                label: format!("http_probe:{url}"),
                            }),
                            Err(err) => Some(ProbeObservation::ProbeError(err)),
                        }
                    }
                    WorkTrigger::CommandProbe { command, .. } => {
                        let project_root = if let Some(pid) = item.project_id.as_deref() {
                            self.store.project_root(pid).await.ok()
                        } else {
                            None
                        };
                        match project_root {
                            Some(root) => match command_probe(&root, command).await {
                                Ok((fp, output)) => Some(ProbeObservation::Fingerprint {
                                    fingerprint: fp,
                                    source_url: None,
                                    raw_body: output,
                                    label: format!("command_probe:{}", item.plan.title),
                                }),
                                Err(err) => Some(ProbeObservation::ProbeError(err)),
                            },
                            None => Some(ProbeObservation::ProbeError(Fault::invalid(
                                "command_probe requires a valid linked project workspace",
                            ))),
                        }
                    }
                    _ => None,
                };
                if let Err(error) = self.store.complete_due(item, observation, now()).await {
                    tracing::warn!(%error, "could not advance a Subwake responsibility");
                }
            })
            .await;
        Ok(())
    }
}

#[derive(Deserialize)]
struct GithubBranch {
    commit: GithubCommit,
}

#[derive(Deserialize)]
struct GithubCommit {
    sha: String,
}

async fn github_head(
    client: &Client,
    base: &str,
    owner: &str,
    repo: &str,
    branch: &str,
    token: Option<&str>,
) -> Result<String> {
    let mut endpoint = Url::parse(base).map_err(Fault::internal)?;
    endpoint
        .path_segments_mut()
        .map_err(|_| Fault::internal("invalid GitHub API origin"))?
        .extend(["repos", owner, repo, "branches", branch]);
    let mut request = client
        .get(endpoint)
        .timeout(Duration::from_secs(8))
        .header(header::ACCEPT, "application/vnd.github+json")
        .header(
            header::USER_AGENT,
            concat!("Subwake/", env!("CARGO_PKG_VERSION")),
        )
        .header("X-GitHub-Api-Version", "2026-03-10");
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let response = request
        .send()
        .await
        .map_err(|_| Fault::upstream("GitHub branch is unreachable"))?;
    if !response.status().is_success() {
        return Err(Fault::upstream(format!(
            "GitHub returned HTTP {}",
            response.status().as_u16()
        )));
    }
    let branch: GithubBranch = response
        .json()
        .await
        .map_err(|_| Fault::upstream("invalid GitHub branch response"))?;
    if branch.commit.sha.len() != 40 || !branch.commit.sha.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(Fault::upstream("invalid GitHub commit fingerprint"));
    }
    Ok(branch.commit.sha.to_ascii_lowercase())
}

async fn http_probe(client: &Client, raw_url: &str) -> Result<(String, Vec<u8>)> {
    let parsed = Url::parse(raw_url.trim()).map_err(|_| Fault::invalid("invalid http_probe url"))?;
    match parsed.scheme() {
        "https" => {}
        "http"
            if matches!(
                parsed.host_str(),
                Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
            ) => {}
        _ => {
            return Err(Fault::invalid(
                "http_probe url must use https (or loopback http)",
            ));
        }
    }
    let resp = client
        .get(parsed)
        .timeout(Duration::from_secs(12))
        .header(
            header::USER_AGENT,
            concat!("Subwake/", env!("CARGO_PKG_VERSION")),
        )
        .send()
        .await
        .map_err(|e| Fault::upstream(format!("HTTP probe failed: {e}")))?;
    let status_code = resp.status().as_u16();
    // Include HTTP status in the hashed snapshot so 200 -> 500/503/404 transitions change
    // the fingerprint and immediately wake Coordinator to report the outage.
    let mut bytes = format!("http_status={status_code}\n").into_bytes();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| Fault::upstream(format!("HTTP probe stream failed: {e}")))?;
        let remaining = MAX_PROBE_BODY_BYTES.saturating_sub(bytes.len());
        if remaining == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
    }
    let fp = digest(&bytes);
    Ok((fp, bytes))
}

async fn command_probe(workspace: &Path, command: &str) -> Result<(String, Vec<u8>)> {
    let mut cmd = if cfg!(windows) {
        let mut c = tokio::process::Command::new("powershell.exe");
        c.args(["-NoProfile", "-NonInteractive", "-Command", command]);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            c.creation_flags(CREATE_NO_WINDOW);
        }
        c
    } else {
        let mut c = tokio::process::Command::new("sh");
        c.args(["-c", command]);
        c
    };
    cmd.current_dir(workspace)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);

    let output = tokio::time::timeout(Duration::from_secs(15), cmd.output())
        .await
        .map_err(|_| Fault::upstream("command_probe timed out (15s limit)"))?
        .map_err(|e| Fault::upstream(format!("command_probe failed to start: {e}")))?;

    let mut combined = Vec::new();
    combined.extend_from_slice(format!("exit_code={}\n", output.status.code().unwrap_or(-1)).as_bytes());
    combined.extend_from_slice(&output.stdout);
    if !output.stderr.is_empty() {
        combined.extend_from_slice(b"\n--- stderr ---\n");
        combined.extend_from_slice(&output.stderr);
    }
    if combined.len() > MAX_PROBE_BODY_BYTES {
        combined.truncate(MAX_PROBE_BODY_BYTES);
    }
    let fp = digest(&combined);
    Ok((fp, combined))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, extract::OriginalUri, http::HeaderMap, routing::get};
    use serde_json::json;

    #[tokio::test]
    async fn github_poll_encodes_branch_and_rejects_invalid_head() -> anyhow::Result<()> {
        let router = Router::new().route(
            "/repos/fixture/demo/branches/{branch}",
            get(
                |OriginalUri(uri): OriginalUri, headers: HeaderMap| async move {
                    assert_eq!(headers[header::AUTHORIZATION], "Bearer fixture-read-token");
                    let sha = if uri.path().ends_with("feature%2Ftest") {
                        "A23DEF0000000000000000000000000000000000"
                    } else {
                        "invalid"
                    };
                    Json(json!({"commit":{"sha":sha}}))
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let base = format!("http://{}", listener.local_addr()?);
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = Client::builder().no_proxy().build()?;
        let token = Some("fixture-read-token");
        let result = github_head(&client, &base, "fixture", "demo", "feature/test", token).await;
        let invalid = github_head(&client, &base, "fixture", "demo", "invalid", token).await;
        server.abort();
        assert_eq!(result?, "a23def0000000000000000000000000000000000");
        assert!(invalid.is_err());
        Ok(())
    }
}
