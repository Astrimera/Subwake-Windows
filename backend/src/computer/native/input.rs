use super::{
    Dispatch,
    overlay::CursorOverlay,
    trajectory::{self, Bounds, PathOptions},
    windows::Window,
};
use ::windows::Win32::{
    Foundation::{HWND, LPARAM, POINT, WPARAM},
    Graphics::Gdi::ScreenToClient,
    System::Threading::{AttachThreadInput, GetCurrentThreadId},
    UI::{
        HiDpi::{
            DPI_AWARENESS_CONTEXT, GetWindowDpiAwarenessContext,
            PhysicalToLogicalPointForPerMonitorDPI, SetThreadDpiAwarenessContext,
        },
        Input::KeyboardAndMouse::*,
        WindowsAndMessaging::*,
    },
};
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use std::time::{Duration, Instant};

#[derive(Clone, Copy)]
pub(super) struct PointerCtx<'a> {
    pub from: Option<(i32, i32)>,
    pub prev_angle: Option<f64>,
    pub target_rect: Option<(i32, i32, i32, i32)>,
    pub humanize: bool,
    pub overlay: Option<&'a CursorOverlay>,
    pub dispatch: &'a Dispatch<'a>,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct PointerOutcome {
    pub hwnd: HWND,
    pub end_pt: (i32, i32),
    pub last_angle: Option<f64>,
}

fn window_bounds(window: &Window) -> Bounds {
    Bounds {
        left: window.rect.left,
        top: window.rect.top,
        right: window.rect.right.max(window.rect.left + 1),
        bottom: window.rect.bottom.max(window.rect.top + 1),
    }
}

fn virtual_screen_bounds() -> Bounds {
    unsafe {
        let left = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let top = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let width = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
        let height = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
        Bounds {
            left,
            top,
            right: left + width,
            bottom: top + height,
        }
    }
}

pub(super) fn current_cursor_pos() -> Option<(i32, i32)> {
    let mut pt = POINT::default();
    unsafe { GetCursorPos(&mut pt).is_ok() }.then_some((pt.x, pt.y))
}

fn default_bg_start(window: &Window, to: (i32, i32)) -> (i32, i32) {
    let w = (window.rect.right - window.rect.left).max(1);
    let h = (window.rect.bottom - window.rect.top).max(1);
    let cx = window.rect.left + (w * 2) / 5;
    let cy = window.rect.top + (h * 2) / 5;
    if (cx - to.0).abs() + (cy - to.1).abs() < 32 {
        (
            (window.rect.left + (w * 3) / 5).clamp(window.rect.left, window.rect.right - 1),
            (window.rect.top + (h * 3) / 5).clamp(window.rect.top, window.rect.bottom - 1),
        )
    } else {
        (cx, cy)
    }
}

fn compute_angle(from: (i32, i32), to: (i32, i32)) -> Option<f64> {
    let dx = (to.0 - from.0) as f64;
    let dy = (to.1 - from.1) as f64;
    (dx.hypot(dy) > 4.0).then(|| dy.atan2(dx))
}

fn sleep_until_deadline(t0: Instant, scheduled_ms: u64, dispatch: &Dispatch<'_>) -> Result<()> {
    let elapsed_ms = t0.elapsed().as_millis() as u64;
    if scheduled_ms > elapsed_ms + 1 {
        dispatch.wait(Duration::from_millis(scheduled_ms - elapsed_ms))?;
    }
    Ok(())
}

struct ThreadDpiGuard {
    prev: DPI_AWARENESS_CONTEXT,
}

impl ThreadDpiGuard {
    fn for_window(hwnd: HWND) -> Self {
        if !hwnd.0.is_null() {
            unsafe {
                let ctx = GetWindowDpiAwarenessContext(hwnd);
                if !ctx.0.is_null() {
                    let prev = SetThreadDpiAwarenessContext(ctx);
                    return Self { prev };
                }
            }
        }
        Self {
            prev: DPI_AWARENESS_CONTEXT(std::ptr::null_mut()),
        }
    }
}

impl Drop for ThreadDpiGuard {
    fn drop(&mut self) {
        if !self.prev.0.is_null() {
            unsafe {
                let _ = SetThreadDpiAwarenessContext(self.prev);
            }
        }
    }
}

/// Convert a PMv2 physical screen pixel `(sx, sy)` into the target window's logical screen
/// coordinates (identity for PMv2 targets; properly unscaled for DPI-unaware / mixed-DPI targets).
fn physical_to_window_screen(hwnd: HWND, (sx, sy): (i32, i32)) -> POINT {
    let mut pt = POINT { x: sx, y: sy };
    if !hwnd.0.is_null() {
        unsafe {
            let _ = PhysicalToLogicalPointForPerMonitorDPI(Some(hwnd), &mut pt);
        }
    }
    pt
}

/// Convert a PMv2 physical screen pixel `(sx, sy)` into client coordinates in `target`'s DPI space.
fn physical_to_client(target: HWND, (sx, sy): (i32, i32)) -> POINT {
    let mut pt = physical_to_window_screen(target, (sx, sy));
    let _dpi = ThreadDpiGuard::for_window(target);
    let _ = unsafe { ScreenToClient(target, &mut pt) };
    pt
}

fn safe_slip_point(
    click_pt: (i32, i32),
    slip: (i32, i32),
    target_rect: Option<(i32, i32, i32, i32)>,
    bounds: Bounds,
) -> Option<(i32, i32)> {
    // Only allow a 1px press micro-slip when we have an explicit verified target bounding rect;
    // coordinate-only clicks must land cleanly on the exact requested pixel.
    let (rl, rt, rw, rh) = target_rect?;
    if slip == (0, 0) {
        return None;
    }
    let cand = (
        bounds.clamp_i32_x(click_pt.0 + slip.0),
        bounds.clamp_i32_y(click_pt.1 + slip.1),
    );
    let inside = cand.0 >= rl + 3
        && cand.0 <= rl + rw - 3
        && cand.1 >= rt + 3
        && cand.1 <= rt + rh - 3;
    inside.then_some(cand)
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Button {
    #[default]
    Left,
    Right,
    Middle,
}

const MK_LBUTTON_U: usize = 0x0001;
const MK_RBUTTON_U: usize = 0x0002;
const MK_MBUTTON_U: usize = 0x0010;

fn make_lparam(x: i32, y: i32) -> LPARAM {
    let low = (x as i16) as u16 as usize;
    let high = ((y as i16) as u16 as usize) << 16;
    LPARAM((high | low) as isize)
}

fn make_wheel_wparam(delta_steps: i32) -> WPARAM {
    let wheel_delta = (delta_steps * 120) as i16 as u16 as usize;
    WPARAM(wheel_delta << 16)
}

fn is_extended_key(key: VIRTUAL_KEY) -> bool {
    matches!(
        key,
        VK_LEFT
            | VK_RIGHT
            | VK_UP
            | VK_DOWN
            | VK_HOME
            | VK_END
            | VK_INSERT
            | VK_DELETE
            | VK_PRIOR
            | VK_NEXT
            | VK_RCONTROL
            | VK_RMENU
            | VK_LWIN
            | VK_RWIN
            | VK_DIVIDE
    )
}

fn build_key_lparam(key: VIRTUAL_KEY, is_up: bool, alt_down: bool) -> LPARAM {
    let scan = unsafe { MapVirtualKeyW(u32::from(key.0), MAPVK_VK_TO_VSC) } & 0xff;
    let mut bits: u32 = 1; // repeat count = 1
    bits |= scan << 16;
    if is_extended_key(key) {
        bits |= 1 << 24;
    }
    if alt_down {
        bits |= 1 << 29;
    }
    if is_up {
        bits |= (1 << 30) | (1 << 31);
    }
    LPARAM(bits as usize as isize)
}

/// RAII focus & cursor guard for optional foreground actions.
/// Waits `settle_ms` before restoring the user's previous cursor position and
/// foreground window so async `SendInput` events are fully dequeued by the target
/// window (especially Chromium/Electron/WinUI) instead of leaking or dropping.
pub(super) struct FocusGuard<'a> {
    dispatch: &'a Dispatch<'a>,
    prev_fg: HWND,
    prev_cursor: Option<POINT>,
    active: bool,
    settle_ms: u64,
}

impl<'a> FocusGuard<'a> {
    pub(super) fn capture_with_settle(
        enabled: bool, target: HWND, settle_ms: u64, dispatch: &'a Dispatch<'a>,
    ) -> Self {
        if !enabled {
            return Self {
                dispatch,
                prev_fg: HWND::default(),
                prev_cursor: None,
                active: false,
                settle_ms: 0,
            };
        }
        let prev_fg = unsafe { GetForegroundWindow() };
        let active = !prev_fg.0.is_null() && !owns(target, prev_fg);
        let prev_cursor = if active {
            let mut pt = POINT::default();
            unsafe { GetCursorPos(&mut pt).is_ok() }.then_some(pt)
        } else {
            None
        };
        Self {
            dispatch,
            prev_fg,
            prev_cursor,
            active,
            settle_ms,
        }
    }
}

impl Drop for FocusGuard<'_> {
    fn drop(&mut self) {
        // Once paused the user owns focus and the cursor. Only key/button releases
        // may still be sent by the inner guards.
        if !self.active || self.dispatch.wait(Duration::from_millis(self.settle_ms)).is_err() {
            return;
        }
        if let Some(pt) = self.prev_cursor {
            unsafe {
                let _ = SetCursorPos(pt.x, pt.y);
            }
        }
        if self.active && unsafe { IsWindow(Some(self.prev_fg)).as_bool() } {
            unsafe {
                if !SetForegroundWindow(self.prev_fg).as_bool() {
                    let fg_thread = GetWindowThreadProcessId(GetForegroundWindow(), None);
                    let current = GetCurrentThreadId();
                    let attached = fg_thread != 0
                        && fg_thread != current
                        && AttachThreadInput(current, fg_thread, true).as_bool();
                    let _ = SetForegroundWindow(self.prev_fg);
                    if attached {
                        let _ = AttachThreadInput(current, fg_thread, false);
                    }
                }
            }
        }
    }
}

pub(super) fn ensure_injectable(window: &Window) -> Result<()> {
    ensure!(
        !window.uipi_blocked,
        "target window '{}' runs at a higher Windows integrity level (UIPI blocked); Subwake cannot inject input into elevated administrator windows",
        window.title
    );
    Ok(())
}

pub(super) fn chord_has_modifier(chord: &str) -> bool {
    chord.split('+').map(str::trim).any(|part| {
        matches!(
            part.to_ascii_lowercase().as_str(),
            "ctrl"
                | "control"
                | "control_l"
                | "control_r"
                | "shift"
                | "shift_l"
                | "shift_r"
                | "alt"
                | "alt_l"
                | "alt_r"
                | "win"
                | "super"
                | "super_l"
                | "super_r"
                | "meta"
        )
    })
}

/// Check whether `window` belongs to `target` (same HWND, child descendant, or owned popup
/// whose `GW_OWNER` chain passes through `target`).
pub(super) fn owns(target: HWND, window: HWND) -> bool {
    if window.0.is_null() || target.0.is_null() {
        return false;
    }
    if window == target {
        return true;
    }
    unsafe {
        if IsChild(target, window).as_bool() || GetAncestor(window, GA_ROOT) == target {
            return true;
        }
        let mut cur = GetAncestor(window, GA_ROOT);
        if cur.0.is_null() {
            cur = window;
        }
        for _ in 0..8 {
            if cur == target {
                return true;
            }
            let Ok(owner) = GetWindow(cur, GW_OWNER) else {
                break;
            };
            if owner.0.is_null() || owner == cur {
                break;
            }
            cur = owner;
        }
        false
    }
}

fn is_transient_popup_class(hwnd: HWND) -> bool {
    let mut buf = [0u16; 64];
    let len = unsafe { GetClassNameW(hwnd, &mut buf) };
    if len <= 0 {
        return false;
    }
    let cls = String::from_utf16_lossy(&buf[..len as usize]);
    let lower = cls.to_ascii_lowercase();
    lower == "#32768"
        || lower == "combolbox"
        || lower == "tooltips_class32"
        || lower.contains("popup")
        || lower.contains("menu")
        || lower.contains("dropdown")
}

/// Strict hit-test ownership check for pointer clicks: allows `target`, its child controls,
/// and transient dropdowns/menus/tooltips owned by `target`, while rejecting clicks blocked
/// by a separate titled modal dialog covering `target` (so main-window clicks never silently
/// hit an unrelated covering dialog).
fn point_hits_target(target: HWND, hit: HWND) -> bool {
    if hit.0.is_null() || target.0.is_null() {
        return false;
    }
    if hit == target {
        return true;
    }
    unsafe {
        if IsChild(target, hit).as_bool() || GetAncestor(hit, GA_ROOT) == target {
            return true;
        }
        if !owns(target, hit) {
            return false;
        }
        let root = GetAncestor(hit, GA_ROOT);
        let popup_root = if root.0.is_null() { hit } else { root };
        // Allow transient menus/dropdowns/tooltips or titleless popups owned by target,
        // but reject separate titled top-level dialogs covering target.
        if is_transient_popup_class(popup_root) {
            return true;
        }
        GetWindowTextLengthW(popup_root) == 0
    }
}

/// Walk nested child HWNDs at physical `screen_pt` (using `RealChildWindowFromPoint` inside the
/// target window's DPI context so `BS_GROUPBOX` frames and DPI-unaware controls map accurately).
pub(super) fn resolve_point_target(
    root: HWND,
    preferred: Option<HWND>,
    (sx, sy): (i32, i32),
) -> (HWND, i32, i32) {
    let start = preferred
        .filter(|&h| !h.0.is_null() && unsafe { IsWindow(Some(h)).as_bool() } && owns(root, h))
        .unwrap_or(root);
    let log_screen = physical_to_window_screen(start, (sx, sy));
    let _dpi = ThreadDpiGuard::for_window(start);
    let mut current = start;
    let flags = CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT;
    for _ in 0..16 {
        let mut pt = log_screen;
        if !unsafe { ScreenToClient(current, &mut pt).as_bool() } {
            break;
        }
        let real_child = unsafe { RealChildWindowFromPoint(current, pt) };
        let child = if !real_child.0.is_null()
            && real_child != current
            && unsafe { IsWindow(Some(real_child)).as_bool() }
            && unsafe { IsWindowVisible(real_child).as_bool() }
        {
            real_child
        } else {
            unsafe { ChildWindowFromPointEx(current, pt, flags) }
        };
        if child.0.is_null() || child == current || !unsafe { IsWindow(Some(child)).as_bool() } {
            return (current, pt.x, pt.y);
        }
        current = child;
    }
    let mut pt = log_screen;
    let _ = unsafe { ScreenToClient(current, &mut pt) };
    (current, pt.x, pt.y)
}

/// Resolve the most appropriate keyboard-receiving child HWND inside a background window:
/// 1) The most recently clicked/targeted child HWND inside THIS window (if still valid);
/// 2) The window's own thread `hwndFocus` (from `GetGUIThreadInfo`), ONLY if it belongs to
///    the exact same top-level root HWND (never hijacking a different dialog on the same thread);
/// 3) The deepest visible child HWND at the center of the window;
/// 4) The root window HWND itself.
pub(super) fn resolve_keyboard_target(window: &Window, preferred: Option<HWND>) -> HWND {
    unsafe {
        if let Some(child) = preferred
            && !child.0.is_null()
            && IsWindow(Some(child)).as_bool()
            && (child == window.hwnd || GetAncestor(child, GA_ROOT) == window.hwnd)
        {
            return child;
        }
        let thread_id = GetWindowThreadProcessId(window.hwnd, None);
        if thread_id != 0 {
            let mut gui = GUITHREADINFO {
                cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            if GetGUIThreadInfo(thread_id, &mut gui).is_ok()
                && !gui.hwndFocus.0.is_null()
                && IsWindow(Some(gui.hwndFocus)).as_bool()
                && (gui.hwndFocus == window.hwnd
                    || GetAncestor(gui.hwndFocus, GA_ROOT) == window.hwnd)
            {
                return gui.hwndFocus;
            }
        }
    }
    let cx = window.rect.left + (window.rect.right - window.rect.left) / 2;
    let cy = window.rect.top + (window.rect.bottom - window.rect.top) / 2;
    resolve_point_target(window.hwnd, None, (cx, cy)).0
}

// ============================================================================
// Tier-2 Universal Zero-Focus Background Input (PostMessageW, NO cursor/focus)
// ============================================================================

/// Only arm after a successful down message. Releases must still run when the
/// policy check fails, including after a partial chord or a failed drag.
struct PostedReleases<F: FnMut(WPARAM, LPARAM) -> Result<()>> {
    held: Vec<(WPARAM, LPARAM)>,
    post: F,
}

impl<F: FnMut(WPARAM, LPARAM) -> Result<()>> PostedReleases<F> {
    fn release(&mut self) -> Result<()> {
        while let Some(&(wp, lp)) = self.held.last() {
            (self.post)(wp, lp)?;
            self.held.pop();
        }
        Ok(())
    }
}

impl<F: FnMut(WPARAM, LPARAM) -> Result<()>> Drop for PostedReleases<F> {
    fn drop(&mut self) {
        for (wp, lp) in self.held.drain(..).rev() {
            let _ = (self.post)(wp, lp);
        }
    }
}

fn posted_releases(
    target: HWND,
    up: u32,
) -> PostedReleases<impl FnMut(WPARAM, LPARAM) -> Result<()>> {
    PostedReleases {
        held: Vec::new(),
        post: move |wp, lp| {
            unsafe { PostMessageW(Some(target), up, wp, lp)? };
            Ok(())
        },
    }
}

fn bg_move_along_path(
    window: &Window,
    target: HWND,
    from: (i32, i32),
    to: (i32, i32),
    mut drag_release: Option<&mut LPARAM>,
    ctx: &PointerCtx<'_>,
) -> Result<(i32, i32)> {
    let drag_mode = drag_release.is_some();
    let bounds = window_bounds(window);
    let path = trajectory::build_human_mouse_path(PathOptions {
        from,
        to,
        bounds,
        target_size: ctx.target_rect.map(|(_, _, w, h)| (w, h)),
        prev_angle: ctx.prev_angle,
        humanize: ctx.humanize,
        drag_mode,
        overshoot: if drag_mode { Some(false) } else { None },
        seed: None,
    });
    let t0 = Instant::now();
    let mut scheduled_ms = 0u64;
    let mut last_overlay = Instant::now() - Duration::from_millis(50);
    let total = path.len();
    for (i, pt) in path.iter().enumerate() {
        let client_pt = physical_to_client(target, (pt.x, pt.y));
        let lp = make_lparam(client_pt.x, client_pt.y);
        let flags = if drag_mode { MK_LBUTTON_U } else { 0 };
        ctx.dispatch.check()?;
        unsafe { PostMessageW(Some(target), WM_MOUSEMOVE, WPARAM(flags), lp)? };
        if let Some(release) = drag_release.as_deref_mut() {
            *release = lp;
        }
        if let Some(overlay) = ctx.overlay
            && (i == 0 || i + 3 >= total || last_overlay.elapsed() >= Duration::from_millis(12))
        {
            last_overlay = Instant::now();
            overlay.show_at(pt.x, pt.y);
        }
        if pt.delay_ms > 0 {
            scheduled_ms += pt.delay_ms;
            sleep_until_deadline(t0, scheduled_ms, ctx.dispatch)?;
        }
    }
    let last = path.last().map(|p| (p.x, p.y)).unwrap_or(to);
    Ok(last)
}

pub(super) fn bg_hover(
    window: &Window,
    preferred: Option<HWND>,
    screen_pt: (i32, i32),
    ctx: &PointerCtx<'_>,
) -> Result<PointerOutcome> {
    ensure_injectable(window)?;
    let (target, _, _) = resolve_point_target(window.hwnd, preferred, screen_pt);
    let from = ctx.from.unwrap_or_else(|| default_bg_start(window, screen_pt));
    let end_pt = bg_move_along_path(window, target, from, screen_pt, None, ctx)?;
    Ok(PointerOutcome {
        hwnd: target,
        end_pt,
        last_angle: compute_angle(from, end_pt),
    })
}

pub(super) fn bg_click(
    window: &Window,
    preferred: Option<HWND>,
    screen_pt: (i32, i32),
    button: Button,
    count: u8,
    ctx: &PointerCtx<'_>,
) -> Result<PointerOutcome> {
    ensure_injectable(window)?;
    let (target, _, _) = resolve_point_target(window.hwnd, preferred, screen_pt);
    let from = ctx.from.unwrap_or_else(|| default_bg_start(window, screen_pt));
    let mut cur_pt = bg_move_along_path(window, target, from, screen_pt, None, ctx)?;

    let (down_msg, up_msg, dbl_msg, mk_flag) = match button {
        Button::Left => (WM_LBUTTONDOWN, WM_LBUTTONUP, WM_LBUTTONDBLCLK, MK_LBUTTON_U),
        Button::Right => (WM_RBUTTONDOWN, WM_RBUTTONUP, WM_RBUTTONDBLCLK, MK_RBUTTON_U),
        Button::Middle => (WM_MBUTTONDOWN, WM_MBUTTONUP, WM_MBUTTONDBLCLK, MK_MBUTTON_U),
    };
    let supports_dblclk =
        unsafe { (GetClassLongPtrW(target, GCL_STYLE) as u32 & CS_DBLCLKS.0) != 0 };
    let bounds = window_bounds(window);
    let timings = if ctx.humanize {
        trajectory::sample_human_click_timings(
            ctx.target_rect.map(|(_, _, w, h)| (w, h)),
            count,
            None,
        )
    } else {
        trajectory::ClickTimings {
            pre_click_ms: 8,
            presses: (0..count)
                .map(|i| trajectory::ClickPressTiming {
                    hold_ms: 18,
                    after_ms: if i + 1 < count { 24 } else { 0 },
                    slip_x: 0,
                    slip_y: 0,
                })
                .collect(),
        }
    };

    if timings.pre_click_ms > 0 {
        ctx.dispatch.wait(Duration::from_millis(timings.pre_click_ms))?;
    }
    let mut releases = posted_releases(target, up_msg);
    unsafe {
        for (i, press) in timings.presses.iter().enumerate() {
            let down_c = physical_to_client(target, cur_pt);
            let msg = if i == 1 && supports_dblclk {
                dbl_msg
            } else {
                down_msg
            };
            let down_lp = make_lparam(down_c.x, down_c.y);
            ctx.dispatch.check()?;
            PostMessageW(Some(target), msg, WPARAM(mk_flag), down_lp)?;
            releases.held.push((WPARAM(0), down_lp));

            let mut release_pt = cur_pt;
            if ctx.humanize
                && let Some(slipped) = safe_slip_point(
                    cur_pt,
                    (press.slip_x, press.slip_y),
                    ctx.target_rect,
                    bounds,
                )
            {
                let first_half = (press.hold_ms * 55 / 100).max(12);
                ctx.dispatch.wait(Duration::from_millis(first_half))?;
                let slip_c = physical_to_client(target, slipped);
                ctx.dispatch.check()?;
                let slip_lp = make_lparam(slip_c.x, slip_c.y);
                PostMessageW(Some(target), WM_MOUSEMOVE, WPARAM(mk_flag), slip_lp)?;
                releases.held[0].1 = slip_lp;
                if let Some(overlay) = ctx.overlay {
                    overlay.show_at(slipped.0, slipped.1);
                }
                release_pt = slipped;
                ctx.dispatch.wait(Duration::from_millis(press.hold_ms.saturating_sub(first_half).max(10)))?;
            } else {
                ctx.dispatch.wait(Duration::from_millis(press.hold_ms))?;
            }

            releases.release()?;
            cur_pt = release_pt;
            if press.after_ms > 0 {
                ctx.dispatch.wait(Duration::from_millis(press.after_ms))?;
            }
        }
    }
    Ok(PointerOutcome {
        hwnd: target,
        end_pt: cur_pt,
        last_angle: compute_angle(from, cur_pt),
    })
}

pub(super) fn bg_drag(
    window: &Window,
    from_screen: (i32, i32),
    to_screen: (i32, i32),
    ctx: &PointerCtx<'_>,
) -> Result<PointerOutcome> {
    ensure_injectable(window)?;
    let (target, _, _) = resolve_point_target(window.hwnd, None, from_screen);
    let approach_from = ctx
        .from
        .unwrap_or_else(|| default_bg_start(window, from_screen));
    let _ = bg_move_along_path(window, target, approach_from, from_screen, None, ctx)?;
    if ctx.humanize {
        ctx.dispatch.wait(Duration::from_millis(trajectory::sample_drag_pause_ms(
            48.0, 22.0, 115.0, None,
        )))?;
    } else {
        ctx.dispatch.wait(Duration::from_millis(10))?;
    }

    let start_c = physical_to_client(target, from_screen);
    let mut releases = posted_releases(target, WM_LBUTTONUP);
    let start_lp = make_lparam(start_c.x, start_c.y);
    ctx.dispatch.check()?;
    unsafe { PostMessageW(Some(target), WM_LBUTTONDOWN, WPARAM(MK_LBUTTON_U), start_lp)? };
    releases.held.push((WPARAM(0), start_lp));
    if ctx.humanize {
        ctx.dispatch.wait(Duration::from_millis(trajectory::sample_drag_pause_ms(
            78.0, 40.0, 150.0, None,
        )))?;
    }

    let drag_ctx = PointerCtx {
        from: Some(from_screen),
        prev_angle: None,
        target_rect: None,
        humanize: ctx.humanize,
        overlay: ctx.overlay,
        dispatch: ctx.dispatch,
    };
    let end_pt = bg_move_along_path(
        window,
        target,
        from_screen,
        to_screen,
        Some(&mut releases.held[0].1),
        &drag_ctx,
    )?;

    if ctx.humanize {
        ctx.dispatch.wait(Duration::from_millis(trajectory::sample_drag_pause_ms(
            62.0, 28.0, 130.0, None,
        )))?;
    } else {
        ctx.dispatch.wait(Duration::from_millis(12))?;
    }
    releases.release()?;
    Ok(PointerOutcome {
        hwnd: target,
        end_pt,
        last_angle: compute_angle(from_screen, end_pt),
    })
}

pub(super) fn bg_scroll(
    window: &Window,
    screen_pt: (i32, i32),
    scroll_x: i32,
    scroll_y: i32,
    ctx: &PointerCtx<'_>,
) -> Result<PointerOutcome> {
    ensure_injectable(window)?;
    ensure!(
        (-50..=50).contains(&scroll_x)
            && (-50..=50).contains(&scroll_y)
            && (scroll_x != 0 || scroll_y != 0),
        "scroll delta must be within 50 wheel steps"
    );
    let (target, _, _) = resolve_point_target(window.hwnd, None, screen_pt);
    let from = ctx.from.unwrap_or_else(|| default_bg_start(window, screen_pt));
    let end_pt = bg_move_along_path(window, target, from, screen_pt, None, ctx)?;
    // Win32 spec: WM_MOUSEWHEEL / WM_MOUSEHWHEEL lParam uses SCREEN coordinates in target's DPI space.
    let log_pt = physical_to_window_screen(target, end_pt);
    let lp = make_lparam(log_pt.x, log_pt.y);
    let chunks = trajectory::build_human_scroll_chunks(scroll_x, scroll_y, ctx.humanize, None);
    let t0 = Instant::now();
    let mut scheduled_ms = 0u64;
    unsafe {
        for chunk in chunks {
            if chunk.delta_y != 0 {
                ctx.dispatch.check()?;
                PostMessageW(Some(target), WM_MOUSEWHEEL, make_wheel_wparam(-chunk.delta_y), lp)?;
            }
            if chunk.delta_x != 0 {
                ctx.dispatch.check()?;
                PostMessageW(
                    Some(target),
                    WM_MOUSEHWHEEL,
                    make_wheel_wparam(chunk.delta_x),
                    lp,
                )?;
            }
            if chunk.delay_ms > 0 {
                scheduled_ms += chunk.delay_ms;
                sleep_until_deadline(t0, scheduled_ms, ctx.dispatch)?;
            }
        }
    }
    Ok(PointerOutcome {
        hwnd: target,
        end_pt,
        last_angle: compute_angle(from, end_pt),
    })
}

pub(super) fn bg_type_text(
    window: &Window,
    preferred: Option<HWND>,
    text: &str,
    dispatch: &Dispatch<'_>,
) -> Result<HWND> {
    ensure_injectable(window)?;
    ensure!(
        !text.is_empty() && text.len() <= 16 * 1024 && !text.contains('\0'),
        "type 1–16384 bytes of text"
    );
    let target = resolve_keyboard_target(window, preferred);
    let normalized = text.replace("\r\n", "\n");
    let mut posted = 0usize;
    let mut releases = posted_releases(target, WM_KEYUP);
    unsafe {
        for unit in normalized.encode_utf16() {
            if posted % 32 == 0 {
                dispatch.check()?;
            }
            if unit == b'\n' as u16 || unit == b'\t' as u16 {
                // TranslateMessage already synthesizes WM_CHAR for these keys.
                let key = if unit == b'\n' as u16 { VK_RETURN } else { VK_TAB };
                let wp = WPARAM(key.0 as usize);
                PostMessageW(Some(target), WM_KEYDOWN, wp, build_key_lparam(key, false, false))?;
                releases.held.push((wp, build_key_lparam(key, true, false)));
                releases.release()?;
            } else {
                PostMessageW(Some(target), WM_CHAR, WPARAM(unit as usize), LPARAM(1))?;
            }
            posted += 1;
            if posted % 32 == 0 {
                dispatch.wait(Duration::from_millis(6))?;
            }
        }
    }
    Ok(target)
}

pub(super) fn bg_press_key(
    window: &Window,
    preferred: Option<HWND>,
    chord: &str,
    dispatch: &Dispatch<'_>,
) -> Result<HWND> {
    ensure_injectable(window)?;
    let names: Vec<_> = chord.split('+').map(str::trim).collect();
    ensure!(
        (1..=6).contains(&names.len()),
        "key chord must contain 1–6 keys"
    );
    let mut keys = Vec::new();
    for name in &names {
        let (key, shift) =
            virtual_key(name).with_context(|| format!("unknown Windows key {name}"))?;
        if shift && !keys.contains(&VK_SHIFT) {
            keys.push(VK_SHIFT);
        }
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    let target = resolve_keyboard_target(window, preferred);
    let has_alt = keys.iter().any(|k| matches!(*k, VK_MENU | VK_RMENU));
    let down_msg = if has_alt { WM_SYSKEYDOWN } else { WM_KEYDOWN };
    let up_msg = if has_alt { WM_SYSKEYUP } else { WM_KEYUP };

    let mut releases = posted_releases(target, up_msg);
    for key in keys {
        let wp = WPARAM(key.0 as usize);
        dispatch.check()?;
        unsafe { PostMessageW(Some(target), down_msg, wp, build_key_lparam(key, false, has_alt))? };
        releases.held.push((wp, build_key_lparam(key, true, has_alt)));
    }
    dispatch.wait(Duration::from_millis(12))?;
    releases.release()?;
    Ok(target)
}

// ============================================================================
// Tier-3 Foreground Input (with FocusGuard option & smooth interpolated drag)
// ============================================================================

/// RAII safety guard that unconditionally releases a depressed OS mouse button on drop
/// even if focus changes or an error aborts mid-action (prevents OS-wide stuck drag state).
struct ButtonReleaseGuard {
    up_flag: Option<MOUSE_EVENT_FLAGS>,
}

impl ButtonReleaseGuard {
    fn arm(up_flag: MOUSE_EVENT_FLAGS) -> Self {
        Self {
            up_flag: Some(up_flag),
        }
    }
    fn disarm(&mut self) {
        self.up_flag = None;
    }
}

impl Drop for ButtonReleaseGuard {
    fn drop(&mut self) {
        if let Some(flag) = self.up_flag.take() {
            let ev = [pointer(flag, 0, 0, 0)];
            unsafe {
                let _ = SendInput(&ev, std::mem::size_of::<INPUT>() as i32);
            }
        }
    }
}

/// RAII safety guard that unconditionally releases any held keyboard keys (especially
/// Ctrl/Alt/Shift/Win) if focus switches mid-chord (prevents OS-wide stuck modifiers).
struct KeyReleaseGuard {
    held: Vec<VIRTUAL_KEY>,
}

impl KeyReleaseGuard {
    fn new() -> Self {
        Self { held: Vec::new() }
    }
    fn press(&mut self, dispatch: &Dispatch<'_>, window: &Window, keys: &[VIRTUAL_KEY]) -> Result<()> {
        let events: Vec<_> = keys.iter().map(|k| key_event(*k, false)).collect();
        send_tracked(dispatch, window, &events, |count| {
            self.held.extend_from_slice(&keys[..count]);
        })
    }
    fn release(&mut self, dispatch: &Dispatch<'_>, window: &Window, keys: &[VIRTUAL_KEY]) -> Result<()> {
        let events: Vec<_> = keys.iter().rev().map(|k| key_event(*k, true)).collect();
        send_tracked(dispatch, window, &events, |count| {
            self.held.truncate(self.held.len() - count);
        })
    }
}

impl Drop for KeyReleaseGuard {
    fn drop(&mut self) {
        if !self.held.is_empty() {
            let ups: Vec<_> = self.held.iter().rev().map(|k| key_event(*k, true)).collect();
            unsafe {
                let _ = SendInput(&ups, std::mem::size_of::<INPUT>() as i32);
            }
        }
    }
}

pub(super) fn activate(window: &Window, dispatch: &Dispatch<'_>) -> Result<()> {
    dispatch.check()?;
    unsafe {
        if window.minimized || IsIconic(window.hwnd).as_bool() {
            let _ = ShowWindowAsync(window.hwnd, SW_RESTORE);
            for _ in 0..15 {
                if !IsIconic(window.hwnd).as_bool() {
                    break;
                }
                dispatch.wait(Duration::from_millis(20))?;
            }
        }
        if owns(window.hwnd, GetForegroundWindow()) {
            return Ok(());
        }
        dispatch.check()?;
        if !SetForegroundWindow(window.hwnd).as_bool() {
            dispatch.check()?;
            let foreground_thread = GetWindowThreadProcessId(GetForegroundWindow(), None);
            let current = GetCurrentThreadId();
            let attached = foreground_thread != 0
                && foreground_thread != current
                && AttachThreadInput(current, foreground_thread, true).as_bool();
            let _ = BringWindowToTop(window.hwnd);
            let _ = SetForegroundWindow(window.hwnd);
            if attached {
                let _ = AttachThreadInput(current, foreground_thread, false);
            }
        }
        for _ in 0..10 {
            if owns(window.hwnd, GetForegroundWindow()) {
                return Ok(());
            }
            dispatch.wait(Duration::from_millis(20))?;
        }
    }
    bail!("Windows did not activate the selected window")
}

fn at(window: &Window, (x, y): (i32, i32)) -> Result<INPUT> {
    let point = POINT { x, y };
    unsafe {
        ensure!(
            point_hits_target(window.hwnd, WindowFromPoint(point)),
            "the point is covered by another window; observe the selected window again"
        );
        virtual_desktop_move(x, y)
    }
}

fn verify_user_did_not_move_cursor(expected: (i32, i32)) -> Result<()> {
    if let Some((cx, cy)) = current_cursor_pos() {
        let dist = ((cx - expected.0) as f64).hypot((cy - expected.1) as f64);
        ensure!(
            dist <= 36.0,
            "physical mouse moved by user during foreground action; aborting to avoid clicking the wrong place"
        );
    }
    Ok(())
}

fn virtual_desktop_move(x: i32, y: i32) -> Result<INPUT> {
    unsafe {
        let left = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let top = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        ensure!(
            x >= left && x < left + width && y >= top && y < top + height,
            "the point is outside the active monitor area"
        );
        let scale = |position: i32, start: i32, size: i32| {
            (((i64::from(position - start) * 65536) + 32768) / i64::from(size)) as i32
        };
        Ok(pointer(
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            0,
            scale(x, left, width),
            scale(y, top, height),
        ))
    }
}

fn pointer(flags: MOUSE_EVENT_FLAGS, data: u32, dx: i32, dy: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn keyboard(key: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: key,
                wScan: scan,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn send(dispatch: &Dispatch<'_>, window: &Window, events: &[INPUT]) -> Result<()> {
    send_tracked(dispatch, window, events, |_| {})
}

fn send_tracked(
    dispatch: &Dispatch<'_>,
    window: &Window,
    events: &[INPUT],
    delivered: impl FnOnce(usize),
) -> Result<()> {
    dispatch.check()?;
    ensure!(
        owns(window.hwnd, unsafe { GetForegroundWindow() }),
        "the selected window lost focus; observe it again"
    );
    let applied = unsafe { SendInput(events, std::mem::size_of::<INPUT>() as i32) } as usize;
    // A partial SendInput can leave a prefix of keys held. Track it before returning an error.
    delivered(applied);
    ensure!(
        applied == events.len(),
        "Windows delivered {applied} of {} input events",
        events.len()
    );
    Ok(())
}

fn fg_move_along_path(
    window: &Window,
    from: (i32, i32),
    to: (i32, i32),
    drag_mode: bool,
    ctx: &PointerCtx<'_>,
) -> Result<(i32, i32)> {
    let wb = window_bounds(window);
    let vs = virtual_screen_bounds();
    // Clamp trajectory within the target window when starting inside it, and disable
    // overshoot near window edges so the cursor never swings onto adjacent windows/taskbar.
    let from_in_win =
        from.0 >= wb.left && from.0 < wb.right && from.1 >= wb.top && from.1 < wb.bottom;
    let bounds = if from_in_win {
        Bounds {
            left: wb.left.max(vs.left),
            top: wb.top.max(vs.top),
            right: wb.right.min(vs.right).max(wb.left.max(vs.left) + 1),
            bottom: wb.bottom.min(vs.bottom).max(wb.top.max(vs.top) + 1),
        }
    } else {
        vs
    };
    let near_edge = to.0 - wb.left < 28
        || wb.right - to.0 < 28
        || to.1 - wb.top < 28
        || wb.bottom - to.1 < 28;
    let path = trajectory::build_human_mouse_path(PathOptions {
        from,
        to,
        bounds,
        target_size: ctx.target_rect.map(|(_, _, w, h)| (w, h)),
        prev_angle: ctx.prev_angle,
        humanize: ctx.humanize,
        drag_mode,
        overshoot: if drag_mode || near_edge {
            Some(false)
        } else {
            None
        },
        seed: None,
    });
    let t0 = Instant::now();
    let mut scheduled_ms = 0u64;
    let mut last_overlay = Instant::now() - Duration::from_millis(50);
    let total = path.len();
    let mut last_sent = from;
    for (i, pt) in path.iter().enumerate() {
        if i > 0 {
            verify_user_did_not_move_cursor(last_sent)?;
        }
        send(ctx.dispatch, window, &[virtual_desktop_move(pt.x, pt.y)?])?;
        last_sent = (pt.x, pt.y);
        if let Some(overlay) = ctx.overlay
            && (i == 0 || i + 3 >= total || last_overlay.elapsed() >= Duration::from_millis(12))
        {
            last_overlay = Instant::now();
            overlay.show_at(pt.x, pt.y);
        }
        if pt.delay_ms > 0 {
            scheduled_ms += pt.delay_ms;
            sleep_until_deadline(t0, scheduled_ms, ctx.dispatch)?;
        }
    }
    Ok(path.last().map(|p| (p.x, p.y)).unwrap_or(to))
}

pub(super) fn hover(
    window: &Window,
    point: (i32, i32),
    restore_focus: bool,
    ctx: &PointerCtx<'_>,
) -> Result<PointerOutcome> {
    ensure_injectable(window)?;
    // Tooltips and hover menus typically require ~100ms dwell before focus returns.
    let _guard = FocusGuard::capture_with_settle(restore_focus, window.hwnd, 120, ctx.dispatch);
    activate(window, ctx.dispatch)?;
    let _ = at(window, point)?;
    let from = current_cursor_pos()
        .or(ctx.from)
        .unwrap_or_else(|| default_bg_start(window, point));
    let end_pt = fg_move_along_path(window, from, point, false, ctx)?;
    Ok(PointerOutcome {
        hwnd: window.hwnd,
        end_pt,
        last_angle: compute_angle(from, end_pt),
    })
}

pub(super) fn click(
    window: &Window,
    point: (i32, i32),
    button: Button,
    count: u8,
    restore_focus: bool,
    ctx: &PointerCtx<'_>,
) -> Result<PointerOutcome> {
    ensure_injectable(window)?;
    let _guard = FocusGuard::capture_with_settle(restore_focus, window.hwnd, 55, ctx.dispatch);
    activate(window, ctx.dispatch)?;
    let _ = at(window, point)?;
    let from = current_cursor_pos()
        .or(ctx.from)
        .unwrap_or_else(|| default_bg_start(window, point));
    let mut cur_pt = fg_move_along_path(window, from, point, false, ctx)?;
    let (down, up) = match button {
        Button::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        Button::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        Button::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    };
    let bounds = window_bounds(window);
    let timings = if ctx.humanize {
        trajectory::sample_human_click_timings(
            ctx.target_rect.map(|(_, _, w, h)| (w, h)),
            count,
            None,
        )
    } else {
        trajectory::ClickTimings {
            pre_click_ms: 10,
            presses: (0..count)
                .map(|i| trajectory::ClickPressTiming {
                    hold_ms: 16,
                    after_ms: if i + 1 < count { 24 } else { 0 },
                    slip_x: 0,
                    slip_y: 0,
                })
                .collect(),
        }
    };
    if timings.pre_click_ms > 0 {
        ctx.dispatch.wait(Duration::from_millis(timings.pre_click_ms))?;
    }
    for press in &timings.presses {
        // Re-verify target hit-test AND user mouse position immediately before pressing,
        // and send move + down atomically so the press can never land on another window.
        verify_user_did_not_move_cursor(cur_pt)?;
        let move_ev = at(window, cur_pt)?;
        send(ctx.dispatch, window, &[move_ev, pointer(down, 0, 0, 0)])?;
        let mut release_guard = ButtonReleaseGuard::arm(up);
        if ctx.humanize
            && let Some(slipped) = safe_slip_point(
                cur_pt,
                (press.slip_x, press.slip_y),
                ctx.target_rect,
                bounds,
            )
        {
            let first_half = (press.hold_ms * 55 / 100).max(12);
            ctx.dispatch.wait(Duration::from_millis(first_half))?;
            if let Ok(slip_ev) = virtual_desktop_move(slipped.0, slipped.1) {
                let _ = send(ctx.dispatch, window, &[slip_ev]);
                if let Some(overlay) = ctx.overlay {
                    overlay.show_at(slipped.0, slipped.1);
                }
                cur_pt = slipped;
            }
            ctx.dispatch.wait(Duration::from_millis(press.hold_ms.saturating_sub(first_half).max(10)))?;
        } else {
            ctx.dispatch.wait(Duration::from_millis(press.hold_ms))?;
        }
        // Always release the button unconditionally (via raw SendInput if focus changed on press).
        if send(ctx.dispatch, window, &[pointer(up, 0, 0, 0)]).is_ok() {
            release_guard.disarm();
        } else {
            drop(release_guard);
            // If focus changed on final press, click succeeded; only fail if more presses remain.
            if press.after_ms > 0 {
                bail!("the selected window lost focus between multi-clicks; observe it again");
            }
            break;
        }
        if press.after_ms > 0 {
            ctx.dispatch.wait(Duration::from_millis(press.after_ms))?;
        }
    }
    Ok(PointerOutcome {
        hwnd: window.hwnd,
        end_pt: cur_pt,
        last_angle: compute_angle(from, cur_pt),
    })
}

pub(super) fn drag(
    window: &Window,
    from: (i32, i32),
    to: (i32, i32),
    restore_focus: bool,
    ctx: &PointerCtx<'_>,
) -> Result<PointerOutcome> {
    ensure_injectable(window)?;
    let _guard = FocusGuard::capture_with_settle(restore_focus, window.hwnd, 55, ctx.dispatch);
    activate(window, ctx.dispatch)?;
    let _ = at(window, from)?;
    let _ = at(window, to)?;
    let approach_from = current_cursor_pos()
        .or(ctx.from)
        .unwrap_or_else(|| default_bg_start(window, from));
    let _ = fg_move_along_path(window, approach_from, from, false, ctx)?;
    if ctx.humanize {
        ctx.dispatch.wait(Duration::from_millis(trajectory::sample_drag_pause_ms(
            48.0, 22.0, 115.0, None,
        )))?;
    }
    verify_user_did_not_move_cursor(from)?;
    let start_move = at(window, from)?;
    send(ctx.dispatch, window, &[start_move, pointer(MOUSEEVENTF_LEFTDOWN, 0, 0, 0)])?;
    let mut release_guard = ButtonReleaseGuard::arm(MOUSEEVENTF_LEFTUP);
    if ctx.humanize {
        ctx.dispatch.wait(Duration::from_millis(trajectory::sample_drag_pause_ms(
            78.0, 40.0, 150.0, None,
        )))?;
    }
    let drag_ctx = PointerCtx {
        from: Some(from),
        prev_angle: None,
        target_rect: None,
        humanize: ctx.humanize,
        overlay: ctx.overlay,
        dispatch: ctx.dispatch,
    };
    let end_pt = fg_move_along_path(window, from, to, true, &drag_ctx)?;
    if ctx.humanize {
        ctx.dispatch.wait(Duration::from_millis(trajectory::sample_drag_pause_ms(
            62.0, 28.0, 130.0, None,
        )))?;
    } else {
        ctx.dispatch.wait(Duration::from_millis(10))?;
    }
    if send(ctx.dispatch, window, &[pointer(MOUSEEVENTF_LEFTUP, 0, 0, 0)]).is_ok() {
        release_guard.disarm();
    } else {
        drop(release_guard);
    }
    Ok(PointerOutcome {
        hwnd: window.hwnd,
        end_pt,
        last_angle: compute_angle(from, end_pt),
    })
}

pub(super) fn scroll(
    window: &Window,
    point: (i32, i32),
    x: i32,
    y: i32,
    restore_focus: bool,
    ctx: &PointerCtx<'_>,
) -> Result<PointerOutcome> {
    ensure_injectable(window)?;
    ensure!(
        (-50..=50).contains(&x) && (-50..=50).contains(&y) && (x != 0 || y != 0),
        "scroll delta must be within 50 wheel steps"
    );
    let _guard = FocusGuard::capture_with_settle(restore_focus, window.hwnd, 55, ctx.dispatch);
    activate(window, ctx.dispatch)?;
    let _ = at(window, point)?;
    let from = current_cursor_pos()
        .or(ctx.from)
        .unwrap_or_else(|| default_bg_start(window, point));
    let end_pt = fg_move_along_path(window, from, point, false, ctx)?;
    let chunks = trajectory::build_human_scroll_chunks(x, y, ctx.humanize, None);
    let t0 = Instant::now();
    let mut scheduled_ms = 0u64;
    for chunk in chunks {
        verify_user_did_not_move_cursor(end_pt)?;
        let move_ev = at(window, end_pt)?;
        let mut events = Vec::with_capacity(3);
        events.push(move_ev);
        if chunk.delta_y != 0 {
            events.push(pointer(MOUSEEVENTF_WHEEL, (-chunk.delta_y * 120) as u32, 0, 0));
        }
        if chunk.delta_x != 0 {
            events.push(pointer(MOUSEEVENTF_HWHEEL, (chunk.delta_x * 120) as u32, 0, 0));
        }
        if events.len() > 1 {
            send(ctx.dispatch, window, &events)?;
        }
        if chunk.delay_ms > 0 {
            scheduled_ms += chunk.delay_ms;
            sleep_until_deadline(t0, scheduled_ms, ctx.dispatch)?;
        }
    }
    Ok(PointerOutcome {
        hwnd: window.hwnd,
        end_pt,
        last_angle: compute_angle(from, end_pt),
    })
}

pub(super) fn type_text(window: &Window, text: &str, restore_focus: bool, dispatch: &Dispatch<'_>) -> Result<()> {
    ensure_injectable(window)?;
    ensure!(
        !text.is_empty() && text.len() <= 16 * 1024 && !text.contains('\0'),
        "type 1–16384 bytes of text"
    );
    let _guard = FocusGuard::capture_with_settle(restore_focus, window.hwnd, 65, dispatch);
    activate(window, dispatch)?;
    let normalized = text.replace("\r\n", "\n").replace('\n', "\r");
    let units: Vec<u16> = normalized.encode_utf16().collect();
    let zero = VIRTUAL_KEY(0);
    for (idx, chunk) in units.chunks(32).enumerate() {
        let mut events = Vec::with_capacity(chunk.len() * 2);
        for &unit in chunk {
            events.extend([
                keyboard(zero, unit, KEYEVENTF_UNICODE),
                keyboard(zero, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
            ]);
        }
        send_tracked(dispatch, window, &events, |count| {
            // The UTF-16 buffer contains alternating down/up pairs.
            if count % 2 != 0 {
                unsafe { SendInput(&events[count..=count], std::mem::size_of::<INPUT>() as i32) };
            }
        })?;
        if idx + 1 < units.len().div_ceil(32) {
            dispatch.wait(Duration::from_millis(8))?;
        }
    }
    Ok(())
}

fn is_modifier_vk(vk: VIRTUAL_KEY) -> bool {
    matches!(
        vk,
        VK_CONTROL | VK_RCONTROL | VK_SHIFT | VK_RSHIFT | VK_MENU | VK_RMENU | VK_LWIN | VK_RWIN
    )
}

pub(super) fn press_key(window: &Window, chord: &str, restore_focus: bool, dispatch: &Dispatch<'_>) -> Result<()> {
    ensure_injectable(window)?;
    let names: Vec<_> = chord.split('+').map(str::trim).collect();
    ensure!(
        (1..=6).contains(&names.len()),
        "key chord must contain 1–6 keys"
    );
    let mut keys = Vec::new();
    for name in names {
        let (key, shift) =
            virtual_key(name).with_context(|| format!("unknown Windows key {name}"))?;
        if shift && !keys.contains(&VK_SHIFT) {
            keys.push(VK_SHIFT);
        }
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    let _guard = FocusGuard::capture_with_settle(restore_focus, window.hwnd, 65, dispatch);
    activate(window, dispatch)?;

    // Phase modifier keys down before main keys so Chromium/Electron/WinUI
    // reliably observe GetKeyState(modifier) < 0 when handling the shortcut.
    // KeyReleaseGuard guarantees held keys/modifiers are ALWAYS released even if
    // the shortcut switches focus or closes the window (e.g. Alt+F4, Ctrl+O, Ctrl+W).
    let modifiers: Vec<VIRTUAL_KEY> = keys.iter().copied().filter(|k| is_modifier_vk(*k)).collect();
    let primaries: Vec<VIRTUAL_KEY> = keys
        .iter()
        .copied()
        .filter(|k| !is_modifier_vk(*k))
        .collect();
    let mut key_guard = KeyReleaseGuard::new();
    if !modifiers.is_empty() && !primaries.is_empty() {
        key_guard.press(dispatch, window, &modifiers)?;
        dispatch.wait(Duration::from_millis(12))?;
        key_guard.press(dispatch, window, &primaries)?;
        dispatch.wait(Duration::from_millis(16))?;
        if key_guard.release(dispatch, window, &primaries).is_ok() {
            dispatch.wait(Duration::from_millis(12))?;
            let _ = key_guard.release(dispatch, window, &modifiers);
        }
    } else {
        key_guard.press(dispatch, window, &keys)?;
        dispatch.wait(Duration::from_millis(12))?;
        let _ = key_guard.release(dispatch, window, &keys);
    }
    drop(key_guard);
    Ok(())
}

fn key_event(key: VIRTUAL_KEY, up: bool) -> INPUT {
    let flags = if is_extended_key(key) {
        KEYEVENTF_EXTENDEDKEY
    } else {
        KEYBD_EVENT_FLAGS(0)
    };
    keyboard(key, 0, if up { flags | KEYEVENTF_KEYUP } else { flags })
}

fn virtual_key(raw_name: &str) -> Option<(VIRTUAL_KEY, bool)> {
    let trimmed = raw_name.trim();
    if trimmed == "+" {
        return Some((VK_OEM_PLUS, true));
    }
    let name = trimmed.to_ascii_lowercase();
    let key = match name.as_str() {
        "ctrl" | "control" | "control_l" => VK_CONTROL,
        "control_r" => VK_RCONTROL,
        "shift" | "shift_l" => VK_SHIFT,
        "shift_r" => VK_RSHIFT,
        "alt" | "alt_l" => VK_MENU,
        "alt_r" => VK_RMENU,
        "win" | "super" | "super_l" | "meta" => VK_LWIN,
        "super_r" => VK_RWIN,
        "esc" | "escape" => VK_ESCAPE,
        "enter" | "return" | "kp_enter" => VK_RETURN,
        "space" => VK_SPACE,
        "tab" => VK_TAB,
        "backspace" | "back_space" => VK_BACK,
        "delete" => VK_DELETE,
        "insert" => VK_INSERT,
        "up" => VK_UP,
        "down" => VK_DOWN,
        "left" => VK_LEFT,
        "right" => VK_RIGHT,
        "home" => VK_HOME,
        "end" => VK_END,
        "pageup" | "page_up" | "prior" => VK_PRIOR,
        "pagedown" | "page_down" | "next" => VK_NEXT,
        "apps" | "menu" => VK_APPS,
        "capslock" | "caps_lock" => VK_CAPITAL,
        "numlock" | "num_lock" => VK_NUMLOCK,
        "print" | "printscreen" => VK_SNAPSHOT,
        "period" => VK_OEM_PERIOD,
        "comma" => VK_OEM_COMMA,
        "plus" => VK_OEM_PLUS,
        "greater" => return Some((VK_OEM_PERIOD, true)),
        "minus" => VK_OEM_MINUS,
        other => {
            if let Some(n) = other
                .strip_prefix('f')
                .and_then(|n| n.parse::<u16>().ok())
                .filter(|n| (1..=24).contains(n))
            {
                VIRTUAL_KEY(VK_F1.0 + n - 1)
            } else if let Some(n) = other
                .strip_prefix("kp_")
                .or_else(|| other.strip_prefix("numpad_"))
                .and_then(|n| n.parse::<u16>().ok())
                .filter(|n| *n <= 9)
            {
                VIRTUAL_KEY(VK_NUMPAD0.0 + n)
            } else {
                // Preserve original case from `trimmed` so "A" preserves shift=true.
                let mut chars = trimmed.chars();
                let code = chars.next()?;
                if !code.is_ascii() || chars.next().is_some() {
                    return None;
                }
                let result = unsafe { VkKeyScanW(code as u16) };
                if result == -1 || result >> 8 > 1 {
                    return None;
                }
                return Some((VIRTUAL_KEY(result as u16 & 0xff), result >> 8 == 1));
            }
        }
    };
    Some((key, false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_background_input_releases_only_held_messages_in_reverse_order() {
        let mut sent = Vec::new();
        {
            let mut guard = PostedReleases {
                held: vec![(WPARAM(1), LPARAM(10))],
                post: |wp: WPARAM, lp: LPARAM| {
                    sent.push((wp.0, lp.0));
                    Ok(())
                },
            };
            guard.release().unwrap();
            guard.held.push((WPARAM(2), LPARAM(20)));
            guard.held.push((WPARAM(3), LPARAM(30)));
            // Early return while two inputs are still held.
        }
        assert_eq!(sent, [(1, 10), (3, 30), (2, 20)]);
    }

    #[test]
    fn chord_has_modifier_detects_ctrl_alt_win_and_shift_chords() {
        assert!(chord_has_modifier("Control+f"));
        assert!(chord_has_modifier("ctrl+shift+i"));
        assert!(chord_has_modifier("Alt+Left"));
        assert!(chord_has_modifier("Win+d"));
        assert!(chord_has_modifier("Shift+Tab"));
        assert!(chord_has_modifier("Shift+Enter"));
        assert!(!chord_has_modifier("Enter"));
        assert!(!chord_has_modifier("F5"));
    }
}
