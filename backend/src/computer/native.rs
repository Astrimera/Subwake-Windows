mod accessibility;
mod apps;
mod capture;
mod input;
mod overlay;
mod trajectory;
mod virtual_desktop;
mod windows;

use super::{Mode, session::Identity};
use ::windows::Win32::{
    Foundation::{HWND, RECT},
    System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
    UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext},
};
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::time::{Duration, Instant};
use windows::Window;

pub(super) use windows::identity;

const MAX_BATCH_STEPS: usize = 16;

#[derive(Clone, Copy)]
struct CursorTrack {
    pos: (i32, i32),
    last_angle: Option<f64>,
    last_move_at: Instant,
}

pub(super) struct Desktop {
    snapshot: Option<Snapshot>,
    last_child: Option<(String, isize)>,
    bg_cursors: HashMap<String, CursorTrack>,
    fg_last_move: Option<(f64, Instant)>,
    overlay: overlay::CursorOverlay,
    _com: Apartment,
}

struct Apartment;

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

struct Snapshot {
    id: String,
    window_id: String,
    time: Instant,
    rect: RECT,
    region: Region,
    image_width: i32,
    image_height: i32,
    elements: Vec<::windows::Win32::UI::Accessibility::IUIAutomationElement>,
    signature: Option<Vec<u8>>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
struct Region {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case", tag = "action", deny_unknown_fields)]
enum Action {
    ListApps,
    ListWindows,
    GetWindow {
        window_id: String,
    },
    LaunchApp {
        app: String,
    },
    DesktopState {
        #[serde(default)]
        primary_only: bool,
    },
    PreviewWindow {
        window_id: String,
    },
    WindowState {
        window_id: String,
        #[serde(default = "yes")]
        include_screenshot: bool,
        #[serde(default)]
        include_text: bool,
        #[serde(default)]
        annotate: bool,
        #[serde(default)]
        text_offset: usize,
        crop: Option<Region>,
    },
    FindElements {
        window_id: String,
        name_contains: Option<String>,
        control_type: Option<String>,
        automation_id: Option<String>,
        #[serde(default = "default_max_results")]
        max_results: usize,
    },
    ActivateWindow {
        window_id: String,
    },
    ManageWindow {
        window_id: String,
        operation: String,
        x: Option<i32>,
        y: Option<i32>,
        width: Option<i32>,
        height: Option<i32>,
        desktop_id: Option<String>,
        #[serde(default)]
        observe_after: bool,
    },
    Wait {
        #[serde(default = "default_wait_ms")]
        ms: u64,
        title_contains: Option<String>,
        window_id: Option<String>,
    },
    Hover {
        window_id: String,
        snapshot_id: Option<String>,
        element_index: Option<usize>,
        x: Option<i32>,
        y: Option<i32>,
        #[serde(default = "yes")]
        restore_focus: bool,
        #[serde(default)]
        observe_after: bool,
    },
    Click {
        window_id: String,
        snapshot_id: Option<String>,
        element_index: Option<usize>,
        x: Option<i32>,
        y: Option<i32>,
        #[serde(default)]
        button: input::Button,
        click_count: Option<u8>,
        #[serde(default = "yes")]
        restore_focus: bool,
        #[serde(default)]
        observe_after: bool,
    },
    Drag {
        window_id: String,
        snapshot_id: Option<String>,
        x: i32,
        y: i32,
        to_x: i32,
        to_y: i32,
        #[serde(default = "yes")]
        restore_focus: bool,
        #[serde(default)]
        observe_after: bool,
    },
    PressKey {
        window_id: String,
        key: String,
        #[serde(default = "yes")]
        restore_focus: bool,
        #[serde(default)]
        observe_after: bool,
    },
    TypeText {
        window_id: String,
        text: String,
        #[serde(default = "yes")]
        restore_focus: bool,
        #[serde(default)]
        observe_after: bool,
    },
    Scroll {
        window_id: String,
        snapshot_id: Option<String>,
        x: i32,
        y: i32,
        #[serde(default)]
        scroll_x: i32,
        #[serde(default)]
        scroll_y: i32,
        #[serde(default = "yes")]
        restore_focus: bool,
        #[serde(default)]
        observe_after: bool,
    },
    SetValue {
        window_id: String,
        snapshot_id: Option<String>,
        element_index: usize,
        value: String,
        #[serde(default)]
        observe_after: bool,
    },
    #[serde(rename = "secondary_action")]
    PerformSecondary {
        window_id: String,
        snapshot_id: Option<String>,
        element_index: usize,
        name: String,
        #[serde(default)]
        observe_after: bool,
    },
    Batch {
        window_id: String,
        steps: Vec<Value>,
        #[serde(default = "yes")]
        restore_focus: bool,
        #[serde(default)]
        observe_after: bool,
        #[serde(default)]
        annotate: bool,
    },
}

fn yes() -> bool {
    true
}

fn default_wait_ms() -> u64 {
    600
}

fn default_max_results() -> usize {
    40
}

struct MutationOutcome {
    method: &'static str,
    window_title: String,
    observe_window_id: Option<String>,
    pre_signature: Option<Vec<u8>>,
}

impl Desktop {
    pub(super) fn open() -> Result<Self> {
        windows::require_interactive()?;
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            RoInitialize(RO_INIT_MULTITHREADED)?;
        }
        Ok(Self {
            snapshot: None,
            last_child: None,
            bg_cursors: HashMap::new(),
            fg_last_move: None,
            overlay: overlay::CursorOverlay::spawn(),
            _com: Apartment,
        })
    }

    fn recent_prev_angle(&self, window_id: &str, is_bg: bool) -> Option<f64> {
        let max_age = Duration::from_millis(1500);
        if is_bg {
            self.bg_cursors
                .get(window_id)
                .filter(|c| c.last_move_at.elapsed() < max_age)
                .and_then(|c| c.last_angle)
        } else {
            self.fg_last_move
                .filter(|(_, at)| at.elapsed() < max_age)
                .map(|(ang, _)| ang)
        }
    }

    fn pointer_from(&self, window_id: &str, is_bg: bool) -> Option<(i32, i32)> {
        if is_bg {
            self.bg_cursors.get(window_id).map(|c| c.pos)
        } else {
            input::current_cursor_pos()
        }
    }

    fn record_pointer(&mut self, window_id: &str, is_bg: bool, outcome: input::PointerOutcome) {
        let now = Instant::now();
        if is_bg {
            self.bg_cursors.insert(
                window_id.to_owned(),
                CursorTrack {
                    pos: outcome.end_pt,
                    last_angle: outcome.last_angle,
                    last_move_at: now,
                },
            );
        } else if let Some(ang) = outcome.last_angle {
            self.fg_last_move = Some((ang, now));
        }
    }

    fn preferred_child(&self, window_id: &str) -> Option<HWND> {
        self.last_child
            .as_ref()
            .filter(|(id, _)| id == window_id)
            .map(|(_, raw)| HWND(*raw as *mut _))
    }

    fn remember_child(&mut self, window_id: &str, child: HWND) {
        if !child.0.is_null() {
            self.last_child = Some((window_id.to_owned(), child.0 as isize));
        }
    }

    fn pre_signature_for(&self, window: &Window, needed: bool) -> Option<Vec<u8>> {
        if !needed {
            return None;
        }
        if let Some(snap) = self.snapshot.as_ref()
            && snap.window_id == window.id
            && snap.rect == window.rect
            && snap.time.elapsed() < Duration::from_secs(12)
            && let Some(sig) = snap.signature.as_ref()
        {
            return Some(sig.clone());
        }
        capture::capture_signature(window)
    }

    pub(super) fn perform(&mut self, args: Value) -> Result<Value> {
        self.perform_with_options(args, false)
    }

    fn perform_with_options(&mut self, mut args: Value, inside_batch: bool) -> Result<Value> {
        windows::require_interactive()?;
        let mode: Mode = args
            .as_object_mut()
            .and_then(|obj| obj.remove("session"))
            .map(serde_json::from_value)
            .transpose()
            .map_err(|err| anyhow::anyhow!("invalid session mode: {err}"))?
            .unwrap_or(Mode::Background);
        let show_cursor = args
            .as_object_mut()
            .and_then(|obj| obj.remove("show_cursor"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let humanize = args
            .as_object_mut()
            .and_then(|obj| obj.remove("humanize"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let action: Action = serde_json::from_value(args)
            .map_err(|err| anyhow::anyhow!("invalid computer action arguments: {err}"))?;
        let is_bg = mode == Mode::Background;

        let outcome = match action {
            Action::ListApps => return apps::list(),
            Action::ListWindows => return Ok(json!({"ok": true, "windows": windows::list()?})),
            Action::GetWindow { window_id } => {
                return Ok(json!({"ok": true, "window": windows::get(&window_id)?}));
            }
            Action::DesktopState { primary_only } => {
                let frame = capture::desktop_screenshot(primary_only)?;
                let list = windows::list()?;
                return Ok(json!({
                    "ok": true,
                    "method": frame.method,
                    "screenshot": frame.details,
                    "image_png": frame.base64,
                    "windows": list
                }));
            }
            Action::PreviewWindow { window_id } => {
                let mut window = windows::get(&window_id)?;
                if window.minimized {
                    window = windows::ensure_renderable_in_background(&window)?;
                }
                let frame = capture::thumbnail(&window)?;
                return Ok(json!({
                    "ok": true,
                    "window": window,
                    "method": frame.method,
                    "width": frame.image_width,
                    "height": frame.image_height,
                    "image_png": frame.base64
                }));
            }
            Action::WindowState {
                window_id,
                include_screenshot,
                include_text,
                annotate,
                text_offset,
                crop,
            } => {
                return self.snapshot(
                    &window_id,
                    mode,
                    include_screenshot,
                    include_text,
                    annotate,
                    text_offset,
                    crop,
                );
            }
            Action::FindElements {
                window_id,
                name_contains,
                control_type,
                automation_id,
                max_results,
            } => {
                let window = windows::get(&window_id)?;
                let found = accessibility::find_elements(
                    &window,
                    name_contains.as_deref(),
                    control_type.as_deref(),
                    automation_id.as_deref(),
                    max_results,
                )?;
                let rect = window.rect;
                let (region, image_width, image_height, signature) = match self.snapshot.as_ref() {
                    Some(prev) if prev.window_id == window.id && prev.rect == rect => (
                        prev.region,
                        prev.image_width,
                        prev.image_height,
                        prev.signature.clone(),
                    ),
                    _ => (
                        Region {
                            x: 0,
                            y: 0,
                            width: (rect.right - rect.left).max(1),
                            height: (rect.bottom - rect.top).max(1),
                        },
                        (rect.right - rect.left).max(1),
                        (rect.bottom - rect.top).max(1),
                        None,
                    ),
                };
                let id = crate::types::id();
                self.snapshot = Some(Snapshot {
                    id: id.clone(),
                    window_id: window.id.clone(),
                    time: Instant::now(),
                    rect,
                    region,
                    image_width,
                    image_height,
                    elements: found.elements,
                    signature,
                });
                let mut out = json!({
                    "ok": true,
                    "method": "uia_find_elements",
                    "window": window,
                    "window_title": window.title,
                    "snapshot_id": id
                });
                if let Some(obj) = found.state.as_object() {
                    for (k, v) in obj {
                        out[k] = v.clone();
                    }
                }
                return Ok(out);
            }
            Action::Wait {
                ms,
                title_contains,
                window_id,
            } => {
                let clamped = ms.clamp(50, 10_000);
                let deadline = Instant::now() + Duration::from_millis(clamped);
                if title_contains.is_none() && window_id.is_none() {
                    std::thread::sleep(Duration::from_millis(clamped));
                    return Ok(json!({"ok": true, "waited_ms": clamped, "method": "wait"}));
                }
                let needle = title_contains.as_deref().map(str::to_ascii_lowercase);
                loop {
                    if let Some(ref wid) = window_id
                        && let Ok(win) = windows::get(wid)
                    {
                        return Ok(
                            json!({"ok": true, "matched": true, "window": win, "method": "wait"}),
                        );
                    }
                    if let Some(ref target) = needle {
                        let matches: Vec<_> = windows::list()?
                            .into_iter()
                            .filter(|w| w.title.to_ascii_lowercase().contains(target))
                            .collect();
                        if !matches.is_empty() {
                            return Ok(
                                json!({"ok": true, "matched": true, "windows": matches, "method": "wait"}),
                            );
                        }
                    }
                    if Instant::now() >= deadline {
                        return Ok(
                            json!({"ok": true, "matched": false, "waited_ms": clamped, "method": "wait"}),
                        );
                    }
                    std::thread::sleep(Duration::from_millis(150));
                }
            }
            Action::LaunchApp { app } => {
                apps::launch(&app, is_bg)?;
                return Ok(json!({
                    "ok": true,
                    "method": if is_bg { "launch_background" } else { "launch_foreground" }
                }));
            }
            Action::ActivateWindow { window_id } => {
                let window = windows::get(&window_id)?;
                ensure!(
                    !is_bg,
                    "background mode does not steal foreground focus; use foreground session only if you explicitly want to bring this window to the front"
                );
                input::activate(&window)?;
                if !inside_batch {
                    self.snapshot = None;
                }
                return Ok(json!({
                    "ok": true,
                    "method": "foreground_activate",
                    "window_title": window.title
                }));
            }
            Action::ManageWindow {
                window_id,
                operation,
                x,
                y,
                width,
                height,
                desktop_id,
                observe_after,
            } => {
                let window = windows::get(&window_id)?;
                let title = window.title.clone();
                let should_observe =
                    observe_after && !inside_batch && !operation.eq_ignore_ascii_case("close");
                let pre_sig = self.pre_signature_for(&window, should_observe);
                let m = windows::manage(
                    &window,
                    &operation,
                    x,
                    y,
                    width,
                    height,
                    desktop_id.as_deref(),
                    !is_bg,
                )?;
                MutationOutcome {
                    method: m,
                    window_title: title,
                    observe_window_id: should_observe.then_some(window_id),
                    pre_signature: pre_sig,
                }
            }
            Action::Hover {
                window_id,
                snapshot_id,
                element_index,
                x,
                y,
                restore_focus,
                observe_after,
            } => {
                let window = windows::get(&window_id)?;
                let title = window.title.clone();
                let should_observe = observe_after && !inside_batch;
                let pre_sig = self.pre_signature_for(&window, should_observe);
                let from_hint = self.pointer_from(&window_id, is_bg);
                let prev_angle = self.recent_prev_angle(&window_id, is_bg);
                let (point, target_rect) = {
                    let snapshot = self.bound(&window, snapshot_id.as_deref())?;
                    match (element_index, x, y) {
                        (Some(index), None, None) => {
                            let el = snapshot.element(index)?;
                            let rect_opt = accessibility::bounding_rect(el);
                            let pt = if humanize && let Some(r) = rect_opt {
                                trajectory::pick_human_point_in_rect(
                                    r,
                                    from_hint,
                                    trajectory::Bounds {
                                        left: window.rect.left,
                                        top: window.rect.top,
                                        right: window.rect.right.max(window.rect.left + 1),
                                        bottom: window.rect.bottom.max(window.rect.top + 1),
                                    },
                                    None,
                                )
                            } else {
                                accessibility::click_point(el)?
                            };
                            (pt, rect_opt)
                        }
                        (None, Some(ix), Some(iy)) => (snapshot.position(ix, iy)?, None),
                        _ => bail!("supply either element_index or x and y"),
                    }
                };
                let ctx = input::PointerCtx {
                    from: from_hint,
                    prev_angle,
                    target_rect,
                    humanize,
                    overlay: show_cursor.then_some(&self.overlay),
                };
                let m = if is_bg {
                    let outcome = input::bg_hover(&window, point, &ctx)?;
                    self.remember_child(&window_id, outcome.hwnd);
                    self.record_pointer(&window_id, true, outcome);
                    "background_message"
                } else {
                    let outcome = input::hover(&window, point, restore_focus, &ctx)?;
                    self.record_pointer(&window_id, false, outcome);
                    "foreground_send_input"
                };
                MutationOutcome {
                    method: m,
                    window_title: title,
                    observe_window_id: should_observe.then_some(window_id),
                    pre_signature: pre_sig,
                }
            }
            Action::Click {
                window_id,
                snapshot_id,
                element_index,
                x,
                y,
                button,
                click_count,
                restore_focus,
                observe_after,
            } => {
                let window = windows::get(&window_id)?;
                let title = window.title.clone();
                let count = click_count.unwrap_or(1);
                ensure!((1..=3).contains(&count), "click count must be 1–3");
                let should_observe = observe_after && !inside_batch;
                let pre_sig = self.pre_signature_for(&window, should_observe);
                let from_hint = self.pointer_from(&window_id, is_bg);
                let prev_angle = self.recent_prev_angle(&window_id, is_bg);
                let m = match (element_index, x, y) {
                    (Some(index), None, None) => {
                        let (direct_method, child_opt, visual_pt, fallback_pt, rect_opt) = {
                            let snapshot = self.bound(&window, snapshot_id.as_deref())?;
                            let element = snapshot.element(index)?;
                            let child_opt = accessibility::native_hwnd(element);
                            let rect_opt = accessibility::bounding_rect(element);
                            let pt_hint = if humanize && let Some(r) = rect_opt {
                                Some(trajectory::pick_human_point_in_rect(
                                    r,
                                    from_hint,
                                    trajectory::Bounds {
                                        left: window.rect.left,
                                        top: window.rect.top,
                                        right: window.rect.right.max(window.rect.left + 1),
                                        bottom: window.rect.bottom.max(window.rect.top + 1),
                                    },
                                    None,
                                ))
                            } else {
                                accessibility::click_point(element).ok()
                            };
                            if count == 1 && button == input::Button::Left {
                                if let Some(method) = accessibility::try_direct_click(element)? {
                                    (Some(method), child_opt, pt_hint, None, rect_opt)
                                } else {
                                    let pt = match pt_hint {
                                        Some(p) => p,
                                        None => accessibility::click_point(element)?,
                                    };
                                    (None, child_opt, Some(pt), Some(pt), rect_opt)
                                }
                            } else {
                                let pt = match pt_hint {
                                    Some(p) => p,
                                    None => accessibility::click_point(element)?,
                                };
                                (None, child_opt, Some(pt), Some(pt), rect_opt)
                            }
                        };
                        if let Some(child) = child_opt {
                            self.remember_child(&window_id, child);
                        }
                        if let Some(method) = direct_method {
                            if show_cursor && let Some(pt) = visual_pt {
                                self.overlay.show_at(pt.0, pt.1);
                            }
                            method
                        } else {
                            let pt = fallback_pt.context("element click point unavailable")?;
                            let ctx = input::PointerCtx {
                                from: from_hint,
                                prev_angle,
                                target_rect: rect_opt,
                                humanize,
                                overlay: show_cursor.then_some(&self.overlay),
                            };
                            if is_bg {
                                let outcome = input::bg_click(&window, pt, button, count, &ctx)?;
                                self.remember_child(&window_id, outcome.hwnd);
                                self.record_pointer(&window_id, true, outcome);
                                "background_message"
                            } else {
                                let outcome =
                                    input::click(&window, pt, button, count, restore_focus, &ctx)?;
                                self.record_pointer(&window_id, false, outcome);
                                "foreground_send_input"
                            }
                        }
                    }
                    (None, Some(ix), Some(iy)) => {
                        let pt = self
                            .bound(&window, snapshot_id.as_deref())?
                            .position(ix, iy)?;
                        let ctx = input::PointerCtx {
                            from: from_hint,
                            prev_angle,
                            target_rect: None,
                            humanize,
                            overlay: show_cursor.then_some(&self.overlay),
                        };
                        if is_bg {
                            let outcome = input::bg_click(&window, pt, button, count, &ctx)?;
                            self.remember_child(&window_id, outcome.hwnd);
                            self.record_pointer(&window_id, true, outcome);
                            "background_message"
                        } else {
                            let outcome =
                                input::click(&window, pt, button, count, restore_focus, &ctx)?;
                            self.record_pointer(&window_id, false, outcome);
                            "foreground_send_input"
                        }
                    }
                    _ => bail!("supply either element_index or x and y"),
                };
                MutationOutcome {
                    method: m,
                    window_title: title,
                    observe_window_id: should_observe.then_some(window_id),
                    pre_signature: pre_sig,
                }
            }
            Action::Drag {
                window_id,
                snapshot_id,
                x,
                y,
                to_x,
                to_y,
                restore_focus,
                observe_after,
            } => {
                let window = windows::get(&window_id)?;
                let title = window.title.clone();
                let should_observe = observe_after && !inside_batch;
                let pre_sig = self.pre_signature_for(&window, should_observe);
                let from_hint = self.pointer_from(&window_id, is_bg);
                let prev_angle = self.recent_prev_angle(&window_id, is_bg);
                let (from, to) = {
                    let snapshot = self.bound(&window, snapshot_id.as_deref())?;
                    (snapshot.position(x, y)?, snapshot.position(to_x, to_y)?)
                };
                let ctx = input::PointerCtx {
                    from: from_hint,
                    prev_angle,
                    target_rect: None,
                    humanize,
                    overlay: show_cursor.then_some(&self.overlay),
                };
                let m = if is_bg {
                    let outcome = input::bg_drag(&window, from, to, &ctx)?;
                    self.remember_child(&window_id, outcome.hwnd);
                    self.record_pointer(&window_id, true, outcome);
                    "background_message"
                } else {
                    let outcome = input::drag(&window, from, to, restore_focus, &ctx)?;
                    self.record_pointer(&window_id, false, outcome);
                    "foreground_send_input"
                };
                MutationOutcome {
                    method: m,
                    window_title: title,
                    observe_window_id: should_observe.then_some(window_id),
                    pre_signature: pre_sig,
                }
            }
            Action::PressKey {
                window_id,
                key,
                restore_focus,
                observe_after,
            } => {
                let window = windows::get(&window_id)?;
                let title = window.title.clone();
                // Honest Background Action Ladder: Chromium/Electron/WinUI ignore background
                // PostMessageW modifier chords (Ctrl/Alt/Win). Report cleanly instead of faking ok=true.
                if is_bg
                    && input::chord_has_modifier(&key)
                    && windows::is_host_ignoring_bg_chords(&window)
                {
                    return Ok(json!({
                        "ok": false,
                        "background_unavailable": true,
                        "escalation_recommended": "foreground",
                        "method": "background_blocked_modifier_chord",
                        "window_title": title,
                        "window_class": window.class_name,
                        "error": format!(
                            "background PostMessageW cannot deliver modifier chord '{}' to {} ({}); retry with session=\"foreground\" (with restore_focus=true) or use find_elements + UIA element click instead",
                            key,
                            window.app.as_deref().unwrap_or("this app"),
                            window.class_name.as_deref().unwrap_or("modern host")
                        )
                    }));
                }
                let should_observe = observe_after && !inside_batch;
                let pre_sig = self.pre_signature_for(&window, should_observe);
                let m = if is_bg {
                    let child =
                        input::bg_press_key(&window, self.preferred_child(&window_id), &key)?;
                    self.remember_child(&window_id, child);
                    "background_message"
                } else {
                    input::press_key(&window, &key, restore_focus)?;
                    "foreground_send_input"
                };
                MutationOutcome {
                    method: m,
                    window_title: title,
                    observe_window_id: should_observe.then_some(window_id),
                    pre_signature: pre_sig,
                }
            }
            Action::TypeText {
                window_id,
                text,
                restore_focus,
                observe_after,
            } => {
                let window = windows::get(&window_id)?;
                let title = window.title.clone();
                let should_observe = observe_after && !inside_batch;
                let pre_sig = self.pre_signature_for(&window, should_observe);
                let m = if is_bg {
                    let child =
                        input::bg_type_text(&window, self.preferred_child(&window_id), &text)?;
                    self.remember_child(&window_id, child);
                    "background_message"
                } else {
                    input::type_text(&window, &text, restore_focus)?;
                    "foreground_send_input"
                };
                MutationOutcome {
                    method: m,
                    window_title: title,
                    observe_window_id: should_observe.then_some(window_id),
                    pre_signature: pre_sig,
                }
            }
            Action::Scroll {
                window_id,
                snapshot_id,
                x,
                y,
                scroll_x,
                scroll_y,
                restore_focus,
                observe_after,
            } => {
                let window = windows::get(&window_id)?;
                let title = window.title.clone();
                let should_observe = observe_after && !inside_batch;
                let pre_sig = self.pre_signature_for(&window, should_observe);
                let from_hint = self.pointer_from(&window_id, is_bg);
                let prev_angle = self.recent_prev_angle(&window_id, is_bg);
                let point = self
                    .bound(&window, snapshot_id.as_deref())?
                    .position(x, y)?;
                let ctx = input::PointerCtx {
                    from: from_hint,
                    prev_angle,
                    target_rect: None,
                    humanize,
                    overlay: show_cursor.then_some(&self.overlay),
                };
                let m = if is_bg {
                    let outcome = input::bg_scroll(&window, point, scroll_x, scroll_y, &ctx)?;
                    self.remember_child(&window_id, outcome.hwnd);
                    self.record_pointer(&window_id, true, outcome);
                    "background_message"
                } else {
                    let outcome =
                        input::scroll(&window, point, scroll_x, scroll_y, restore_focus, &ctx)?;
                    self.record_pointer(&window_id, false, outcome);
                    "foreground_send_input"
                };
                MutationOutcome {
                    method: m,
                    window_title: title,
                    observe_window_id: should_observe.then_some(window_id),
                    pre_signature: pre_sig,
                }
            }
            Action::SetValue {
                window_id,
                snapshot_id,
                element_index,
                value,
                observe_after,
            } => {
                let window = windows::get(&window_id)?;
                let title = window.title.clone();
                let should_observe = observe_after && !inside_batch;
                let pre_sig = self.pre_signature_for(&window, should_observe);
                let m = accessibility::set_value(
                    self.bound(&window, snapshot_id.as_deref())?
                        .element(element_index)?,
                    &value,
                )?;
                MutationOutcome {
                    method: m,
                    window_title: title,
                    observe_window_id: should_observe.then_some(window_id),
                    pre_signature: pre_sig,
                }
            }
            Action::PerformSecondary {
                window_id,
                snapshot_id,
                element_index,
                name,
                observe_after,
            } => {
                let window = windows::get(&window_id)?;
                let title = window.title.clone();
                let should_observe = observe_after && !inside_batch;
                let pre_sig = self.pre_signature_for(&window, should_observe);
                let element = self
                    .bound(&window, snapshot_id.as_deref())?
                    .element(element_index)?;
                let m = accessibility::action(&window, element, &name, !is_bg)?;
                MutationOutcome {
                    method: m,
                    window_title: title,
                    observe_window_id: should_observe.then_some(window_id),
                    pre_signature: pre_sig,
                }
            }
            Action::Batch {
                window_id,
                steps,
                restore_focus,
                observe_after,
                annotate,
            } => {
                ensure!(!inside_batch, "nested batch actions are not allowed");
                return self.perform_batch(
                    &window_id,
                    mode,
                    show_cursor,
                    humanize,
                    steps,
                    restore_focus,
                    observe_after,
                    annotate,
                );
            }
        };

        if !inside_batch {
            self.snapshot = None;
        }
        let mut out = json!({
            "ok": true,
            "method": outcome.method,
            "window_title": outcome.window_title
        });
        if let Some(wid) = outcome.observe_window_id {
            std::thread::sleep(Duration::from_millis(150));
            self.attach_post_observation(
                &mut out,
                &wid,
                mode,
                false,
                &outcome.window_title,
                outcome.method,
                outcome.pre_signature.as_deref(),
            );
        }
        Ok(out)
    }

    #[allow(clippy::too_many_arguments)]
    fn perform_batch(
        &mut self,
        window_id: &str,
        mode: Mode,
        show_cursor: bool,
        humanize: bool,
        steps: Vec<Value>,
        restore_focus: bool,
        observe_after: bool,
        annotate: bool,
    ) -> Result<Value> {
        ensure!(
            !steps.is_empty() && steps.len() <= MAX_BATCH_STEPS,
            "batch must contain 1–{MAX_BATCH_STEPS} steps"
        );
        let is_bg = mode == Mode::Background;
        let window = windows::get(window_id)?;
        let pre_title = window.title.clone();
        let pre_sig = self.pre_signature_for(&window, observe_after);

        // In foreground mode, hold ONE FocusGuard across the entire batch so the user's
        // focus never flickers between sub-steps and modifiers/text stay atomic.
        let batch_guard = if !is_bg {
            input::ensure_injectable(&window)?;
            let guard = input::FocusGuard::capture_with_settle(restore_focus, window.hwnd, 65);
            input::activate(&window)?;
            Some(guard)
        } else {
            None
        };

        let mut step_results = Vec::with_capacity(steps.len());
        let mut failure: Option<(usize, Value)> = None;

        for (idx, mut step) in steps.into_iter().enumerate() {
            let Some(obj) = step.as_object_mut() else {
                failure = Some((
                    idx,
                    json!({"ok": false, "error": format!("batch step {idx} must be an object")}),
                ));
                break;
            };
            let sub_action = obj
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_owned();
            if !matches!(
                sub_action.as_str(),
                "hover"
                    | "click"
                    | "drag"
                    | "press_key"
                    | "type_text"
                    | "scroll"
                    | "set_value"
                    | "secondary_action"
                    | "wait"
                    | "manage_window"
            ) {
                failure = Some((
                    idx,
                    json!({
                        "ok": false,
                        "error": format!("action '{}' is not allowed inside batch", sub_action)
                    }),
                ));
                break;
            }
            if sub_action != "wait" {
                if let Some(existing_wid) = obj.get("window_id").and_then(|v| v.as_str())
                    && existing_wid != window_id
                {
                    failure = Some((
                        idx,
                        json!({"ok": false, "error": "batch step window_id must match the batch window_id"}),
                    ));
                    break;
                }
                obj.insert("window_id".into(), json!(window_id));
            }
            obj.insert("session".into(), json!(mode));
            obj.insert("show_cursor".into(), json!(show_cursor));
            if !obj.contains_key("humanize") {
                obj.insert("humanize".into(), json!(humanize));
            }
            if matches!(
                sub_action.as_str(),
                "hover" | "click" | "drag" | "press_key" | "type_text" | "scroll"
            ) {
                obj.insert("restore_focus".into(), json!(false));
            }
            if sub_action != "wait" {
                obj.insert("observe_after".into(), json!(false));
            }

            match self.perform_with_options(step, true) {
                Ok(res) => {
                    let ok = res["ok"].as_bool().unwrap_or(true);
                    if !ok {
                        failure = Some((idx, res));
                        break;
                    }
                    step_results.push(json!({
                        "index": idx,
                        "action": sub_action,
                        "method": res["method"]
                    }));
                }
                Err(err) => {
                    failure = Some((idx, json!({"ok": false, "error": err.to_string()})));
                    break;
                }
            }
            if sub_action != "wait" && idx + 1 < step_results.capacity() {
                std::thread::sleep(Duration::from_millis(25));
            }
        }

        // Release FocusGuard (settle + restore user focus) before post-observation capture.
        drop(batch_guard);
        self.snapshot = None;

        if let Some((failed_idx, err_obj)) = failure {
            let mut out = json!({
                "ok": false,
                "method": "batch",
                "window_title": pre_title,
                "completed_steps": step_results.len(),
                "failed_step_index": failed_idx,
                "steps": step_results,
                "error": err_obj["error"].as_str().unwrap_or("batch step failed")
            });
            if err_obj["background_unavailable"].as_bool().unwrap_or(false) {
                out["background_unavailable"] = json!(true);
                out["escalation_recommended"] = err_obj["escalation_recommended"].clone();
            }
            return Ok(out);
        }

        let mut out = json!({
            "ok": true,
            "method": if is_bg { "batch_background" } else { "batch_foreground" },
            "window_title": pre_title,
            "completed_steps": step_results.len(),
            "steps": step_results
        });
        if observe_after {
            std::thread::sleep(Duration::from_millis(120));
            let batch_method = if is_bg {
                "batch_background"
            } else {
                "batch_foreground"
            };
            self.attach_post_observation(
                &mut out,
                window_id,
                mode,
                annotate,
                &pre_title,
                batch_method,
                pre_sig.as_deref(),
            );
        }
        Ok(out)
    }

    #[allow(clippy::too_many_arguments)]
    fn attach_post_observation(
        &mut self,
        out: &mut Value,
        wid: &str,
        mode: Mode,
        annotate: bool,
        pre_title: &str,
        method: &str,
        pre_sig: Option<&[u8]>,
    ) {
        if let Ok(mut observed) = self.snapshot(wid, mode, true, false, annotate, 0, None) {
            let after_title = observed["window"]["title"]
                .as_str()
                .unwrap_or(pre_title)
                .to_owned();
            let title_changed = after_title != pre_title;
            let after_sig = self
                .snapshot
                .as_ref()
                .and_then(|snap| snap.signature.as_deref());
            let changed_pct = match (pre_sig, after_sig) {
                (Some(before), Some(after)) => Some(capture::diff_percent(before, after)),
                _ => None,
            };
            let effect_verified = title_changed
                || changed_pct.is_some_and(|pct| pct >= 0.15)
                || method.starts_with("uia_");

            out["title_changed"] = json!(title_changed);
            if let Some(pct) = changed_pct {
                out["changed_pixels_pct"] = json!(pct);
            }
            out["effect_verified"] = json!(effect_verified);
            if mode == Mode::Background
                && !effect_verified
                && changed_pct.is_some()
                && !method.starts_with("uia_")
            {
                out["verification_hint"] = json!(
                    "Window pixels and title did not visibly change after background input. If this app ignores unfocused messages here, try find_elements + UIA click/set_value or retry with session=\"foreground\" (restore_focus=true)."
                );
            }

            if let Some(obj) = observed.as_object_mut() {
                for key in ["snapshot_id", "screenshot", "image_png", "window"] {
                    if let Some(val) = obj.remove(key) {
                        out[key] = val;
                    }
                }
            }
        }
    }

    fn bound(&self, window: &Window, id: Option<&str>) -> Result<&Snapshot> {
        let snapshot = self
            .snapshot
            .as_ref()
            .filter(|snapshot| {
                id.is_none_or(|expected| snapshot.id == expected)
                    && snapshot.window_id == window.id
                    && snapshot.time.elapsed() < Duration::from_secs(120)
            })
            .context(if id.is_some() {
                "snapshot expired or mismatched; observe window_state again"
            } else {
                "no active snapshot for this window; observe window_state or find_elements first"
            })?;
        ensure!(
            snapshot.rect == window.rect,
            "window moved or resized; observe it again"
        );
        Ok(snapshot)
    }

    #[allow(clippy::too_many_arguments)]
    fn snapshot(
        &mut self,
        window_id: &str,
        mode: Mode,
        screenshot: bool,
        text: bool,
        annotate: bool,
        text_offset: usize,
        crop: Option<Region>,
    ) -> Result<Value> {
        ensure!(
            screenshot || text,
            "request a screenshot or accessibility text"
        );
        let mut window = windows::get(window_id)?;
        if mode == Mode::Background && window.minimized && screenshot {
            window = windows::ensure_renderable_in_background(&window)?;
        }
        let rect = window.rect;
        let region = crop.unwrap_or(Region {
            x: 0,
            y: 0,
            width: rect.right - rect.left,
            height: rect.bottom - rect.top,
        });
        ensure!(
            region.x >= 0
                && region.y >= 0
                && region.width > 0
                && region.height > 0
                && region.x.saturating_add(region.width) <= rect.right - rect.left
                && region.y.saturating_add(region.height) <= rect.bottom - rect.top,
            "capture region is outside the window"
        );
        let mut result = json!({"ok": true, "window": window, "window_title": window.title});
        let mut elements = Vec::new();
        let mut annotatable = Vec::new();
        let mut image_width = region.width;
        let mut image_height = region.height;
        let mut signature = None;

        if text || (annotate && screenshot) {
            match accessibility::inspect(&window, text_offset) {
                Ok(inspected) => {
                    if text {
                        result["accessibility"] = inspected.state;
                    }
                    elements = inspected.elements;
                    if annotate {
                        annotatable = inspected.annotatable;
                    }
                }
                Err(error) if screenshot => {
                    result["accessibility_error"] = json!(error.to_string())
                }
                Err(error) => return Err(error),
            }
        }
        if screenshot {
            match capture::screenshot(&window, region, &annotatable) {
                Ok(frame) => {
                    image_width = frame.image_width;
                    image_height = frame.image_height;
                    signature = Some(frame.signature);
                    result["method"] = json!(frame.method);
                    result["screenshot"] = frame.details;
                    result["image_png"] = json!(frame.base64);
                }
                Err(error) if text && result["accessibility"].is_object() => {
                    result["screenshot_error"] = json!(error.to_string())
                }
                Err(error) => return Err(error),
            }
        }
        let id = crate::types::id();
        self.snapshot = Some(Snapshot {
            id: id.clone(),
            window_id: window.id,
            time: Instant::now(),
            rect,
            region,
            image_width,
            image_height,
            elements,
            signature,
        });
        result["snapshot_id"] = json!(id);
        Ok(result)
    }
}

impl Snapshot {
    fn element(
        &self,
        index: usize,
    ) -> Result<&::windows::Win32::UI::Accessibility::IUIAutomationElement> {
        self.elements
            .get(index)
            .context("element index is not in this snapshot")
    }

    /// Map image-space `(x, y)` coordinates back to exact native screen physical pixels,
    /// cleanly handling both HiDPI scaled screenshots (>1600x1200) and cropped regions.
    fn position(&self, x: i32, y: i32) -> Result<(i32, i32)> {
        ensure!(
            x >= 0 && y >= 0 && x < self.image_width && y < self.image_height,
            "coordinates ({x}, {y}) are outside the observed image ({}x{})",
            self.image_width,
            self.image_height
        );
        let native_x = self.region.x
            + ((i64::from(x) * i64::from(self.region.width)) / i64::from(self.image_width.max(1)))
                as i32;
        let native_y = self.region.y
            + ((i64::from(y) * i64::from(self.region.height))
                / i64::from(self.image_height.max(1))) as i32;
        Ok((self.rect.left + native_x, self.rect.top + native_y))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_maps_hidpi_scaled_and_cropped_coordinates_accurately() {
        let snap = Snapshot {
            id: "snap-1".into(),
            window_id: "w-1".into(),
            time: Instant::now(),
            rect: RECT {
                left: 100,
                top: 50,
                right: 3300,
                bottom: 1850,
            },
            region: Region {
                x: 0,
                y: 0,
                width: 3200,
                height: 1800,
            },
            image_width: 1600,
            image_height: 900,
            elements: Vec::new(),
            signature: None,
        };
        // Center of scaled 1600x900 image -> center of 3200x1800 window at (100, 50)
        assert_eq!(snap.position(800, 450).unwrap(), (1700, 950));
        assert!(snap.position(1600, 0).is_err());

        // Cropped region inside window
        let cropped = Snapshot {
            region: Region {
                x: 400,
                y: 200,
                width: 800,
                height: 400,
            },
            image_width: 800,
            image_height: 400,
            ..snap
        };
        assert_eq!(cropped.position(100, 50).unwrap(), (600, 300));
    }

    #[test]
    fn serde_error_reports_missing_or_unknown_fields_clearly() {
        let err = serde_json::from_value::<Action>(json!({
            "action": "click",
            "bogus_param": 1
        }))
        .err()
        .expect("expected invalid action error")
        .to_string();
        assert!(
            err.contains("window_id") || err.contains("bogus_param"),
            "expected specific serde error, got: {err}"
        );
    }
}
