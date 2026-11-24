pub mod capabilities;
mod chat;
mod model_config;
pub mod registry;
mod requests;
mod responses;
pub mod secret;
pub mod services;
pub mod stream;

use crate::error::{Fault, Result};
use crate::types::{Call, Item, digest};
use futures::StreamExt;
use registry::{Model, Wire};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::time::Duration;

#[derive(Clone, Debug, Serialize)]
pub struct Definition {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

pub struct ContextFile {
    pub name: String,
    pub media_type: String,
    pub image: Option<String>,
}

#[derive(Clone)]
pub struct RegistryReply {
    pub model: Model,
    pub secret: Option<String>,
}

#[derive(Default)]
pub struct Reply {
    pub text: String,
    pub calls: Vec<Call>,
    pub provider_items: Vec<Value>,
    pub usage: Value,
    pub streamed: bool,
}

pub struct Prompt<'a> {
    pub effort: Option<&'a str>,
    pub instructions: &'a str,
    pub history: &'a [Item],
    pub files: &'a HashMap<String, ContextFile>,
    pub tools: &'a [Definition],
}

pub fn client() -> anyhow::Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(12))
        .read_timeout(Duration::from_secs(90))
        .timeout(Duration::from_secs(420))
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}

pub async fn generate<F, Fut>(
    client: &reqwest::Client,
    selected: &RegistryReply,
    prompt: Prompt<'_>,
    mut text: F,
) -> Result<Reply>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    let endpoint = selected.model.spec.endpoint()?;
    let wire = selected.model.spec.wire;
    let binding = digest(
        format!(
            "{}\0{}\0{}\0{}\0{}",
            selected.model.id,
            selected.model.key_epoch,
            endpoint,
            wire.path(),
            selected.model.spec.model
        )
        .as_bytes(),
    );
    let request = requests::request(
        selected,
        &binding,
        prompt.effort,
        prompt.instructions,
        prompt.history,
        prompt.files,
        prompt.tools,
    );
    if serde_json::to_vec(&request)?.len() > 28 * 1024 * 1024 {
        return Err(Fault::invalid("model input exceeds CodeY transport limit"));
    }
    let mut response = None;
    for attempt in 0..3u32 {
        let mut call = client.post(endpoint.clone()).json(&request);
        if let Some(key) = &selected.secret {
            call = call.bearer_auth(key);
        }
        match call.send().await {
            Ok(result) if result.status().is_success() => {
                response = Some(result);
                break;
            }
            Ok(result)
                if !(result.status().is_server_error() || result.status().as_u16() == 429)
                    || attempt == 2 =>
            {
                return Err(Fault::upstream(format!(
                    "model service returned HTTP {}",
                    result.status().as_u16()
                )));
            }
            Err(_) if attempt == 2 => {
                return Err(Fault::upstream("model service is unreachable or timed out"));
            }
            _ => tokio::time::sleep(Duration::from_millis(450 * (1 << attempt))).await,
        }
    }
    let response = response.ok_or_else(|| Fault::upstream("model service is unavailable"))?;
    let streamed = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|mime| mime.starts_with("text/event-stream"));
    let mut reply = if streamed {
        let mut frames = Box::pin(stream::frames(response));
        let mut responses = responses::ResponseEvents::default();
        let mut chat = chat::ChatEvents::default();
        let mut done = false;
        let mut pending = String::new();
        let mut received = 0usize;
        while let Some(frame) = frames.next().await {
            let next = match frame? {
                stream::Frame::Done => {
                    done = true;
                    break;
                }
                stream::Frame::Data(value) => match wire {
                    Wire::Responses => responses.push(value)?,
                    Wire::ChatCompletions => chat.push(value)?,
                },
            };
            if let Some(delta) = next {
                received += delta.len();
                if received > 1024 * 1024 {
                    return Err(Fault::upstream("model output is too large"));
                }
                pending.push_str(&delta);
                if pending.len() >= 256 || received == delta.len() {
                    text(std::mem::take(&mut pending)).await?;
                }
            }
            if wire == Wire::Responses && responses.done() {
                break;
            }
        }
        if !pending.is_empty() {
            text(pending).await?;
        }
        match wire {
            Wire::Responses => responses.result(&binding)?,
            Wire::ChatCompletions => chat.result(done, &binding)?,
        }
    } else {
        let body = stream::json_response(response).await?;
        match wire {
            Wire::Responses => responses::json_result(&body, &binding)?,
            Wire::ChatCompletions => chat::json_result(&body, &binding)?,
        }
    };
    reply.streamed = streamed;
    validate_reply(&reply)?;
    Ok(reply)
}

fn validate_reply(reply: &Reply) -> Result<()> {
    if reply.text.is_empty() && reply.calls.is_empty() {
        return Err(Fault::upstream("model returned no text or tool calls"));
    }
    if reply.text.len() > 1024 * 1024
        || reply.calls.len() > 24
        || json!(reply.provider_items).to_string().len() > 2 * 1024 * 1024
    {
        return Err(Fault::upstream("model reply exceeds the size limit"));
    }
    let mut keys = HashSet::new();
    for call in &reply.calls {
        if call.id.is_empty()
            || call.id.len() > 256
            || !keys.insert(&call.id)
            || call.name.is_empty()
            || call.name.len() > 64
            || call.arguments.len() > 256 * 1024
        {
            return Err(Fault::upstream(
                "model returned malformed or duplicate tool calls",
            ));
        }
    }
    Ok(())
}
