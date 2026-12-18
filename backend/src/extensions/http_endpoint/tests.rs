use super::*;
use crate::extensions::{
    McpSpec, Transport, catalog::McpEntry, import::mcp_config, mcp_transport::Connection,
};
use crate::store::Store;
use serde_json::{Value, json};

fn transport(url: &str, mut credentials: Value) -> Transport {
    credentials["type"] = json!("http");
    credentials["url"] = json!(url);
    serde_json::from_value(credentials).unwrap()
}

#[test]
fn credential_endpoint_policy_covers_all_credential_sources() {
    for credentials in [
        json!({"bearer_env":"MCP_TEST_KEY"}),
        json!({"headers_env":{"X-Api-Key":"MCP_TEST_KEY"}}),
        json!({"oauth":{}}),
    ] {
        for url in [
            "http://example.invalid/mcp",
            "http://192.0.2.1/mcp",
            "http://localhost.example.invalid/mcp",
        ] {
            assert!(
                transport(url, credentials.clone()).validate().is_err(),
                "{url}"
            );
        }
        for url in [
            "https://example.invalid/mcp",
            "http://127.0.0.1/mcp",
            "http://[::1]/mcp",
            "http://localhost/mcp",
        ] {
            transport(url, credentials.clone()).validate().unwrap();
        }
    }
    transport("http://example.invalid/mcp", json!({}))
        .validate()
        .unwrap();
}

#[tokio::test]
async fn credentialed_plaintext_is_rejected_at_registration_import_and_connect()
-> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let store = Store::open(tmp.path().to_path_buf()).await?;
    let url = "http://example.invalid/mcp";
    let spec = McpSpec {
        name: "Fixture".into(),
        transport: transport(url, json!({"bearer_env":"MCP_TEST_KEY"})),
    };
    let err = store.add_mcp(spec.clone()).await.unwrap_err();
    assert!(err.message.contains("require HTTPS"));

    let file = tmp.path().join("mcp.json");
    std::fs::write(
        &file,
        json!({"mcpServers":{"fixture":{"url":url,"bearer_token_env_var":"MCP_TEST_KEY"}}})
            .to_string(),
    )?;
    let (_, components, _) = mcp_config::inspect(&file, mcp_config::McpFormat::McpJson)?;
    assert!(components.servers.is_empty());
    assert!(serde_json::to_string(&components.report)?.contains("require HTTPS"));

    // Simulate the object returned from storage for a legacy registration.
    let entry = McpEntry {
        id: "legacy".into(),
        spec,
    };
    let error = Connection::start(&store, &entry, &crate::provider::client()?, None)
        .await
        .err()
        .unwrap();
    assert_eq!(error.message, err.message);
    Ok(())
}

#[tokio::test]
async fn loopback_client_stays_direct_and_does_not_follow_redirects() -> anyhow::Result<()> {
    use axum::{Router, response::Redirect, routing::get};
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let port = listener.local_addr()?.port();
    let server = tokio::spawn(async move {
        let app = Router::new().route("/", get(|| async { Redirect::temporary("/elsewhere") }));
        axum::serve(listener, app).await
    });
    let proxied = Client::builder()
        .proxy(reqwest::Proxy::all("http://127.0.0.1:1")?)
        .build()?;
    let url = Url::parse(&format!("http://localhost:{port}/"))?;
    let response = client(&proxied, &url)?.get(url).send().await?;
    assert_eq!(response.status(), reqwest::StatusCode::TEMPORARY_REDIRECT);
    server.abort();
    Ok(())
}
