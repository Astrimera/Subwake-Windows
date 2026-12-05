use crate::error::{Fault, Result};
use crate::provider::Definition;
use crate::store::ToolAccess;
use crate::types::Run;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[cfg(windows)]
mod native;
#[cfg(windows)]
mod session;

#[cfg(windows)]
pub(crate) use session::ComputerUse;

pub(crate) const ID: &str = "computer-use-ultra";
pub(crate) const TOOL: &str = "computer_use_ultra";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Mode {
    Foreground,
    Background,
}

pub(crate) fn installed() -> Option<Value> {
    cfg!(windows).then(|| json!({
        "id": ID,
        "name": "Computer Use Ultra",
        "format": "builtin",
        "enabled_by_default": "coordinator",
        "description": "Host Windows desktop control without a VM. Background mode operates your open apps silently without stealing mouse or keyboard focus via UI Automation, targeted window messages, and WGC/PrintWindow capture.",
        "skills": [],
        "mcp_servers": []
    }))
}

pub(crate) fn definition() -> Definition {
    Definition {
        name: TOOL.into(),
        description: "Operate host Windows apps directly via Computer Use Ultra (no VM). Default to session=\"background\" to inspect and control open apps (browsers, chat apps, Windows Settings, terminals, etc.) silently without stealing focus or moving the user's cursor. Use session=\"foreground\" only when an app explicitly refuses unfocused input (focus/cursor restore automatically unless restore_focus=false). Start with list_windows, list_apps, or desktop_state. Call window_state before coordinate or element actions; x/y are pixel coordinates in the returned screenshot image. Pass observe_after=true on mutating actions to capture the updated window immediately.".into(),
        parameters: json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["session", "action"],
            "properties": {
                "session": {"enum": ["background", "foreground"]},
                "action": {
                    "enum": [
                        "help", "status", "start", "stop",
                        "list_apps", "list_windows", "get_window", "launch_app",
                        "desktop_state", "window_state", "activate_window", "manage_window", "wait",
                        "hover", "click", "drag", "press_key", "type_text", "scroll",
                        "set_value", "secondary_action"
                    ]
                },
                "window_id": {"type": "string"},
                "app": {"type": "string"},
                "snapshot_id": {"type": "string"},
                "element_index": {"type": "integer"},
                "x": {"type": "integer"},
                "y": {"type": "integer"},
                "to_x": {"type": "integer"},
                "to_y": {"type": "integer"},
                "width": {"type": "integer"},
                "height": {"type": "integer"},
                "operation": {"enum": ["minimize", "maximize", "restore", "move", "resize", "close"]},
                "ms": {"type": "integer"},
                "title_contains": {"type": "string"},
                "button": {"enum": ["left", "right", "middle"]},
                "click_count": {"type": "integer"},
                "scroll_x": {"type": "integer"},
                "scroll_y": {"type": "integer"},
                "key": {"type": "string"},
                "text": {"type": "string"},
                "value": {"type": "string"},
                "name": {"type": "string"},
                "include_screenshot": {"type": "boolean"},
                "include_text": {"type": "boolean"},
                "observe_after": {"type": "boolean"},
                "restore_focus": {"type": "boolean"},
                "crop": {
                    "type": "object",
                    "required": ["x", "y", "width", "height"],
                    "properties": {
                        "x": {"type": "integer"},
                        "y": {"type": "integer"},
                        "width": {"type": "integer"},
                        "height": {"type": "integer"}
                    }
                }
            }
        }),
    }
}

pub(crate) fn access(args: &Value) -> ToolAccess {
    if matches!(
        args["action"].as_str(),
        Some("help" | "status" | "list_windows" | "list_apps" | "get_window" | "wait")
    ) {
        return ToolAccess::Ordinary;
    }
    ToolAccess::Mcp(json!({
        "server_id": ID,
        "server_name": "Computer Use Ultra",
        "tool_name": TOOL,
        "session": args["session"],
        "action": args["action"]
    }))
}

pub(crate) async fn execute(
    service: &crate::engine::Service,
    run: &Run,
    args: Value,
) -> Result<Value> {
    let mut result = service.computer.perform(args).await?;
    let image = result
        .as_object_mut()
        .and_then(|output| output.remove("image_png"));
    if let Some(image) = image {
        let image = image
            .as_str()
            .filter(|value| value.len() <= 10 * 1024 * 1024)
            .ok_or_else(|| Fault::invalid("invalid computer screenshot"))?;
        let bytes = STANDARD
            .decode(image)
            .map_err(|_| Fault::invalid("invalid computer screenshot encoding"))?;
        if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Err(Fault::invalid("computer worker returned an invalid PNG"));
        }
        let file = service
            .store
            .store_file(
                &run.chat_id,
                Some(&run.id),
                "computer-use-ultra.png".into(),
                None,
                bytes,
            )
            .await?;
        result["artifact_files"] = json!([file.id]);
        result["screenshot"]["file_id"] = json!(file.id);
    }
    Ok(result)
}

fn help() -> Value {
    json!({
        "ok": true,
        "modes": {
            "background": "Zero-focus host desktop mode (no VM). Captures covered/background windows silently and drives UI via UIA/MSAA patterns and targeted child-HWND window messages without moving the physical cursor or stealing focus.",
            "foreground": "Explicit host foreground mode with automatic focus & cursor restore (restore_focus=true by default). Use only if a window ignores background messages."
        },
        "actions": {
            "status": "Return current host background worker state, pause status, and allowed window scope.",
            "start": "Start the local host desktop control worker.",
            "stop": "Stop the selected worker process.",
            "list_apps": "Return installed host apps with app IDs and open windows.",
            "list_windows": "Return visible open host windows with opaque window_id, bounds, and foreground flag.",
            "get_window": "Refresh metadata and geometry for window_id.",
            "launch_app": "Launch an installed app ID or explicit .exe path (uses SW_SHOWNOACTIVATE in background mode).",
            "desktop_state": "Capture the full primary desktop screenshot plus open windows list (useful for taskbar, popups, and context).",
            "window_state": "Observe window_id with include_screenshot and/or include_text (UIA tree with automation_id, class_name, control_type, actions). Returns snapshot_id; x/y coordinates map directly to the returned screenshot image pixels.",
            "manage_window": "Run operation (minimize, maximize, restore, move, resize, close) on window_id without stealing focus in background mode.",
            "wait": "Wait ms (100–10000) or until title_contains / window_id appears.",
            "activate_window": "Foreground mode only: bring window_id to the front.",
            "hover": "Move virtual pointer over element_index or screenshot (x, y) to trigger hover menus/tooltips.",
            "click": "Pass window_id, snapshot_id, element_index (tries direct UIA Invoke/Toggle/Select/Expand/DefaultAction first!) or screenshot (x, y), optional button & click_count (1–3), optional observe_after=true.",
            "drag": "Smooth interpolated drag from screenshot (x, y) to (to_x, to_y), optional observe_after=true.",
            "press_key": "Send key chord (e.g. Enter, Tab, Escape, Control+l, Alt+Left, F5) to window_id, optional observe_after=true.",
            "type_text": "Send Unicode text (supports Chinese/CJK/newlines without touching host clipboard) to window_id, optional observe_after=true.",
            "scroll": "Scroll at screenshot (x, y) by scroll_x / scroll_y wheel steps (right/down positive), optional observe_after=true.",
            "set_value": "Set text/numeric value directly on element_index via UIA ValuePattern/RangeValue/LegacyIAccessible, optional observe_after=true.",
            "secondary_action": "Invoke a listed UIA action (Focus, Invoke, DefaultAction, Toggle, Expand, Collapse, Select, Scroll Up/Down/Left/Right, Minimize/Maximize/Restore) on element_index."
        }
    })
}

#[cfg(not(windows))]
pub(crate) struct ComputerUse;

#[cfg(not(windows))]
impl ComputerUse {
    pub(crate) fn new(_: &std::path::Path) -> Self {
        Self
    }

    pub(crate) async fn perform(&self, _: Value) -> Result<Value> {
        Err(Fault::invalid("Computer Use Ultra requires Windows"))
    }

    pub(crate) async fn set_paused(&self, _: bool) -> Result<()> {
        Err(Fault::invalid("Computer Use Ultra requires Windows"))
    }

    pub(crate) async fn update_policy(
        &self,
        _: Option<bool>,
        _: Option<Vec<String>>,
    ) -> Result<()> {
        Err(Fault::invalid("Computer Use Ultra requires Windows"))
    }

    pub(crate) async fn list_host_windows(&self) -> Result<Value> {
        Err(Fault::invalid("Computer Use Ultra requires Windows"))
    }

    pub(crate) async fn preview_host_window(&self, _: String) -> Result<Value> {
        Err(Fault::invalid("Computer Use Ultra requires Windows"))
    }

    pub(crate) async fn shutdown(&self) {}
}

#[cfg(not(windows))]
pub(crate) fn serve_session(_: &std::path::Path, _: &std::path::Path) -> anyhow::Result<()> {
    anyhow::bail!("Computer Use Ultra requires Windows")
}

#[cfg(windows)]
pub(crate) use session::serve_session;
