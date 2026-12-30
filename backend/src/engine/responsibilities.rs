use super::Service;
use crate::error::{Fault, Result};
use crate::store::probe_approval::ProbeAuthorization;
use crate::store::responsibilities::{DueBatch, ProbeObservation, WorkTrigger};
use crate::types::{digest, now};
use futures::{StreamExt, stream};
use reqwest::{Client, Url, header};
use serde::Deserialize;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::MissedTickBehavior;

const MAX_PROBE_BODY_BYTES: usize = 512 * 1024;

// Each batch owns a timer and waits for its previous poll. A slow probe
// cannot delay reminders, overlap itself, or outlive scheduler shutdown.
async fn poll_batches<F: Future<Output = Result<()>>>(
    period: Duration,
    poll: impl Fn(DueBatch) -> F,
) {
    let poll = &poll;
    let repeat = |batch| async move {
        let mut timer = tokio::time::interval(period);
        timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            timer.tick().await;
            if let Err(error) = poll(batch).await {
                tracing::warn!(%error, ?batch, "could not poll Subwake responsibilities");
            }
        }
    };
    tokio::join!(repeat(DueBatch::Scheduled), repeat(DueBatch::Probes));
}

impl Service {
    pub(super) async fn schedule_responsibilities(self: Arc<Self>) {
        tokio::select! {
            _ = self.shutdown.cancelled() => {}
            _ = poll_batches(Duration::from_secs(2), |batch| self.poll_responsibilities(batch)) => {}
        }
    }

    async fn poll_reminders(&self, ts: i64) -> Result<()> {
        if let Err(err) = self.store.poll_project_goals(ts).await {
            tracing::warn!(%err, "could not process project goals");
        }
        // Expiry is independent of model availability. A missed read never
        // authorizes an operation beyond its deadline.
        if let Err(err) = self.store.expire_work(ts).await {
            tracing::warn!(%err, "could not close overdue commitments");
        }
        if let Err(err) = self.store.poll_work_rechecks(ts).await {
            tracing::warn!(%err, "could not check scheduled work evidence");
        }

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

        // 3. Dispatch daily cache-hit-rate report to the Global Coordinator if enabled and due.
        if let Err(err) = self.store.poll_cache_guard_daily_report(ts).await {
            tracing::warn!(%err, "could not dispatch daily cache guard report");
        }

        Ok(())
    }

    async fn poll_responsibilities(&self, batch: DueBatch) -> Result<()> {
        let ts = now();
        if matches!(batch, DueBatch::Scheduled) {
            self.poll_reminders(ts).await?;
        }
        let due = self.store.due_responsibility_batch(ts, Some(batch)).await?;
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
                        match self.store.authorize_probe(&item, now()).await {
                            Err(err) => {
                                tracing::warn!(%err, "could not authorize scheduled command probe");
                                return;
                            }
                            Ok(ProbeAuthorization::Wait) => return,
                            Ok(ProbeAuthorization::Skip(reason)) => {
                                Some(ProbeObservation::ProbeError(Fault::invalid(reason)))
                            }
                            Ok(ProbeAuthorization::Run) => match project_root {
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
                            },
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
    let parsed =
        Url::parse(raw_url.trim()).map_err(|_| Fault::invalid("invalid http_probe url"))?;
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
    let child = crate::process::spawn_shell(workspace, command)?;
    let output =
        crate::process::collect_output(child, Duration::from_secs(15), MAX_PROBE_BODY_BYTES)
            .await
            .map_err(|error| {
                Fault::upstream(format!("command_probe could not complete: {error}"))
            })?;

    let mut combined = format!("exit_code={}\n", output.status.code().unwrap_or(-1)).into_bytes();
    let mut append = |bytes: &[u8]| {
        let keep = bytes.len().min(MAX_PROBE_BODY_BYTES - combined.len());
        combined.extend_from_slice(&bytes[..keep]);
    };
    append(&output.stdout);
    if !output.stderr.is_empty() {
        append(b"\n--- stderr ---\n");
        append(&output.stderr);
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
    async fn blocked_probe_does_not_delay_reminder_ticks_or_start_another_batch() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let scheduler = poll_batches(Duration::from_millis(5), |batch| {
            tx.send(batch).unwrap();
            async move {
                if matches!(batch, DueBatch::Probes) {
                    std::future::pending::<()>().await;
                }
                Ok(())
            }
        });
        let observe = async {
            let mut blocked = false;
            let mut ticks = 0;
            while ticks < 2 {
                match rx.recv().await.unwrap() {
                    DueBatch::Probes => {
                        assert!(!blocked, "overlapping probe batches");
                        blocked = true;
                    }
                    DueBatch::Scheduled if blocked => ticks += 1,
                    DueBatch::Scheduled => {}
                }
            }
        };
        tokio::select! {
            _ = scheduler => panic!("scheduler returned early"),
            _ = observe => {}
            _ = tokio::time::sleep(Duration::from_secs(2)) => panic!("reminder poll was blocked"),
        }
    }

    #[tokio::test]
    async fn command_probe_drains_both_streams_and_bounds_the_snapshot() -> anyhow::Result<()> {
        let workspace = tempfile::tempdir()?;
        #[cfg(windows)]
        let script =
            "[Console]::Out.Write('x' * 600000); [Console]::Error.Write('y' * 600000); exit 7";
        #[cfg(unix)]
        let script =
            "head -c 600000 /dev/zero | tr '\\000' x; head -c 600000 /dev/zero >&2; exit 7";
        let (fingerprint, output) = command_probe(workspace.path(), script).await?;
        let header = b"exit_code=7\n";
        assert_eq!(output.len(), MAX_PROBE_BODY_BYTES);
        assert!(output.starts_with(header));
        assert!(output[header.len()..].iter().all(|byte| *byte == b'x'));
        assert_eq!(fingerprint, digest(&output));
        Ok(())
    }

    #[tokio::test]
    async fn command_probe_clears_parent_only_environment() -> anyhow::Result<()> {
        // Put the marker in an isolated test process so parallel tests never observe it.
        const MARKER: &str = "SUBWAKE_PROBE_TEST_MARKER";
        if std::env::var_os(MARKER).is_none() {
            let status = tokio::process::Command::new(std::env::current_exe()?)
                .arg("command_probe_clears_parent_only_environment")
                .env(MARKER, "fixture")
                .status()
                .await?;
            assert!(status.success());
            return Ok(());
        }
        #[cfg(windows)]
        let script = "if ($env:SUBWAKE_PROBE_TEST_MARKER) { exit 1 }; exit 0";
        #[cfg(unix)]
        let script = "test -z \"$SUBWAKE_PROBE_TEST_MARKER\"";
        let workspace = tempfile::tempdir()?;
        let (_, output) = command_probe(workspace.path(), script).await?;
        assert_eq!(output, b"exit_code=0\n");
        Ok(())
    }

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
