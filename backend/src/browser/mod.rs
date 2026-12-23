//! Subwake Built-in Chromium Browser client & tool interface.
//!
//! Connects over loopback HTTP (authenticated with a per-launch 32-byte Bearer token stored in
//! `<data_dir>/browser-runtime.json`) to the Chromium engine hosted inside Subwake Electron
//! (`desktop/electron-app/electron/builtinBrowser.cjs`).
//!
//! Exposed to BOTH Subwake native agents (Coordinator / Manager / Worker / Quick) AND Codex mode
//! agents via the `subwake_browser` tool with direct full control over the isolated built-in
//! browser (`persist:subwake-browser`), trusted Chromium hardware input events (`isTrusted=true`),
//! default human-like mouse movement trajectories, fast `@e1..@eN` DOM/A11y snapshots, compound
//! `batch` actions, and automatic screenshot artifact persistence.

use crate::error::{Fault, Result};
use crate::provider::Definition;
use crate::store::{Store, ToolAccess};
use crate::types::Run;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

pub(crate) const TOOL: &str = "subwake_browser";
const RUNTIME_FILENAME: &str = "browser-runtime.json";
const MAX_SCREENSHOT_BASE64_LEN: usize = 16 * 1024 * 1024;
const RPC_TIMEOUT_SECS: u64 = 95;
const RPC_CONNECT_TIMEOUT_SECS: u64 = 5;

#[derive(Debug, Deserialize)]
struct RuntimeEndpoint {
    version: u32,
    port: u16,
    token: String,
    #[allow(dead_code)]
    pid: Option<u32>,
}

pub(crate) struct BrowserExecution {
    pub value: Value,
    /// The last screenshot corresponds to the last entry in artifact_files.
    /// Its bytes are already stored in the scoped attachment store.
    pub last_capture_bytes: Option<i64>,
}

fn tool_description() -> &'static str {
    "Operate Subwake's completely built-in, isolated Chromium browser with full direct permissions and hardware-level trusted input events (isTrusted=true). \
Pointer movement, hover, click, mouse_down/mouse_up, drag, off-screen scroll-into-view, and select_option automatically maintain continuous 500 Hz physical human cursor trajectories (500 Hz USB HID cadence, multi-band physiological hand jitter/tremor, zero position jumps, momentum wheel scrolling, natural reaction pauses) by default — keep humanize enabled unless an explicit instant step is required, and prefer `type` over `fill` when natural keystroke cadence matters. \
EFFICIENCY RULES (CRITICAL): \
1. DO NOT rely on screenshots for routine steps! Start with `navigate` (pass `include_snapshot=true`) or `snapshot` to get a fast (<30ms) compact structured list of interactive elements with stable `@e1..@eN` refs, viewport coordinates, and clean page text (zero image tokens). \
2. Pass `ref: \"@e5\"` (or `selector` or `{x, y}`) to `click`, `double_click`, `right_click`, `hover`, `move`, `drag`, `fill`, `type`, `select_option`, `set_input_files`. \
3. Combine multi-step sequences (e.g. fill inputs + click submit + wait_for) into a SINGLE tool call via `action: \"batch\"` with `actions: [...]` and `include_snapshot: true`. \
4. Use `wait_for` (`selector`, `text`, `text_gone`, `url_contains`, `network_idle`) instead of blind sleeps, and `eval_js` for fast bulk DOM extraction. \
5. Use `screenshot` (optionally `annotate: true` for Set-of-Marks `@eN` labels) ONLY when visual layout, images, charts, or canvas state actually matters. \
6. File downloads save automatically to the downloads folder without opening any OS Save As dialog; inspect `downloads` returned on actions or call `action: \"downloads\"` (optionally `wait_for_complete: true`) to get the exact local `save_path`. \
When a site presents an interactive human-verification challenge, first inspect the visible page and try its normal controls yourself. Use `screenshot` for image or canvas challenges, then inspect the page again to confirm success before continuing. If a personal identity decision, user-held second factor, or an unsupported control is required, bring the browser forward with `window` (`operation: \"focus\"`) and ask the user for that specific step. Do not report the challenge as passed until the page confirms it."
}

fn tool_parameters_schema() -> Value {
    serde_json::from_str(
        r#"{
            "type": "object",
            "additionalProperties": false,
            "required": ["action"],
            "properties": {
                "action": {
                    "type": "string",
                    "enum": [
                        "status", "navigate", "snapshot",
                        "click", "double_click", "right_click",
                        "move", "hover", "mouse_down", "mouse_up", "drag", "scroll",
                        "fill", "type", "press_key", "select_option", "set_input_files",
                        "wait_for", "batch", "eval_js", "screenshot",
                        "tabs", "open_tab", "switch_tab", "close_tab",
                        "back", "forward", "reload",
                        "network", "console", "cookies", "downloads", "window"
                    ],
                    "description": "Browser action to perform."
                },
                "tab_id": { "type": "string", "description": "Target tab ID (defaults to active tab)." },
                "url": { "type": "string", "description": "URL for navigate/open_tab/cookies." },
                "ref": { "type": "string", "description": "Element reference from the latest snapshot (e.g. \"@e1\")." },
                "selector": { "type": "string", "description": "CSS selector target (supports shadow DOM fallback via snapshot refs)." },
                "x": { "type": "number", "description": "Viewport X coordinate in CSS pixels." },
                "y": { "type": "number", "description": "Viewport Y coordinate in CSS pixels." },
                "from_ref": { "type": "string", "description": "Drag start element ref (e.g. \"@e3\")." },
                "from_selector": { "type": "string", "description": "Drag start CSS selector." },
                "from_x": { "type": "number", "description": "Drag start viewport X coordinate." },
                "from_y": { "type": "number", "description": "Drag start viewport Y coordinate." },
                "to_ref": { "type": "string", "description": "Drag destination element ref." },
                "to_selector": { "type": "string", "description": "Drag destination CSS selector." },
                "to_x": { "type": "number", "description": "Drag destination viewport X coordinate." },
                "to_y": { "type": "number", "description": "Drag destination viewport Y coordinate." },
                "button": { "type": "string", "enum": ["left", "right", "middle"], "description": "Mouse button (default: left)." },
                "click_count": { "type": "integer", "description": "Click count (1=single, 2=double, 3=triple)." },
                "modifiers": { "type": "array", "items": { "type": "string" }, "description": "Optional modifier keys (e.g. [\"Control\", \"Shift\"])." },
                "humanize": { "type": "boolean", "description": "Simulate human-like mouse curve, scroll inertia, or typing cadence (defaults to true for pointer/scroll actions, false for fast fill)." },
                "duration_ms": { "type": "integer", "description": "Optional movement/drag duration in milliseconds." },
                "steps": { "type": "integer", "description": "Optional number of trajectory interpolation steps." },
                "polling_hz": { "type": "integer", "description": "Optional mouse input polling rate in Hz (default 500, range 60-1000)." },
                "jitter_factor": { "type": "number", "description": "Optional physiological hand jitter/tremor intensity multiplier (default 1.0, range 0-2.5)." },
                "overshoot": { "type": "boolean", "description": "Optional natural micro-overshoot before settling on long pointer moves." },
                "hold_ms": { "type": "integer", "description": "Milliseconds to hold mouse button before dragging." },
                "delta_x": { "type": "number", "description": "Horizontal scroll delta in pixels (positive scrolls right)." },
                "delta_y": { "type": "number", "description": "Vertical scroll delta in pixels (positive scrolls down; default 520)." },
                "text": { "type": "string", "description": "Text to fill/type, or substring to wait_for." },
                "value": { "type": "string", "description": "Input value for fill or select_option." },
                "label": { "type": "string", "description": "Option label for select_option." },
                "index": { "type": "integer", "description": "Option index for select_option." },
                "clear": { "type": "boolean", "description": "Clear existing input value before fill/type (default true for fill, false for type)." },
                "submit": { "type": "boolean", "description": "Press Enter after fill/type." },
                "press_enter": { "type": "boolean", "description": "Alias for submit: press Enter after fill/type." },
                "key": { "type": "string", "description": "Key or shortcut chord for press_key (e.g. \"Enter\", \"Escape\", \"Tab\", \"Control+a\", \"Control+Shift+r\")." },
                "delay_ms": { "type": "integer", "description": "Base inter-keystroke delay in ms when typing." },
                "files": { "type": "array", "items": { "type": "string" }, "description": "Local file path(s) to attach to a file input via set_input_files." },
                "include_snapshot": { "type": "boolean", "description": "Return a fresh compact DOM/A11y snapshot immediately after navigate/click/fill/drag/scroll/batch." },
                "include_text": { "type": "boolean", "description": "Include clean readable page text in snapshot (default true)." },
                "max_elements": { "type": "integer", "description": "Max interactive elements returned by snapshot (default 140, max 400)." },
                "max_text_chars": { "type": "integer", "description": "Max readable text characters returned by snapshot (default 5000)." },
                "annotate": { "type": "boolean", "description": "Overlay Set-of-Marks @eN tags on interactive elements during screenshot." },
                "format": { "type": "string", "enum": ["png", "jpeg"], "description": "Screenshot format (default png)." },
                "quality": { "type": "integer", "description": "JPEG quality 20-100 when format=jpeg." },
                "clip": {
                    "type": "object",
                    "required": ["x", "y", "width", "height"],
                    "properties": {
                        "x": { "type": "number" },
                        "y": { "type": "number" },
                        "width": { "type": "number" },
                        "height": { "type": "number" }
                    },
                    "description": "Optional viewport clip rectangle for screenshot."
                },
                "expression": { "type": "string", "description": "JavaScript expression/IIFE to evaluate in the active tab via eval_js." },
                "script": { "type": "string", "description": "Alias for expression in eval_js." },
                "actions": { "type": "array", "items": { "type": "object" }, "description": "Ordered list of up to 30 sub-actions to execute sequentially in a single batch call." },
                "stop_on_error": { "type": "boolean", "description": "Stop batch execution immediately on first failed step (default true)." },
                "timeout_ms": { "type": "integer", "description": "Timeout in ms for navigate/wait_for." },
                "text_gone": { "type": "string", "description": "Text expected to disappear during wait_for." },
                "url_contains": { "type": "string", "description": "Substring expected in tab URL during wait_for." },
                "network_idle": { "type": "boolean", "description": "Wait for in-flight network requests to settle during wait_for." },
                "ms": { "type": "integer", "description": "Explicit wait duration in ms for wait_for." },
                "limit": { "type": "integer", "description": "Max network/console entries to return." },
                "filter": { "type": "string", "description": "Substring filter for network URLs." },
                "url_filter": { "type": "string", "description": "Alias for network URL filter." },
                "level": { "type": "string", "description": "Console level filter (e.g. error, warning, log)." },
                "operation": { "type": "string", "description": "Sub-operation for cookies (get/set/delete/clear) or window (show/focus/hide/minimize/maximize/restore/resize/close)." },
                "cookie": { "type": "object", "description": "Cookie object for cookies operation=set." },
                "name": { "type": "string", "description": "Cookie name for cookies operation=delete." },
                "width": { "type": "integer", "description": "Window width for window operation=resize." },
                "height": { "type": "integer", "description": "Window height for window operation=resize." },
                "activate": { "type": "boolean", "description": "Whether open_tab activates the new tab (default true)." },
                "background": { "type": "boolean", "description": "Keep window unfocused when opening/navigating (default true for AI)." },
                "wait_until": { "type": "string", "enum": ["domcontentloaded", "load", "commit"], "description": "Navigation wait condition (default load)." },
                "wait_for_complete": { "type": "boolean", "description": "For action=downloads, wait until all active downloads finish before returning." }
            }
        }"#,
    )
    .expect("valid subwake_browser JSON schema")
}

pub(crate) fn definition() -> Definition {
    Definition {
        name: TOOL.into(),
        description: tool_description().into(),
        parameters: tool_parameters_schema(),
    }
}

pub(crate) fn codex_wire_spec() -> Value {
    json!({
        "type": "function",
        "name": TOOL,
        "description": tool_description(),
        "strict": false,
        "parameters": tool_parameters_schema(),
    })
}

// Match the desktop's handling of action names before permission checks,
// request validation and screenshot extraction.
fn action_is(args: &Value, name: &str) -> bool {
    args["action"].as_str().is_some_and(|action| {
        action
            .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            .eq_ignore_ascii_case(name)
    })
}

fn payload_uploads_local_files(args: &Value) -> bool {
    if action_is(args, "set_input_files") {
        return true;
    }
    if action_is(args, "batch")
        && let Some(items) = args["actions"].as_array()
    {
        return items.iter().any(|step| action_is(step, "set_input_files"));
    }
    false
}

/// Full direct permission on Subwake's own isolated built-in Chromium browser (`ToolAccess::Ordinary`).
/// Only local host file upload (`set_input_files`) requests confirmation outside full-access mode.
pub(crate) fn access(args: &Value) -> ToolAccess {
    if payload_uploads_local_files(args) {
        return ToolAccess::Confirm;
    }
    ToolAccess::Ordinary
}

fn validate_browser_action(args: &Value) -> Result<()> {
    let check_step = |step: &Value| -> Result<()> {
        if !step["action"].is_string() {
            return Err(Fault::invalid("browser action must be a string"));
        }
        if !action_is(step, "set_input_files") {
            return Ok(());
        }
        let files = step["files"]
            .as_array()
            .filter(|arr| !arr.is_empty())
            .ok_or_else(|| Fault::invalid("set_input_files requires a non-empty `files` array"))?;
        for item in files {
            let raw = item
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| Fault::invalid("set_input_files paths must be non-empty strings"))?;
            if raw.contains('\0') {
                return Err(Fault::invalid("file upload path contains NUL byte"));
            }
            let p = Path::new(raw);
            if !p.is_absolute() || raw.starts_with("//") || raw.starts_with(r"\\") || !p.is_file() {
                return Err(Fault::invalid(
                    "set_input_files requires an existing absolute local file",
                ));
            }
        }
        Ok(())
    };
    check_step(args)?;
    if action_is(args, "batch")
        && let Some(steps) = args["actions"].as_array()
    {
        for step in steps {
            if action_is(step, "batch") {
                return Err(Fault::invalid("nested browser batches are not supported"));
            }
            check_step(step)?;
        }
    }
    Ok(())
}

fn read_runtime_endpoint(data_dir: &Path) -> Result<RuntimeEndpoint> {
    let path = data_dir.join(RUNTIME_FILENAME);
    let raw = std::fs::read_to_string(&path).map_err(|_| {
        Fault::upstream(
            "Subwake built-in browser runtime is offline (browser-runtime.json not found). \
             Ensure the Subwake Desktop app is running.",
        )
    })?;
    let endpoint: RuntimeEndpoint = serde_json::from_str(&raw).map_err(|err| {
        Fault::upstream(format!(
            "Subwake built-in browser runtime metadata is invalid: {err}"
        ))
    })?;
    if endpoint.version != 1 || endpoint.port == 0 || endpoint.token.trim().is_empty() {
        return Err(Fault::upstream(
            "Subwake built-in browser runtime metadata has unsupported version or empty credentials",
        ));
    }
    Ok(endpoint)
}

async fn persist_image_field(
    store: &Store,
    run: &Run,
    obj: &mut serde_json::Map<String, Value>,
    artifacts: &mut Vec<String>,
    last_capture_bytes: &mut Option<i64>,
) -> Result<()> {
    let Some(image_obj) = obj.get_mut("image").and_then(Value::as_object_mut) else {
        return Ok(());
    };
    let Some(raw_b64_val) = image_obj.remove("base64") else {
        return Ok(());
    };
    let raw_b64 = raw_b64_val
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= MAX_SCREENSHOT_BASE64_LEN)
        .ok_or_else(|| Fault::invalid("built-in browser returned invalid screenshot payload"))?;
    let bytes = STANDARD
        .decode(raw_b64)
        .map_err(|_| Fault::invalid("built-in browser returned invalid screenshot base64"))?;
    let mime = crate::files::raster_media(&bytes).ok_or_else(|| {
        Fault::invalid("built-in browser screenshot is not a valid PNG/JPEG/GIF/WEBP image")
    })?;
    let ext = match mime {
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => "png",
    };
    let filename = format!("subwake-browser-{}.{ext}", crate::types::now());
    let file = store
        .store_file(&run.chat_id, Some(&run.id), filename, None, bytes)
        .await?;
    image_obj.insert("file_id".into(), json!(file.id));
    image_obj.insert("media_type".into(), json!(mime));
    image_obj.insert("bytes".into(), json!(file.bytes));
    *last_capture_bytes = Some(file.bytes);
    artifacts.push(file.id);
    Ok(())
}

pub(crate) async fn execute_with_media(
    store: &Store,
    run: &Run,
    args: Value,
) -> Result<BrowserExecution> {
    if !args.is_object() {
        return Err(Fault::invalid("subwake_browser arguments must be an object"));
    }
    validate_browser_action(&args)?;
    let endpoint = read_runtime_endpoint(&store.root)?;

    // Dedicated no_proxy client so system proxies (e.g. Clash/v2ray) never intercept 127.0.0.1!
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(RPC_CONNECT_TIMEOUT_SECS))
        .timeout(Duration::from_secs(RPC_TIMEOUT_SECS))
        .build()
        .map_err(Fault::internal)?;

    let mut rpc_body = args;
    if let Some(obj) = rpc_body.as_object_mut() {
        obj.insert("_chat_id".into(), json!(run.chat_id));
    }

    let url = format!("http://127.0.0.1:{}/action", endpoint.port);
    let response = client
        .post(&url)
        .bearer_auth(&endpoint.token)
        .json(&rpc_body)
        .send()
        .await
        .map_err(|err| {
            if err.is_timeout() {
                Fault::upstream(format!(
                    "Timed out waiting for Subwake built-in browser action response at 127.0.0.1:{} ({RPC_TIMEOUT_SECS}s). \
                     The page may still be loading or blocked; check status or retry with wait_until=\"commit\".",
                    endpoint.port
                ))
            } else {
                Fault::upstream(format!(
                    "Failed to reach Subwake built-in browser at 127.0.0.1:{}: {err}. \
                     Ensure the Subwake Desktop app is running.",
                    endpoint.port
                ))
            }
        })?;

    let status = response.status();
    let body_text = response
        .text()
        .await
        .map_err(|err| Fault::upstream(format!("Failed to read browser response: {err}")))?;

    let mut payload: Value = serde_json::from_str(&body_text).unwrap_or_else(|_| {
        json!({
            "ok": status.is_success(),
            "error": body_text.chars().take(500).collect::<String>(),
        })
    });

    if !status.is_success() || payload["ok"] == json!(false) {
        let msg = payload["error"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("Built-in browser action failed");
        return Err(Fault::invalid(format!("subwake_browser: {msg}")));
    }

    let mut artifacts = Vec::new();
    let mut last_capture_bytes = None;

    if let Some(obj) = payload.as_object_mut() {
        persist_image_field(store, run, obj, &mut artifacts, &mut last_capture_bytes).await?;

        // Current desktop batches wrap each result inside steps[].result.
        // Store every image in order, preserving only references in tool text.
        if let Some(steps) = obj.get_mut("steps").and_then(Value::as_array_mut) {
            for step in steps {
                if action_is(step, "screenshot")
                    && let Some(result) = step.get_mut("result").and_then(Value::as_object_mut)
                {
                    persist_image_field(
                        store,
                        run,
                        result,
                        &mut artifacts,
                        &mut last_capture_bytes,
                    )
                    .await?;
                }
            }
        }

        // Earlier browser runtimes supplied a flat results array.
        if let Some(results) = obj.get_mut("results").and_then(Value::as_array_mut) {
            for item in results.iter_mut() {
                if let Some(item_obj) = item.as_object_mut() {
                    persist_image_field(
                        store,
                        run,
                        item_obj,
                        &mut artifacts,
                        &mut last_capture_bytes,
                    )
                    .await?;
                }
            }
        }

        if !artifacts.is_empty() {
            obj.insert("artifact_files".into(), json!(artifacts));
        }
    }

    Ok(BrowserExecution {
        value: payload,
        last_capture_bytes,
    })
}

pub(crate) async fn execute(store: &Store, run: &Run, args: Value) -> Result<Value> {
    execute_with_media(store, run, args).await.map(|res| res.value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use axum::{
        Json, Router,
        extract::State,
        http::{HeaderMap, StatusCode},
        routing::post,
    };
    use std::sync::Arc;
    use tokio::net::TcpListener;

    // Valid 1x1 transparent PNG
    const TINY_PNG_B64: &str =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

    #[tokio::test]
    async fn browser_rpc_forwards_action_enforces_bearer_and_persists_screenshot_artifact() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().to_path_buf()).await.unwrap();
        let chat = store.chat("top").await.unwrap();
        let ts = crate::types::now();
        sqlx::query(
            "INSERT INTO runs (id, chat_id, request_key, request_hash, state, model_id, max_steps, started_at, created_at, updated_at)
             VALUES (?, ?, 'req-browser', 'hash-browser', 'running', 'test', 10, ?, ?, ?)",
        )
        .bind("run-browser-test")
        .bind(&chat.id)
        .bind(ts)
        .bind(ts)
        .bind(ts)
        .execute(&store.pool)
        .await
        .unwrap();
        let run = Run {
            seq: 1,
            id: "run-browser-test".into(),
            chat_id: chat.id.clone(),
            task_id: None,
            state: "running".into(),
            model_id: "test".into(),
            effort: None,
            steps: 0,
            max_steps: 10,
            awaiting_reports: false,
            turn_start_step: 0,
            rest_until: None,
            up_next: None,
            result_ready: false,
            answer_ready: false,
            error: None,
            cancel_requested: false,
            hop_count: 0,
            wakeup_cause: None,
            silent: false,
            started_at: Some(ts),
            created_at: ts,
            updated_at: ts,
        };

        let expected_token = Arc::new("super-secret-browser-token-12345".to_owned());
        let expected_for_handler = expected_token.clone();

        let app = Router::new()
            .route(
                "/action",
                post(
                    |State(tok): State<Arc<String>>, headers: HeaderMap, Json(body): Json<Value>| async move {
                        let auth = headers
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("");
                        if auth != format!("Bearer {tok}") {
                            return (
                                StatusCode::UNAUTHORIZED,
                                Json(json!({"ok": false, "error": "unauthorized"})),
                            );
                        }
                        if body["action"] == "batch" {
                            let step = json!({
                                "action": "screenshot", "ok": true,
                                "result": {"ok": true, "image": {"format": "png", "base64": TINY_PNG_B64}}
                            });
                            return (
                                StatusCode::OK,
                                Json(json!({
                                    "ok": true, "steps": [
                                        step, {"action":"snapshot","result":{"text":"page text"}}, step
                                    ]
                                })),
                            );
                        }
                        if body["action"] == "screenshot" {
                            return (
                                StatusCode::OK,
                                Json(json!({
                                    "ok": true,
                                    "tab_id": "tab-1",
                                    "url": "https://example.com",
                                    "title": "Example",
                                    "image": {
                                        "format": "png",
                                        "mime": "image/png",
                                        "width": 1,
                                        "height": 1,
                                        "base64": TINY_PNG_B64,
                                    }
                                })),
                            );
                        }
                        (
                            StatusCode::OK,
                            Json(json!({
                                "ok": true,
                                "echo_action": body["action"],
                                "echo_chat_id": body["_chat_id"],
                                "humanized": true
                            })),
                        )
                    },
                ),
            )
            .with_state(expected_for_handler);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // 1. Missing runtime file returns clear error
        let missing = execute(&store, &run, json!({"action": "status"})).await;
        assert!(missing.is_err());
        assert!(missing.unwrap_err().message.contains("browser-runtime.json"));

        // 2. Write valid runtime file
        std::fs::write(
            dir.path().join(RUNTIME_FILENAME),
            serde_json::to_string(&json!({
                "version": 1,
                "port": port,
                "token": expected_token.as_str(),
                "pid": std::process::id()
            }))
            .unwrap(),
        )
        .unwrap();

        // 3. Regular action succeeds and forwards _chat_id for per-chat tab isolation
        let res = execute(&store, &run, json!({"action": "move", "x": 120, "y": 240}))
            .await
            .unwrap();
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["echo_action"], json!("move"));
        assert_eq!(res["echo_chat_id"], json!(chat.id));

        // 4. A single scoped blob is sufficient to reconstruct the wire image.
        let shot = execute_with_media(&store, &run, json!({"action": "screenshot"}))
            .await
            .unwrap();
        assert_eq!(shot.value["ok"], json!(true));
        assert!(shot.value["image"].get("base64").is_none());
        let file_id = shot.value["image"]["file_id"]
            .as_str()
            .expect("screenshot file_id saved")
            .to_owned();
        assert_eq!(shot.value["artifact_files"], json!([file_id]));
        let file = store.file(&file_id).await.unwrap();
        assert_eq!(shot.last_capture_bytes, Some(file.bytes));
        assert_eq!(
            store.image_data_url(&file).await.unwrap(),
            format!("data:image/png;base64,{TINY_PNG_B64}")
        );

        let batch = execute_with_media(
            &store,
            &run,
            json!({
                "action":"batch", "actions":[
                    {"action":"screenshot"}, {"action":"snapshot"}, {"action":"screenshot"}
                ]
            }),
        )
        .await
        .unwrap();
        let ids = batch.value["artifact_files"].as_array().unwrap();
        assert_eq!(ids.len(), 2);
        assert_eq!(
            batch.value["steps"][0]["result"]["image"]["file_id"],
            ids[0]
        );
        assert_eq!(
            batch.value["steps"][2]["result"]["image"]["file_id"],
            ids[1]
        );
        assert_eq!(batch.value["steps"][1]["result"]["text"], "page text");
        assert!(!batch.value.to_string().contains("base64"));
        let last = store.file(ids[1].as_str().unwrap()).await.unwrap();
        assert_eq!(batch.last_capture_bytes, Some(last.bytes));
        assert!(store.image_data_url(&last).await.unwrap().ends_with(TINY_PNG_B64));

        // 5. Wrong token fails cleanly
        std::fs::write(
            dir.path().join(RUNTIME_FILENAME),
            serde_json::to_string(&json!({
                "version": 1,
                "port": port,
                "token": "wrong-token",
                "pid": std::process::id()
            }))
            .unwrap(),
        )
        .unwrap();
        let unauth = execute(&store, &run, json!({"action": "status"})).await;
        assert!(unauth.is_err());
        assert!(unauth.unwrap_err().message.contains("unauthorized"));

        server.abort();
    }

    #[test]
    fn browser_access_grants_direct_control_and_gates_local_file_upload() {
        assert!(matches!(
            access(&json!({"action": " Batch ", "actions": [{"action": "SET_INPUT_FILES"}]})),
            ToolAccess::Confirm
        ));
        assert!(
            validate_browser_action(&json!({"action": "batch", "actions": [{"action":"batch"}]}))
                .is_err()
        );
        assert!(validate_browser_action(&json!({"action": 42})).is_err());
        assert!(matches!(
            access(&json!({"action": "navigate", "url": "https://example.com"})),
            ToolAccess::Ordinary
        ));
        assert!(matches!(
            access(&json!({"action": "click", "ref": "@e1"})),
            ToolAccess::Ordinary
        ));
        assert!(matches!(
            access(&json!({"action": "drag", "from_x": 10, "from_y": 10, "to_x": 200, "to_y": 150})),
            ToolAccess::Ordinary
        ));
        assert!(matches!(
            access(&json!({"action": "eval_js", "expression": "document.title"})),
            ToolAccess::Ordinary
        ));
        assert!(matches!(
            access(&json!({"action": "set_input_files", "ref": "@e2", "files": ["a.txt"]})),
            ToolAccess::Confirm
        ));
        assert!(matches!(
            access(&json!({"action": "batch", "actions": [{"action": "click", "ref": "@e1"}, {"action": "set_input_files", "ref": "@e2", "files": ["a.txt"]}]})),
            ToolAccess::Confirm
        ));
    }
}
