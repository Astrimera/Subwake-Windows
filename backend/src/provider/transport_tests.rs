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
    ReasoningOnlyResponsesSse,
    AlwaysReasoningOnlyResponsesSse,
    SilentJson,
    PartialText,
    PartialTextRecover,
    PartialToolCall,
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
    let wire = if matches!(
        first,
        FirstResponse::IncompleteResponsesSse
            | FirstResponse::ReasoningOnlyResponsesSse
            | FirstResponse::AlwaysReasoningOnlyResponsesSse
    ) {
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
                if attempt > 0 && matches!(first, FirstResponse::PartialToolCall) {
                    return (
                        [(CONTENT_TYPE, "text/event-stream")],
                        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call-1\",\"function\":{\"name\":\"exec_command\",\"arguments\":\"{\\\"cmd\\\":\\\"echo once\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n",
                    )
                        .into_response();
                }
                if attempt > 0
                    && !matches!(
                        first,
                        FirstResponse::AlwaysSilentSse
                            | FirstResponse::AlwaysReasoningOnlyResponsesSse
                    )
                {
                    return match (wire, streaming) {
                        (Wire::Responses, _) => (
                            [(CONTENT_TYPE, "text/event-stream")],
                            "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"recovered\"}]}]}}\n\n",
                        )
                            .into_response(),
                        (Wire::ChatCompletions, true) => (
                            [(CONTENT_TYPE, "text/event-stream")],
                            if matches!(first, FirstResponse::PartialTextRecover) {
                                "data: {\"choices\":[{\"delta\":{\"content\":\"partialrecovered\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
                            } else {
                                "data: {\"choices\":[{\"delta\":{\"content\":\"recovered\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
                            },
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
                    FirstResponse::ReasoningOnlyResponsesSse
                    | FirstResponse::AlwaysReasoningOnlyResponsesSse => (
                        [(CONTENT_TYPE, "text/event-stream")],
                        "data: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"thinking\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_empty\",\"output\":[{\"type\":\"reasoning\",\"encrypted_content\":\"enc_blob\"}],\"usage\":{\"output_tokens\":42}}}\n\n",
                    )
                        .into_response(),
                    FirstResponse::SilentJson => stalled_body("application/json", b"{"),
                    FirstResponse::PartialText | FirstResponse::PartialTextRecover => stalled_body(
                        "text/event-stream",
                        b"data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n",
                    ),
                    FirstResponse::PartialToolCall => stalled_body(
                        "text/event-stream",
                        b"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call-1\",\"function\":{\"name\":\"exec_command\",\"arguments\":\"{\\\"cmd\\\":\"}}]}}]}\n\n",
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
        .read_timeout(Duration::from_secs(5))
        .build()?;
    let mut deltas = Vec::new();
    let result = tokio::time::timeout(
        Duration::from_secs(15),
        super::execute_stream_request(
            &client, None,
            &selected,
            &Prompt {
                effort: None,
                service_tier: None,
                cache_key: None,
                turn_id: None,
                instructions: "",
                history: &[],
                files: &HashMap::new(),
                tools: &[],
            }, json!({"stream":streaming}),
            |delta| {
                deltas.push(delta);
                ready(Ok(()))
            }, |_| ready(Ok(())),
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
async fn retries_after_partial_text_cleanly_without_merging_and_does_not_retry_invalid_stream_data() -> anyhow::Result<()> {
    // Stochastic LLM retry after a dropped partial stream MUST succeed cleanly with attempt 2's
    // full reply instead of aborting with "inconsistent partial output".
    let partial = probe(FirstResponse::PartialText).await?;
    assert_eq!(partial.attempts, 2);
    assert_eq!(partial.result?.text, "recovered");
    assert_eq!(partial.deltas, ["partial", "recovered"]);

    let recovered = probe(FirstResponse::PartialTextRecover).await?;
    assert_eq!(recovered.attempts, 2);
    assert_eq!(recovered.result?.text, "partialrecovered");
    assert_eq!(recovered.deltas, ["partial", "partialrecovered"]);

    let tool = probe(FirstResponse::PartialToolCall).await?;
    let attempts = tool.attempts;
    let reply = tool.result?;
    assert_eq!(attempts, 2);
    assert_eq!(reply.calls.len(), 1);
    assert_eq!(reply.calls[0].id, "call-1");
    assert_eq!(reply.calls[0].arguments, "{\"cmd\":\"echo once\"}");

    let invalid = probe(FirstResponse::InvalidSse).await?;
    assert!(invalid.result.is_err());
    assert_eq!(invalid.attempts, 1);
    assert!(invalid.deltas.is_empty());
    Ok(())
}

#[tokio::test]
async fn exhausts_the_retry_budget_for_a_silent_model_stream() -> anyhow::Result<()> {
    let observation = probe(FirstResponse::AlwaysSilentSse).await?;
    assert_eq!(observation.attempts, super::MODEL_MAX_ATTEMPTS as usize);
    let Err(error) = observation.result else {
        panic!("silent model stream unexpectedly completed");
    };
    assert_eq!(error.code, "provider_error");
    assert!(error.message.contains("idle deadline"));
    assert!(observation.deltas.is_empty());
    Ok(())
}

#[tokio::test]
async fn retries_reasoning_only_empty_responses_up_to_cap() -> anyhow::Result<()> {
    let recovered = probe(FirstResponse::ReasoningOnlyResponsesSse).await?;
    assert_eq!(recovered.attempts, 2);
    assert_eq!(recovered.result?.text, "recovered");

    let exhausted = probe(FirstResponse::AlwaysReasoningOnlyResponsesSse).await?;
    assert_eq!(
        exhausted.attempts,
        (super::EMPTY_REPLY_MAX_RETRIES + 1) as usize
    );
    let Err(error) = exhausted.result else {
        panic!("permanently empty reasoning-only stream unexpectedly succeeded");
    };
    assert_eq!(error.code, "provider_error");
    assert_eq!(error.message, super::EMPTY_REPLY_MESSAGE);
    Ok(())
}

#[tokio::test]
async fn flushes_small_stream_deltas_on_time_and_before_tool_call_frames() -> anyhow::Result<()> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let selected = RegistryReply {
        model: Model {
            id: "stream-flush-test".into(),
            key_epoch: "stream-flush-test".into(),
            encrypted_key: false,
            service_id: None,
            spec: serde_json::from_value(json!({
                "name": "Stream Test",
                "model": "test-model",
                "url": format!("http://{}/v1", listener.local_addr()?),
                "wire": Wire::Responses,
                "stream": true,
            }))?,
        },
        secret: None,
        chatgpt: None,
    };
    let router = Router::new().route(
        "/v1/responses",
        post(|| async {
            let body = async_stream::stream! {
                // Token 1: flushes immediately on first token.
                yield Ok::<_, Infallible>(Bytes::from_static(
                    b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"\xE6\x88\x91\"}\n\n",
                ));
                tokio::time::sleep(Duration::from_millis(10)).await;
                // Token 2 (< 64 bytes): must flush during the 160ms pause via the flush timer.
                yield Ok::<_, Infallible>(Bytes::from_static(
                    b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"\xE5\x85\x88\xE6\x9F\xA5\"}\n\n",
                ));
                tokio::time::sleep(Duration::from_millis(160)).await;
                // Token 3 immediately followed by a non-text frame + 250ms tool-call delay:
                // must flush immediately on the non-text frame before the 250ms delay.
                yield Ok::<_, Infallible>(Bytes::from_static(
                    b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"\xE7\x9C\x8B\"}\n\n\
                      data: {\"type\":\"response.output_text.done\",\"text\":\"\xE6\x88\x91\xE5\x85\x88\xE6\x9F\xA5\xE7\x9C\x8B\"}\n\n",
                ));
                tokio::time::sleep(Duration::from_millis(250)).await;
                yield Ok::<_, Infallible>(Bytes::from_static(
                    b"data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"\xE6\x88\x91\xE5\x85\x88\xE6\x9F\xA5\xE7\x9C\x8B\"}]}]}}\n\n",
                ));
            };
            ([(CONTENT_TYPE, "text/event-stream")], Body::from_stream(body)).into_response()
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await });
    let client = reqwest::Client::builder()
        .no_proxy()
        .read_timeout(Duration::from_secs(5))
        .build()?;
    let started = tokio::time::Instant::now();
    let mut observed: Vec<(String, Duration)> = Vec::new();
    let reply = generate(
        &client,
        &selected,
        Prompt {
            effort: None,
            service_tier: None,
            cache_key: None,
            turn_id: None,
            instructions: "",
            history: &[],
            files: &HashMap::new(),
            tools: &[],
        },
        |delta| {
            observed.push((delta, started.elapsed()));
            ready(Ok(()))
        },
    )
    .await?;
    server.abort();

    assert_eq!(reply.text, "我先查看");
    assert_eq!(
        observed.iter().map(|(text, _)| text.as_str()).collect::<Vec<_>>(),
        vec!["我", "先查", "看"],
        "deltas should flush incrementally rather than stalling until stream completion: {observed:?}"
    );
    // Token 3 must have flushed on output_text.done, well before the 250ms tail pause finished.
    let total = started.elapsed();
    let third_at = observed[2].1;
    assert!(
        total > super::MODEL_IDLE_TIMEOUT,
        "fixture should outlive one idle interval to prove there is no absolute total cutoff: {total:?}"
    );
    assert!(
        total.saturating_sub(third_at) >= Duration::from_millis(120),
        "trailing text should flush before tool-call/completion delay (third_at={third_at:?}, total={total:?})"
    );
    Ok(())
}
