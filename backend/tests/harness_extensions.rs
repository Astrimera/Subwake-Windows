mod support;

use anyhow::Result;
use axum::{Json, Router, extract::State, routing::post};
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use support::{Backend, Server, array};

#[tokio::test]
async fn copies_selected_agent_skill_packages_and_keeps_their_resources() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let source = temp.path().join("foreign-skills");
    let skill = source.join("fixture");
    std::fs::create_dir_all(skill.join("references"))?;
    std::fs::write(
        skill.join("SKILL.md"),
        "---\nname: fixture-skill\ndescription: Fixture\n---\nRead references/example.txt.",
    )?;
    std::fs::write(
        skill.join("references/example.txt"),
        "Imported resource marker",
    )?;
    let data = temp.path().join("data");
    let b = Backend::start(&data, &source).await?;
    let preview = b
        .post(
            "/extensions/skills/import",
            json!({"path":skill.join("SKILL.md"),"preview":true}),
        )
        .await?;
    assert_eq!(preview["entries"][0]["status"], "ready");
    assert_eq!(preview["entries"][0]["files"], 2);
    assert!(array(&b.get("/extensions").await?["skills"]).is_empty());
    assert!(!data.join("skills").exists());
    let reviewed = json!({"path":source, "expected_ids":[preview["entries"][0]["id"]]});
    std::fs::write(skill.join("references/example.txt"), "Changed resource")?;
    let changed = b.post("/extensions/skills/import", reviewed.clone()).await?;
    assert_eq!(changed["entries"][0]["status"], "changed");
    assert!(!data.join("skills").exists());
    std::fs::write(skill.join("references/example.txt"), "Imported resource marker")?;
    let imported = b
        .post("/extensions/skills/import", reviewed)
        .await?;
    let entry = &imported["entries"][0];
    assert_eq!(entry["status"], "imported");
    assert_eq!(entry["id"], preview["entries"][0]["id"]);
    let catalog = b.get("/extensions").await?;
    let stored = std::path::PathBuf::from(catalog["skills"][0]["root"].as_str().unwrap());
    assert!(stored.starts_with(dunce::canonicalize(&data)?));
    assert_eq!(
        std::fs::read_to_string(stored.join("references/example.txt"))?,
        "Imported resource marker"
    );
    let duplicate = b
        .post("/extensions/skills/import", json!({"path":skill}))
        .await?;
    assert_eq!(duplicate["entries"][0]["status"], "already_imported");
    std::fs::remove_file(skill.join("references/example.txt"))?;
    std::fs::remove_file(skill.join("SKILL.md"))?;
    assert!(stored.join("SKILL.md").is_file());
    b.stop().await?;
    Ok(())
}

#[tokio::test]
async fn translates_mcp_configuration_from_other_harnesses_and_connects_only_on_probe() -> Result<()>
{
    let hits = Arc::new(AtomicUsize::new(0));
    let server = Server::start(Router::new().route(
        "/mcp", post(|State(hits): State<Arc<AtomicUsize>>, Json(body): Json<Value>| async move {
            hits.fetch_add(1, Ordering::SeqCst);
            let result = match body["method"].as_str().unwrap() {
                "server/discover" => json!({"capabilities":{"tools":{}}}),
                "tools/list" => json!({"tools":[{"name":"fixture_tool","inputSchema":{"type":"object"}}]}),
                method => panic!("unexpected MCP request {method}"),
            };
            Json(json!({"jsonrpc":"2.0","id":body["id"],"result":result}))
        }),
    ).with_state(hits.clone())).await?;
    let temp = tempfile::tempdir()?;
    let cfg = temp.path().join("config.toml");
    let opencode = temp.path().join("opencode.jsonc");
    let gemini = temp.path().join("settings.json");
    std::fs::write(
        &cfg,
        "[mcp_servers.codex-tool]\ncommand = 'fixture-command'\nargs = ['--fixture']\nenv_vars = ['FIXTURE_TOKEN']\n",
    )?;
    std::fs::write(
        &opencode,
        format!(
            r#"{{
        // Keep the URL and trailing comma.
        "mcp":{{"servers":{{
            "open-tool":{{"type":"remote","url":"{}/mcp","oauth":false,}},
            "process":{{"type":"local","command":["fixture-process","--mode","a//b"],"environment":{{"KEY":"{{env:FIXTURE_KEY}}"}}}},
        }}}},
    }}"#,
            server.url
        ),
    )?;
    std::fs::write(&gemini, json!({"mcpServers":{
        "gemini-tool":{"httpUrl":format!("{}/mcp",server.url)},
        "legacy-sse":{"url":"https://example.invalid/sse"},
        "literal":{"httpUrl":"https://example.invalid/mcp","headers":{"Authorization":"Bearer synthetic-inline-credential"}}
    }}).to_string())?;
    let b = Backend::start(&temp.path().join("data"), temp.path()).await?;
    let route = "/extensions/mcp_servers/import";
    let preview = b
        .post(route, json!({"file":opencode,"preview":true}))
        .await?;
    assert_eq!(preview["format"], "opencode_jsonc");
    assert_eq!(array(&preview["mcp_servers"]).len(), 2);
    assert!(array(&b.get("/extensions").await?["mcp_servers"]).is_empty());
    let confirmed = json!({"file":opencode, "expected_digest":preview["preview_digest"]});
    let saved = std::fs::read(&opencode)?;
    std::fs::write(&opencode, r#"{"mcp":{"servers":{}}}"#)?;
    let stale = b.post(route, confirmed.clone()).await;
    assert!(stale.unwrap_err().to_string().contains("import source changed"));
    assert!(array(&b.get("/extensions").await?["mcp_servers"]).is_empty());
    std::fs::write(&opencode, saved)?;
    let installed = b.post(route, confirmed).await?;
    let definitions = array(&installed["mcp_servers"]);
    let local = definitions
        .iter()
        .find(|entry| entry["spec"]["name"] == "process")
        .unwrap();
    assert_eq!(local["spec"]["transport"]["env"]["KEY"], "FIXTURE_KEY");
    assert_eq!(local["spec"]["transport"]["args"][1], "a//b");
    let remote = definitions
        .iter()
        .find(|entry| entry["spec"]["name"] == "open-tool")
        .unwrap();
    let imported = b.post(route, json!({"file":cfg})).await?;
    assert_eq!(imported["format"], "codex_toml");
    assert_eq!(
        imported["mcp_servers"][0]["spec"]["transport"]["env"]["FIXTURE_TOKEN"],
        "FIXTURE_TOKEN"
    );
    let report = b.post(route, json!({"file":gemini})).await?;
    assert_eq!(report["format"], "gemini_settings");
    assert_eq!(array(&report["mcp_servers"]).len(), 1);
    assert_eq!(
        array(&report["report"])
            .iter()
            .filter(|row| row["status"] == "requires_configuration")
            .count(),
        2
    );
    assert!(!report.to_string().contains("synthetic-inline-credential"));
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    let endpoint = format!(
        "/extensions/mcp_servers/{}/probe",
        remote["id"].as_str().unwrap()
    );
    let probe = b.post(&endpoint, json!({})).await?;
    assert_eq!(probe["tools"], json!(["fixture_tool"]));
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    b.stop().await?;
    Ok(())
}
