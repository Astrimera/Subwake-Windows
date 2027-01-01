mod approval_cards;
pub(crate) mod config;
pub(crate) mod crypto;
pub(crate) mod groups;
mod inbox;
pub(crate) mod media;
mod native;
pub(crate) mod notice;
pub(crate) mod napcat;
pub(crate) mod onebot;
pub(crate) mod runtime;

pub(crate) use config::{ChatBindingUpsert, ImportRequest, QqBridgeConfigPatch};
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
        "name": "QQ 桥接",
        "format": "builtin",
        "enabled_by_default": "coordinator",
        "description": "通过独立原生 QQ 接口把私聊连接到 Subwake 总控，并支持将指定 QQ 号直接链接到单个项目经理对话。支持双向收发文字、图片和文件，保留旧 OneBot 配置兼容入口。",
        "skills": [],
        "mcp_servers": []
    })
}

pub(crate) fn codex_wire_spec() -> Value {
    let def = definition();
    json!({
        "type": "function",
        "name": def.name,
        "description": def.description,
        "strict": false,
        "parameters": def.parameters,
    })
}

pub(crate) fn definition() -> Definition {
    Definition {
        name: TOOL.into(),
        description: "Interact with Subwake's built-in QQ Bridge. The bridge automatically forwards key Coordinator replies and linked chat replies to authorized QQ users. Use this tool to inspect bridge status or explicitly send a requested message, image, or file. Avoid duplicating automatic replies or sending routine progress. In a project chat bound to specific QQ user(s), sending is strictly restricted to that chat's bound QQ user(s) and that project's workspace root or the bridge outbox.".into(),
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
                    "description": "Optional authorized QQ user ID for this chat. Omit to send to the active QQ user for this chat."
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
    run: &Run,
    args: Value,
) -> Result<Value> {
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| Fault::invalid("missing qq_bridge action"))?;
    let chat_id = run.chat_id.as_str();
    match action {
        "status" => {
            let cfg = config::load_config(&service.store).await?;
            let status = service.qq_bridge.status(&service.store).await?;
            if chat_id == "top" {
                Ok(json!({
                    "ok": true,
                    "enabled": cfg.enabled,
                    "running": status["running"],
                    "allowed_users": cfg.allowed_users,
                    "chat_bindings": status["chat_bindings"],
                    "outbox_dir": status["outbox_dir"],
                    "probe": status["probe"]
                }))
            } else {
                let bindings = config::list_bindings_for_chat(&service.store, chat_id).await?;
                let bound_users: Vec<Value> = bindings
                    .iter()
                    .map(|b| {
                        json!({
                            "qq_user": b.qq_user,
                            "label": b.label,
                            "sync_all_replies": b.sync_all_replies,
                            "forward_approvals": b.forward_approvals,
                        })
                    })
                    .collect();
                Ok(json!({
                    "ok": true,
                    "enabled": cfg.enabled,
                    "running": status["running"],
                    "chat_id": chat_id,
                    "bound_users": bound_users,
                    "outbox_dir": status["outbox_dir"],
                    "probe": status["probe"]
                }))
            }
        }
        "send_message" => {
            let text = args
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| Fault::invalid("send_message requires text"))?;
            let user_id = args.get("user_id").and_then(Value::as_str);
            service
                .qq_bridge
                .proactive_send_text_for_chat(&service.store, chat_id, Some(&run.id), user_id, text)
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
                .proactive_send_media_for_chat(
                    &service.store,
                    chat_id,
                    Some(&run.id),
                    "image",
                    user_id,
                    path,
                    caption,
                )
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
                .proactive_send_media_for_chat(
                    &service.store,
                    chat_id,
                    Some(&run.id),
                    "file",
                    user_id,
                    path,
                    caption,
                )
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

pub(crate) async fn chat_has_bindings(store: &Store, chat_id: &str) -> bool {
    if chat_id == "top" {
        return false;
    }
    config::list_bindings_for_chat(store, chat_id)
        .await
        .map(|list| !list.is_empty())
        .unwrap_or(false)
}

pub(crate) async fn prompt_hint_for_chat(store: &Store, chat_id: &str) -> String {
    let Ok(cfg) = config::load_config(store).await else {
        return String::new();
    };
    if !cfg.enabled {
        return String::new();
    }
    let outbox = QqBridge::outbox_dir(store);
    if chat_id == "top" {
        if cfg.allowed_users.is_empty() {
            return String::new();
        }
        return format!(
            "\n<qq_bridge>\nQQ Coordinator Bridge is ENABLED. Messages prefixed with `[QQ ...]` arrive from the user's QQ private chat. You choose which replies to forward. Ordinary desktop replies stay local. For multi-step requests give a brief natural acknowledgment. Include the solution when already known. Answer simple questions directly. Routine progress stays on the desktop. Use ask_user for a decision or missing information and avoid repeating the question in commentary. Make the final reply concise and self-contained. Never use send_message to echo replies or relay routine progress. For images and files, call the qq_bridge tool with send_image or send_file and the intended recipient. Plain text and Markdown links never attach a local file. Allowed roots for approved sends include the bridge outbox at {}, registered project roots, and configured send_roots.\n{}\n</qq_bridge>",
            outbox.display(), notice::INSTRUCTIONS
        );
    }
    let Ok(bindings) = config::list_bindings_for_chat(store, chat_id).await else {
        return String::new();
    };
    if bindings.is_empty() {
        return String::new();
    }
    let participants = bindings
        .iter()
        .map(|b| {
            if b.label.trim().is_empty() {
                b.qq_user.clone()
            } else {
                format!("{} ({})", b.label.trim(), b.qq_user)
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "\n<qq_bridge>\nQQ Project Chat Bridge is ENABLED for this conversation. Linked QQ participant(s): {participants}. Messages prefixed with `[QQ ...]` arrive directly from their QQ private chat, and your visible replies in this conversation are forwarded back to their QQ automatically. To send an image or file directly to this chat's linked QQ user, call the `qq_bridge` tool with `send_image` or `send_file` (files must stay within this project's workspace root or {}). Plain text and Markdown links never attach a local file on QQ.\n</qq_bridge>",
        outbox.display()
    )
}
