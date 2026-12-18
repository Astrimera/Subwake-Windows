mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

const WORKER_REPLY: &str = "Read the fixture from the registered workspace.";
const DONE: &str = "Verified the empty workspace through a worker.";

#[tokio::test]
async fn removing_project_persists_and_readding_preserves_history_and_files() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let data = temp.path().join("data");
    let unused = temp.path().join("unused");
    let root = temp.path().join("workspace");
    tokio::fs::create_dir(&root).await?;
    let file = root.join("keep.txt");
    tokio::fs::write(&file, "keep").await?;
    let backend = Backend::start(&data, &unused).await?;
    let project = backend
        .post("/projects", json!({"title":"Fixture","root":root}))
        .await?;
    let project_id = id(&project);
    let chat = backend
        .post("/chats", json!({"project_id":project_id}))
        .await?;
    let project_path = format!("/projects/{project_id}");
    let remove = || backend.client.delete(format!("{}{project_path}", backend.url))
        .bearer_auth(&backend.token);
    let stale = remove().json(&json!({"previous_root":"stale"})).send().await?;
    assert_eq!(stale.status(), 409);
    let incomplete = remove().json(&json!({})).send().await?;
    assert_eq!(incomplete.status(), 400);
    assert_eq!(array(&backend.get("/projects").await?["projects"]).len(), 1);
    // Keep retries from older clients without a request body working too.
    for request in [remove().json(&json!({"previous_root":project["root"]})), remove()] {
        let response = request
            .send()
            .await?;
        assert_eq!(response.error_for_status()?.json::<Value>().await?["ok"], true);
    }
    assert!(array(&backend.get("/projects").await?["projects"]).is_empty());
    backend.stop().await?;

    let backend = Backend::start(&data, &unused).await?;
    assert!(array(&backend.get("/projects").await?["projects"]).is_empty());
    assert_eq!(
        backend.get(&format!("/chats/{}", id(&chat))).await?["project_id"],
        project_id
    );
    assert_eq!(tokio::fs::read_to_string(file).await?, "keep");
    let restored = backend
        .post("/projects", json!({"title":"Fixture","root":root}))
        .await?;
    assert_eq!(restored["id"], project_id);
    assert_eq!(restored["manager_chat_id"], chat["id"]);
    assert_eq!(backend.delete(&project_path).await?["ok"], true);
    assert!(array(&backend.get("/projects").await?["projects"]).is_empty());
    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn older_model_selected_project_needs_consent_before_workspace_access() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let data = temp.path().join("data");
    let project_path = temp.path().join("workspace");
    tokio::fs::create_dir(&data).await?;
    tokio::fs::create_dir(&project_path).await?;
    tokio::fs::write(project_path.join("AGENTS.md"), "fixture instructions").await?;
    let project_path = dunce::canonicalize(project_path)?;
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(data.join("subwake.sqlite3"))
        .create_if_missing(true);
    let pool = sqlx::sqlite::SqlitePoolOptions::new().connect_with(options).await?;
    sqlx::raw_sql(include_str!("../src/store/schema.sql")).execute(&pool).await?;
    sqlx::query("INSERT INTO projects(id,title,root) VALUES('prior','Fixture',?)")
        .bind(project_path.to_str().unwrap()).execute(&pool).await?;
    sqlx::raw_sql(r#"
        PRAGMA user_version=2;
        INSERT INTO events(kind,run_id,data,created_at)
        VALUES('project.saved','prior-run','{"project_id":"prior"}',1);
    "#).execute(&pool).await?;
    pool.close().await;

    let backend = Backend::start(&data, &temp.path().join("unused")).await?;
    assert_eq!(backend.get("/projects").await?["projects"][0]["workspace_trusted"], false);
    let result = backend.client.get(format!("{}/projects/prior/context", backend.url))
        .bearer_auth(&backend.token).send().await?;
    assert_eq!(result.status(), 409);
    let confirmed = backend.post("/projects", json!({"title":"Fixture","root":project_path})).await?;
    assert_eq!(confirmed["id"], "prior");
    assert_eq!(confirmed["workspace_trusted"], true);
    assert_eq!(backend.get("/projects/prior/context").await?["instructions"][0]["text"], "fixture instructions");
    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn coordinator_finds_and_dispatches_to_registered_projects_without_chats() -> Result<()> {
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move { chat_sse(answer(&body)) }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("bare-workspace");
    tokio::fs::create_dir(&root).await?;
    tokio::fs::write(root.join("fixture.txt"), "expected workspace content").await?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    backend
        .add_model(&provider.url, "fixture", "chat_completions")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let project = backend
        .post("/projects", json!({"title":"Empty project","root":root}))
        .await?;
    let chat_list = format!("/chats?project={}", id(&project));
    let chats = backend.get(&chat_list).await?;
    assert!(array(&chats["chats"]).is_empty());

    for folder in ["other-one", "other-two"] {
        let dir = temp.path().join(folder);
        tokio::fs::create_dir(&dir).await?;
        backend
            .post("/projects", json!({"title":"Shared project","root":dir}))
            .await?;
    }
    let ambiguous = backend
        .client
        .post(format!("{}/chats/top/tasks", backend.url))
        .bearer_auth(&backend.token)
        .json(
            &json!({"request_id":"ambiguous","project_id":"Shared project",
            "title":"Check","brief":"Read the workspace"}),
        )
        .send()
        .await?;
    assert_eq!(ambiguous.status(), 409);

    let run = backend
        .post(
            "/chats/top/runs",
            json!({"request_id":"dispatch",
        "input":{"text":"Find bare-workspace and read the fixture"}}),
        )
        .await?;
    let finished = backend
        .poll(&format!("/runs/{}", id(&run)), |v| {
            v["state"] == "failed" || v["state"] == "succeeded"
        })
        .await?;
    assert_eq!(finished["state"], "succeeded", "{finished}");
    let tasks = backend.get("/tasks?chat_id=top").await?;
    assert_eq!(array(&tasks["tasks"]).len(), 1);
    let task = &tasks["tasks"][0];
    assert_eq!(task["spec"]["project_id"], id(&project));
    assert_eq!(task["result_excerpt"], WORKER_REPLY);
    let manager = backend
        .get(&format!(
            "/chats/{}",
            task["target_chat_id"].as_str().unwrap()
        ))
        .await?;
    assert_eq!(manager["kind"], "project");
    assert_eq!(manager["project_id"], id(&project));
    let project_chats = backend.get(&chat_list).await?;
    let worker = array(&project_chats["chats"])
        .iter()
        .find(|chat| chat["kind"] == "agent")
        .unwrap();
    assert_eq!(worker["parent_id"], id(&manager));
    let same = backend
        .post(
            "/chats",
            json!({"title":"Another manager","project_id":id(&project)}),
        )
        .await?;
    assert_eq!(same["id"], manager["id"]);
    assert_eq!(
        backend.get("/projects").await?["projects"][0]["manager_chat_id"],
        manager["id"]
    );
    let again = backend
        .post(
            "/chats/top/tasks",
            json!({"request_id":"next-work","target_chat_id":id(worker),
        "title":"Check the routing","brief":"Reuse the project manager."}),
        )
        .await?;
    assert_eq!(again["target_chat_id"], manager["id"]);
    let replies = backend.get("/chats/top/messages").await?;
    assert!(
        array(&replies["messages"])
            .iter()
            .any(|entry| entry["item"]["text"] == DONE)
    );
    backend.stop().await?;
    Ok(())
}

fn answer(body: &Value) -> Answer {
    let messages = array(&body["messages"]);
    let instructions = messages[0]["content"].as_str().unwrap();
    let available = |name: &str| {
        array(&body["tools"])
            .iter()
            .any(|tool| tool["function"]["name"] == name)
    };
    if instructions.contains("execution worker") {
        assert!(!available("search_projects"));
        assert!(available("read_file"));
        return match last_chat_tool(body) {
            None => call("read", "read_file", json!({"path":"fixture.txt"})),
            Some(("read", result)) => {
                assert_eq!(result["lines"][0], "expected workspace content", "{result}");
                Answer::Text(WORKER_REPLY)
            }
            other => panic!("unexpected worker request: {other:?}"),
        };
    }
    if instructions.contains("workstream manager") {
        return manager_answer(body);
    }
    assert!(instructions.contains("Global Coordinator"));
    assert!(available("search_projects"));
    let last = messages.last().unwrap();
    if last["role"] == "user" {
        let text = last["content"].as_str().unwrap();
        if text.contains(WORKER_REPLY) {
            return Answer::Text(DONE);
        }
        if text.contains("下属回报") {
            return Answer::Text("Waiting for the worker result.");
        }
        return call(
            "find-project",
            "search_projects",
            json!({"query":"BARE-WORKSPACE"}),
        );
    }
    match last_chat_tool(body) {
        Some(("find-project", result)) => {
            assert_eq!(array(&result["projects"]).len(), 1, "{result}");
            assert_eq!(result["projects"][0]["title"], "Empty project");
            call(
                "spawn",
                "spawn_agent",
                json!({"title":"Read fixture","brief":"Read fixture.txt",
                "project_id":"bare-workspace"}),
            )
        }
        Some(("spawn", result)) => {
            assert_eq!(result["ok"], true, "{result}");
            Answer::Text("Sent to the worker.")
        }
        other => panic!("unexpected coordinator request: {other:?}"),
    }
}

#[tokio::test]
async fn coordinator_selects_and_registers_a_folder_then_dispatches() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let selected = temp.path().join("workspaces").join("演示项目");
    let other = temp.path().join("演示项目存档");
    let data = temp.path().join("data");
    tokio::fs::create_dir_all(&selected).await?;
    tokio::fs::create_dir(&other).await?;
    tokio::fs::write(selected.join("fixture.txt"), "project registration fixture").await?;
    let canonical = dunce::canonicalize(selected)?;
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post({
            let parent = dunce::canonicalize(temp.path())?;
            let canonical = canonical.clone();
            let other = other.clone();
            let data = data.clone();
            move |Json(body): Json<Value>| {
                let parent = parent.clone();
                let canonical = canonical.clone();
                let other = other.clone();
                let data = data.clone();
                async move {
                    chat_sse(registration_answer(
                        &body, &parent, &canonical, &other, &data,
                    ))
                }
            }
        }),
    ))
    .await?;
    let backend = Backend::start(&data, &temp.path().join("unused")).await?;
    backend.patch("/permissions", json!({"write":"allow","shell":"allow","mcp":"allow"})).await?;
    backend
        .add_model(&provider.url, "fixture", "chat_completions")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let run = backend
        .post(
            "/chats/top/runs",
            json!({"request_id":"register-folder","input":{
                "text":"找到演示项目，把它登记为项目，然后派个代理核对 fixture.txt。"
            }}),
        )
        .await?;
    for (tool, path, decision, count) in [
        ("find_project_folders", dunce::canonicalize(temp.path())?, "approve", 0),
        ("create_project", data.clone(), "deny", 0),
        ("create_project", canonical.clone(), "approve", 0),
        ("create_project", canonical.join("."), "approve", 1),
    ] {
        let pending = backend.poll("/approvals?pending_only=true", |reply| {
            !array(&reply["approvals"]).is_empty()
        }).await?;
        let approval = &pending["approvals"][0];
        assert_eq!(approval["detail"]["tool"], tool);
        let field = if tool == "create_project" { "root" } else { "within" };
        assert_eq!(approval["detail"]["arguments"][field], json!(path));
        assert_eq!(array(&backend.get("/projects").await?["projects"]).len(), count);
        backend.post(&format!("/approvals/{}/resolve", id(approval)), json!({"decision":decision})).await?;
    }
    let end = backend
        .poll(&format!("/runs/{}", id(&run)), |value| {
            value["state"] == "failed" || value["state"] == "succeeded"
        })
        .await?;
    assert_eq!(end["state"], "succeeded", "{end}");
    let projects = backend.get("/projects").await?;
    assert_eq!(array(&projects["projects"]).len(), 1);
    let project = &projects["projects"][0];
    assert_eq!(project["root"], json!(canonical));
    assert_eq!(project["title"], "演示项目");
    let tasks = backend.get("/tasks?chat_id=top").await?;
    assert_eq!(tasks["tasks"][0]["spec"]["project_id"], id(project));
    assert_eq!(tasks["tasks"][0]["result_excerpt"], WORKER_REPLY);
    assert_eq!(array(&backend.get("/approvals?pending_only=false").await?["approvals"]).len(), 4);
    backend.stop().await?;
    Ok(())
}

fn registration_answer(
    body: &Value,
    parent: &std::path::Path,
    canonical: &std::path::Path,
    other: &std::path::Path,
    storage: &std::path::Path,
) -> Answer {
    let messages = array(&body["messages"]);
    let instructions = messages[0]["content"].as_str().unwrap();
    let tools = array(&body["tools"]);
    let available = |name: &str| tools.iter().any(|tool| tool["function"]["name"] == name);
    let last_tool = last_chat_tool(body);
    if instructions.contains("execution worker") {
        assert!(!available("create_project") && !available("find_project_folders"));
        return match last_tool {
            None => call("forbidden", "create_project", json!({"root":other})),
            Some(("forbidden", result)) => {
                assert_eq!(result["ok"], false);
                call("read", "read_file", json!({"path":"fixture.txt"}))
            }
            Some(("read", result)) => {
                assert_eq!(
                    result["lines"][0], "project registration fixture",
                    "{result}"
                );
                Answer::Text(WORKER_REPLY)
            }
            other => panic!("unexpected worker request: {other:?}"),
        };
    }
    if instructions.contains("workstream manager") {
        return manager_answer(body);
    }
    assert!(instructions.contains("Global Coordinator"));
    assert!(available("create_project") && available("find_project_folders"));
    if messages.last().unwrap()["role"] == "user" {
        let text = messages.last().unwrap()["content"].as_str().unwrap();
        if text.contains(WORKER_REPLY) {
            return Answer::Text("项目已登记，执行代理已核对文件。");
        }
        if text.contains("下属回报") {
            return Answer::Text("等待负责人验收。");
        }
        return call("default-search", "find_project_folders", json!({"query":"演示项目"}));
    }
    match last_tool {
        Some(("default-search", result)) => {
            assert_eq!(result["folders"], json!([]));
            assert_eq!(result["searched_roots"], json!([]));
            call("find-folder", "find_project_folders", json!({"query":"演示项目","within":parent}))
        }
        Some(("find-folder", result)) => {
            assert_eq!(array(&result["folders"]).len(), 2, "{result}");
            assert_eq!(result["folders"][0]["path"], json!(canonical));
            call(
                "invalid-directory",
                "create_project",
                json!({"root":storage}),
            )
        }
        Some(("invalid-directory", result)) => {
            assert_eq!(result["ok"], false);
            call("register", "create_project", json!({"root":canonical}))
        }
        Some(("register", result)) => {
            assert_eq!(result["created"], true, "{result}");
            assert_eq!(result["project"]["title"], "演示项目");
            call(
                "repeat",
                "create_project",
                json!({"root":canonical.join("."),"title":"Would rename"}),
            )
        }
        Some(("repeat", result)) => {
            assert_eq!(result["created"], false, "{result}");
            assert_eq!(result["project"]["title"], "演示项目");
            call(
                "spawn",
                "spawn_agent",
                json!({"title":"Read fixture","brief":"Read fixture.txt",
                "project_id":id(&result["project"])}),
            )
        }
        Some(("spawn", result)) => {
            assert_eq!(result["ok"], true, "{result}");
            Answer::Text("已派工。")
        }
        other => panic!("unexpected coordinator request: {other:?}"),
    }
}

fn manager_answer(body: &Value) -> Answer {
    let last = array(&body["messages"]).last().unwrap();
    if last["role"] == "user" {
        if last["content"].as_str().unwrap().contains(WORKER_REPLY) {
            return Answer::Text(WORKER_REPLY);
        }
        if last["content"]
            .as_str()
            .unwrap()
            .contains("Check the routing")
        {
            return Answer::Text("Routing verified.");
        }
        return call(
            "work",
            "spawn_agent",
            json!({"title":"Read fixture","brief":"Read fixture.txt"}),
        );
    }
    let (id, result) = last_chat_tool(body).unwrap();
    assert_eq!(id, "work");
    assert_eq!(result["ok"], true, "{result}");
    Answer::Text("Worker assigned.")
}
