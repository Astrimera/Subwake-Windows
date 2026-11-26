use super::{Prompt, RegistryReply, Reply, generate, registry::Model, registry::Wire};
use axum::{
    Router,
    body::Body,
    http::header::CONTENT_TYPE,
    response::{IntoResponse, Response},
    routing::post,
};
use bytes::Bytes;
use futures::{StreamExt, stream};
use serde_json::json;
use std::{
    collections::HashMap,
    convert::Infallible,
    future::{pending, ready},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

#[derive(Clone, Copy, Debug)]
enum FirstResponse {
    NoHeaders,
    SilentSse,
    IncompleteResponsesSse,
    SilentJson,
    PartialText,
    InvalidSse,
    AlwaysSilentSse,
}

struct Observation {
    result: super::Result<Reply>,
    attempts: usize,
    deltas: Vec<String>,
}

fn stalled_body(content_type: &'static str, first_chunk: &'static [u8]) -> Response {
    let chunks = stream::once(ready(Ok::<_, Infallible>(Bytes::from_static(first_chunk))))
        .chain(stream::pending());
    ([(CONTENT_TYPE, content_type)], Body::from_stream(chunks)).into_response()
}

async fn probe(first: FirstResponse) -> anyhow::Result<Observation> {
    let wire = if matches!(first, FirstResponse::IncompleteResponsesSse) {
        Wire::Responses
    } else {
        Wire::ChatCompletions
    };
    let streaming = !matches!(first, FirstResponse::SilentJson);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let selected = RegistryReply {
        model: Model {
            id: "transport-test".into(),
            key_epoch: "transport-test".into(),
            encrypted_key: false,
            service_id: None,
            spec: serde_json::from_value(json!({
                "name": "Test",
                "model": "test-model",
                "url": format!("http://{}/v1", listener.local_addr()?),
                "wire": wire,
                "stream": streaming,
            }))?,
        },
        secret: None,
        chatgpt: None,
    };
    let attempts = Arc::new(AtomicUsize::new(0));
    let observed_attempts = Arc::clone(&attempts);
    let router = Router::new().route(
        &format!("/v1/{}", wire.path()),
        post(move || {
            let attempt = observed_attempts.fetch_add(1, Ordering::Relaxed);
            async move {
                if attempt > 0 && !matches!(first, FirstResponse::AlwaysSilentSse) {
                    return match (wire, streaming) {
                        (Wire::Responses, _) => (
                            [(CONTENT_TYPE, "text/event-stream")],
                            "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"recovered\"}]}]}}\n\n",
                        )
                            .into_response(),
                        (Wire::ChatCompletions, true) => (
                            [(CONTENT_TYPE, "text/event-stream")],
                            "data: {\"choices\":[{\"delta\":{\"content\":\"recovered\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
                        )
                            .into_response(),
                        (Wire::ChatCompletions, false) => axum::Json(json!({
                            "choices": [{"message": {"content": "recovered"}, "finish_reason": "stop"}]
                        }))
                        .into_response(),
                    };
                }
                match first {
                    FirstResponse::NoHeaders => pending().await,
                    FirstResponse::SilentSse | FirstResponse::AlwaysSilentSse => {
                        stalled_body("text/event-stream", b": keepalive\n\n")
                    }
                    FirstResponse::IncompleteResponsesSse => (
                        [(CONTENT_TYPE, "text/event-stream")],
                        "data: {\"type\":\"response.created\"}\n\n",
                    )
                        .into_response(),
                    FirstResponse::SilentJson => stalled_body("application/json", b"{"),
                    FirstResponse::PartialText => stalled_body(
                        "text/event-stream",
                        b"data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n",
                    ),
                    FirstResponse::InvalidSse => (
                        [(CONTENT_TYPE, "text/event-stream")],
                        "data: malformed\n\n",
                    )
                        .into_response(),
                }
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await });
    let client = reqwest::Client::builder()
        .no_proxy()
        .read_timeout(Duration::from_millis(250))
        .build()?;
    let mut deltas = Vec::new();
    let result = tokio::time::timeout(
        Duration::from_secs(6),
        generate(
            &client,
            &selected,
            Prompt {
                effort: None,
                service_tier: None,
                instructions: "",
                history: &[],
                files: &HashMap::new(),
                tools: &[],
            },
            |delta| {
                deltas.push(delta);
                ready(Ok(()))
            },
        ),
    )
    .await;
    server.abort();
    Ok(Observation {
        result: result?,
        attempts: attempts.load(Ordering::Relaxed),
        deltas,
    })
}

#[tokio::test]
async fn retries_transport_failures_until_a_reply_starts() -> anyhow::Result<()> {
    for first in [
        FirstResponse::NoHeaders,
        FirstResponse::SilentSse,
        FirstResponse::IncompleteResponsesSse,
        FirstResponse::SilentJson,
    ] {
        let observation = probe(first).await?;
        assert_eq!(observation.attempts, 2, "{first:?}");
        assert_eq!(observation.result?.text, "recovered", "{first:?}");
        assert!(!observation.deltas.iter().any(|delta| delta == "partial"));
    }
    Ok(())
}

#[tokio::test]
async fn does_not_replay_partial_text_or_retry_invalid_stream_data() -> anyhow::Result<()> {
    let partial = probe(FirstResponse::PartialText).await?;
    assert!(partial.result.is_err());
    assert_eq!(partial.attempts, 1);
    assert_eq!(partial.deltas, ["partial"]);

    let invalid = probe(FirstResponse::InvalidSse).await?;
    assert!(invalid.result.is_err());
    assert_eq!(invalid.attempts, 1);
    assert!(invalid.deltas.is_empty());
    Ok(())
}

#[tokio::test]
async fn exhausts_the_retry_budget_for_a_silent_model_stream() -> anyhow::Result<()> {
    let observation = probe(FirstResponse::AlwaysSilentSse).await?;
    assert_eq!(observation.attempts, 3);
    let Err(error) = observation.result else {
        panic!("silent model stream unexpectedly completed");
    };
    assert_eq!(error.code, "provider_error");
    assert!(error.message.contains("timed out"));
    assert!(observation.deltas.is_empty());
    Ok(())
}
