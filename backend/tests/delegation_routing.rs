mod support;

use anyhow::Result;
use axum::{Json, Router, http::StatusCode, response::IntoResponse, routing::post};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, call, chat_sse, id};

#[tokio::test]
async fn agent_dispatch_diagnoses_failures_and_keeps_subscription_guidance_advisory() -> Result<()>
{
    let routes = Arc::new(Mutex::new(HashMap::<String, String>::new()));
    let issued = Arc::new(Mutex::new(HashSet::new()));
    let hits = Arc::new(Mutex::new(HashMap::<String, usize>::new()));
    let guidance = Arc::new(Mutex::new(HashMap::<String, String>::new()));
    let billing_repaired = Arc::new(AtomicBool::new(false));
    let server = Server::start(Router::new().route("/v1/chat/completions", post({
        let routes = routes.clone();
        let hits = hits.clone();
        let guidance = guidance.clone();
        let billing_repaired = billing_repaired.clone();
        move |Json(body): Json<Value>| {
            let routes = routes.clone();
            let issued = issued.clone();
            let hits = hits.clone();
            let guidance = guidance.clone();
            let billing_repaired = billing_repaired.clone();
            async move {
                let model = body["model"].as_str().unwrap();
                let count = {
                    let mut counts = hits.lock().unwrap();
                    let count = counts.entry(model.to_owned()).or_default();
                    *count += 1;
                    *count
                };
                match model {
                    "billing-fixture" if !billing_repaired.load(Ordering::Relaxed) => return (StatusCode::TOO_MANY_REQUESTS,
                        Json(json!({"error":{"code":"insufficient_quota","message":"not for display"}}))).into_response(),
                    "forbidden-fixture" => return StatusCode::FORBIDDEN.into_response(),
                    "transient-fixture" if count == 1 => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
                    _ => {}
                }
                let messages = array(&body["messages"]);
                let guide = messages[0]["content"].as_str().unwrap_or_default();
                if !guide.contains("Global Coordinator") {
                    return chat_sse(Answer::Text("Worker finished."));
                }
                let user = messages.iter().rev()
                    .filter(|item| item["role"] == "user")
                    .filter_map(|item| item["content"].as_str())
                    .find(|text| text.contains("CASE-"))
                    .unwrap_or("");
                let (tag, model, slots) = if user.contains("CASE-BILLING-REPAIRED") {
                    ("billing-repaired", "billing-fixture", 1)
                } else if user.contains("CASE-BILLING-AGAIN") {
                    ("billing-again", "billing-fixture", 1)
                } else if user.contains("CASE-BILLING") {
                    ("billing", "billing-fixture", 1)
                } else if user.contains("CASE-FORBIDDEN") {
                    ("forbidden", "forbidden-fixture", 1)
                } else if user.contains("CASE-TRANSIENT") {
                    ("transient", "transient-fixture", 1)
                } else if user.contains("CASE-PLUS") {
                    ("plus", "gpt-6.2-astra", 2)
                } else if user.contains("CASE-PRO") {
                    ("pro", "gpt-6.2-astra", 2)
                } else if user.contains("CASE-EXPLICIT") {
                    ("explicit", "gpt-6.2-astra", 1)
                } else {
                    return chat_sse(Answer::Text("Acknowledged."));
                };
                guidance.lock().unwrap().entry(tag.to_owned()).or_insert_with(|| guide.to_owned());
                let mut dispatches = issued.lock().unwrap();
                for slot in 1..=slots {
                    let key = format!("{tag}-{slot}");
                    if dispatches.insert(key.clone()) {
                        let route = routes.lock().unwrap()[model].clone();
                        let effort = (model == "gpt-6.2-astra").then_some("xhigh");
                        let call_id = match (tag, slot) {
                            ("plus", 1) => "plus-first", ("plus", _) => "plus-second",
                            ("pro", 1) => "pro-first", ("pro", _) => "pro-second",
                            ("billing", _) => "billing-first", ("billing-again", _) => "billing-second",
                            ("billing-repaired", _) => "billing-repaired",
                            ("forbidden", _) => "forbidden-first",
                            ("transient", _) => "transient-first",
                            _ => "explicit-first",
                        };
                        return chat_sse(call(call_id, "spawn_agent", json!({
                            "title": key, "brief": "Write a one-line inventory summary.",
                            "model_id": route, "effort": effort, "model_intensity": "max",
                        })));
                    }
                }
                chat_sse(Answer::Text("Dispatch complete."))
            }
        }
    }))).await?;
    let temp = tempfile::tempdir()?;
    let data = temp.path().join("data");
    let backend = Backend::start(&data, &temp.path().join("empty")).await?;
    for name in [
        "ordinary-fixture",
        "gpt-6.2-astra",
        "billing-fixture",
        "forbidden-fixture",
        "transient-fixture",
    ] {
        let model = backend.post("/models", json!({"spec":{
            "name":name,"model":name,"url":format!("{}/v1",server.url),"wire":"chat_completions",
            "efforts":["low","medium","high","xhigh"],
        }})).await?;
        routes
            .lock()
            .unwrap()
            .insert(name.to_owned(), id(&model).to_owned());
    }
    let (ordinary, astra) = {
        let routes = routes.lock().unwrap();
        (
            routes["ordinary-fixture"].clone(),
            routes["gpt-6.2-astra"].clone(),
        )
    };
    backend
        .patch(
            "/chats/top",
            json!({"settings":{"model_id":ordinary,"model_intensity":"balanced"}}),
        )
        .await?;
    backend
        .put(
            "/model-preferences",
            json!({"preferences":[ordinary,null,null,null,null]}),
        )
        .await?;

    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(data.join("subwake.sqlite3")),
    )
    .await?;
    sqlx::query("INSERT INTO chatgpt_accounts(id,account_id,plan_type,source,tokens,expires_at,created_at,updated_at,is_active)
        VALUES('fixture','fixture','plus','oauth',X'00',0,1,1,1)").execute(&db).await?;

    async fn submit(backend: &Backend, key: &str, text: &str) -> Result<()> {
        let root = backend
            .post(
                "/chats/top/runs",
                json!({"request_id":key,"input":{"text":text}}),
            )
            .await?;
        let finished = backend
            .poll(&format!("/runs/{}", id(&root)), |run| {
                matches!(run["state"].as_str(), Some("succeeded" | "failed"))
            })
            .await?;
        assert_eq!(finished["state"], "succeeded", "{finished}");
        Ok(())
    }
    async fn task(backend: &Backend, name: &str) -> Result<Value> {
        let result = backend
            .poll("/tasks", |value| {
                array(&value["tasks"]).iter().any(|row| {
                    row["spec"]["title"] == name
                        && matches!(row["run_state"].as_str(), Some("succeeded" | "failed"))
                })
            })
            .await?;
        Ok(array(&result["tasks"])
            .iter()
            .find(|row| row["spec"]["title"] == name)
            .unwrap()
            .clone())
    }
    async fn status(backend: &Backend, task: &Value) -> Result<Value> {
        backend
            .get(&format!(
                "/runs/{}",
                task["active_run_id"].as_str().unwrap()
            ))
            .await
    }

    submit(&backend, "plus", "CASE-PLUS").await?;
    for name in ["plus-1", "plus-2"] {
        let child = task(&backend, name).await?;
        assert_eq!(child["spec"]["model_intensity"], "max");
        assert_eq!(child["run_model_id"], astra);
        assert_eq!(child["run_effort"], "xhigh");
    }
    sqlx::query("UPDATE chatgpt_accounts SET plan_type='pro' WHERE id='fixture'")
        .execute(&db)
        .await?;
    submit(
        &backend,
        "pro",
        "请并行派两个 Astra 子代理，思考等级用 xhigh。CASE-PRO",
    )
    .await?;
    for name in ["pro-1", "pro-2"] {
        let child = task(&backend, name).await?;
        assert_eq!(child["run_model_id"], astra);
        assert_eq!(child["run_effort"], "xhigh");
    }
    {
        let guidance = guidance.lock().unwrap();
        assert!(guidance["plus"].contains("Active ChatGPT subscription: plus"));
        assert!(guidance["plus"].contains("usually save premium models"));
        assert!(guidance["pro"].contains("Active ChatGPT subscription: pro"));
        assert!(
            guidance["pro"]
                .contains("requests for multiple premium subagents at Balanced intensity")
        );
    }
    sqlx::query("UPDATE chatgpt_accounts SET plan_type='plus' WHERE id='fixture'")
        .execute(&db)
        .await?;
    submit(&backend, "explicit", "请用 Astra 做子代理。CASE-EXPLICIT").await?;
    assert_eq!(task(&backend, "explicit-1").await?["run_model_id"], astra);

    submit(&backend, "billing", "CASE-BILLING").await?;
    let billing_task = task(&backend, "billing-1").await?;
    let billed = status(&backend, &billing_task).await?;
    let error = billed["error"].as_str().unwrap();
    assert!(
        error.contains("billing") && !error.contains("not for display"),
        "{error}"
    );
    submit(&backend, "billing-again", "CASE-BILLING-AGAIN").await?;
    let all = backend.get("/tasks").await?;
    assert!(
        !array(&all["tasks"])
            .iter()
            .any(|child| child["spec"]["title"] == "billing-again-1")
    );
    assert_eq!(hits.lock().unwrap().get("billing-fixture"), Some(&1));
    let history = backend.get("/chats/top/messages").await?.to_string();
    assert!(history.contains("model_route_cooling") && history.contains("Restore billing"));
    billing_repaired.store(true, Ordering::Relaxed);
    let repaired = backend.post(&format!("/tasks/{}/continue", id(&billing_task)),
        json!({"request_id":"manual-retry-after-repair","input":{"text":"The account was topped up. Retry."}})).await?;
    let fixed = backend
        .poll(
            &format!("/runs/{}", repaired["active_run_id"].as_str().unwrap()),
            |run| matches!(run["state"].as_str(), Some("succeeded" | "failed")),
        )
        .await?;
    assert_eq!(fixed["state"], "succeeded", "{fixed}");
    submit(&backend, "billing-repaired", "CASE-BILLING-REPAIRED").await?;
    assert_eq!(
        task(&backend, "billing-repaired-1").await?["run_state"],
        "succeeded"
    );
    assert_eq!(hits.lock().unwrap().get("billing-fixture"), Some(&3));
    submit(&backend, "forbidden", "CASE-FORBIDDEN").await?;
    let forbidden = status(&backend, &task(&backend, "forbidden-1").await?).await?;
    assert!(
        forbidden["error"]
            .as_str()
            .unwrap()
            .contains("denied access")
    );
    assert_eq!(hits.lock().unwrap().get("forbidden-fixture"), Some(&1));
    submit(&backend, "transient", "CASE-TRANSIENT").await?;
    assert_eq!(
        task(&backend, "transient-1").await?["run_state"],
        "succeeded"
    );
    assert_eq!(hits.lock().unwrap().get("transient-fixture"), Some(&2));
    db.close().await;
    backend.stop().await?;
    Ok(())
}
