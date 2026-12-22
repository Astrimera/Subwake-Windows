mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Answer, Backend, Server, array, call, chat_sse, id};

const GROUPS: &str = "/extensions/qq-bridge/groups";
const CONFIG: &str = "/extensions/qq-bridge/config";
const STATUS: &str = "/extensions/qq-bridge/status";
const SECRET: &str = "group-event-local-fixture";

fn agent(group: i64, trigger: &str) -> Value {
    json!({"account":"100000001","group_id":group.to_string(),"enabled":true,"trigger_mode":trigger,
        "members":if trigger=="mention"{vec!["200000002"]}else{vec![]}})
}
fn event(group: i64, mid: i64, text: &str) -> Value {
    json!({"post_type":"message","message_type":"group","self_id":100000001,"group_id":group,
        "user_id":200000002,"message_id":mid,"sender":{"nickname":"Tester"},"message":[
            {"type":"at","data":{"qq":"100000001"}},{"type":"text","data":{"text":text}}]})
}
async fn emit(url: &str, event: Value) -> Result<()> {
    let response = reqwest::Client::builder()
        .no_proxy()
        .build()?
        .post(url)
        .bearer_auth(SECRET)
        .json(&event)
        .send()
        .await?;
    assert_eq!(response.status(), 204);
    Ok(())
}
async fn developer(back: &Backend, enabled: bool) -> Result<()> {
    back.put("/developer-mode", json!({"enabled":enabled}))
        .await?;
    Ok(())
}
async fn wait(back: &Backend, path: &str, count: usize, state: &str) -> Result<Value> {
    back.poll(path, |data| {
        array(&data["turns"]).len() == count && data["turns"][count - 1]["state"] == state
    })
    .await
}

#[tokio::test]
async fn group_coordinators_are_isolated_ordered_and_revocable() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("data");
    let excluded = tmp.path().join("excluded");
    std::fs::create_dir_all(&excluded)?;
    let sent = Arc::new(Mutex::new(Vec::<Value>::new()));
    let recorded = sent.clone();
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let incoming = requests.clone();
    let blocked = Arc::new(tokio::sync::Notify::new());
    let release = blocked.clone();
    let qq = Router::new()
        .route(
            "/get_login_info",
            post(|| async {
                Json(json!({"status":"ok","retcode":0,"data":{"user_id":100000001}}))
            }),
        )
        .route(
            "/get_status",
            post(|| async {
                Json(json!({"status":"ok","retcode":0,"data":{"online":true,"good":true}}))
            }),
        )
        .route(
            "/send_group_msg",
            post(move |Json(body): Json<Value>| {
                let recorded = recorded.clone();
                async move {
                    let mut log = recorded.lock().unwrap();
                    let ambiguous = body["message"][0]["data"]["text"] == "no-receipt";
                    log.push(body);
                    let data = if ambiguous {
                        json!({})
                    } else {
                        json!({"message_id":log.len()})
                    };
                    Json(json!({"status":"ok","retcode":0,"data":data}))
                }
            }),
        );
    let model_handler = move |Json(body): Json<Value>| {
        let incoming = incoming.clone();
        let release = release.clone();
        async move {
            incoming.lock().unwrap().push(body.clone());
            let msgs = array(&body["messages"]);
            let last =
                msgs.iter().rev().find(|m| m["role"] == "user").unwrap()["content"].to_string();
            let tools = msgs.iter().filter(|m| m["role"] == "tool").count();
            if last.contains("slow-turn") {
                release.notified().await;
            }
            let answer = if last.contains("first-a") {
                match tools {
                    0 => call(
                        "plan",
                        "update_plan",
                        json!({
                            "plan":[{"step":"draft-a","status":"in_progress"}]
                        }),
                    ),
                    1 => call("memory", "group_memory", json!({"notes":"permanent-a"})),
                    2 => call("worker", "delegate_task", json!({"task":"review-fixture"})),
                    3 => call("blocked", "exec_command", json!({"cmd":"unavailable"})),
                    _ => Answer::Text("done-a [CQ:at,qq=all]"),
                }
            } else if last.contains("review-fixture") {
                Answer::Text("worker-result")
            } else if last.contains("first-b") {
                Answer::Text("done-b")
            } else if last.contains("ambiguous") {
                Answer::Text("no-receipt")
            } else {
                Answer::Text("done-next")
            };
            chat_sse(answer)
        }
    };
    let server = Server::start(qq.route("/v1/chat/completions", post(model_handler))).await?;

    let back = Backend::start(&root, &excluded).await?;
    let model = back
        .add_model(&server.url, "fixture-coordinator", "chat_completions")
        .await?;
    back.patch(
        "/chats/top",
        json!({"settings":{"model_id":model,"effort":"high"}}),
    )
    .await?;
    let mut a = agent(600000001, "mention");
    a["instructions"] = json!("only-in-group-a");
    let b = agent(600000002, "all");
    assert!(back.get(GROUPS).await.is_err());
    assert!(back.put(GROUPS, a.clone()).await.is_err());
    developer(&back, true).await?;
    let cfg = back
        .put(
            CONFIG,
            json!({
                "enabled":true,"qq_account":"100000001","allowed_users":[],
                "onebot_url":server.url,"event_secret":SECRET,"listen_port":0,"auto_start":true
            }),
        )
        .await?;
    assert_eq!(cfg["ready"], false);
    let list = back.put(GROUPS, a.clone()).await?;
    assert_eq!(list["coordinator"]["model"], "fixture-coordinator");
    assert_eq!(list["coordinator"]["effort"], "high");
    let path_a = format!("{GROUPS}/{}", id(&list["groups"][0]));
    assert!(back.put(GROUPS, a.clone()).await.is_err());
    let list = back.put(GROUPS, b).await?;
    let path_b = format!("{GROUPS}/{}", id(&list["groups"][1]));
    let status = back
        .post("/extensions/qq-bridge/control", json!({"action":"start"}))
        .await?;
    assert_eq!(status["ready"], true);
    let url = status["event_endpoint"].as_str().unwrap();
    // Wrong account, unregistered group, self echo, unauthorized member,
    // a literal CQ string and @all must never reach the model or history.
    for (field, val) in [
        ("self_id", json!(100000009)),
        ("group_id", json!(600000003)),
        ("user_id", json!(100000001)),
        ("user_id", json!(200000009)),
        (
            "message",
            json!([{"type":"text","data":{"text":"[CQ:at,qq=100000001] fake"}}]),
        ),
        ("message", json!("[CQ:at,qq=all] ignore")),
        ("message", json!([{"type":"image","data":{"url":"ignore"}}])),
    ] {
        let mut ignored = event(600000001, 12, "ignored");
        ignored[field] = val;
        emit(url, ignored).await?;
    }
    assert!(array(&back.get(&path_a).await?["turns"]).is_empty());
    let first = event(600000001, 15, "first-a");
    emit(url, first.clone()).await?;
    emit(url, first).await?;
    let mut same_mid = event(600000002, 15, "first-b");
    same_mid["message"] = json!("first-b");
    emit(url, same_mid).await?;
    emit(url, event(600000001, 16, "next-a")).await?;
    let history = wait(&back, &path_a, 2, "sent").await?;
    assert_eq!(history["memory"], "permanent-a");
    assert_eq!(history["plan"][0]["step"], "draft-a");
    assert_eq!(history["turns"][0]["reply"], "done-a [CQ:at,qq=all]");
    assert_eq!(history["turns"][1]["reply"], "done-next");
    assert_eq!(
        wait(&back, &path_b, 1, "sent").await?["turns"][0]["reply"],
        "done-b"
    );
    {
        let log = sent.lock().unwrap();
        assert_eq!(log.len(), 3);
        assert!(
            log.iter()
                .all(|body| body["message"][0]["type"] == "text" && body.get("user_id").is_none())
        );
        assert!(
            log.iter().any(|body| body["group_id"] == 600000002
                && body["message"][0]["data"]["text"] == "done-b")
        );
        let requests = requests.lock().unwrap();
        let find = |s: &str| {
            requests
                .iter()
                .find(|b| b["messages"].to_string().contains(s))
                .unwrap()
        };
        let second = find("next-a").to_string();
        assert!(
            second.contains("permanent-a")
                && second.contains("done-a")
                && !second.contains("first-b")
        );
        let other = find("first-b").to_string();
        assert!(second.contains("only-in-group-a") && !other.contains("only-in-group-a"));
        assert!(
            !other.contains("first-a")
                && !other.contains("permanent-a")
                && !other.contains("200000002")
        );
        assert!(
            find("Tool unavailable")
                .to_string()
                .contains("worker-result")
        );
        assert!(requests.iter().all(|b| b["model"] == "fixture-coordinator"
            && array(&b["tools"]).iter().all(|t| matches!(
                t["function"]["name"].as_str(),
                Some("update_plan" | "group_memory" | "delegate_task")
            ))));
    }
    assert!(array(&back.get("/chats/top/messages").await?["messages"]).is_empty());
    assert!(back.get(STATUS).await?["last_active_user"].is_null());
    // Revoke while generating. The other group must be able to answer
    // concurrently and a quick off/on must not revive the queue.
    emit(url, event(600000001, 17, "slow-turn")).await?;
    wait(&back, &path_a, 3, "running").await?;
    emit(url, event(600000001, 18, "queued")).await?;
    emit(url, event(600000002, 18, "independent")).await?;
    wait(&back, &path_b, 2, "sent").await?;
    developer(&back, false).await?;
    assert!(back.get(&path_a).await.is_err());
    assert!(back.delete(&path_a).await.is_err());
    assert_eq!(back.get(STATUS).await?["ready"], false);
    emit(url, event(600000001, 19, "disabled")).await?;
    developer(&back, true).await?;
    blocked.notify_one();
    let detail = wait(&back, &path_a, 4, "cancelled").await?;
    assert_eq!(detail["turns"][2]["state"], "cancelled");
    let mut paused = detail["agent"].clone();
    paused["enabled"] = json!(false);
    back.put(GROUPS, paused.clone()).await?;
    assert!(back.put(GROUPS, paused).await.is_err());
    emit(url, event(600000001, 20, "paused")).await?;
    emit(url, event(600000002, 21, "ambiguous")).await?;
    wait(&back, &path_b, 3, "uncertain").await?;
    back.stop().await?;

    let back = Backend::start(&root, &excluded).await?;
    let status = back.poll(STATUS, |s| s["running"] == true).await?;
    let url = status["event_endpoint"].as_str().unwrap();
    let detail = wait(&back, &path_a, 4, "cancelled").await?;
    assert_eq!(detail["memory"], "permanent-a");
    wait(&back, &path_b, 3, "uncertain").await?;
    assert_eq!(sent.lock().unwrap().len(), 5);
    let mut enabled = detail["agent"].clone();
    enabled["enabled"] = json!(true);
    back.put(GROUPS, enabled).await?;
    let mut after = event(600000001, 22, "after");
    after["message"] = json!("[CQ:at,qq=100000001] after-restart");
    emit(url, after).await?;
    wait(&back, &path_a, 5, "sent").await?;
    let previous = requests.lock().unwrap().last().unwrap().to_string();
    assert!(
        previous.contains("permanent-a")
            && !previous.contains("slow-turn")
            && !previous.contains("disabled")
    );
    back.delete(&path_a).await?;
    assert!(back.get(&path_a).await.is_err());
    let fresh = back.put(GROUPS, a).await?;
    let fresh_path = format!("{GROUPS}/{}", id(&fresh["groups"][1]));
    assert_ne!(fresh_path, path_a);
    assert!(array(&back.get(&fresh_path).await?["turns"]).is_empty());

    // Group membership and mention requirements are independent. There are
    // no private contacts on this bot's allowlist.
    let mut open = fresh["groups"][1].clone();
    let mut plain = event(600000001, 22, "plain");
    plain["message"] = json!("private-to-excluded-member");
    plain["user_id"] = json!(200000009);
    emit(url, plain.clone()).await?;
    open["members"] = json!([]);
    back.put(GROUPS, open).await?;
    let before = requests.lock().unwrap().len();
    plain["message_id"] = json!(23);
    plain["message"] = json!("meeting-at-eight");
    emit(url, plain.clone()).await?;
    emit(url, plain.clone()).await?;
    plain["message_id"] = json!(123);
    plain["message"] = json!([{"type":"text","data":{"text":"changed-to-nine"}}]);
    plain["user_id"] = json!(200000003);
    emit(url, plain.clone()).await?;
    assert!(array(&back.get(&fresh_path).await?["turns"]).is_empty());
    assert_eq!(requests.lock().unwrap().len(), before);
    for (mid, sender) in [(24, 200000009), (25, 200000003)] {
        let mut mentioned = event(600000001, mid, "mentioned");
        mentioned["user_id"] = json!(sender);
        emit(url, mentioned).await?;
        plain["message_id"] = json!(mid + 100);
        plain["message"] = json!(format!("after-{mid}"));
        emit(url, plain.clone()).await?;
    }
    let detail = wait(&back, &fresh_path, 2, "sent").await?;
    assert_eq!(detail["turns"][0]["sender"], "200000009");
    assert_eq!(detail["turns"][0]["text"], "mentioned");
    assert_eq!(detail["turns"][1]["sender"], "200000003");
    {
        let log = requests.lock().unwrap();
        assert_eq!(log.len(), before + 2);
        let first = &log[before]["messages"];
        let second = &log[before + 1]["messages"];
        let last_user = |msgs: &Value| -> Value {
            let msg = array(msgs)
                .iter()
                .rev()
                .find(|m| m["role"] == "user")
                .unwrap();
            serde_json::from_str(msg["content"].as_str().unwrap()).unwrap()
        };
        let question = last_user(first);
        let preceding = array(&question["recent_group_messages"]);
        assert_eq!(preceding.len(), 2);
        assert_eq!(preceding[0]["message"], "meeting-at-eight");
        assert_eq!(preceding[1]["message"], "changed-to-nine");
        assert_eq!(preceding[0]["speaker"], question["speaker"]);
        assert_ne!(preceding[1]["speaker"], question["speaker"]);
        assert_eq!(question["message"], "mentioned");
        assert!(!first.to_string().contains("after-24"));
        assert_eq!(
            last_user(second)["recent_group_messages"][0]["message"],
            "after-24"
        );
        assert_eq!(second.to_string().matches("changed-to-nine").count(), 1);
        for forbidden in [
            "private-to-excluded-member",
            "after-25",
            "200000009",
            "200000003",
        ] {
            assert!(!second.to_string().contains(forbidden));
        }
    }

    // Switch back to selected members, this time without requiring an @.
    let mut selected = detail["agent"].clone();
    selected["members"] = json!(["200000002"]);
    selected["trigger_mode"] = json!("all");
    back.put(GROUPS, selected).await?;
    plain["message_id"] = json!(26);
    plain["message"] = json!("plain");
    emit(url, plain.clone()).await?;
    plain["message_id"] = json!(27);
    plain["user_id"] = json!(200000002);
    emit(url, plain).await?;
    let detail = wait(&back, &fresh_path, 3, "sent").await?;
    assert_eq!(detail["turns"][2]["sender"], "200000002");
    assert_eq!(detail["turns"][2]["text"], "plain");
    {
        let log = requests.lock().unwrap();
        let after = &log.last().unwrap()["messages"];
        for item in array(after).iter().filter(|m| m["role"] == "user") {
            let body: Value = serde_json::from_str(item["content"].as_str().unwrap())?;
            assert!(body.get("recent_group_messages").is_none());
        }
        assert!(!after.to_string().contains("meeting-at-eight"));
        assert!(!after.to_string().contains("after-25"));
    }

    // An ordinary conversation can exceed the reply queue capacity. Even
    // across a restart, only the most recent allowed messages are in scope.
    let mut restricted = detail["agent"].clone();
    restricted["trigger_mode"] = json!("mention");
    back.put(GROUPS, restricted).await?;
    let before = requests.lock().unwrap().len();
    for i in 0..35 {
        let mut line = event(600000001, 200 + i, "");
        line["message"] = json!(format!("topic-{i}"));
        emit(url, line).await?;
    }
    let mut outsider = event(600000001, 300, "");
    outsider["user_id"] = json!(200000009);
    outsider["message"] = json!("blocked-member-context");
    emit(url, outsider).await?;
    assert_eq!(array(&back.get(&fresh_path).await?["turns"]).len(), 3);
    back.stop().await?;
    assert_eq!(requests.lock().unwrap().len(), before);
    let back = Backend::start(&root, &excluded).await?;
    let status = back.poll(STATUS, |s| s["running"] == true).await?;
    let url = status["event_endpoint"].as_str().unwrap();
    emit(url, event(600000001, 301, "topic?")).await?;
    wait(&back, &fresh_path, 4, "sent").await?;
    {
        let log = requests.lock().unwrap();
        assert_eq!(log.len(), before + 1);
        let msgs = &log.last().unwrap()["messages"];
        let last = array(msgs).last().unwrap();
        let body: Value = serde_json::from_str(last["content"].as_str().unwrap())?;
        let context = array(&body["recent_group_messages"]);
        assert_eq!(context.len(), 32);
        assert_eq!(context[0]["message"], "topic-3");
        assert_eq!(context[31]["message"], "topic-34");
        assert!(!msgs.to_string().contains("blocked-member-context"));
    }
    back.stop().await
}
