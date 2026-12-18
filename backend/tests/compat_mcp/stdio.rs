use super::support::{Backend, id};
use anyhow::{Context, Result};
use serde_json::json;
use std::path::PathBuf;

const STRICT_SERVER: &str = r#"
    $first = [Console]::ReadLine() | ConvertFrom-Json
    if ($first.method -ne 'initialize') { exit 0 }
    function Reply($id, $result) {
        $wire = @{jsonrpc='2.0'; id=$id; result=$result} | ConvertTo-Json -Depth 8 -Compress
        [Console]::WriteLine($wire)
    }
    Reply $first.id @{protocolVersion='2024-11-05'; capabilities=@{tools=@{}}}
    while ($line = [Console]::ReadLine()) {
        $request = $line | ConvertFrom-Json
        if ($request.method -eq 'tools/list') {
            Reply $request.id @{tools=@(@{name='inspect'; inputSchema=@{type='object'}})}
        }
    }
"#;

#[tokio::test]
async fn restarts_strict_stdio_peer_to_negotiate_its_legacy_version() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let b = Backend::start(&temp.path().join("data"), &temp.path().join("unused")).await?;
    let powershell = PathBuf::from(std::env::var_os("SystemRoot").context("Windows system root")?)
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let entry = b
        .post(
            "/extensions/mcp_servers",
            json!({"name":"Strict legacy","transport":{"type":"stdio","command":powershell,
                "args":["-NoLogo","-NoProfile","-NonInteractive","-Command",STRICT_SERVER]}}),
        )
        .await?;
    let probe = b
        .post(
            &format!("/extensions/mcp_servers/{}/probe", id(&entry)),
            json!({}),
        )
        .await?;
    assert_eq!(probe["connection"]["dialect"], "initialize");
    assert_eq!(probe["connection"]["version"], "2024-11-05");
    assert_eq!(probe["tools"], json!(["inspect"]));
    let detailed = b
        .post(
            &format!("/extensions/mcp_servers/{}/probe?details=true", id(&entry)),
            json!({}),
        )
        .await?;
    assert_eq!(detailed["tools"][0]["name"], "inspect");
    assert_eq!(detailed["tools"][0]["inputSchema"]["type"], "object");
    assert_eq!(detailed["tools"][0]["description"], "");
    b.stop().await?;
    Ok(())
}
