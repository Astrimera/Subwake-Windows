mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

const QUESTION: &str = "请选择这次演练的环境，或者填写自定义环境名";
const CHOICE: &str = "staging-only-7ED4C9";
const CONTINUE: &str = "按刚才选的继续";
const NEW_TOPIC: &str = "换个话题，介绍一下月食的成因";

#[tokio::test]
async fn coordinator_restores_confirmed_choice_for_continuation_only() -> Result<()> {
    // The marker is entered only on the card, never printed in the prompt,
    // suggested options or assistant replies. Inspect the actual HTTP bodies.
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let recorded = requests.clone();
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let recorded = recorded.clone();
            async move {
                let mut requests = recorded.lock().unwrap();
                requests.push(body);
                match requests.len() {
                    1 => chat_sse(call(
                        "pick-environment",
                        "ask_user",
                        json!({"mode":"ask", "text":QUESTION, "options":["本地","演示区"]}),
                    )),
                    2 => chat_sse(Answer::Text("收到")),
                    3 => chat_sse(Answer::Text("已继续。")),
                    _ => chat_sse(Answer::Text("月食发生在地球遮挡太阳照向月球的光时。")),
                }
            }
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("home")).await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    backend
        .put(
            "/agent-architecture",
            json!({"architecture":"codex","compact_after_tokens":128000,"retain_recent_tokens":64000}),
        )
        .await?;
    let model = backend
        .add_model(&provider.url, "coordinator", "chat_completions")
        .await?;
    let permissions = backend.get("/permissions").await?;
    let run = backend
        .post(
            "/chats/top/runs",
            json!({"request_id":"choose","model_id":model,"input":{"text":"我想选择一个演练环境"}}),
        )
        .await?;
    let run_path = format!("/runs/{}", id(&run));
    backend
        .poll(&run_path, |r| r["state"] == "waiting_approval")
        .await?;
    let approvals = backend.get("/approvals?pending_only=true").await?;
    let cards = array(&approvals["approvals"]);
    assert_eq!(cards.len(), 1);
    let card = &cards[0];
    assert_eq!(card["run_id"], id(&run));
    assert_eq!(card["detail"]["kind"], "question");
    assert_eq!(card["detail"]["question"], QUESTION);
    backend
        .post(
            &format!("/approvals/{}/resolve", id(card)),
            json!({"decision":"answer","answer":CHOICE}),
        )
        .await?;
    backend
        .poll(&run_path, |r| r["state"] == "succeeded")
        .await?;

    let transcript = backend.get("/chats/top/messages").await?;
    let rows = array(&transcript["messages"]);
    let question = rows
        .iter()
        .find(|r| r["item"]["calls"][0]["id"] == "pick-environment")
        .expect("recorded question invocation");
    let answer = rows
        .iter()
        .find(|r| r["item"]["call_id"] == "pick-environment")
        .expect("recorded answer tool result");
    assert_eq!(answer["item"]["output"]["answer"], CHOICE);

    for (key, text) in [("continue", CONTINUE), ("other", NEW_TOPIC)] {
        let turn = backend
            .post(
                "/chats/top/runs",
                json!({"request_id":key,"model_id":model,"input":{"text":text}}),
            )
            .await?;
        backend
            .poll(&format!("/runs/{}", id(&turn)), |r| {
                r["state"] == "succeeded"
            })
            .await?;
    }
    assert_eq!(backend.get("/permissions").await?, permissions);
    assert!(array(&backend.get("/approvals?pending_only=true").await?["approvals"]).is_empty());
    backend.stop().await?;

    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 4);
    assert!(!requests[0].to_string().contains(CHOICE));
    let (call_id, output) = last_chat_tool(&requests[1]).expect("in-run answer result");
    assert_eq!(call_id, "pick-environment");
    assert_eq!(output["answer"], CHOICE);
    assert_eq!(requests[1].to_string().matches(CHOICE).count(), 1);

    // In the next run only one advisory user-role message has the answer.
    // In particular neither an old tool invocation nor elevated instructions
    // should contain it, and the new user request must follow the reference.
    let resumed = &requests[2];
    let messages = array(&resumed["messages"]);
    assert_eq!(resumed.to_string().matches(CHOICE).count(), 1);
    assert!(last_chat_tool(resumed).is_none());
    let index = messages
        .iter()
        .position(|m| m["content"].as_str().is_some_and(|s| s.contains(CHOICE)))
        .expect("confirmed choice must survive an explicit continuation");
    let reference = &messages[index];
    assert_eq!(reference["role"], "user");
    let content = reference["content"].as_str().unwrap();
    assert!(content.starts_with("<reference_context_update authority=\"advisory_only\">"));
    assert!(content.contains("never permission"));
    let source: Value =
        serde_json::from_str(content.lines().find(|line| line.starts_with('{')).unwrap())?;
    assert_eq!(source["question_seq"], question["seq"]);
    assert_eq!(source["answer_seq"], answer["seq"]);
    assert_eq!(source["question"], QUESTION);
    assert_eq!(source["answer"], CHOICE);
    assert!(
        messages[index + 1..]
            .iter()
            .any(|m| m["role"] == "user" && m["content"] == CONTINUE)
    );

    assert!(requests[3].to_string().contains(NEW_TOPIC));
    assert!(!requests[3].to_string().contains(CHOICE));
    Ok(())
}

#[tokio::test]
async fn suspended_coordinator_returns_to_its_own_plan_after_a_new_user_turn() -> Result<()> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use support::responses_sse;
    use tokio::sync::Notify;
    let temp = tempfile::tempdir()?;
    let release = Arc::new(Notify::new());
    let signal = release.clone();
    let deliveries = Arc::new(AtomicUsize::new(0));
    let received = deliveries.clone();
    let worker = Server::start(Router::new().route(
        "/v1/responses",
        post(move || {
            let signal = signal.clone();
            let first = received.fetch_add(1, Ordering::SeqCst) == 0;
            async move {
                if first {
                    signal.notified().await;
                }
                responses_sse(Answer::Text("WORKER_A_VERIFIED"))
            }
        }),
    ))
    .await?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("home")).await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    backend.put("/agent-architecture",json!({"architecture":"codex","compact_after_tokens":32768,"retain_recent_tokens":8192})).await?;
    let project = temp.path().join("fixture");
    std::fs::create_dir_all(project.join(".git"))?;
    let p = backend
        .post(
            "/projects",
            json!({"root":project.to_string_lossy(),"title":"Fixture"}),
        )
        .await?;
    let worker_id = backend
        .add_model(&worker.url, "worker", "responses")
        .await?;
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let recorded = requests.clone();
    let boss = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let recorded = recorded.clone();
            let task = json!({"project_id":id(&p),"model_id":worker_id});
            async move {
                let mut captured = recorded.lock().unwrap();
                captured.push(body);
                chat_sse(match captured.len() {
                    1 => call(
                        "plan-a",
                        "update_plan",
                        json!({"plan":[{"step":"A_CHECK_DIFF","status":"in_progress"}]}),
                    ),
                    2 => call("handoff-a", "follow_up_chat", task),
                    3 => Answer::Text("Waiting on the project."),
                    4 => call(
                        "plan-b",
                        "update_plan",
                        json!({"plan":[{"step":"B_UNRELATED_PLAN","status":"pending"}]}),
                    ),
                    5 => Answer::Text("Understood."),
                    // Simulate a model mistakenly treating the report as a fresh order.
                    6 => call("attempted-replay", "follow_up_chat", task),
                    _ => Answer::Text("Showing the diff only."),
                })
            }
        }),
    ))
    .await?;
    let model = backend
        .add_model(&boss.url, "coordinator", "chat_completions")
        .await?;
    backend
        .patch("/chats/top", json!({"settings":{"model_id":model}}))
        .await?;
    let a = backend
        .post(
            "/chats/top/runs",
            json!({"request_id":"task-a","input":{"text":"A_ORIGINAL publish the project"}}),
        )
        .await?;
    let run_path = format!("/runs/{}", id(&a));
    backend
        .poll(&run_path, |r| r["state"] == "waiting_workers")
        .await?;
    let b=backend.post("/chats/top/runs",json!({"request_id":"task-b","input":{"text":"B_AMENDMENT do not publish A, only show the diff"}})).await?;
    let b_result = backend
        .poll(&format!("/runs/{}", id(&b)), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(b_result["state"], "succeeded");
    release.notify_one();
    backend
        .poll(&run_path, |r| r["state"] == "succeeded")
        .await?;
    backend.stop().await?;
    let captures = requests.lock().unwrap();
    assert_eq!(deliveries.load(Ordering::SeqCst), 1);
    assert_eq!(captures.len(), 7);
    let (replay_id, replay) = last_chat_tool(&captures[6]).expect("replay result");
    assert_eq!(replay_id, "attempted-replay");
    assert_eq!(replay["ok"], false, "{replay}");
    assert!(
        replay.to_string().contains("no new user request"),
        "{replay}"
    );
    let at_b = captures[3]["messages"].to_string();
    assert!(!at_b.contains("A_CHECK_DIFF"));
    assert!(
        captures[4]["messages"]
            .to_string()
            .contains("B_UNRELATED_PLAN")
    );
    let resumed = &captures[5]["messages"];
    let all = resumed.to_string();
    assert!(!all.contains("B_UNRELATED_PLAN"));
    assert!(all.contains("This task resumed on a worker report"));
    assert!(array(resumed).iter().any(|m| m["role"] == "user"
        && m.to_string().contains("[active_plan]")
        && m.to_string().contains("A_CHECK_DIFF")));
    let original = all.find("A_ORIGINAL").unwrap();
    let amendment = all.find("B_AMENDMENT").unwrap();
    let result = all.find("WORKER_A_VERIFIED").unwrap();
    assert!(original < amendment && amendment < result);
    Ok(())
}

#[tokio::test]
async fn new_input_during_generation_prevents_an_obsolete_plan_write() -> Result<()> {
    use tokio::sync::Notify;
    let waiting = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let recorded = requests.clone();
    let pending = waiting.clone();
    let respond = release.clone();
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let start = pending.clone();
            let ready = respond.clone();
            let recorded = recorded.clone();
            async move {
                let first = {
                    let mut capture = recorded.lock().unwrap();
                    capture.push(body);
                    capture.len() == 1
                };
                if first {
                    start.notify_one();
                    ready.notified().await;
                    chat_sse(call(
                        "old-plan",
                        "update_plan",
                        json!({
                        "plan":[{"step":"obsolete action","status":"pending"}]}),
                    ))
                } else {
                    chat_sse(Answer::Text("Keeping this read only."))
                }
            }
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("home")).await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    backend.put("/agent-architecture",json!({"architecture":"codex","compact_after_tokens":32768,"retain_recent_tokens":8192})).await?;
    let model = backend
        .add_model(&provider.url, "coordinator", "chat_completions")
        .await?;
    let run = backend
        .post(
            "/chats/top/runs",
            json!({"request_id":"opening","model_id":model,"input":{"text":"Save my plan"}}),
        )
        .await?;
    tokio::time::timeout(std::time::Duration::from_secs(8), waiting.notified()).await?;
    let path = format!("/runs/{}", id(&run));
    backend
        .post(
            &format!("{path}/steer"),
            json!({"request_id":"correction","input":{"text":"SHOW_ONLY no changes"}}),
        )
        .await?;
    release.notify_one();
    backend.poll(&path, |r| r["state"] == "succeeded").await?;
    assert!(backend.get("/chats/top/plan").await?["plan"].is_null());
    backend.stop().await?;
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let (call_id, out) = last_chat_tool(&requests[1]).unwrap();
    assert_eq!(call_id, "old-plan");
    assert_eq!(out["skipped"], true);
    assert_eq!(out["reason"], "new_user_input");
    let messages = array(&requests[1]["messages"]);
    assert!(messages.last().unwrap().to_string().contains("SHOW_ONLY"));
    assert_eq!(
        messages
            .iter()
            .filter(|m| m["tool_call_id"] == "old-plan")
            .count(),
        1
    );
    Ok(())
}
