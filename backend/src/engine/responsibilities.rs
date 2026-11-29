use super::Service;
use crate::error::{Fault, Result};
use crate::store::responsibilities::WorkTrigger;
use crate::types::now;
use futures::{StreamExt, stream};
use reqwest::{Client, Url, header};
use serde::Deserialize;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::MissedTickBehavior;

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
                    tracing::warn!(%error, "could not poll CodeY responsibilities");
                }
            }
        }
    }

    async fn poll_responsibilities(&self) -> Result<()> {
        let due = self.store.due_responsibilities(now()).await?;
        stream::iter(due)
            .for_each_concurrent(4, |item| async move {
                let observation = match &item.plan.trigger {
                    WorkTrigger::Github {
                        owner,
                        repo,
                        branch,
                        ..
                    } => {
                        let token = std::env::var("CODEY_GITHUB_TOKEN").ok();
                        Some(
                            github_head(
                                &self.client,
                                "https://api.github.com",
                                owner,
                                repo,
                                branch,
                                token.as_deref().filter(|value| !value.is_empty()),
                            )
                            .await,
                        )
                    }
                    _ => None,
                };
                if let Err(error) = self.store.complete_due(item, observation, now()).await {
                    tracing::warn!(%error, "could not advance a CodeY responsibility");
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
