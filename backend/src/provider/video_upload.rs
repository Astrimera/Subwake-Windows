//! OpenAI's hosted video reader accepts a Files API file_id. An upload is
//! scoped to the same credential, model, chat and content, and expires after
//! one hour. Relay endpoints receive inline media only, never a second POST.
use super::RegistryReply;
use crate::{
    error::{Fault, Result},
    files::File,
    types::{digest, id},
};
use std::{
    collections::HashMap,
    sync::LazyLock,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

static UPLOADS: LazyLock<Mutex<HashMap<String, (Instant, String)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) async fn upload(
    client: &reqwest::Client,
    selected: &RegistryReply,
    file: &File,
    bytes: Vec<u8>,
) -> Result<String> {
    let endpoint = selected.model.spec.endpoint()?;
    if endpoint.scheme() != "https"
        || endpoint.host_str() != Some("api.openai.com")
        || endpoint.port_or_known_default() != Some(443)
        || !selected.model.spec.auth.is_api()
    {
        return Err(Fault::invalid(
            "video upload requires the OpenAI Files endpoint",
        ));
    }
    let api_key = selected
        .secret
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Fault::invalid("video upload requires an API key"))?;
    let binding = super::model_binding(selected)?;
    let key = digest(
        format!(
            "{binding}\0{}\0{}\0{}\0{}",
            digest(api_key.as_bytes()),
            file.chat_id,
            file.sha256,
            file.media_type
        )
        .as_bytes(),
    );
    let now = Instant::now();
    {
        let mut cache = UPLOADS.lock().await;
        cache.retain(|_, (at, _)| at.elapsed() < Duration::from_secs(3300));
        if let Some((_, id)) = cache.get(&key) {
            return Ok(id.clone());
        }
    }
    let (extension, mime) = match file.media_type.as_str() {
        "video/mp4" => ("mp4", "video/mp4"),
        "video/webm" => ("webm", "video/webm"),
        "video/quicktime" => ("mov", "video/quicktime"),
        _ => return Err(Fault::invalid("unsupported video container")),
    };
    let boundary = format!("subwake-{}", id());
    let mut body = Vec::with_capacity(bytes.len() + 1024);
    for (field, value) in [
        ("purpose", "user_data"),
        ("expires_after[anchor]", "created_at"),
        ("expires_after[seconds]", "3600"),
    ] {
        body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"\r\n\r\n{value}\r\n").as_bytes());
    }
    body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"clip.{extension}\"\r\nContent-Type: {mime}\r\n\r\n").as_bytes());
    body.extend_from_slice(&bytes);
    drop(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    let response = client
        .post("https://api.openai.com/v1/files")
        .bearer_auth(api_key)
        .header(
            "Content-Type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .timeout(Duration::from_secs(120))
        .body(body)
        .send()
        .await
        .map_err(|_| Fault::upstream("video upload did not complete"))?;
    if !response.status().is_success() {
        return Err(Fault::upstream(format!(
            "OpenAI Files rejected the clip (HTTP {})",
            response.status().as_u16()
        )));
    }
    let data: serde_json::Value = response
        .json()
        .await
        .map_err(|_| Fault::upstream("invalid video upload response"))?;
    let file_id = data["id"]
        .as_str()
        .filter(|v| !v.is_empty() && v.len() <= 256)
        .ok_or_else(|| Fault::upstream("video upload returned no file ID"))?
        .to_owned();
    let mut cache = UPLOADS.lock().await;
    if cache.len() >= 256 {
        cache.retain(|_, (at, _)| at.elapsed() < Duration::from_secs(300));
    }
    if cache.len() < 256 {
        cache.insert(key, (now, file_id.clone()));
    }
    Ok(file_id)
}
