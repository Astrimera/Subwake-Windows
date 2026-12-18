use super::*;
use crate::codex_mode::config::{CodexApprovalPolicy, CodexSandboxMode};
use crate::store::{
    CallStart, ChatMode, NewChat,
    regressions::{assistant, claim, fresh, prompt},
};
use axum::{Json, Router, routing::post};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

async fn exercise(
    codex: bool,
    result: &'static str,
    extra: Value,
    expected: &str,
    count: usize,
) -> anyhow::Result<()> {
    let (_temp, store) = fresh().await?;
    let chat = store
        .create_chat(NewChat {
            mode: ChatMode::Quick,
            ..Default::default()
        })
        .await?;
    store
        .submit(&chat.id, prompt("open", "print fixture"))
        .await?;
    let run = claim(&store).await?;
    store.apply_inputs(&run).await?;
    let name = if extra.get("chars").is_some() {
        "write_stdin"
    } else if codex {
        "exec_command"
    } else {
        "run_command"
    };
    assistant(&store, &run, Some(name)).await?;
    let call = store.next_call(&run).await?.unwrap();
    let seen = Arc::new(AtomicUsize::new(0));
    let calls = seen.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let url = format!("http://{}/v1", listener.local_addr()?);
    let concurrent = store.clone();
    let router=Router::new().route("/v1/chat/completions",post(move |Json(body): Json<Value>| {
        let calls=calls.clone();
        let other=concurrent.clone();
        async move {
            assert_eq!(body["model"],"overseer");
            assert!(body["tools"].is_null() || body["tools"]==json!([]));
            assert!(body.to_string().contains("echo fixture"));
            assert!(body.to_string().contains("print fixture"));
            calls.fetch_add(1,Ordering::SeqCst);
            // A reviewer must never block the SQLite writer. A policy edit
            // made while it thinks must invalidate even an allow response.
            if result=="race" {
                other.change_global_permissions(serde_json::from_value(json!({"shell":"deny"})).unwrap()).await.unwrap();
            }
            let answer=if result=="malformed" {"OK".to_owned()} else {
                json!({"decision":if result=="race" {"allow"}else{result},"reason":"fixture verdict"}).to_string()
            };
            let event=json!({"choices":[{"index":0,"delta":{"content":answer},"finish_reason":"stop"}]});
            ([(axum::http::header::CONTENT_TYPE, "text/event-stream")],format!("data: {event}\n\ndata: [DONE]\n\n"))
        }
    }));
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let reviewer = store
        .save_model(
            None,
            serde_json::from_value(json!({"spec":{
                "name":"Independent","model":"overseer","wire":"chat_completions","url":url
            }}))?,
        )
        .await?;
    let model = if result == "same" {
        &run.model_id
    } else {
        &reviewer.id
    };
    store
        .change_global_permissions(serde_json::from_value(json!({"full_access":true}))?)
        .await?;
    let shell = if name == "write_stdin" {
        "ask"
    } else {
        "allow"
    };
    let policy = store
        .change_global_permissions(serde_json::from_value(
            json!({"supervisor_model_id":model,"shell":shell}),
        )?)
        .await?;
    assert!(!policy.full_access);
    assert_eq!(policy.supervisor_model_id.as_ref(), Some(model));
    let mut args = if name == "write_stdin" {
        json!({"session_id":"fixture-session"})
    } else if codex {
        json!({"cmd":"echo fixture"})
    } else {
        json!({"command":"echo fixture"})
    };
    args.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    let outcome = if codex {
        store
            .start_codex_call(
                &run,
                &call,
                ToolAccess::Shell,
                &args,
                &CodexSandboxMode::WorkspaceWrite,
                &CodexApprovalPolicy::OnRequest,
            )
            .await?
    } else {
        store
            .start_call(&run, &call, ToolAccess::Shell, &chat.settings, &args, false)
            .await?
    };
    server.abort();
    let reviews = store.command_reviews().await?;
    let actual = match outcome {
        CallStart::Supervised => "allow",
        CallStart::Started => panic!("missing supervisor decision"),
        CallStart::Denied => "deny",
        CallStart::NeedsApproval => "ask",
        CallStart::Reload => "reload",
    };
    assert_eq!(actual, expected, "{reviews:?}");
    assert_eq!(seen.load(Ordering::SeqCst), count);
    if result != "race" {
        assert_eq!(reviews.len(), 1);
        assert_eq!(reviews[0].data["decision"], expected);
        assert!(!reviews[0].data.to_string().contains("echo fixture"));
    }
    if expected == "ask" {
        let approvals = store.approvals(true).await?;
        assert_eq!(approvals[0]["detail"]["supervision"]["decision"], "ask");
        store
            .decide(approvals[0]["id"].as_str().unwrap(), true)
            .await?;
        let resumed = claim(&store).await?;
        let pending = store.next_call(&resumed).await?.unwrap();
        let resumed = if codex {
            store
                .start_codex_call(
                    &resumed,
                    &pending,
                    ToolAccess::Shell,
                    &args,
                    &CodexSandboxMode::WorkspaceWrite,
                    &CodexApprovalPolicy::OnRequest,
                )
                .await?
        } else {
            store
                .start_call(
                    &resumed,
                    &pending,
                    ToolAccess::Shell,
                    &chat.settings,
                    &args,
                    false,
                )
                .await?
        };
        assert!(matches!(resumed, CallStart::Started));
        assert_eq!(store.command_reviews().await?.len(), 1);
    }
    Ok(())
}

#[tokio::test]
async fn native_and_codex_enforce_supervision_even_for_allowed_shell() -> anyhow::Result<()> {
    for codex in [false, true] {
        exercise(codex, "allow", json!({}), "allow", 1).await?;
        exercise(codex, "deny", json!({}), "deny", 1).await?;
        exercise(codex, "ask", json!({}), "ask", 1).await?;
    }
    Ok(())
}

#[tokio::test]
async fn never_self_approve_or_forward_sensitive_arguments() -> anyhow::Result<()> {
    exercise(false, "same", json!({}), "ask", 0).await?;
    exercise(
        true,
        "allow",
        json!({"password":"private test value"}),
        "ask",
        0,
    )
    .await?;
    exercise(false, "malformed", json!({}), "ask", 1).await?;
    exercise(
        true,
        "allow",
        json!({"sandbox_permissions":"require_escalated"}),
        "ask",
        1,
    )
    .await?;
    Ok(())
}

#[tokio::test]
async fn policy_change_during_review_wins() -> anyhow::Result<()> {
    exercise(false, "race", json!({}), "deny", 1).await
}

#[tokio::test]
async fn interactive_input_needs_a_fresh_verdict_but_polling_does_not() -> anyhow::Result<()> {
    for codex in [false, true] {
        let args = json!({"chars":"echo fixture\n"});
        assert!(matches!(
            ToolAccess::classify("write_stdin", &args, Value::Null),
            ToolAccess::Shell
        ));
        exercise(codex, "allow", args, "allow", 1).await?;
    }
    assert!(matches!(
        ToolAccess::classify("write_stdin", &json!({"chars":""}), Value::Null),
        ToolAccess::Ordinary
    ));
    Ok(())
}
