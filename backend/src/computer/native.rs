mod accessibility;
mod apps;
mod capture;
mod input;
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
use std::time::{Duration, Instant};
use windows::Window;

pub(super) use windows::identity;

pub(super) struct Desktop {
    mode: Mode,
    snapshot: Option<Snapshot>,
    last_child: Option<(String, isize)>,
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
    DesktopState,
    PreviewWindow {
        window_id: String,
    },
    WindowState {
        window_id: String,
        #[serde(default = "yes")]
        include_screenshot: bool,
        #[serde(default)]
        include_text: bool,
        crop: Option<Region>,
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
        snapshot_id: String,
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
        snapshot_id: String,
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
        snapshot_id: String,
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
        snapshot_id: String,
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
        snapshot_id: String,
        element_index: usize,
        value: String,
        #[serde(default)]
        observe_after: bool,
    },
    #[serde(rename = "secondary_action")]
    PerformSecondary {
        window_id: String,
        snapshot_id: String,
        element_index: usize,
        name: String,
        #[serde(default)]
        observe_after: bool,
    },
}

fn yes() -> bool {
    true
}

fn default_wait_ms() -> u64 {
    600
}

impl Desktop {
    pub(super) fn open(mode: Mode) -> Result<Self> {
        windows::require_interactive()?;
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            RoInitialize(RO_INIT_MULTITHREADED)?;
        }
        Ok(Self {
            mode,
            snapshot: None,
            last_child: None,
            _com: Apartment,
        })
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

    pub(super) fn perform(&mut self, args: Value) -> Result<Value> {
        windows::require_interactive()?;
        let action: Action =
            serde_json::from_value(args).context("invalid computer action arguments")?;
        let is_bg = self.mode == Mode::Background;

        let (method, window_title, observe_window_id) = match action {
            Action::ListApps => return apps::list(),
            Action::ListWindows => return Ok(json!({"ok": true, "windows": windows::list()?})),
            Action::GetWindow { window_id } => {
                return Ok(json!({"ok": true, "window": windows::get(&window_id)?}));
            }
            Action::DesktopState => {
                let frame = capture::desktop_screenshot()?;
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
                crop,
            } => {
                return self.snapshot(&window_id, include_screenshot, include_text, crop);
            }
            Action::Wait {
                ms,
                title_contains,
                window_id,
            } => {
                let clamped = ms.clamp(100, 10_000);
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
                        return Ok(json!({"ok": true, "matched": true, "window": win, "method": "wait"}));
                    }
                    if let Some(ref target) = needle {
                        let matches: Vec<_> = windows::list()?
                            .into_iter()
                            .filter(|w| w.title.to_ascii_lowercase().contains(target))
                            .collect();
                        if !matches.is_empty() {
                            return Ok(json!({"ok": true, "matched": true, "windows": matches, "method": "wait"}));
                        }
                    }
                    if Instant::now() >= deadline {
                        return Ok(json!({"ok": true, "matched": false, "waited_ms": clamped, "method": "wait"}));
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
                self.snapshot = None;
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
                observe_after,
            } => {
                let window = windows::get(&window_id)?;
                let title = window.title.clone();
                let m = windows::manage(&window, &operation, x, y, width, height, !is_bg)?;
                (
                    m,
                    title,
                    (observe_after && !operation.eq_ignore_ascii_case("close"))
                        .then_some(window_id),
                )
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
                let point = {
                    let snapshot = self.bound(&window, &snapshot_id)?;
                    match (element_index, x, y) {
                        (Some(index), None, None) => {
                            accessibility::click_point(snapshot.element(index)?)?
                        }
                        (None, Some(ix), Some(iy)) => snapshot.position(ix, iy)?,
                        _ => bail!("supply either element_index or x and y"),
                    }
                };
                let m = if is_bg {
                    let child = input::bg_hover(&window, point)?;
                    self.remember_child(&window_id, child);
                    "background_message"
                } else {
                    input::hover(&window, point, restore_focus)?;
                    "foreground_send_input"
                };
                (m, title, observe_after.then_some(window_id))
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
                let m = match (element_index, x, y) {
                    (Some(index), None, None) => {
                        let (direct_method, child_opt, fallback_pt) = {
                            let snapshot = self.bound(&window, &snapshot_id)?;
                            let element = snapshot.element(index)?;
                            let child_opt = accessibility::native_hwnd(element);
                            if count == 1 && button == input::Button::Left {
                                if let Some(method) = accessibility::try_direct_click(element)? {
                                    (Some(method), child_opt, None)
                                } else {
                                    (None, child_opt, Some(accessibility::click_point(element)?))
                                }
                            } else {
                                (None, child_opt, Some(accessibility::click_point(element)?))
                            }
                        };
                        if let Some(child) = child_opt {
                            self.remember_child(&window_id, child);
                        }
                        if let Some(method) = direct_method {
                            method
                        } else {
                            let pt = fallback_pt.context("element click point unavailable")?;
                            if is_bg {
                                let child = input::bg_click(&window, pt, button, count)?;
                                self.remember_child(&window_id, child);
                                "background_message"
                            } else {
                                input::click(&window, pt, button, count, restore_focus)?;
                                "foreground_send_input"
                            }
                        }
                    }
                    (None, Some(ix), Some(iy)) => {
                        let pt = self.bound(&window, &snapshot_id)?.position(ix, iy)?;
                        if is_bg {
                            let child = input::bg_click(&window, pt, button, count)?;
                            self.remember_child(&window_id, child);
                            "background_message"
                        } else {
                            input::click(&window, pt, button, count, restore_focus)?;
                            "foreground_send_input"
                        }
                    }
                    _ => bail!("supply either element_index or x and y"),
                };
                (m, title, observe_after.then_some(window_id))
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
                let (from, to) = {
                    let snapshot = self.bound(&window, &snapshot_id)?;
                    (snapshot.position(x, y)?, snapshot.position(to_x, to_y)?)
                };
                let m = if is_bg {
                    let child = input::bg_drag(&window, from, to)?;
                    self.remember_child(&window_id, child);
                    "background_message"
                } else {
                    input::drag(&window, from, to, restore_focus)?;
                    "foreground_send_input"
                };
                (m, title, observe_after.then_some(window_id))
            }
            Action::PressKey {
                window_id,
                key,
                restore_focus,
                observe_after,
            } => {
                let window = windows::get(&window_id)?;
                let title = window.title.clone();
                let m = if is_bg {
                    let child = input::bg_press_key(&window, self.preferred_child(&window_id), &key)?;
                    self.remember_child(&window_id, child);
                    "background_message"
                } else {
                    input::press_key(&window, &key, restore_focus)?;
                    "foreground_send_input"
                };
                (m, title, observe_after.then_some(window_id))
            }
            Action::TypeText {
                window_id,
                text,
                restore_focus,
                observe_after,
            } => {
                let window = windows::get(&window_id)?;
                let title = window.title.clone();
                let m = if is_bg {
                    let child =
                        input::bg_type_text(&window, self.preferred_child(&window_id), &text)?;
                    self.remember_child(&window_id, child);
                    "background_message"
                } else {
                    input::type_text(&window, &text, restore_focus)?;
                    "foreground_send_input"
                };
                (m, title, observe_after.then_some(window_id))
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
                let point = self.bound(&window, &snapshot_id)?.position(x, y)?;
                let m = if is_bg {
                    let child = input::bg_scroll(&window, point, scroll_x, scroll_y)?;
                    self.remember_child(&window_id, child);
                    "background_message"
                } else {
                    input::scroll(&window, point, scroll_x, scroll_y, restore_focus)?;
                    "foreground_send_input"
                };
                (m, title, observe_after.then_some(window_id))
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
                let m = accessibility::set_value(
                    self.bound(&window, &snapshot_id)?.element(element_index)?,
                    &value,
                )?;
                (m, title, observe_after.then_some(window_id))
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
                let element = self.bound(&window, &snapshot_id)?.element(element_index)?;
                let m = accessibility::action(&window, element, &name, !is_bg)?;
                (m, title, observe_after.then_some(window_id))
            }
        };

        self.snapshot = None;
        let mut out = json!({
            "ok": true,
            "method": method,
            "window_title": window_title
        });
        if let Some(wid) = observe_window_id {
            std::thread::sleep(Duration::from_millis(150));
            if let Ok(mut observed) = self.snapshot(&wid, true, false, None) {
                if let Some(obj) = observed.as_object_mut() {
                    for key in ["snapshot_id", "screenshot", "image_png", "window"] {
                        if let Some(val) = obj.remove(key) {
                            out[key] = val;
                        }
                    }
                }
            }
        }
        Ok(out)
    }

    fn bound(&self, window: &Window, id: &str) -> Result<&Snapshot> {
        let snapshot = self
            .snapshot
            .as_ref()
            .filter(|snapshot| {
                snapshot.id == id
                    && snapshot.window_id == window.id
                    && snapshot.time.elapsed() < Duration::from_secs(120)
            })
            .context("snapshot expired; observe window_state again")?;
        ensure!(
            snapshot.rect == window.rect,
            "window moved or resized; observe it again"
        );
        Ok(snapshot)
    }

    fn snapshot(
        &mut self,
        window_id: &str,
        screenshot: bool,
        text: bool,
        crop: Option<Region>,
    ) -> Result<Value> {
        ensure!(
            screenshot || text,
            "request a screenshot or accessibility text"
        );
        let mut window = windows::get(window_id)?;
        if self.mode == Mode::Background && window.minimized && screenshot {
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
        let mut image_width = region.width;
        let mut image_height = region.height;

        if text {
            match accessibility::inspect(&window) {
                Ok((state, nodes)) => {
                    result["accessibility"] = state;
                    elements = nodes;
                }
                Err(error) if screenshot => {
                    result["accessibility_error"] = json!(error.to_string())
                }
                Err(error) => return Err(error),
            }
        }
        if screenshot {
            match capture::screenshot(&window, region) {
                Ok(frame) => {
                    image_width = frame.image_width;
                    image_height = frame.image_height;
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
}
