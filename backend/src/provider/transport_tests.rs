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

#[test]
fn effort_recovery_requires_an_explicit_rejection_and_no_started_output() {
    let rejection = "Invalid value: 'ultra'. Supported values are: 'none', 'xhigh', and 'max'.";
    let prefix = "[ReasoningEffortParam] [reasoning.effort] [invalid_enum_value]";
    let err = json!({"param":"reasoning.effort","code":"invalid_enum_value","message":rejection});
    let classify =
        |err: &serde_json::Value| super::responses::classify_stream_error(Some(err), "unspecified");
    let fallback = Some(("ultra", "max"));
    let http = json!({"error": err}).to_string();
    assert_eq!(
        super::extract_error_detail_and_code(&http).effort_fallback,
        fallback
    );
    assert_eq!(classify(&err).effort_fallback, fallback);
    assert_eq!(
        classify(&json!(format!("{prefix} {rejection}"))).effort_fallback,
        fallback
    );
    for invalid in [
        json!({"param":"verbosity","code":"invalid_enum_value","message":rejection}),
        json!({"param":"reasoning.effort","code":"invalid_enum_value","message":rejection.replace("max", "high")}),
        json!({"param":"reasoning.effort","code":"invalid_enum_value","message":rejection.replace("ultra", "xhigh")}),
        json!({"code":"invalid_api_key","message":format!("{prefix} {rejection}")}),
        json!({"code":"rate_limit_exceeded","message":format!("{prefix} {rejection}")}),
        json!({"type":"invalid_request_error","retry_after":90,"message":format!("{prefix} {rejection}")}),
        json!({"message":format!("{prefix} {rejection} Other error.")}),
        json!({"message":rejection}),
    ] {
        assert!(classify(&invalid).effort_fallback.is_none(), "{invalid}");
    }
    let mut stream = super::responses::ResponseEvents::default();
    stream
        .push_event(json!({"type":"response.output_text.delta","delta":"partial"}))
        .unwrap();
    let error = stream
        .push_event(json!({"type":"response.failed","response":{"error":err}}))
        .err()
        .unwrap();
    assert!(error.effort_fallback.is_none());
    assert!(!error.is_transient_transport());
}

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
                        (Wire::Anthropic | Wire::Gemini, _) => unreachable!("OpenAI retry fixture"),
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
            }, |_| ready(Ok(())), || {},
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

#[test]
fn prod_retry_backoff_schedule_survives_multi_second_outages() {
    // 7 retries with PROD_BACKOFF_BASE_MS=750ms -> 0.75 + 1.5 + 3 + 6 + 12 + 15 + 15 = 53.25s.
    let delays: Vec<u64> = (1..=7)
        .map(|attempt| super::retry_backoff_base_ms(attempt, None, super::PROD_BACKOFF_BASE_MS))
        .collect();
    assert_eq!(delays, vec![750, 1500, 3000, 6000, 12000, 15000, 15000]);
    let total_ms: u64 = delays.iter().sum();
    assert!(total_ms >= 50_000, "expected >= 50s total resilience window, got {total_ms}ms");

    // Server-provided Retry-After up to 45s is respected verbatim (not clamped down to 15s).
    assert_eq!(
        super::retry_backoff_base_ms(1, Some(25_000), super::PROD_BACKOFF_BASE_MS),
        25_000
    );
    assert_eq!(
        super::retry_backoff_base_ms(1, Some(60_000), super::PROD_BACKOFF_BASE_MS),
        super::MAX_INLINE_RETRY_AFTER_MS as u64
    );
}

#[tokio::test]
async fn retries_transient_http_408_cloudflare_403_and_rejects_permanent_403() -> anyhow::Result<()> {
    use axum::http::StatusCode;

    async fn run_case(
        handler: impl Fn(usize) -> Response + Send + Sync + 'static,
    ) -> anyhow::Result<(super::Result<Reply>, usize)> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let attempts = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&attempts);
        let handler = Arc::new(handler);
        let router = Router::new().route(
            "/v1/responses",
            post(move || {
                let n = seen.fetch_add(1, Ordering::Relaxed);
                let handler = Arc::clone(&handler);
                async move { handler(n) }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await });
        let selected = RegistryReply {
            model: Model {
                id: "retry-status-test".into(),
                key_epoch: "retry-status-test".into(),
                encrypted_key: false,
                service_id: None,
                spec: serde_json::from_value(json!({
                    "name": "Status Test",
                    "model": "test-model",
                    "url": format!("http://{addr}/v1"),
                    "wire": Wire::Responses,
                    "stream": true,
                }))?,
            },
            secret: None,
            chatgpt: None,
        };
        let client = reqwest::Client::builder().no_proxy().build()?;
        let result = super::execute_stream_request(
            &client,
            None,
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
            },
            json!({"stream": true}),
            |_| ready(Ok(())),
            |_| ready(Ok(())),
            || {},
        )
        .await;
        server.abort();
        Ok((result, attempts.load(Ordering::Relaxed)))
    }

    let ok_sse = || {
        (
            [(CONTENT_TYPE, "text/event-stream")],
            "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"recovered\"}]}]}}\n\n",
        )
            .into_response()
    };

    // 1. HTTP 408 Request Timeout recovers on retry.
    let (res408, n408) = run_case(move |attempt| {
        if attempt == 0 {
            (StatusCode::REQUEST_TIMEOUT, "request timeout").into_response()
        } else {
            ok_sse()
        }
    })
    .await?;
    assert_eq!(n408, 2);
    assert_eq!(res408?.text, "recovered");

    // 2. Transient Cloudflare HTML 403 recovers on retry.
    let (res_cf403, n_cf403) = run_case(move |attempt| {
        if attempt == 0 {
            (
                StatusCode::FORBIDDEN,
                [("server", "cloudflare"), ("cf-mitigated", "challenge")],
                "<html><body>Just a moment...</body></html>",
            )
                .into_response()
        } else {
            ok_sse()
        }
    })
    .await?;
    assert_eq!(n_cf403, 2);
    assert_eq!(res_cf403?.text, "recovered");

    // 3. Permanent permission_denied JSON 403 fails immediately with zero retries.
    let (res_perm403, n_perm403) = run_case(move |_| {
        (
            StatusCode::FORBIDDEN,
            [(CONTENT_TYPE, "application/json")],
            "{\"error\":{\"code\":\"permission_denied\",\"message\":\"organization blocked\"}}",
        )
            .into_response()
    })
    .await?;
    assert_eq!(n_perm403, 1);
    let err = res_perm403.err().expect("permanent 403 should fail");
    assert!(err.message.contains("organization blocked"), "{}", err.message);

    Ok(())
}

#[tokio::test]
async fn retries_transient_inband_response_failed_and_rejects_terminal_errors() -> anyhow::Result<()> {
    async fn run_sse_sequence(frames: Vec<&'static str>) -> anyhow::Result<(super::Result<Reply>, usize, usize)> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let attempts = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&attempts);
        let frames = Arc::new(frames);
        let router = Router::new().route(
            "/v1/responses",
            post(move || {
                let idx = seen.fetch_add(1, Ordering::Relaxed);
                let frames = Arc::clone(&frames);
                async move {
                    let body = frames.get(idx).copied().unwrap_or_else(|| frames.last().copied().unwrap());
                    ([(CONTENT_TYPE, "text/event-stream")], body).into_response()
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await });
        let selected = RegistryReply {
            model: Model {
                id: "sse-err-test".into(),
                key_epoch: "sse-err-test".into(),
                encrypted_key: false,
                service_id: None,
                spec: serde_json::from_value(json!({
                    "name": "SSE Err Test",
                    "model": "test-model",
                    "url": format!("http://{addr}/v1"),
                    "wire": Wire::Responses,
                    "stream": true,
                }))?,
            },
            secret: None,
            chatgpt: None,
        };
        let client = reqwest::Client::builder().no_proxy().build()?;
        let resets = Arc::new(AtomicUsize::new(0));
        let resets_cb = Arc::clone(&resets);
        let result = super::execute_stream_request(
            &client,
            None,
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
            },
            json!({"stream": true}),
            |_| ready(Ok(())),
            |_| ready(Ok(())),
            move || {
                resets_cb.fetch_add(1, Ordering::Relaxed);
            },
        )
        .await;
        server.abort();
        Ok((
            result,
            attempts.load(Ordering::Relaxed),
            resets.load(Ordering::Relaxed),
        ))
    }

    let ok_frame = "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"recovered-sse\"}]}]}}\n\n";

    // 1. In-band `server_error` retries and recovers.
    let (res, n, _) = run_sse_sequence(vec![
        "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"server_error\",\"message\":\"upstream overloaded\"}}}\n\n",
        ok_frame,
    ])
    .await?;
    assert_eq!(n, 2);
    assert_eq!(res?.text, "recovered-sse");

    // 2. In-band `rate_limit_exceeded` with short retry hint retries and recovers.
    let (res_rl, n_rl, _) = run_sse_sequence(vec![
        "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"rate_limit_exceeded\",\"message\":\"Please try again in 50ms\"}}}\n\n",
        ok_frame,
    ])
    .await?;
    assert_eq!(n_rl, 2);
    assert_eq!(res_rl?.text, "recovered-sse");

    // 3. Mid-event truncated SSE line at EOF retries, invokes on_reset after partial output, and recovers.
    let (res_trunc, n_trunc, resets_trunc) = run_sse_sequence(vec![
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"hel\"}\n\ndata: {\"type\":\"response.output_text.del",
        ok_frame,
    ])
    .await?;
    assert_eq!(n_trunc, 2);
    assert_eq!(resets_trunc, 1);
    assert_eq!(res_trunc?.text, "recovered-sse");

    // 4. Terminal `cyber_policy` fails immediately with zero retries.
    let (res_cyber, n_cyber, _) = run_sse_sequence(vec![
        "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"cyber_policy\",\"message\":\"This content was flagged for possible cybersecurity risk.\"}}}\n\n",
        ok_frame,
    ])
    .await?;
    assert_eq!(n_cyber, 1);
    assert!(res_cyber.is_err());

    // 5. Terminal `context_length_exceeded` fails immediately with zero retries.
    let (res_ctx, n_ctx, _) = run_sse_sequence(vec![
        "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"context_length_exceeded\",\"message\":\"maximum context length exceeded\"}}}\n\n",
        ok_frame,
    ])
    .await?;
    assert_eq!(n_ctx, 1);
    assert!(res_ctx.is_err());

    Ok(())
}

#[tokio::test]
async fn retries_pre_header_connection_drop_and_preserves_diagnostic_cause() -> anyhow::Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let attempts = Arc::new(AtomicUsize::new(0));
    let seen = Arc::clone(&attempts);
    let server = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let n = seen.fetch_add(1, Ordering::Relaxed);
            if n < 2 {
                // Drop TCP connection immediately before sending HTTP response headers.
                drop(sock);
                continue;
            }
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let body = "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"recovered-tcp\"}]}]}}\n\n";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
            break;
        }
    });

    let selected = RegistryReply {
        model: Model {
            id: "tcp-drop-test".into(),
            key_epoch: "tcp-drop-test".into(),
            encrypted_key: false,
            service_id: None,
            spec: serde_json::from_value(json!({
                "name": "TCP Drop Test",
                "model": "test-model",
                "url": format!("http://{addr}/v1"),
                "wire": Wire::Responses,
                "stream": true,
            }))?,
        },
        secret: None,
        chatgpt: None,
    };
    let client = reqwest::Client::builder().no_proxy().build()?;
    let reply = super::execute_stream_request(
        &client,
        None,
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
        },
        json!({"stream": true}),
        |_| ready(Ok(())),
        |_| ready(Ok(())),
        || {},
    )
    .await?;
    server.abort();
    assert_eq!(attempts.load(Ordering::Relaxed), 3);
    assert_eq!(reply.text, "recovered-tcp");

    // Verify exhausted pre-header failure reports a concrete transport cause and is marked transient.
    let dead_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let dead_addr = dead_listener.local_addr()?;
    let dead_server = tokio::spawn(async move {
        while let Ok((sock, _)) = dead_listener.accept().await {
            drop(sock);
        }
    });
    let dead_selected = RegistryReply {
        model: Model {
            id: "tcp-dead-test".into(),
            key_epoch: "tcp-dead-test".into(),
            encrypted_key: false,
            service_id: None,
            spec: serde_json::from_value(json!({
                "name": "TCP Dead Test",
                "model": "test-model",
                "url": format!("http://{dead_addr}/v1"),
                "wire": Wire::Responses,
                "stream": true,
            }))?,
        },
        secret: None,
        chatgpt: None,
    };
    let err = super::execute_stream_request(
        &client,
        None,
        &dead_selected,
        &Prompt {
            effort: None,
            service_tier: None,
            cache_key: None,
            turn_id: None,
            instructions: "",
            history: &[],
            files: &HashMap::new(),
            tools: &[],
        },
        json!({"stream": true}),
        |_| ready(Ok(())),
        |_| ready(Ok(())),
        || {},
    )
    .await
    .err()
    .expect("permanently dropping TCP server must error");
    dead_server.abort();
    assert!(err.is_transient_transport(), "expected transient transport fault, got {err:?}");
    assert!(
        err.message.contains("before receiving HTTP response headers ("),
        "expected concrete cause suffix in error message, got: {}",
        err.message
    );
    Ok(())
}
