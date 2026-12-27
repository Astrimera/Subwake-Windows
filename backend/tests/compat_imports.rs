mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::path::Path;
use support::{Answer, Backend, Server, array, chat_sse, id};

#[tokio::test]
async fn role_review_tracks_file_model_mapping_and_destination() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let role = temp.path().join("review.toml");
    let original =
        "name = \"Demo\"\nmodel = \"review-model\"\ndeveloper_instructions = \"Initial\"\n";
    std::fs::write(&role, original)?;
    let back = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    let preview = "/roles/import?with_revision=true";
    let query = json!({"file":role,"preview":true});
    let initial = back.post(preview, query.clone()).await?;
    assert_eq!(initial["replaces_existing"], false);
    let request = |view: &Value| json!({"file":role,"expected_digest":view["preview_digest"]});
    std::fs::write(&role, original.replace("Initial", "Updated"))?;
    assert!(back.post("/roles/import", request(&initial)).await.is_err());
    std::fs::write(&role, original)?;
    let server = Server::start(Router::new()).await?;
    let model = back
        .add_model(&server.url, "review-model", "chat_completions")
        .await?;
    assert!(back.post("/roles/import", request(&initial)).await.is_err());
    assert_eq!(back.get("/roles").await?["roles"], json!([]));
    let resolved = back.post(preview, query.clone()).await?;
    assert_eq!(resolved["model_id"], model);
    let saved = back.post("/roles/import", request(&resolved)).await?;
    assert!(saved.get("preview_digest").is_none());
    assert!(
        back.post("/roles/import", request(&resolved))
            .await
            .is_err()
    );
    let replacing = back.post(preview, query).await?;
    assert_eq!(replacing["replaces_existing"], true);
    assert_eq!(
        back.post("/roles/import", request(&replacing)).await?,
        saved
    );
    Ok(())
}

#[tokio::test]
async fn plugin_confirmation_covers_resources_and_install_survives_source_removal() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let source = temp.path().join("plugin");
    let data = temp.path().join("data");
    std::fs::create_dir_all(&source)?;
    skill(&source, "helper", "INSTALLED_BODY")?;
    std::fs::write(source.join("plugin.json"), r#"{"name":"Snapshot test"}"#)?;
    std::fs::write(source.join("resource.txt"), "original resource")?;
    std::fs::write(
        source.join("mcp.json"),
        json!({"mcpServers":{"helper":{
            "command":"node","args":["${PLUGIN_ROOT}/resource.txt"],"cwd":"."
        }}})
        .to_string(),
    )?;
    let backend = Backend::start(&data, &temp.path().join("external")).await?;
    let endpoint = "/extensions/plugins";
    let inspect = json!({"directory":source,"preview":true});
    let preview = backend.post(endpoint, inspect.clone()).await?;
    let confirm =
        |digest: &Value| json!({"directory":source,"preview":false,"expected_digest":digest});
    std::fs::write(source.join("resource.txt"), "updated resource")?;
    let changed = backend
        .client
        .post(format!("{}{endpoint}", backend.url))
        .bearer_auth(&backend.token)
        .json(&confirm(&preview["preview_digest"]))
        .send()
        .await?;
    assert_eq!(changed.status(), reqwest::StatusCode::CONFLICT);
    assert!(array(&backend.get("/extensions").await?["skills"]).is_empty());
    let next = backend.post(endpoint, inspect).await?;
    assert_ne!(next["preview_digest"], preview["preview_digest"]);
    let installed = backend
        .post(endpoint, confirm(&next["preview_digest"]))
        .await?;
    assert_eq!(installed["skills"], preview["plugin"]["skills"]);
    assert_eq!(installed["mcp_servers"], preview["plugin"]["mcp_servers"]);
    std::fs::rename(&source, temp.path().join("moved"))?;
    backend.stop().await?;
    let backend = Backend::start(&data, &temp.path().join("external")).await?;
    let skill_id = installed["skills"][0].as_str().unwrap();
    let document = backend
        .get(&format!("/extensions/skills/{skill_id}/document"))
        .await?;
    assert!(document.to_string().contains("INSTALLED_BODY"));
    let catalog = backend.get("/extensions").await?;
    let transport = &catalog["mcp_servers"][0]["spec"]["transport"];
    let cwd = Path::new(transport["cwd"].as_str().unwrap());
    let packaged_resource = Path::new(transport["args"][0].as_str().unwrap());
    assert!(
        dunce::canonicalize(cwd)?.starts_with(dunce::canonicalize(data.join("installed-plugins"))?),
        "snapshot working directory: {cwd:?}"
    );
    assert!(packaged_resource.starts_with(cwd));
    assert_eq!(
        std::fs::read_to_string(packaged_resource)?,
        "updated resource"
    );
    backend
        .delete(&format!("{endpoint}/{}", id(&installed)))
        .await?;
    assert!(!cwd.exists());
    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn explicitly_imports_legacy_settings_and_portable_and_codex_plugins() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("project");
    let source = temp.path().join("legacy");
    let portable = temp.path().join("portable");
    let codex = temp.path().join("codex");
    for dir in [&root, &source, &portable, &codex] {
        std::fs::create_dir_all(dir)?;
    }
    let projects = source.join("projects.json");
    let models = source.join("custom-models.json");
    std::fs::write(
        &projects,
        json!([{"id":"p1","cwd":root,"label":"Imported Workspace"}]).to_string(),
    )?;
    std::fs::write(&models,json!([{"id":"m1","name":"Legacy GPT","model":"formerly-gpt",
        "url":"http://127.0.0.1:9/v1/chat/completions","protocol":"chat_completions","context_window":500000,
        "vision":true,"efforts":["low","high"],"credential":"synthetic-fixture","api_key_env":"LEGACY_KEY"}]).to_string())?;
    let role = source.join("reviewer.toml");
    std::fs::write(
        &role,
        "name = 'reviewer'\nmodel = 'legacy-alias'\nmodel_reasoning_effort = 'high'\ntools = ['Read']\ndeveloper_instructions = 'PROFILE_MARKER'\n[subwake]\ncompletion_checks = ['cargo test --locked']\n",
    )?;
    let claude = source.join("claude.md");
    std::fs::write(
        &claude,
        "---\nname: claude-review\nmodel: sonnet\ntools: Read, Bash(git status)\ndisallowedTools: Write\npermissionMode: plan\n---\nReview the project.",
    )?;
    skill(&portable, "bundle-review", "BUNDLE_CONTENT")?;
    std::fs::write(portable.join("plugin.json"),json!({"name":"portable","version":"1.0.0","extensions":{"com.openai":{"apps":"./.app.json","hooks":"./hooks.json"}}}).to_string())?;
    std::fs::write(portable.join("mcp.json"),json!({"mcpServers":{"example":{"type":"streamable-http","url":"https://example.invalid/mcp",
        "extensions":{"com.openai":{"auth":{"type":"oauth","scopes":["notes:read"]}}}}}}).to_string())?;
    std::fs::create_dir_all(codex.join(".codex-plugin"))?;
    skill(&codex, "codex-review", "LEGACY_SKILL")?;
    std::fs::write(
        codex.join(".codex-plugin/plugin.json"),
        json!({"name":"codex","skills":"./skills","mcpServers":"./.mcp.json",
            "extensions":{"subwake":{"desktop":{"main":"./desktop/main.cjs"}}}}).to_string(),
    )?;
    std::fs::write(codex.join(".mcp.json"),json!({"mcpServers":{
        "test-stdio":{"command":"example-executable","args":["--stdio"],"env":{"TOKEN":"${SUBWAKE_TEST_TOKEN}"}},
        "with-token":{"url":"https://example.invalid/token-mcp","headers":{"Authorization":"Bearer ${SUBWAKE_MCP_TOKEN}"}}
    }}).to_string())?;
    let back = Backend::start(&temp.path().join("data"), &source).await?;
    let state = back.get("/state").await?;
    assert_eq!(array(&state["chats"]).len(), 1);
    assert!(array(&state["models"]).is_empty());
    assert!(array(&state["projects"]).is_empty());

    let mut request = json!({"file":projects,"kind":"projects","preview":true});
    assert_eq!(
        back.post("/imports/legacy", request.clone()).await?["entries"][0]["status"],
        "ready"
    );
    assert!(array(&back.get("/projects").await?["projects"]).is_empty());
    request["preview"] = json!(false);
    assert_eq!(
        back.post("/imports/legacy", request.clone()).await?["entries"][0]["status"],
        "imported"
    );
    assert_eq!(
        back.post("/imports/legacy", request).await?["entries"][0]["status"],
        "already_registered"
    );
    let request = json!({"file":models,"kind":"models","include_credentials":true});
    let mut preview = request.clone();
    preview["preview"] = json!(true);
    let reviewed = back.post("/imports/legacy", preview).await?;
    assert_eq!(reviewed["entries"][0]["status"], "requires_credential");
    assert_eq!(reviewed["entries"][0]["detail"], "formerly-gpt · http://127.0.0.1:9");
    assert!(!reviewed.to_string().contains("synthetic-fixture"));
    assert!(!reviewed.to_string().contains("LEGACY_KEY"));
    let mut confirmed = request.clone();
    confirmed["expected_digest"] = reviewed["preview_digest"].clone();
    let saved = std::fs::read(&models)?;
    std::fs::write(&models, "[]")?;
    let stale = back.post("/imports/legacy", confirmed.clone()).await;
    assert!(stale.unwrap_err().to_string().contains("import source changed"));
    std::fs::write(&models, saved)?;
    let imported = back.post("/imports/legacy", confirmed).await?;
    assert_eq!(imported["entries"][0]["status"], "requires_credential");
    let model = imported["entries"][0]["id"].as_str().unwrap();
    let catalog = back.get("/models").await?;
    assert_eq!(catalog["models"][0]["encrypted_key"], false);
    assert!(catalog["models"][0]["spec"]["api_key_env"].is_null());
    assert_eq!(catalog["models"][0]["spec"]["context_tokens"], 500000);
    assert_eq!(catalog["models"][0]["spec"]["image_input"], true);
    assert_eq!(catalog["models"][0]["spec"]["wire"], "chat_completions");
    assert_eq!(
        back.post("/imports/legacy", json!({"file":models,"kind":"models"}))
            .await?["entries"][0]["status"],
        "already_imported"
    );
    let imported_role = back
        .post(
            "/roles/import",
            json!({"file":role,"model_aliases":{"legacy-alias":model}}),
        )
        .await?;
    assert_eq!(imported_role["model_id"], model);
    assert_eq!(
        imported_role["completion_checks"],
        json!(["cargo test --locked"])
    );
    let claude_role = back
        .post(
            "/roles/import",
            json!({"file":claude,"model_aliases":{"sonnet":model}}),
        )
        .await?;
    assert_eq!(claude_role["model_id"], model);
    assert_eq!(claude_role["permissions"]["shell"], "deny");
    assert!(
        !claude_role["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry == "run_command")
    );
    assert!(
        claude_role["report"]
            .to_string()
            .contains("argument-qualified")
    );
    let preview = back
        .post(
            "/extensions/plugins",
            json!({"directory":portable,"preview":true}),
        )
        .await?;
    assert_eq!(preview["plugin"]["format"], "portable");
    assert!(
        preview["plugin"]["report"]
            .to_string()
            .contains("requires_adapter")
    );
    assert!(
        preview["plugin"]["report"]
            .to_string()
            .contains("authorization_required")
    );
    assert!(
        array(&back.get("/extensions").await?["plugins"])
            .iter()
            .all(|plugin| plugin["format"] == "builtin")
    );
    let mcp_file = portable.join("mcp.json");
    let mcp = back
        .post(
            "/extensions/mcp_servers/import",
            json!({"file":mcp_file,"preview":true}),
        )
        .await?;
    assert_eq!(
        mcp["mcp_servers"][0]["id"],
        preview["plugin"]["mcp_servers"][0]
    );
    assert!(array(&back.get("/extensions").await?["mcp_servers"]).is_empty());
    let mcp = back
        .post("/extensions/mcp_servers/import", json!({"file":mcp_file}))
        .await?;
    assert_eq!(
        mcp["mcp_servers"][0]["spec"]["transport"]["oauth"]["scopes"],
        json!(["notes:read"])
    );
    assert_eq!(
        array(&back.get("/extensions").await?["mcp_servers"]).len(),
        1
    );
    let applied = back
        .post("/extensions/plugins", json!({"directory":portable}))
        .await?;
    assert_eq!(id(&applied), id(&preview["plugin"]));
    let again = back
        .post("/extensions/plugins", json!({"directory":portable}))
        .await?;
    assert_eq!(id(&again), id(&applied));
    let legacy = back
        .post("/extensions/plugins", json!({"directory":codex}))
        .await?;
    assert_eq!(legacy["format"], "codex");
    assert!(legacy["report"].to_string().contains("extensions.subwake.desktop"));
    assert_eq!(array(&legacy["skills"]).len(), 1);
    assert_eq!(array(&legacy["mcp_servers"]).len(), 2);
    let catalog = back.get("/extensions").await?;
    let with_token = array(&catalog["mcp_servers"])
        .iter()
        .find(|server| server["spec"]["name"] == "with-token")
        .unwrap();
    assert_eq!(
        with_token["spec"]["transport"]["bearer_env"],
        "SUBWAKE_MCP_TOKEN"
    );
    back.stop().await?;
    Ok(())
}

#[tokio::test]
async fn effort_only_role_survives_catalog_resolution_and_ignores_unsupported_models() -> Result<()>
{
    let temp = tempfile::tempdir()?;
    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            if body["model"] == "capable" {
                assert_eq!(body["reasoning_effort"], "high");
            } else {
                assert!(body["reasoning_effort"].is_null());
            }
            chat_sse(Answer::Text("ready"))
        }),
    ))
    .await?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("home")).await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    let capable = backend
        .add_model(&model.url, "capable", "chat_completions")
        .await?;
    let simple = backend
        .post(
            "/models",
            json!({"spec":{
                "name":"basic","model":"basic","url":format!("{}/v1",model.url),
                "wire":"chat_completions","efforts":[]
            }}),
        )
        .await?;
    let path = temp.path().join("portable.md");
    std::fs::write(
        &path,
        "---\nname: portable\neffort: high\n---\nCheck the work.",
    )?;
    let role = backend.post("/roles/import", json!({"file":path})).await?;
    assert!(role["model_id"].is_null());
    assert_eq!(role["effort"], "high");
    for (selected, expected) in [
        (capable.as_str(), json!("high")),
        (id(&simple), Value::Null),
    ] {
        let chat = backend
            .post(
                "/chats",
                json!({"mode":"quick","settings":{"role_id":id(&role)}}),
            )
            .await?;
        let run = backend
            .post(
                &format!("/chats/{}/runs", id(&chat)),
                json!({"request_id":selected,"model_id":selected,"input":{"text":"Review"}}),
            )
            .await?;
        let done = backend
            .poll(&format!("/runs/{}", id(&run)), |v| {
                matches!(v["state"].as_str(), Some("succeeded" | "failed"))
            })
            .await?;
        assert_eq!(done["state"], "succeeded", "{done}");
        assert_eq!(done["effort"], expected);
    }
    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn applies_role_and_project_guidance_to_scoped_runtime() -> Result<()> {
    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            let rules = body["messages"][0]["content"].as_str().unwrap();
            for marker in ["ROOT_GUIDANCE", "ROLE_GUIDANCE", "project-skill"] {
                assert!(rules.contains(marker), "{rules}");
            }
            let tools = array(&body["tools"]);
            assert!(
                tools
                    .iter()
                    .any(|tool| tool["function"]["name"] == "read_project_instructions")
            );
            for name in ["run_command", "write_file"] {
                assert!(!tools.iter().any(|tool| tool["function"]["name"] == name));
            }
            assert_eq!(body["reasoning_effort"], "high");
            chat_sse(Answer::Text("guided"))
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("project");
    std::fs::create_dir_all(root.join("child"))?;
    std::fs::write(root.join("AGENTS.md"), "ROOT_GUIDANCE")?;
    std::fs::write(root.join("child/AGENTS.md"), "IGNORED_CHILD")?;
    std::fs::write(root.join("child/AGENTS.override.md"), "ACTIVE_CHILD")?;
    let directory = root.join(".agents/skills/project-skill");
    std::fs::create_dir_all(&directory)?;
    std::fs::write(
        directory.join("SKILL.md"),
        "---\nname: project-skill\ndescription: test\n---\nLocal steps.",
    )?;
    let role = temp.path().join("role.md");
    std::fs::write(
        &role,
        "---\nname: scoped-role\nmodel: short-name\neffort: high\ntools: Read\n---\nROLE_GUIDANCE",
    )?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    backend
        .put(
            "/summary-settings",
            json!({"model_id":null,"automatic":false}),
        )
        .await?;
    let selected = backend
        .add_model(&model.url, "fixture", "chat_completions")
        .await?;
    let role = backend
        .post(
            "/roles/import",
            json!({"file":role,"model_aliases":{"short-name":selected}}),
        )
        .await?;
    let project = backend
        .post("/projects", json!({"title":"Fixture","root":root}))
        .await?;
    let context = backend
        .get(&format!(
            "/projects/{}/context?directory=child",
            id(&project)
        ))
        .await?;
    assert_eq!(context["instructions"][0]["text"], "ROOT_GUIDANCE");
    assert_eq!(context["instructions"][1]["text"], "ACTIVE_CHILD");
    assert_eq!(context["skills"][0]["name"], "project-skill");
    let chat = backend
        .post(
            "/chats",
            json!({"mode":"quick","project_id":id(&project),"settings":{"role_id":id(&role)}}),
        )
        .await?;
    let run = backend
        .post(
            &format!("/chats/{}/runs", id(&chat)),
            json!({"request_id":"role","input":{"text":"Review"}}),
        )
        .await?;
    let done = backend
        .poll(&format!("/runs/{}", id(&run)), |v| {
            matches!(v["state"].as_str(), Some("succeeded" | "failed"))
        })
        .await?;
    assert_eq!(done["state"], "succeeded", "{done}");
    assert_eq!(done["model_id"], selected);
    backend.stop().await?;
    Ok(())
}

fn skill(root: &Path, name: &str, text: &str) -> Result<()> {
    let dir = root.join("skills").join(name);
    std::fs::create_dir_all(&dir)?;
    std::fs::write(
        dir.join("SKILL.md"),
        format!("---\nname: {name}\ndescription: Example\n---\n{text}"),
    )?;
    Ok(())
}

#[tokio::test]
async fn legacy_role_permissions_survive_preview_install_and_execution() -> Result<()> {
    use support::{call, last_chat_tool};

    let model = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            let answer = match last_chat_tool(&body) {
                None => call(
                    "write",
                    "write_file",
                    json!({"path":"marker.txt","text":"fixture"}),
                ),
                Some(("write", result)) => {
                    assert_eq!(result["ok"], false, "{result}");
                    assert_eq!(result["error"], "denied by tool permissions");
                    Answer::Text("Read-only role verified")
                }
                Some((id, _)) => panic!("unexpected call {id}"),
            };
            chat_sse(answer)
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let workspace = temp.path().join("project");
    std::fs::create_dir(&workspace)?;
    let role = temp.path().join("reviewer.toml");
    std::fs::write(
        &role,
        r#"
name = "Legacy reviewer"
[permissions]
write = "allow"
shell = "allow"
mcp = "deny"
[codey]
completion_checks = ["review completed"]
disallowed_tools = ["Bash"]
[codey.permissions]
write = "deny"
shell = "deny"
mcp = "allow"
"#,
    )?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    let preview = backend
        .post("/roles/import", json!({"file":role,"preview":true}))
        .await?;
    assert_eq!(
        preview["permissions"],
        json!({"write":"deny","shell":"deny","mcp":"deny"})
    );
    assert_eq!(preview["disallowed_tools"], json!(["run_command"]));
    assert_eq!(preview["completion_checks"], json!(["review completed"]));
    let installed = backend
        .post("/roles/import", json!({"file":role,"format":"codey_toml"}))
        .await?;
    assert_eq!(preview, installed);
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    backend
        .patch(
            "/permissions",
            json!({"write":"allow","shell":"allow","mcp":"allow"}),
        )
        .await?;
    let selected = backend
        .add_model(&model.url, "fixture", "chat_completions")
        .await?;
    let project = backend
        .post("/projects", json!({"title":"Fixture","root":workspace}))
        .await?;
    let chat = backend
        .post(
            "/chats",
            json!({"mode":"quick","project_id":id(&project),
        "settings":{"role_id":id(&installed),"model_id":selected}}),
        )
        .await?;
    let run = backend
        .post(
            &format!("/chats/{}/runs", id(&chat)),
            json!({"request_id":"legacy-role","input":{"text":"Check role permissions"}}),
        )
        .await?;
    let finished = backend
        .poll(&format!("/runs/{}", id(&run)), |run| {
            matches!(run["state"].as_str(), Some("succeeded" | "failed"))
        })
        .await?;
    assert_eq!(finished["state"], "succeeded", "{finished}");
    assert!(!workspace.join("marker.txt").exists());

    for invalid in [
        "[codey.permissions]\nunknown = 'deny'",
        "[codey.permissions]\nwrite = 'other'",
        "[codey]\npermission_mode = 'plan'",
        "[subwake]\npermissionMode = 'unknown'",
        "[codey]\n[subwake]",
    ] {
        std::fs::write(&role, invalid)?;
        for preview_only in [true, false] {
            let response = backend
                .client
                .post(format!("{}/roles/import", backend.url))
                .bearer_auth(&backend.token)
                .json(&json!({"file":role,"preview":preview_only}))
                .send()
                .await?;
            assert_eq!(response.status(), 400, "{invalid}");
        }
    }
    assert_eq!(backend.get("/roles").await?["roles"], json!([installed]));
    backend.stop().await?;
    Ok(())
}
