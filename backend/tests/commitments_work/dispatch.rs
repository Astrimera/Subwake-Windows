use super::support::{
    Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool, responses_sse,
};
use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

const REPORT: &str = "PROJECT_REPORT_FIXTURE 已检查桌面包，版本一致。";

#[tokio::test]
async fn bound_project_report_does_not_verify_a_claim_or_wake_the_coordinator() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let workspace = root.join("project");
    std::fs::create_dir_all(workspace.join(".git"))?;
    let b = Backend::start(&root.join("data"), &root.join("home")).await?;
    b.put("/summary-settings", json!({"automatic":false}))
        .await?;
    b.put("/memory/dream-settings", json!({"enabled":false}))
        .await?;
    b.put(
        "/agent-architecture",
        json!({"architecture":"codex","compact_after_tokens":32768,"retain_recent_tokens":8192}),
    )
    .await?;
    let project = b
        .post("/projects", json!({"title":"Desktop","root":workspace}))
        .await?;

    // Let the coordinator finish its answer before the lightweight project task reports.
    // An unbound follow_up_chat normally resumes the coordinator at this point.
    let release = Arc::new(Notify::new());
    let worker_release = release.clone();
    let worker = Server::start(Router::new().route(
        "/v1/responses",
        post(move || {
            let gate = worker_release.clone();
            async move {
                gate.notified().await;
                responses_sse(Answer::Text(REPORT))
            }
        }),
    ))
    .await?;
    let worker_id = b.add_model(&worker.url, "worker", "responses").await?;
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let recorded = requests.clone();
    let top = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let recorded = recorded.clone();
            let mut handoff = json!({
                "project_id": id(&project), "model_id": worker_id,
                "text":"只读检查桌面包版本并给出依据。", "forward_user_message":false
            });
            async move {
                let mut history = recorded.lock().unwrap();
                history.push(body);
                chat_sse(match history.len() {
                    1 => call(
                        "create-work",
                        "manage_commitment",
                        json!({
                            "action":"create","kind":"work","title":"检查桌面包",
                            "scope_id":handoff["project_id"],
                            "criteria":"读到实际桌面包的版本记录","criteria_mode":"verified",
                            "notify_policy":"exceptions","required":["desktop"]
                        }),
                    ),
                    2 => {
                        let (_, out) = last_chat_tool(&history[1]).expect("creation receipt");
                        let work = &out["commitment"];
                        handoff["commitment"] = json!({
                            "cid":work["id"], "bound_rev":work["rev"],
                            "change_seq":work["change_seq"],"dispatch_id":"desktop"
                        });
                        call("handoff", "follow_up_chat", handoff)
                    }
                    _ => Answer::Text("等待核验依据。"),
                })
            }
        }),
    ))
    .await?;
    let model = b
        .add_model(&top.url, "coordinator", "chat_completions")
        .await?;
    b.patch("/chats/top", json!({"settings":{"model_id":model}}))
        .await?;
    let notices = b.get("/notices").await?;
    let run = b
        .post(
            "/chats/top/runs",
            json!({
                "request_id":"check-desktop",
                "input":{"text":"请项目助手跟进桌面包版本，只在出错时提醒我。"}
            }),
        )
        .await?;
    let path = format!("/runs/{}", id(&run));
    b.poll(&path, |v| {
        matches!(
            v["state"].as_str(),
            Some("succeeded" | "waiting_workers" | "failed")
        )
    })
    .await?;
    let (work, sent) = {
        let history = requests.lock().unwrap();
        assert_eq!(history.len(), 3);
        assert!(array(&history[0]["tools"]).iter().any(|tool| {
            let f = &tool["function"];
            f["name"] == "follow_up_chat" && f["parameters"]["properties"]["commitment"].is_object()
        }));
        let (create_id, created) = last_chat_tool(&history[1]).unwrap();
        assert_eq!(create_id, "create-work");
        assert_eq!(created["ok"], true, "{created}");
        let (call_id, sent) = last_chat_tool(&history[2]).unwrap();
        assert_eq!(call_id, "handoff");
        assert_eq!(sent["ok"], true, "{sent}");
        (created["commitment"].clone(), sent)
    };
    let bound = &sent["commitment"];
    assert_eq!(bound["cid"], id(&work));
    assert_eq!(bound["bound_rev"], work["rev"]);
    assert_eq!(bound["dispatch_id"], "desktop");
    let chat = sent["chat_id"].as_str().unwrap();
    let task = sent["task_id"].as_str().unwrap();
    let inputs = b.get(&format!("/chats/{chat}/inputs")).await?;
    assert!(
        array(&inputs["inputs"])
            .iter()
            .any(|i| { i["seq"] == bound["target_input_seq"] && i["run_id"] == sent["run_id"] }),
        "{inputs}"
    );

    release.notify_one();
    let detail = b
        .poll(&format!("/commitments/{}", id(&work)), |v| {
            v["dispatches"][0]["verdict"] == "reported"
        })
        .await?;
    b.poll(&path, |v| v["state"] == "succeeded").await?;
    let slot = &detail["dispatches"][0];
    assert_eq!(slot["dispatch_id"], "desktop");
    assert_eq!(slot["target_chat_id"], chat);
    assert_eq!(slot["target_run_id"], sent["run_id"]);
    assert_eq!(slot["task_id"], task);
    assert_eq!(slot["evidence_kind"], "report");
    assert_eq!(detail["state"], "waiting");
    assert_eq!(detail["scope_id"], work["scope_id"]);
    assert_eq!(
        b.get(&format!("/tasks/{task}")).await?["task"]["state"],
        "completed"
    );
    assert!(
        b.get(&format!("/chats/{chat}/messages"))
            .await?
            .to_string()
            .contains(REPORT)
    );

    // A task can be complete while its assertion remains unverified. The report
    // must not also be queued as a new top input, message or user notification.
    assert_eq!(
        b.get("/commitment-deliveries").await?["deliveries"],
        json!([])
    );
    assert_eq!(b.get("/notices").await?, notices);
    assert_eq!(array(&b.get("/chats/top/inputs").await?["inputs"]).len(), 1);
    assert_eq!(array(&b.get("/chats/top/runs").await?["runs"]).len(), 1);
    assert!(
        !b.get("/chats/top/messages")
            .await?
            .to_string()
            .contains(REPORT)
    );
    b.stop().await?;
    assert_eq!(requests.lock().unwrap().len(), 3);
    Ok(())
}
