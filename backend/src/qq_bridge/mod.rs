pub(crate) mod config;
pub(crate) mod crypto;
pub(crate) mod media;
pub(crate) mod napcat;
pub(crate) mod onebot;
pub(crate) mod runtime;

pub(crate) use config::{ImportRequest, QqBridgeConfigPatch};
pub(crate) use runtime::{ControlRequest, QqBridge};

use crate::error::{Fault, Result};
use crate::provider::Definition;
use crate::store::{Store, ToolAccess};
use crate::types::Run;
use serde_json::{Value, json};

pub(crate) const ID: &str = "qq-bridge";
pub(crate) const TOOL: &str = "qq_bridge";

pub(crate) fn installed() -> Value {
    json!({
        "id": ID,
        "name": "QQ 总控桥接",
        "format": "builtin",
        "enabled_by_default": "coordinator",
        "description": "通过本地 NapCat OneBot 11 把私聊 QQ 连接到 Subwake 顶层总控。支持双向收发文字/图片/文件、审批卡片远程拍板与主动消息推送。",
        "skills": [],
        "mcp_servers": []
    })
}

pub(crate) fn definition() -> Definition {
    Definition {
        name: TOOL.into(),
        description: "Interact with Subwake's built-in QQ Coordinator Bridge (NapCat OneBot 11). Normal replies in the Global Coordinator chat are mirrored to QQ automatically when the bridge is active. Use this tool to inspect QQ bridge status or proactively push messages, images, or files to whitelisted QQ users (for example from scheduled responsibilities or explicit notifications). Allowed files must live under the bridge outbox directory, a registered Subwake project root, or configured send_roots.".into(),
        parameters: json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["action"],
            "properties": {
                "action": {
                    "enum": ["status", "send_message", "send_image", "send_file"]
                },
                "user_id": {
                    "type": "string",
                    "description": "Optional whitelisted QQ user ID. Omit to send to the last active whitelisted QQ user."
                },
                "text": {
                    "type": "string",
                    "description": "Message text for send_message."
                },
                "path": {
                    "type": "string",
                    "description": "Absolute local file path for send_image or send_file."
                },
                "caption": {
                    "type": "string",
                    "description": "Optional text caption sent before the image or file."
                }
            }
        }),
    }
}

pub(crate) fn access(args: &Value) -> ToolAccess {
    if matches!(args["action"].as_str(), Some("status")) {
        return ToolAccess::Ordinary;
    }
    ToolAccess::Mcp(json!({
        "server_id": ID,
        "server_name": "QQ 总控桥接",
        "tool_name": TOOL,
        "action": args["action"]
    }))
}

pub(crate) async fn execute(
    service: &crate::engine::Service,
    _run: &Run,
    args: Value,
) -> Result<Value> {
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| Fault::invalid("missing qq_bridge action"))?;
    match action {
        "status" => {
            let cfg = config::load_config(&service.store).await?;
            let status = service.qq_bridge.status(&service.store).await?;
            Ok(json!({
                "ok": true,
                "enabled": cfg.enabled,
                "running": status["running"],
                "allowed_users": cfg.allowed_users,
                "outbox_dir": status["outbox_dir"],
                "probe": status["probe"]
            }))
        }
        "send_message" => {
            let text = args
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| Fault::invalid("send_message requires text"))?;
            let user_id = args.get("user_id").and_then(Value::as_str);
            service
                .qq_bridge
                .proactive_send_text(&service.store, user_id, text)
                .await
        }
        "send_image" => {
            let path = args
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| Fault::invalid("send_image requires path"))?;
            let user_id = args.get("user_id").and_then(Value::as_str);
            let caption = args.get("caption").and_then(Value::as_str);
            service
                .qq_bridge
                .proactive_send_media(&service.store, "image", user_id, path, caption)
                .await
        }
        "send_file" => {
            let path = args
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| Fault::invalid("send_file requires path"))?;
            let user_id = args.get("user_id").and_then(Value::as_str);
            let caption = args.get("caption").and_then(Value::as_str);
            service
                .qq_bridge
                .proactive_send_media(&service.store, "file", user_id, path, caption)
                .await
        }
        _ => Err(Fault::invalid(
            "qq_bridge action must be status, send_message, send_image, or send_file",
        )),
    }
}

pub(crate) async fn is_enabled(store: &Store) -> bool {
    config::load_config(store)
        .await
        .map(|cfg| cfg.enabled)
        .unwrap_or(false)
}

pub(crate) async fn prompt_hint(store: &Store) -> String {
    let Ok(cfg) = config::load_config(store).await else {
        return String::new();
    };
    if !cfg.enabled {
        return String::new();
    }
    let outbox = QqBridge::outbox_dir(store);
    format!(
        "\n<qq_bridge>\nQQ Coordinator Bridge is ENABLED. Messages prefixed with `[QQ ...]` arrive from the user's QQ private chat, and your replies in this global chat are forwarded back to QQ automatically. To attach an image or file in your reply, include `[[qq-image:ABSOLUTE_PATH]]` or `[[qq-file:ABSOLUTE_PATH]]` (allowed roots: `{}`, registered project roots, and configured send_roots). For proactive notifications or explicit sends, you may also call the `qq_bridge` tool.\n</qq_bridge>",
        outbox.display()
    )
}
