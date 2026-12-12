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
    let mut props = json!({
        "session": {"enum": ["background", "foreground"]},
        "action": {
            "enum": [
                "help", "status", "start", "stop",
                "list_apps", "list_windows", "get_window", "launch_app",
                "desktop_state", "window_state", "find_elements", "activate_window", "manage_window", "wait",
                "hover", "click", "drag", "press_key", "type_text", "scroll",
                "set_value", "secondary_action", "batch"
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
        "coordinate_space": {"enum": ["image_pixels", "window_pixels"]},
        "width": {"type": "integer"},
        "height": {"type": "integer"},
        "operation": {"enum": ["minimize", "maximize", "restore", "move", "resize", "move_to_desktop", "close"]},
        "desktop_id": {"type": "string"},
        "ms": {"type": "integer"},
        "title_contains": {"type": "string"},
        "name_contains": {"type": "string"},
        "control_type": {"type": "string"},
        "automation_id": {"type": "string"}
    });
    let extra = json!({
        "max_results": {"type": "integer"},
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
        "annotate": {"type": "boolean"},
        "text_offset": {"type": "integer"},
        "primary_only": {"type": "boolean"},
        "show_cursor": {"type": "boolean"},
        "humanize": {"type": "boolean"},
        "observe_after": {"type": "boolean"},
        "restore_focus": {"type": "boolean"},
        "steps": {
            "type": "array",
            "items": {"type": "object"}
        },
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
    });
    if let (Some(dst), Some(src)) = (props.as_object_mut(), extra.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    Definition {
        name: TOOL.into(),
        description: "Operate host Windows apps directly via Computer Use Ultra (no VM). Pointer actions (hover/click/drag/scroll) use a first-principles physical human mouse trajectory by default (humanize=true: muscle lag, mousepad friction, hand instability, natural overshoot & micro-adjustments; pass humanize=false for instant jump). Default to session=\"background\" to inspect and control open apps silently without stealing focus or moving the user's cursor. Use session=\"foreground\" only when an app refuses unfocused input or when background returns background_unavailable=true (e.g. modifier shortcuts like Control+f/Shift+Enter; focus & cursor auto-restore after settle dwell unless restore_focus=false). Start with list_windows, list_apps, or desktop_state. Call window_state (screenshot coordinates are image_pixels; optional annotate=true for numbered Set-of-Mark boxes, text_offset for long document pagination) or find_elements (fast full-tree UIA search by name_contains/control_type/automation_id; UIA bounds are native window_pixels—prefer element_index or pass coordinate_space=\"window_pixels\" when clicking UIA bounds). snapshot_id is optional on hover/click/drag/scroll/set_value/secondary_action (auto-reuses the latest valid snapshot for that window across both modes; snapshots are tracked per window). Use action=\"batch\" to run up to 16 atomic sub-steps inside one focus guard and one observe_after screenshot. Pass observe_after=true to capture the updated window with automatic visual diff verification (effect_verified, changed_pixels_pct, title_changed).".into(),
        parameters: json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["session", "action"],
            "properties": props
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
            "background": "Zero-focus host desktop mode (no VM). Captures covered/background windows silently and drives UI via UIA/MSAA patterns and targeted child-HWND window messages without moving the physical cursor or stealing focus. Modifier chords on Chromium/Electron/WinUI return background_unavailable=true rather than silently succeeding.",
            "foreground": "Explicit host foreground mode with settled automatic focus & cursor restore (restore_focus=true by default) and phased modifier SendInput. Shares snapshots with background mode via a single unified worker."
        },
        "actions": {
            "status": "Return current host worker state, pause status, and allowed window scope.",
            "start": "Start the unified local host desktop control worker (auto-exits after 10 minutes idle).",
            "stop": "Stop the worker process.",
            "list_apps": "Return installed host apps with app IDs and open windows.",
            "list_windows": "Return visible open host windows with window_id, bounds, class_name, elevated/uipi_blocked flags, virtual desktop info (on_current_desktop, desktop_id), and foreground flag.",
            "get_window": "Refresh metadata and geometry for window_id.",
            "launch_app": "Launch an installed app ID or explicit .exe path (uses SW_SHOWNOACTIVATE in background mode).",
            "desktop_state": "Capture the full multi-monitor virtual desktop (or primary_only=true) plus open windows list.",
            "window_state": "Observe window_id with include_screenshot (area-averaged sharp scaling, optional annotate=true Set-of-Mark numbered boxes) and/or include_text (cached BFS UIA tree up to 360 nodes, 16,000-char document_text with text_offset pagination). Returns snapshot_id.",
            "find_elements": "Fast UIA FindAllBuildCache search across the entire window tree by name_contains, control_type, and/or automation_id (up to max_results=40). Populates snapshot_id so returned element_index values can be clicked or set_value immediately.",
            "manage_window": "Run operation (minimize, maximize, restore, move, resize, move_to_desktop with desktop_id, close) on window_id.",
            "wait": "Wait ms (50–10000) or until title_contains / window_id appears.",
            "activate_window": "Foreground mode only: bring window_id to the front.",
            "hover": "Move virtual pointer over element_index or screenshot (x, y) (snapshot_id optional, auto-reuses latest valid snapshot).",
            "click": "Click element_index (tries direct UIA Invoke/Toggle/Select/Expand/DefaultAction first) or screenshot (x, y); optional snapshot_id, button, click_count (1–3), show_cursor, observe_after=true (returns effect_verified & changed_pixels_pct).",
            "drag": "Smooth interpolated drag from screenshot (x, y) to (to_x, to_y), optional observe_after=true.",
            "press_key": "Send phased key chord (e.g. Enter, Tab, Escape, Control+l, Alt+Left, F5) to window_id, optional observe_after=true.",
            "type_text": "Send chunked Unicode text (supports CJK/newlines without touching host clipboard) to window_id, optional observe_after=true.",
            "scroll": "Scroll at screenshot (x, y) by scroll_x / scroll_y wheel steps (right/down positive), optional observe_after=true.",
            "set_value": "Set text/numeric value directly on element_index via UIA ValuePattern/RangeValue/LegacyIAccessible, optional observe_after=true.",
            "secondary_action": "Invoke a listed UIA action (Focus, Invoke, DefaultAction, Toggle, Expand, Collapse, Select, Scroll Up/Down/Left/Right, Minimize/Maximize/Restore) on element_index.",
            "batch": "Execute 1–16 sequential sub-steps on window_id atomically inside ONE focus guard (foreground) and ONE final observe_after screenshot with visual verification. Snapshot elements stay valid across steps in the same batch."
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
