mod accessibility;
mod apps;
mod capture;
mod input;
mod overlay;
mod trajectory;
mod virtual_desktop;
mod windows;

use super::{Mode, session::{Dispatch, Identity}};
use ::windows::Win32::{
    Foundation::{HWND, RECT},
    System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
    UI::HiDpi::{
        DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        SetProcessDpiAwarenessContext,
    },
};
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};
use windows::Window;

pub(super) use windows::identity;

const MAX_BATCH_STEPS: usize = 16;
const MAX_SNAPSHOTS: usize = 24;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum CoordinateSpace {
    ImagePixels,
    WindowPixels,
}

#[derive(Clone, Copy)]
struct CursorTrack {
    pos: (i32, i32),
    last_angle: Option<f64>,
    last_move_at: Instant,
}

pub(super) struct Desktop {
    snapshots: VecDeque<Snapshot>,
    last_children: HashMap<String, isize>,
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
    default_space: CoordinateSpace,
    has_screenshot: bool,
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
        coordinate_space: Option<CoordinateSpace>,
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
        coordinate_space: Option<CoordinateSpace>,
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
        coordinate_space: Option<CoordinateSpace>,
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
        coordinate_space: Option<CoordinateSpace>,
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
    window_id: String,
    window_title: String,
    observe_window_id: Option<String>,
    pre_signature: Option<Vec<u8>>,
}

impl Desktop {
    pub(super) fn open() -> Result<Self> {
        // Set process DPI awareness BEFORE any user32/desktop calls so all window rects,
        // UIA bounds, screenshots, and SendInput coordinates share physical pixels.
        unsafe {
            if SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2).is_err() {
                let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE);
            }
        }
        windows::require_interactive()?;
        unsafe {
            RoInitialize(RO_INIT_MULTITHREADED)?;
        }
        Ok(Self {
            snapshots: VecDeque::new(),
            last_children: HashMap::new(),
            bg_cursors: HashMap::new(),
            fg_last_move: None,
            overlay: overlay::CursorOverlay::spawn(),
            _com: Apartment,
        })
    }

    fn push_snapshot(&mut self, snap: Snapshot) {
        self.snapshots.push_back(snap);
        while self.snapshots.len() > MAX_SNAPSHOTS {
            self.snapshots.pop_front();
        }
    }

    fn invalidate_window_snapshots(&mut self, window_id: &str) {
        self.snapshots.retain(|s| s.window_id != window_id);
    }

    fn latest_signature(&self, window_id: &str) -> Option<&[u8]> {
        self.snapshots
            .iter()
            .rev()
            .find(|s| s.window_id == window_id && s.signature.is_some())
            .and_then(|s| s.signature.as_deref())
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
        self.last_children
            .get(window_id)
            .map(|raw| HWND(*raw as *mut _))
    }

    fn remember_child(&mut self, window_id: &str, child: HWND) {
        if !child.0.is_null() {
            self.last_children
                .insert(window_id.to_owned(), child.0 as isize);
        }
    }

    fn pre_signature_for(&self, window: &Window, needed: bool) -> Option<Vec<u8>> {
        if !needed {
            return None;
        }
        if let Some(snap) = self.snapshots.iter().rev().find(|s| {
            s.window_id == window.id
                && s.rect == window.rect
                && s.time.elapsed() < Duration::from_secs(12)
                && s.signature.is_some()
        }) && let Some(sig) = snap.signature.as_ref()
        {
            return Some(sig.clone());
        }
        capture::capture_signature(window)
    }

    pub(super) fn perform(&mut self, args: Value, dispatch: &Dispatch<'_>) -> Result<Value> {
        let target = args["window_id"].as_str().map(str::to_owned);
        let result = self.perform_with_options(args, false, dispatch);
        // Even a cancelled first step may have sent part of a drag or text input.
        if dispatch.was_cancelled() && let Some(id) = target {
            self.invalidate_window_snapshots(&id);
            self.last_children.remove(&id);
            self.bg_cursors.remove(&id);
        }
        result
    }

    fn perform_with_options(&mut self, mut args: Value, inside_batch: bool, dispatch: &Dispatch<'_>) -> Result<Value> {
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
                    window = windows::ensure_renderable_in_background(&window, dispatch)?;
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
                    dispatch,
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
                let win_w = (rect.right - rect.left).max(1);
                let win_h = (rect.bottom - rect.top).max(1);
                let id = crate::types::id();
                // NEVER inherit a previous screenshot's downscale/crop into a UIA find_elements
                // snapshot: find_elements reports bounds in native window_pixels, and previous
                // screenshot snapshots stay intact in `self.snapshots` for explicit snapshot_id
                // or coordinate_space="image_pixels" lookups.
                self.push_snapshot(Snapshot {
                    id: id.clone(),
                    window_id: window.id.clone(),
                    time: Instant::now(),
                    rect,
                    region: Region {
                        x: 0,
                        y: 0,
                        width: win_w,
                        height: win_h,
                    },
                    image_width: win_w,
                    image_height: win_h,
                    default_space: CoordinateSpace::WindowPixels,
                    has_screenshot: false,
                    elements: found.elements,
                    signature: None,
                });
                let mut out = json!({
                    "ok": true,
                    "method": "uia_find_elements",
                    "window": window,
                    "window_title": window.title,
                    "snapshot_id": id,
                    "coordinate_space": "window_pixels"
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
                    dispatch.wait(Duration::from_millis(clamped))?;
                    return Ok(json!({"ok": true, "waited_ms": clamped, "method": "wait"}));
                }
                let needle = title_contains.as_deref().map(str::to_ascii_lowercase);
                loop {
                    dispatch.check()?;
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
                    dispatch.wait(Duration::from_millis(150))?;
                }
            }
            Action::LaunchApp { app } => {
                apps::launch(&app, is_bg, dispatch)?;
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
                input::activate(&window, dispatch)?;
                if !inside_batch {
                    self.invalidate_window_snapshots(&window_id);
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
                    dispatch,
                )?;
                MutationOutcome {
                    method: m,
                    window_id: window_id.clone(),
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
                coordinate_space,
                restore_focus,
                observe_after,
            } => {
                let window = windows::get(&window_id)?;
                let title = window.title.clone();
                let should_observe = observe_after && !inside_batch;
                let pre_sig = self.pre_signature_for(&window, should_observe);
                let from_hint = self.pointer_from(&window_id, is_bg);
                let prev_angle = self.recent_prev_angle(&window_id, is_bg);
                let (point, target_rect, preferred_hwnd) = match (element_index, x, y) {
                    (Some(index), None, None) => {
                        let snapshot = self.bound_elements(&window, snapshot_id.as_deref())?;
                        let el = snapshot.element(index)?;
                        resolve_element_target(&window, el, from_hint, humanize, dispatch)?
                    }
                    (None, Some(ix), Some(iy)) => (
                        self.resolve_coords(&window, snapshot_id.as_deref(), coordinate_space, ix, iy)?,
                        None,
                        None,
                    ),
                    _ => bail!("supply either element_index or x and y"),
                };
                let ctx = input::PointerCtx {
                    from: from_hint,
                    prev_angle,
                    target_rect,
                    humanize,
                    overlay: show_cursor.then_some(&self.overlay),
                    dispatch,
                };
                let m = if is_bg {
                    let outcome = input::bg_hover(&window, preferred_hwnd, point, &ctx)?;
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
                    window_id: window_id.clone(),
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
                coordinate_space,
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
                            let snapshot = self.bound_elements(&window, snapshot_id.as_deref())?;
                            let element = snapshot.element(index)?;
                            let child_opt = accessibility::native_hwnd(element);
                            // Only try UIA direct patterns in background mode: when caller explicitly
                            // requests session="foreground", deliver real foreground pointer input
                            // rather than short-circuiting into a potentially no-op UIA DefaultAction.
                            if is_bg && count == 1 && button == input::Button::Left {
                                if let Some(method) = accessibility::try_direct_click(element, dispatch)? {
                                    let pt_hint =
                                        resolve_element_target(&window, element, from_hint, humanize, dispatch)
                                            .ok()
                                            .map(|(pt, _, _)| pt);
                                    (Some(method), child_opt, pt_hint, None, None)
                                } else {
                                    // Re-read element bounds AFTER try_direct_click's ScrollIntoView().
                                    let (pt, rect_opt, elem_hwnd) =
                                        resolve_element_target(&window, element, from_hint, humanize, dispatch)?;
                                    (None, elem_hwnd.or(child_opt), Some(pt), Some(pt), rect_opt)
                                }
                            } else {
                                let (pt, rect_opt, elem_hwnd) =
                                    resolve_element_target(&window, element, from_hint, humanize, dispatch)?;
                                (None, elem_hwnd.or(child_opt), Some(pt), Some(pt), rect_opt)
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
                                dispatch,
                            };
                            if is_bg {
                                let outcome =
                                    input::bg_click(&window, child_opt, pt, button, count, &ctx)?;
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
                        let pt = self.resolve_coords(
                            &window,
                            snapshot_id.as_deref(),
                            coordinate_space,
                            ix,
                            iy,
                        )?;
                        let ctx = input::PointerCtx {
                            from: from_hint,
                            prev_angle,
                            target_rect: None,
                            humanize,
                            overlay: show_cursor.then_some(&self.overlay),
                            dispatch,
                        };
                        if is_bg {
                            let outcome = input::bg_click(&window, None, pt, button, count, &ctx)?;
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
                    window_id: window_id.clone(),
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
                coordinate_space,
                restore_focus,
                observe_after,
            } => {
                let window = windows::get(&window_id)?;
                let title = window.title.clone();
                let should_observe = observe_after && !inside_batch;
                let pre_sig = self.pre_signature_for(&window, should_observe);
                let from_hint = self.pointer_from(&window_id, is_bg);
                let prev_angle = self.recent_prev_angle(&window_id, is_bg);
                let from = self.resolve_coords(&window, snapshot_id.as_deref(), coordinate_space, x, y)?;
                let to = self.resolve_coords(&window, snapshot_id.as_deref(), coordinate_space, to_x, to_y)?;
                let ctx = input::PointerCtx {
                    from: from_hint,
                    prev_angle,
                    target_rect: None,
                    humanize,
                    overlay: show_cursor.then_some(&self.overlay),
                    dispatch,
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
                    window_id: window_id.clone(),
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
                // Honest Background Action Ladder: Windows PostMessageW never updates thread
                // GetKeyState(VK_CONTROL/VK_MENU/VK_SHIFT/VK_LWIN), so modifier chords corrupt
                // input (e.g., typing literal 's' on Ctrl+S or plain Enter on Shift+Enter).
                if is_bg && input::chord_has_modifier(&key) {
                    return Ok(json!({
                        "ok": false,
                        "background_unavailable": true,
                        "escalation_recommended": "foreground",
                        "method": "background_blocked_modifier_chord",
                        "window_title": title,
                        "window_class": window.class_name,
                        "error": format!(
                            "background PostMessageW cannot reliably deliver modifier chord '{}' to {} ({}); retry with session=\"foreground\" (with restore_focus=true) or use find_elements + UIA element click instead",
                            key,
                            window.app.as_deref().unwrap_or("this app"),
                            window.class_name.as_deref().unwrap_or("window")
                        )
                    }));
                }
                let should_observe = observe_after && !inside_batch;
                let pre_sig = self.pre_signature_for(&window, should_observe);
                let m = if is_bg {
                    let child =
                        input::bg_press_key(&window, self.preferred_child(&window_id), &key, dispatch)?;
                    self.remember_child(&window_id, child);
                    "background_message"
                } else {
                    input::press_key(&window, &key, restore_focus, dispatch)?;
                    "foreground_send_input"
                };
                MutationOutcome {
                    method: m,
                    window_id: window_id.clone(),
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
                        input::bg_type_text(&window, self.preferred_child(&window_id), &text, dispatch)?;
                    self.remember_child(&window_id, child);
                    "background_message"
                } else {
                    input::type_text(&window, &text, restore_focus, dispatch)?;
                    "foreground_send_input"
                };
                MutationOutcome {
                    method: m,
                    window_id: window_id.clone(),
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
                coordinate_space,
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
                let point = self.resolve_coords(
                    &window,
                    snapshot_id.as_deref(),
                    coordinate_space,
                    x,
                    y,
                )?;
                let ctx = input::PointerCtx {
                    from: from_hint,
                    prev_angle,
                    target_rect: None,
                    humanize,
                    overlay: show_cursor.then_some(&self.overlay),
                    dispatch,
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
                    window_id: window_id.clone(),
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
                    self.bound_elements(&window, snapshot_id.as_deref())?
                        .element(element_index)?,
                    &value,
                    dispatch,
                )?;
                MutationOutcome {
                    method: m,
                    window_id: window_id.clone(),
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
                    .bound_elements(&window, snapshot_id.as_deref())?
                    .element(element_index)?;
                let m = accessibility::action(&window, element, &name, !is_bg, dispatch)?;
                MutationOutcome {
                    method: m,
                    window_id: window_id.clone(),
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
                    dispatch,
                );
            }
        };

        if !inside_batch {
            self.invalidate_window_snapshots(&outcome.window_id);
        }
        let mut out = json!({
            "ok": true,
            "method": outcome.method,
            "window_title": outcome.window_title
        });
        if let Some(wid) = outcome.observe_window_id {
            dispatch.wait(Duration::from_millis(150))?;
            self.attach_post_observation(
                &mut out,
                &wid,
                mode,
                false,
                &outcome.window_title,
                outcome.method,
                outcome.pre_signature.as_deref(),
                dispatch,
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
        dispatch: &Dispatch<'_>,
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
            let guard = input::FocusGuard::capture_with_settle(restore_focus, window.hwnd, 65, dispatch);
            input::activate(&window, dispatch)?;
            Some(guard)
        } else {
            None
        };

        let (step_results, failure) = Self::run_batch_steps(
            window_id, mode, show_cursor, humanize, steps, dispatch,
            |step| self.perform_with_options(step, true, dispatch),
        );

        // Release FocusGuard (settle + restore user focus) before post-observation capture.
        drop(batch_guard);
        // Only invalidate snapshots if at least one step executed (preserve snapshots when step 0
        // returned `background_unavailable: true` without mutating the window).
        if !step_results.is_empty() || failure.is_none() {
            self.invalidate_window_snapshots(window_id);
        }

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
        if observe_after && dispatch.wait(Duration::from_millis(120)).is_ok() {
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
                dispatch,
            );
        }
        Ok(out)
    }

    pub(super) fn run_batch_steps(
        window_id: &str,
        mode: Mode,
        show_cursor: bool,
        humanize: bool,
        steps: Vec<Value>,
        dispatch: &Dispatch<'_>,
        mut perform: impl FnMut(Value) -> Result<Value>,
    ) -> (Vec<Value>, Option<(usize, Value)>) {
        let total = steps.len();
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

            match dispatch.check().and_then(|_| perform(step)) {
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
            if sub_action != "wait" && idx + 1 < total
                && let Err(err) = dispatch.wait(Duration::from_millis(25))
            {
                failure = Some((idx + 1, json!({"ok": false, "error": err.to_string()})));
                break;
            }
        }

        (step_results, failure)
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
        dispatch: &Dispatch<'_>,
    ) {
        if let Ok(mut observed) = self.snapshot(wid, mode, true, false, annotate, 0, None, dispatch) {
            let after_title = observed["window"]["title"]
                .as_str()
                .unwrap_or(pre_title)
                .to_owned();
            let title_changed = after_title != pre_title;
            let after_sig = self.latest_signature(wid);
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

    fn bound_elements(&self, window: &Window, id: Option<&str>) -> Result<&Snapshot> {
        let snapshot = if let Some(expected) = id {
            self.snapshots.iter().rev().find(|s| {
                s.id == expected
                    && s.window_id == window.id
                    && s.time.elapsed() < Duration::from_secs(120)
            })
        } else {
            self.snapshots
                .iter()
                .rev()
                .find(|s| {
                    s.window_id == window.id
                        && !s.elements.is_empty()
                        && s.time.elapsed() < Duration::from_secs(120)
                })
                .or_else(|| {
                    self.snapshots.iter().rev().find(|s| {
                        s.window_id == window.id && s.time.elapsed() < Duration::from_secs(120)
                    })
                })
        }
        .context(if id.is_some() {
            "snapshot expired or mismatched; observe window_state or find_elements again"
        } else {
            "no active snapshot for this window; observe window_state or find_elements first"
        })?;
        ensure!(
            snapshot.rect == window.rect,
            "window moved or resized; observe it again"
        );
        Ok(snapshot)
    }

    fn resolve_coords(
        &self,
        window: &Window,
        id: Option<&str>,
        space: Option<CoordinateSpace>,
        x: i32,
        y: i32,
    ) -> Result<(i32, i32)> {
        if space == Some(CoordinateSpace::WindowPixels) && id.is_none() {
            let w = (window.rect.right - window.rect.left).max(1);
            let h = (window.rect.bottom - window.rect.top).max(1);
            ensure!(
                x >= 0 && y >= 0 && x < w && y < h,
                "window_pixels coordinates ({x}, {y}) are outside the window ({w}x{h})"
            );
            return Ok((window.rect.left + x, window.rect.top + y));
        }
        let snapshot = if let Some(expected) = id {
            self.snapshots.iter().rev().find(|s| {
                s.id == expected
                    && s.window_id == window.id
                    && s.time.elapsed() < Duration::from_secs(120)
            })
        } else if space == Some(CoordinateSpace::ImagePixels) {
            self.snapshots.iter().rev().find(|s| {
                s.window_id == window.id
                    && s.has_screenshot
                    && s.time.elapsed() < Duration::from_secs(120)
            })
        } else {
            self.snapshots.iter().rev().find(|s| {
                s.window_id == window.id && s.time.elapsed() < Duration::from_secs(120)
            })
        }
        .context(if id.is_some() {
            "snapshot expired or mismatched; observe window_state again"
        } else if space == Some(CoordinateSpace::ImagePixels) {
            "no active screenshot snapshot for this window; observe window_state(include_screenshot=true) first"
        } else {
            "no active snapshot for this window; observe window_state or find_elements first"
        })?;
        ensure!(
            snapshot.rect == window.rect,
            "window moved or resized; observe it again"
        );
        let eff_space = space.unwrap_or(snapshot.default_space);
        snapshot.position_with_space(x, y, eff_space)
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
        dispatch: &Dispatch<'_>,
    ) -> Result<Value> {
        ensure!(
            screenshot || text,
            "request a screenshot or accessibility text"
        );
        let mut window = windows::get(window_id)?;
        if mode == Mode::Background && window.minimized && screenshot {
            window = windows::ensure_renderable_in_background(&window, dispatch)?;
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
        let has_screenshot = result.get("screenshot").is_some();
        self.push_snapshot(Snapshot {
            id: id.clone(),
            window_id: window.id,
            time: Instant::now(),
            rect,
            region,
            image_width,
            image_height,
            default_space: if has_screenshot {
                CoordinateSpace::ImagePixels
            } else {
                CoordinateSpace::WindowPixels
            },
            has_screenshot,
            elements,
            signature,
        });
        result["snapshot_id"] = json!(id);
        Ok(result)
    }
}

fn resolve_element_target(
    window: &Window,
    element: &::windows::Win32::UI::Accessibility::IUIAutomationElement,
    from_hint: Option<(i32, i32)>,
    humanize: bool,
    dispatch: &Dispatch<'_>,
) -> Result<((i32, i32), Option<(i32, i32, i32, i32)>, Option<HWND>)> {
    // Scroll into view FIRST so bounding_rect / clickable_point reflect live post-scroll coordinates.
    accessibility::scroll_into_view(element, dispatch)?;
    let elem_hwnd = accessibility::native_hwnd(element);
    let win_l = window.rect.left;
    let win_t = window.rect.top;
    let win_r = window.rect.right.max(win_l + 1);
    let win_b = window.rect.bottom.max(win_t + 1);
    let in_window = |(px, py): (i32, i32)| px >= win_l && px < win_r && py >= win_t && py < win_b;

    if accessibility::is_offscreen(element) {
        if let Some(cp) = accessibility::clickable_point(element).filter(|&p| in_window(p)) {
            return Ok((cp, None, elem_hwnd));
        }
        bail!("element is offscreen or outside the visible window; scroll it into view first");
    }

    if let Some((rl, rt, rw, rh)) = accessibility::bounding_rect(element) {
        let vis_l = rl.max(win_l);
        let vis_t = rt.max(win_t);
        let vis_r = (rl + rw).min(win_r);
        let vis_b = (rt + rh).min(win_b);
        if vis_r > vis_l && vis_b > vis_t {
            let vis_rect = (vis_l, vis_t, vis_r - vis_l, vis_b - vis_t);
            let vis_bounds = trajectory::Bounds {
                left: vis_l,
                top: vis_t,
                right: vis_r,
                bottom: vis_b,
            };
            if let Some(cp) = accessibility::clickable_point(element)
                && cp.0 >= vis_l
                && cp.0 < vis_r
                && cp.1 >= vis_t
                && cp.1 < vis_b
                && (!humanize || (vis_rect.2 < 14 && vis_rect.3 < 14))
            {
                return Ok((cp, Some(vis_rect), elem_hwnd));
            }
            let pt = if humanize {
                trajectory::pick_human_point_in_rect(vis_rect, from_hint, vis_bounds, None)
            } else {
                (vis_l + (vis_r - vis_l) / 2, vis_t + (vis_b - vis_t) / 2)
            };
            return Ok((pt, Some(vis_rect), elem_hwnd));
        }
    }

    if let Some(cp) = accessibility::clickable_point(element).filter(|&p| in_window(p)) {
        return Ok((cp, None, elem_hwnd));
    }
    bail!("element bounds are outside the visible window; scroll or observe the window again")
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

    /// Map image-space or native window-space `(x, y)` coordinates back to exact native
    /// screen physical pixels, cleanly handling HiDPI scaled screenshots and crops.
    fn position_with_space(&self, x: i32, y: i32, space: CoordinateSpace) -> Result<(i32, i32)> {
        if space == CoordinateSpace::WindowPixels {
            let win_w = (self.rect.right - self.rect.left).max(1);
            let win_h = (self.rect.bottom - self.rect.top).max(1);
            ensure!(
                x >= 0 && y >= 0 && x < win_w && y < win_h,
                "window_pixels coordinates ({x}, {y}) are outside the window ({win_w}x{win_h})"
            );
            return Ok((self.rect.left + x, self.rect.top + y));
        }
        ensure!(
            self.has_screenshot,
            "snapshot does not contain a screenshot; pass coordinate_space=\"window_pixels\" or supply a window_state screenshot snapshot_id"
        );
        ensure!(
            x >= 0 && y >= 0 && x < self.image_width && y < self.image_height,
            "coordinates ({x}, {y}) are outside the observed image ({}x{})",
            self.image_width,
            self.image_height
        );
        let native_x = if self.region.width == self.image_width {
            self.region.x + x
        } else {
            self.region.x
                + ((((f64::from(x) + 0.5) * f64::from(self.region.width))
                    / f64::from(self.image_width.max(1)))
                .floor()
                .clamp(0.0, f64::from((self.region.width - 1).max(0))) as i32)
        };
        let native_y = if self.region.height == self.image_height {
            self.region.y + y
        } else {
            self.region.y
                + ((((f64::from(y) + 0.5) * f64::from(self.region.height))
                    / f64::from(self.image_height.max(1)))
                .floor()
                .clamp(0.0, f64::from((self.region.height - 1).max(0))) as i32)
        };
        Ok((self.rect.left + native_x, self.rect.top + native_y))
    }

    #[cfg(test)]
    fn position(&self, x: i32, y: i32) -> Result<(i32, i32)> {
        self.position_with_space(x, y, self.default_space)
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
            default_space: CoordinateSpace::ImagePixels,
            has_screenshot: true,
            elements: Vec::new(),
            signature: None,
        };
        // Center of scaled 1600x900 pixel 800 (covers native [1600..1602)) -> (1701, 951)
        let mapped = snap.position(800, 450).unwrap();
        assert!((1700..=1701).contains(&mapped.0));
        assert!((950..=951).contains(&mapped.1));
        assert!(snap.position(1600, 0).is_err());

        // Explicit window_pixels coordinate bypasses screenshot downscale cleanly
        assert_eq!(
            snap.position_with_space(2000, 1200, CoordinateSpace::WindowPixels)
                .unwrap(),
            (2100, 1250)
        );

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

        // find_elements snapshot uses native window_pixels and rejects accidental image_pixels lookup
        let uia_only = Snapshot {
            id: "snap-uia".into(),
            window_id: "w-1".into(),
            time: Instant::now(),
            rect: RECT {
                left: 100,
                top: 50,
                right: 2536,
                bottom: 1356,
            },
            region: Region {
                x: 0,
                y: 0,
                width: 2436,
                height: 1306,
            },
            image_width: 2436,
            image_height: 1306,
            default_space: CoordinateSpace::WindowPixels,
            has_screenshot: false,
            elements: Vec::new(),
            signature: None,
        };
        assert_eq!(uia_only.position(1200, 600).unwrap(), (1300, 650));
        assert!(uia_only
            .position_with_space(800, 400, CoordinateSpace::ImagePixels)
            .is_err());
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
