mod support;

use anyhow::Result;
use axum::{Json, Router, http::StatusCode, response::IntoResponse, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, chat_sse, id};

async fn failed_turn(backend: &Backend, chat: &str, request: &str) -> Result<(String, Value)> {
    let run = backend
        .post(
            &format!("/chats/{chat}/runs"),
            json!({"request_id":request,"input":{"text":format!("Fixture {request}")}}),
        )
        .await?;
    let path = format!("/runs/{}", id(&run));
    backend.poll(&path, |row| row["state"] == "failed").await?;
    let retry = format!("{path}/retry");
    let ticket = backend.get(&retry).await?;
    assert!(ticket["failure_seq"].is_i64(), "{ticket}");
    Ok((retry, ticket["failure_seq"].clone()))
}

async fn expired(backend: &Backend, path: &str, ticket: &Value, model: &str) -> Result<()> {
    assert_eq!(backend.get(path).await?["failure_seq"], Value::Null);
    let stale = backend
        .post(path, json!({"failure_seq":ticket,"model_id":model}))
        .await
        .unwrap_err();
    assert!(
        stale
            .to_string()
            .contains("model retry is no longer available"),
        "{stale}"
    );
    Ok(())
}

#[tokio::test]
async fn retry_is_scoped_to_one_failure_survives_restart_and_cannot_duplicate_input() -> Result<()>
{
    let log = Arc::new(Mutex::new(Vec::<Value>::new()));
    let recorded = log.clone();
    let service = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let logged = recorded.clone();
            async move {
                let success = body["model"] == "working";
                logged.lock().unwrap().push(body);
                if success {
                    chat_sse(Answer::Text("retry succeeded"))
                } else {
                    (
                        StatusCode::BAD_REQUEST,
                        Json(json!({"error":{"message":"failed once"}})),
                    )
                        .into_response()
                }
            }
        }),
    ))
    .await?;
    let dir = tempfile::tempdir()?;
    let data = dir.path().join("data");
    let home = dir.path().join("home");
    let root = dir.path().join("fixtures");
    std::fs::create_dir_all(root.join(".git"))?;
    std::fs::create_dir_all(&home)?;
    let b = Backend::start(&data, &home).await?;
    let bad = b
        .add_model(&service.url, "broken", "chat_completions")
        .await?;
    let ok = b
        .add_model(&service.url, "working", "chat_completions")
        .await?;
    let project = b
        .post("/projects", json!({"root":root,"title":"Temporary"}))
        .await?;
    let created = b.post("/chats",json!({"mode":"quick","project_id":id(&project),"settings":{"agent_mode":"codex","model_id":bad}})).await?;
    let chat = id(&created);
    let (retry, first) = failed_turn(&b, chat, "first").await?;
    b.stop().await?;
    let b = Backend::start(&data, &home).await?;
    assert_eq!(b.get(&retry).await?["failure_seq"], first);
    let body = json!({"failure_seq":first,"model_id":bad});
    let (left, right) = tokio::join!(b.post(&retry, body.clone()), b.post(&retry, body));
    assert_ne!(left.is_ok(), right.is_ok(), "{left:?} {right:?}");
    let lost = left.err().or_else(|| right.err()).unwrap();
    assert!(
        lost.to_string()
            .contains("model retry is no longer available"),
        "{lost}"
    );
    let latest = b
        .poll(&retry, |row| {
            row["failure_seq"].is_i64() && row["failure_seq"] != first
        })
        .await?;
    let old = b
        .post(&retry, json!({"failure_seq":first,"model_id":ok}))
        .await
        .unwrap_err();
    assert!(
        old.to_string()
            .contains("model retry is no longer available")
    );
    let resumed = b
        .post(
            &retry,
            json!({"failure_seq":latest["failure_seq"],"model_id":ok,"effort":"high"}),
        )
        .await?;
    let done = b
        .poll(&format!("/runs/{}", id(&resumed)), |r| {
            r["state"] == "succeeded"
        })
        .await?;
    assert_eq!(done["steps"], 1);
    assert_eq!(done["effort"], "high");
    assert_eq!(done["model_id"], ok);
    expired(&b, &retry, &latest["failure_seq"], &bad).await?;
    assert_eq!(
        array(&b.get(&format!("/chats/{chat}/runs")).await?["runs"]).len(),
        1
    );
    assert_eq!(
        array(&b.get(&format!("/chats/{chat}/messages")).await?["messages"]).len(),
        2
    );
    {
        let requests = log.lock().unwrap();
        assert_eq!(requests.len(), 3);
        for req in requests.iter() {
            assert_eq!(
                req["messages"].to_string().matches("Fixture first").count(),
                1
            );
        }
    }

    // History revisions, later turns and changes to the registered workspace
    // must all invalidate a button left open in another desktop window.
    let (a, ticket_a) = failed_turn(&b, chat, "second").await?;
    let (after, ticket_b) = failed_turn(&b, chat, "third").await?;
    expired(&b, &a, &ticket_a, &ok).await?;
    let messages = b.get(&format!("/chats/{chat}/messages")).await?;
    let seq = array(&messages["messages"]).last().unwrap()["seq"].clone();
    let status = b.get(&format!("/chats/{chat}/messages/undo")).await?;
    let point = json!({"message":seq});
    let mut body = json!({"history_revision":status["history_revision"],"range":{"between":{"start":point,"end":point}}});
    let delete = format!("/chats/{chat}/messages/delete");
    let preview = b.post(&delete, body.clone()).await?;
    body["confirmation"] = preview["confirmation"].clone();
    b.post(&delete, body).await?;
    expired(&b, &after, &ticket_b, &ok).await?;
    let (last, ticket_c) = failed_turn(&b, chat, "fourth").await?;
    let moved = dir.path().join("moved");
    std::fs::create_dir_all(&moved)?;
    b.put(
        &format!("/projects/{}/root", id(&project)),
        json!({"root":moved,"previous_root":project["root"]}),
    )
    .await?;
    expired(&b, &last, &ticket_c, &ok).await?;
    b.stop().await
}
