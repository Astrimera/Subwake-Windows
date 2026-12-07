use super::windows::Window;
use ::windows::Win32::{
    Foundation::{HWND, LPARAM, POINT, WPARAM},
    Graphics::Gdi::ScreenToClient,
    System::Threading::{AttachThreadInput, GetCurrentThreadId},
    UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
};
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use std::time::Duration;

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
pub(super) struct FocusGuard {
    prev_fg: HWND,
    prev_cursor: Option<POINT>,
    active: bool,
    settle_ms: u64,
}

impl FocusGuard {
    pub(super) fn capture_with_settle(enabled: bool, target: HWND, settle_ms: u64) -> Self {
        if !enabled {
            return Self {
                prev_fg: HWND::default(),
                prev_cursor: None,
                active: false,
                settle_ms: 0,
            };
        }
        let prev_fg = unsafe { GetForegroundWindow() };
        let mut pt = POINT::default();
        let prev_cursor = unsafe { GetCursorPos(&mut pt).is_ok() }.then_some(pt);
        Self {
            prev_fg,
            prev_cursor,
            active: !prev_fg.0.is_null() && !owns(target, prev_fg),
            settle_ms,
        }
    }
}

impl Drop for FocusGuard {
    fn drop(&mut self) {
        if (self.active || self.prev_cursor.is_some()) && self.settle_ms > 0 {
            std::thread::sleep(Duration::from_millis(self.settle_ms));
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
            "ctrl" | "control" | "control_l" | "control_r" | "alt" | "alt_l" | "alt_r" | "win" | "super" | "super_l" | "super_r" | "meta"
        )
    })
}

/// Check whether `child_or_owned` belongs to `target` (same HWND, descendant, or owned popup).
pub(super) fn owns(target: HWND, window: HWND) -> bool {
    if window.0.is_null() || target.0.is_null() {
        return false;
    }
    if window == target {
        return true;
    }
    unsafe {
        GetAncestor(window, GA_ROOTOWNER) == target
            || GetAncestor(window, GA_ROOT) == target
            || IsChild(target, window).as_bool()
    }
}

/// Walk nested child HWNDs at `screen_pt` to find the deepest visible interactive child window
/// and its client-relative `(cx, cy)` coordinates. Works universally across Win32, UWP CoreWindow,
/// Chromium/Electron render hosts, Qt panes, and terminals without hardcoding class names.
pub(super) fn resolve_point_target(root: HWND, (sx, sy): (i32, i32)) -> (HWND, i32, i32) {
    let mut current = root;
    let flags = CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT;
    for _ in 0..16 {
        let mut pt = POINT { x: sx, y: sy };
        if !unsafe { ScreenToClient(current, &mut pt).as_bool() } {
            break;
        }
        let child = unsafe { ChildWindowFromPointEx(current, pt, flags) };
        if child.0.is_null() || child == current || !unsafe { IsWindow(Some(child)).as_bool() } {
            return (current, pt.x, pt.y);
        }
        current = child;
    }
    let mut pt = POINT { x: sx, y: sy };
    let _ = unsafe { ScreenToClient(current, &mut pt) };
    (current, pt.x, pt.y)
}

/// Resolve the most appropriate keyboard-receiving child HWND inside a background window:
/// 1) The window's own thread `hwndFocus` (from `GetGUIThreadInfo`), if still a valid child;
/// 2) The most recently clicked/targeted child HWND inside this window (if still valid);
/// 3) The deepest visible child HWND at the center of the window;
/// 4) The root window HWND itself.
pub(super) fn resolve_keyboard_target(window: &Window, preferred: Option<HWND>) -> HWND {
    unsafe {
        let thread_id = GetWindowThreadProcessId(window.hwnd, None);
        if thread_id != 0 {
            let mut gui = GUITHREADINFO {
                cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            if GetGUIThreadInfo(thread_id, &mut gui).is_ok()
                && !gui.hwndFocus.0.is_null()
                && IsWindow(Some(gui.hwndFocus)).as_bool()
                && owns(window.hwnd, gui.hwndFocus)
            {
                return gui.hwndFocus;
            }
        }
        if let Some(child) = preferred
            && !child.0.is_null()
            && IsWindow(Some(child)).as_bool()
            && owns(window.hwnd, child)
        {
            return child;
        }
    }
    let cx = window.rect.left + (window.rect.right - window.rect.left) / 2;
    let cy = window.rect.top + (window.rect.bottom - window.rect.top) / 2;
    resolve_point_target(window.hwnd, (cx, cy)).0
}

// ============================================================================
// Tier-2 Universal Zero-Focus Background Input (PostMessageW, NO cursor/focus)
// ============================================================================

pub(super) fn bg_hover(window: &Window, screen_pt: (i32, i32)) -> Result<HWND> {
    ensure_injectable(window)?;
    let (target, cx, cy) = resolve_point_target(window.hwnd, screen_pt);
    unsafe {
        PostMessageW(Some(target), WM_MOUSEMOVE, WPARAM(0), make_lparam(cx, cy))?;
    }
    Ok(target)
}

pub(super) fn bg_click(
    window: &Window,
    screen_pt: (i32, i32),
    button: Button,
    count: u8,
) -> Result<HWND> {
    ensure_injectable(window)?;
    let (target, cx, cy) = resolve_point_target(window.hwnd, screen_pt);
    let lp = make_lparam(cx, cy);
    let (down_msg, up_msg, dbl_msg, mk_flag) = match button {
        Button::Left => (WM_LBUTTONDOWN, WM_LBUTTONUP, WM_LBUTTONDBLCLK, MK_LBUTTON_U),
        Button::Right => (WM_RBUTTONDOWN, WM_RBUTTONUP, WM_RBUTTONDBLCLK, MK_RBUTTON_U),
        Button::Middle => (WM_MBUTTONDOWN, WM_MBUTTONUP, WM_MBUTTONDBLCLK, MK_MBUTTON_U),
    };
    unsafe {
        PostMessageW(Some(target), WM_MOUSEMOVE, WPARAM(0), lp)?;
        std::thread::sleep(Duration::from_millis(8));
        for i in 0..count {
            let msg = if i == 1 { dbl_msg } else { down_msg };
            PostMessageW(Some(target), msg, WPARAM(mk_flag), lp)?;
            std::thread::sleep(Duration::from_millis(18));
            PostMessageW(Some(target), up_msg, WPARAM(0), lp)?;
            if i + 1 < count {
                std::thread::sleep(Duration::from_millis(24));
            }
        }
    }
    Ok(target)
}

pub(super) fn bg_drag(
    window: &Window,
    from_screen: (i32, i32),
    to_screen: (i32, i32),
) -> Result<HWND> {
    ensure_injectable(window)?;
    let (target, sx, sy) = resolve_point_target(window.hwnd, from_screen);
    let mut end_pt = POINT {
        x: to_screen.0,
        y: to_screen.1,
    };
    let _ = unsafe { ScreenToClient(target, &mut end_pt) };
    let (ex, ey) = (end_pt.x, end_pt.y);
    let steps = 14i32;
    unsafe {
        PostMessageW(Some(target), WM_MOUSEMOVE, WPARAM(0), make_lparam(sx, sy))?;
        std::thread::sleep(Duration::from_millis(10));
        PostMessageW(
            Some(target),
            WM_LBUTTONDOWN,
            WPARAM(MK_LBUTTON_U),
            make_lparam(sx, sy),
        )?;
        for step in 1..=steps {
            let cur_x = sx + ((ex - sx) * step) / steps;
            let cur_y = sy + ((ey - sy) * step) / steps;
            std::thread::sleep(Duration::from_millis(10));
            PostMessageW(
                Some(target),
                WM_MOUSEMOVE,
                WPARAM(MK_LBUTTON_U),
                make_lparam(cur_x, cur_y),
            )?;
        }
        std::thread::sleep(Duration::from_millis(12));
        PostMessageW(Some(target), WM_LBUTTONUP, WPARAM(0), make_lparam(ex, ey))?;
    }
    Ok(target)
}

pub(super) fn bg_scroll(
    window: &Window,
    screen_pt: (i32, i32),
    scroll_x: i32,
    scroll_y: i32,
) -> Result<HWND> {
    ensure_injectable(window)?;
    ensure!(
        (-50..=50).contains(&scroll_x)
            && (-50..=50).contains(&scroll_y)
            && (scroll_x != 0 || scroll_y != 0),
        "scroll delta must be within 50 wheel steps"
    );
    let (target, _, _) = resolve_point_target(window.hwnd, screen_pt);
    // Win32 spec: WM_MOUSEWHEEL / WM_MOUSEHWHEEL lParam uses SCREEN coordinates.
    let lp = make_lparam(screen_pt.0, screen_pt.1);
    unsafe {
        if scroll_y != 0 {
            PostMessageW(Some(target), WM_MOUSEWHEEL, make_wheel_wparam(-scroll_y), lp)?;
        }
        if scroll_x != 0 {
            PostMessageW(
                Some(target),
                WM_MOUSEHWHEEL,
                make_wheel_wparam(scroll_x),
                lp,
            )?;
        }
    }
    Ok(target)
}

pub(super) fn bg_type_text(
    window: &Window,
    preferred: Option<HWND>,
    text: &str,
) -> Result<HWND> {
    ensure_injectable(window)?;
    ensure!(
        !text.is_empty() && text.len() <= 16 * 1024 && !text.contains('\0'),
        "type 1–16384 bytes of text"
    );
    let target = resolve_keyboard_target(window, preferred);
    let normalized = text.replace("\r\n", "\n");
    let mut posted = 0usize;
    unsafe {
        for unit in normalized.encode_utf16() {
            if unit == b'\n' as u16 {
                PostMessageW(
                    Some(target),
                    WM_KEYDOWN,
                    WPARAM(VK_RETURN.0 as usize),
                    build_key_lparam(VK_RETURN, false, false),
                )?;
                PostMessageW(Some(target), WM_CHAR, WPARAM(b'\r' as usize), LPARAM(1))?;
                PostMessageW(
                    Some(target),
                    WM_KEYUP,
                    WPARAM(VK_RETURN.0 as usize),
                    build_key_lparam(VK_RETURN, true, false),
                )?;
            } else if unit == b'\t' as u16 {
                PostMessageW(
                    Some(target),
                    WM_KEYDOWN,
                    WPARAM(VK_TAB.0 as usize),
                    build_key_lparam(VK_TAB, false, false),
                )?;
                PostMessageW(Some(target), WM_CHAR, WPARAM(b'\t' as usize), LPARAM(1))?;
                PostMessageW(
                    Some(target),
                    WM_KEYUP,
                    WPARAM(VK_TAB.0 as usize),
                    build_key_lparam(VK_TAB, true, false),
                )?;
            } else {
                PostMessageW(Some(target), WM_CHAR, WPARAM(unit as usize), LPARAM(1))?;
            }
            posted += 1;
            if posted % 32 == 0 {
                std::thread::sleep(Duration::from_millis(6));
            }
        }
    }
    Ok(target)
}

pub(super) fn bg_press_key(
    window: &Window,
    preferred: Option<HWND>,
    chord: &str,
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
    let has_ctrl_or_win = keys
        .iter()
        .any(|k| matches!(*k, VK_CONTROL | VK_RCONTROL | VK_LWIN | VK_RWIN));
    let down_msg = if has_alt { WM_SYSKEYDOWN } else { WM_KEYDOWN };
    let up_msg = if has_alt { WM_SYSKEYUP } else { WM_KEYUP };

    unsafe {
        for key in &keys {
            PostMessageW(
                Some(target),
                down_msg,
                WPARAM(key.0 as usize),
                build_key_lparam(*key, false, has_alt),
            )?;
        }
        // Emit WM_CHAR for single non-chorded printable or control character keys
        // so both terminals and standard editors process Enter/Tab/Backspace/letters cleanly.
        if !has_alt && !has_ctrl_or_win && names.len() == 1 {
            if let Some(ch) = single_key_char(names[0]) {
                PostMessageW(Some(target), WM_CHAR, WPARAM(ch as usize), LPARAM(1))?;
            }
        }
        std::thread::sleep(Duration::from_millis(12));
        for key in keys.iter().rev() {
            PostMessageW(
                Some(target),
                up_msg,
                WPARAM(key.0 as usize),
                build_key_lparam(*key, true, has_alt),
            )?;
        }
    }
    Ok(target)
}

fn single_key_char(name: &str) -> Option<u16> {
    match name.to_ascii_lowercase().as_str() {
        "enter" | "return" | "kp_enter" => Some(b'\r' as u16),
        "tab" => Some(b'\t' as u16),
        "space" => Some(b' ' as u16),
        "backspace" | "back_space" => Some(0x08),
        "esc" | "escape" => Some(0x1b),
        _ => {
            let mut chars = name.chars();
            let c = chars.next()?;
            if chars.next().is_none() && c.is_ascii() && !c.is_ascii_control() {
                Some(c as u16)
            } else {
                None
            }
        }
    }
}

// ============================================================================
// Tier-3 Foreground Input (with FocusGuard option & smooth interpolated drag)
// ============================================================================

pub(super) fn activate(window: &Window) -> Result<()> {
    unsafe {
        if window.minimized {
            let _ = ShowWindowAsync(window.hwnd, SW_RESTORE);
        }
        if owns(window.hwnd, GetForegroundWindow()) {
            return Ok(());
        }
        if !SetForegroundWindow(window.hwnd).as_bool() {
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
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    bail!("Windows did not activate the selected window")
}

fn at(window: &Window, (x, y): (i32, i32)) -> Result<INPUT> {
    let point = POINT { x, y };
    unsafe {
        ensure!(
            owns(window.hwnd, WindowFromPoint(point)),
            "the point is covered by another window; observe the selected window again"
        );
        virtual_desktop_move(x, y)
    }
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

fn send(window: &Window, events: &[INPUT]) -> Result<()> {
    ensure!(
        owns(window.hwnd, unsafe { GetForegroundWindow() }),
        "the selected window lost focus; observe it again"
    );
    let applied = unsafe { SendInput(events, std::mem::size_of::<INPUT>() as i32) } as usize;
    ensure!(
        applied == events.len(),
        "Windows delivered {applied} of {} input events",
        events.len()
    );
    Ok(())
}

pub(super) fn hover(window: &Window, point: (i32, i32), restore_focus: bool) -> Result<()> {
    ensure_injectable(window)?;
    // Tooltips and hover menus typically require ~100ms dwell before focus returns.
    let _guard = FocusGuard::capture_with_settle(restore_focus, window.hwnd, 120);
    activate(window)?;
    let movement = at(window, point)?;
    send(window, &[movement])
}

pub(super) fn click(
    window: &Window,
    point: (i32, i32),
    button: Button,
    count: u8,
    restore_focus: bool,
) -> Result<()> {
    ensure_injectable(window)?;
    let _guard = FocusGuard::capture_with_settle(restore_focus, window.hwnd, 55);
    activate(window)?;
    let movement = at(window, point)?;
    let (down, up) = match button {
        Button::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        Button::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        Button::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    };
    send(window, &[movement])?;
    std::thread::sleep(Duration::from_millis(10));
    for i in 0..count {
        send(window, &[pointer(down, 0, 0, 0)])?;
        std::thread::sleep(Duration::from_millis(16));
        send(window, &[pointer(up, 0, 0, 0)])?;
        if i + 1 < count {
            std::thread::sleep(Duration::from_millis(24));
        }
    }
    Ok(())
}

pub(super) fn drag(
    window: &Window,
    from: (i32, i32),
    to: (i32, i32),
    restore_focus: bool,
) -> Result<()> {
    ensure_injectable(window)?;
    let _guard = FocusGuard::capture_with_settle(restore_focus, window.hwnd, 55);
    activate(window)?;
    let start = at(window, from)?;
    let _ = at(window, to)?;
    send(window, &[start, pointer(MOUSEEVENTF_LEFTDOWN, 0, 0, 0)])?;
    let steps = 12i32;
    for step in 1..=steps {
        let cx = from.0 + ((to.0 - from.0) * step) / steps;
        let cy = from.1 + ((to.1 - from.1) * step) / steps;
        std::thread::sleep(Duration::from_millis(10));
        send(window, &[virtual_desktop_move(cx, cy)?])?;
    }
    std::thread::sleep(Duration::from_millis(10));
    send(window, &[pointer(MOUSEEVENTF_LEFTUP, 0, 0, 0)])
}

pub(super) fn scroll(
    window: &Window,
    point: (i32, i32),
    x: i32,
    y: i32,
    restore_focus: bool,
) -> Result<()> {
    ensure_injectable(window)?;
    ensure!(
        (-50..=50).contains(&x) && (-50..=50).contains(&y) && (x != 0 || y != 0),
        "scroll delta must be within 50 wheel steps"
    );
    let _guard = FocusGuard::capture_with_settle(restore_focus, window.hwnd, 55);
    activate(window)?;
    let mut events = vec![at(window, point)?];
    if y != 0 {
        events.push(pointer(MOUSEEVENTF_WHEEL, (-y * 120) as u32, 0, 0));
    }
    if x != 0 {
        events.push(pointer(MOUSEEVENTF_HWHEEL, (x * 120) as u32, 0, 0));
    }
    send(window, &events)
}

pub(super) fn type_text(window: &Window, text: &str, restore_focus: bool) -> Result<()> {
    ensure_injectable(window)?;
    ensure!(
        !text.is_empty() && text.len() <= 16 * 1024 && !text.contains('\0'),
        "type 1–16384 bytes of text"
    );
    let _guard = FocusGuard::capture_with_settle(restore_focus, window.hwnd, 65);
    activate(window)?;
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
        send(window, &events)?;
        if idx + 1 < units.len().div_ceil(32) {
            std::thread::sleep(Duration::from_millis(8));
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

pub(super) fn press_key(window: &Window, chord: &str, restore_focus: bool) -> Result<()> {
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
    let _guard = FocusGuard::capture_with_settle(restore_focus, window.hwnd, 65);
    activate(window)?;

    // Phase modifier keys down before main keys so Chromium/Electron/WinUI
    // reliably observe GetKeyState(modifier) < 0 when handling the shortcut.
    let modifiers: Vec<VIRTUAL_KEY> = keys.iter().copied().filter(|k| is_modifier_vk(*k)).collect();
    let primaries: Vec<VIRTUAL_KEY> = keys
        .iter()
        .copied()
        .filter(|k| !is_modifier_vk(*k))
        .collect();
    if !modifiers.is_empty() && !primaries.is_empty() {
        let mod_down: Vec<_> = modifiers.iter().map(|k| key_event(*k, false)).collect();
        send(window, &mod_down)?;
        std::thread::sleep(Duration::from_millis(12));
        let pri_down: Vec<_> = primaries.iter().map(|k| key_event(*k, false)).collect();
        send(window, &pri_down)?;
        std::thread::sleep(Duration::from_millis(16));
        let pri_up: Vec<_> = primaries.iter().rev().map(|k| key_event(*k, true)).collect();
        send(window, &pri_up)?;
        std::thread::sleep(Duration::from_millis(12));
        let mod_up: Vec<_> = modifiers.iter().rev().map(|k| key_event(*k, true)).collect();
        send(window, &mod_up)?;
    } else {
        let down: Vec<_> = keys.iter().map(|k| key_event(*k, false)).collect();
        let up: Vec<_> = keys.iter().rev().map(|k| key_event(*k, true)).collect();
        send(window, &down)?;
        std::thread::sleep(Duration::from_millis(12));
        send(window, &up)?;
    }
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

fn virtual_key(name: &str) -> Option<(VIRTUAL_KEY, bool)> {
    let name = name.to_ascii_lowercase();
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
        "plus" => return Some((VK_OEM_PLUS, true)),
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
                let mut chars = other.chars();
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
    fn chord_has_modifier_detects_ctrl_alt_win_chords() {
        assert!(chord_has_modifier("Control+f"));
        assert!(chord_has_modifier("ctrl+shift+i"));
        assert!(chord_has_modifier("Alt+Left"));
        assert!(chord_has_modifier("Win+d"));
        assert!(!chord_has_modifier("Enter"));
        assert!(!chord_has_modifier("Shift+Tab"));
        assert!(!chord_has_modifier("F5"));
    }
}
