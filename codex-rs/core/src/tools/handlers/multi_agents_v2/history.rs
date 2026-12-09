use crate::function_tool::FunctionCallError;
use serde_json::Value;
use std::time::Duration;

pub(super) async fn call(
    name: &str,
    arguments: &str,
    caller: &str,
) -> Result<Value, FunctionCallError> {
    let operation = match name {
        "search_threads" => "search",
        "read_thread" => "read",
        _ => "send",
    };
    let mut body: Value = serde_json::from_str(arguments)
        .map_err(|error| FunctionCallError::RespondToModel(error.to_string()))?;
    if operation == "send" {
        let object = body.as_object_mut().ok_or_else(|| {
            FunctionCallError::RespondToModel("Expected message arguments".into())
        })?;
        object
            .entry("id")
            .or_insert_with(|| Value::String(uuid::Uuid::new_v4().to_string()));
        object.insert("caller_thread_id".into(), Value::String(caller.to_owned()));
    }
    let connection_path = std::env::var("CODEY_HISTORY_CONNECTION_FILE").map_err(|_| {
        FunctionCallError::RespondToModel(
            "Historical conversation tools require a CodeY backend".into(),
        )
    })?;
    let result = async {
        let connection: Value = serde_json::from_slice(&tokio::fs::read(connection_path).await?)?;
        let mut url = url::Url::parse(
            connection["url"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("Missing backend address"))?,
        )?;
        if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") {
            anyhow::bail!("Invalid CodeY history backend address");
        }
        let token = url
            .fragment()
            .ok_or_else(|| anyhow::anyhow!("Missing backend token"))?
            .to_owned();
        let origin = url.origin().ascii_serialization();
        url.set_fragment(None);
        url.set_path(&format!("/api/history/{operation}"));
        url.set_query(None);
        let response = codex_http_client::HttpClientBuilder::new()
            .without_request_logging()
            .build_direct()?
            .post(url)
            .timeout(Duration::from_secs(45))
            .bearer_auth(token)
            .header("Origin", origin)
            .json(&body)
            .send()
            .await?;
        let status = response.status();
        let value: Value = response.json().await?;
        if !status.is_success() {
            anyhow::bail!(
                "{}",
                value["error"].as_str().unwrap_or("History request failed")
            );
        }
        Ok::<Value, anyhow::Error>(value)
    }
    .await;
    result.map_err(|error| {
        let receipt = body.get("id").and_then(Value::as_str).unwrap_or("none");
        FunctionCallError::RespondToModel(format!(
            "History request failed (message id {receipt}): {error}"
        ))
    })
}
