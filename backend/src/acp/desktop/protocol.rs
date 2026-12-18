//! Subwake's own stdio MCP server. The host can access only this card protocol,
//! never the general backend API. All requests stay on the loopback interface.
use super::{is_kind, tool};
use crate::{engine::Service, types::id};
use anyhow::{Context, Result, ensure};
use axum::{
    Json,
    extract::{Path, State},
};
use serde_json::{Value, json};
use std::io::{BufRead, Read, Write};
use std::net::SocketAddr;
use std::path::{Path as FsPath, PathBuf};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::Duration;

static TOKEN: LazyLock<String> = LazyLock::new(|| format!("{}{}", id(), id()));
static ROOT: OnceLock<PathBuf> = OnceLock::new();
const URI: &str = "ui://subwake/desktop.html";
const MIME: &str = "text/html;profile=mcp-app";
const MAX_FRAME: u64 = 1024 * 1024;

pub(crate) fn bridge_token() -> String {
    TOKEN.clone()
}

pub(crate) fn configure(root: &FsPath, address: SocketAddr) -> Result<()> {
    let _ = ROOT.set(root.to_owned());
    let file = tempfile::NamedTempFile::new_in(root)?;
    serde_json::to_writer(
        file.as_file(),
        &json!({"address":address,"token":bridge_token()}),
    )?;
    crate::files::persist_state(file, &root.join("desktop-mcp-v1.json"))?;
    Ok(())
}

pub(crate) fn config(kind: &str) -> String {
    let Some(root) = ROOT.get() else {
        return String::new();
    };
    let Ok(exe) = std::env::current_exe() else {
        return String::new();
    };
    // JSON string escaping is valid for basic TOML strings, including Windows paths.
    let command = dunce::simplified(&exe).to_string_lossy();
    let args = json!(["--desktop-mcp", kind, "--data-dir", dunce::simplified(root)]);
    if kind == "chatgpt-desktop" {
        format!(
            "[mcp_servers.subwake_desktop]\ncommand = {}\nargs = {args}\n",
            json!(command)
        )
    } else {
        serde_json::to_string_pretty(&json!({"mcpServers":{"subwake_desktop":{
            "command":command,"args":args
        }}}))
        .unwrap_or_default()
    }
}

fn tools() -> Value {
    let mut list = Vec::new();
    for (name, description, props, app_only) in [
        (
            "subwake_connect",
            "Open a Subwake front-end card for this chat when the user requests linking. Use a short title, no private text.",
            vec!["title"],
            false,
        ),
        (
            "subwake_reply",
            "Return the final answer to a delivered Subwake request. Use the exact request_id from its message. Never invent IDs.",
            vec!["request_id", "text"],
            false,
        ),
        (
            "subwake_poll",
            "Check the current enabled card for a pending message.",
            vec!["channel", "capability"],
            true,
        ),
        (
            "subwake_ack",
            "Report whether the host accepted this message.",
            vec!["channel", "capability", "request_id", "accepted"],
            true,
        ),
        (
            "subwake_pause",
            "Pause this card.",
            vec!["channel", "capability"],
            true,
        ),
    ] {
        let properties: serde_json::Map<String, Value> = props
            .iter()
            .map(|&name| {
                (
                    name.into(),
                    json!({"type":if name=="accepted" {"boolean"}else{"string"}}),
                )
            })
            .collect();
        let mut ui = json!({"visibility":if app_only{vec!["app"]}else{vec!["model"]}});
        if name == "subwake_connect" {
            ui["resourceUri"] = json!(URI);
        }
        list.push(json!({"name":name,"description":description,
            "inputSchema":{"type":"object","properties":properties,"required":props,"additionalProperties":false},
            "_meta":{"ui":ui}}));
    }
    json!({"tools":list})
}

fn error(id: &Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

fn local(frame: &Value) -> Option<Value> {
    let id = &frame["id"];
    let result = match frame["method"].as_str().unwrap_or_default() {
        "initialize" => {
            let version = match frame["params"]["protocolVersion"].as_str() {
                Some(v @ ("2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25")) => v,
                _ => "2025-11-25",
            };
            json!({"protocolVersion":version,"capabilities":{"tools":{},"resources":{}},
                "serverInfo":{"name":"subwake-desktop","version":env!("CARGO_PKG_VERSION")},
                "instructions":"Call subwake_connect only to link the current chat at the user's request. For messages sent by the linked card, return the final answer with subwake_reply and its request_id."})
        }
        "ping" => json!({}),
        "tools/list" => tools(),
        "resources/list" => json!({"resources":[{"name":"Subwake","uri":URI,"mimeType":MIME}]}),
        "resources/templates/list" => json!({"resourceTemplates":[]}),
        "resources/read" if frame["params"]["uri"] == URI => json!({"contents":[{
            "uri":URI,"mimeType":MIME,"text":include_str!("../desktop_card.html"),
            "_meta":{"ui":{"prefersBorder":true,"csp":{"connectDomains":[],"resourceDomains":[]}}}
        }]}),
        "tools/call" => return None,
        _ => return Some(error(id, -32601, "Unsupported MCP method")),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

pub(crate) async fn rpc(
    State(service): State<Arc<Service>>,
    Path(kind): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let frame = &body["frame"];
    let params = &frame["params"];
    let instance = body["instance"].as_str().unwrap_or_default();
    if !is_kind(&kind) || instance.len() != 32 || frame["method"] != "tools/call" {
        return Json(error(&frame["id"], -32600, "Invalid card request"));
    }
    let bound = if params["name"] == "subwake_poll" {
        let channel = params["arguments"]["channel"].as_str().unwrap_or_default();
        sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM acp_workers WHERE kind=? AND command=? AND protocol='desktop' AND enabled=1)")
            .bind(&kind).bind(format!("peer:{channel}")).fetch_one(&service.store.pool).await.unwrap_or(false)
    } else {
        false
    };
    let result = tool(&kind, instance, params, bound)
        .unwrap_or_else(|e| json!({"isError":true,"content":[{"type":"text","text":e.message}]}));
    Json(json!({"jsonrpc":"2.0","id":frame["id"],"result":result}))
}

async fn forward(
    client: &reqwest::Client,
    kind: &str,
    root: &FsPath,
    instance: &str,
    frame: &Value,
) -> Result<Value> {
    let connection: Value =
        serde_json::from_slice(&std::fs::read(root.join("desktop-mcp-v1.json"))?)?;
    let addr: SocketAddr = serde_json::from_value(connection["address"].clone())?;
    ensure!(addr.ip().is_loopback());
    let token = connection["token"]
        .as_str()
        .context("missing local bridge key")?;
    let response = client
        .post(format!("http://{addr}/desktop-mcp/{kind}"))
        .bearer_auth(token)
        .json(&json!({"instance":instance,"frame":frame}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    Ok(response)
}

pub(crate) async fn stdio(kind: &str, root: PathBuf) -> Result<()> {
    ensure!(is_kind(kind), "unknown desktop application");
    let instance = id();
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()?;
    let mut input = std::io::stdin().lock();
    let mut output = std::io::stdout().lock();
    loop {
        let mut line = Vec::new();
        if input
            .by_ref()
            .take(MAX_FRAME + 1)
            .read_until(b'\n', &mut line)?
            == 0
        {
            break;
        }
        ensure!(
            line.len() <= MAX_FRAME as usize,
            "MCP request exceeds the supported size"
        );
        let result = match serde_json::from_slice::<Value>(&line) {
            Ok(frame) if frame.get("id").is_none() => continue,
            Ok(frame) => match local(&frame) {
                Some(response) => response,
                None => forward(&client, kind, &root, &instance, &frame)
                    .await
                    .unwrap_or_else(|_| {
                        error(
                            &frame["id"],
                            -32000,
                            "Open Subwake and check the local desktop bridge configuration.",
                        )
                    }),
            },
            Err(_) => error(&Value::Null, -32700, "Invalid JSON"),
        };
        serde_json::to_writer(&mut output, &result)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Ok(())
}
