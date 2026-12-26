use super::{Dispatch, Identity, virtual_desktop};
use ::windows::{
    Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE, HWND, LPARAM, RECT, WPARAM},
        Graphics::Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute},
        Storage::Packaging::Appx::GetApplicationUserModelId,
        System::{
            RemoteDesktop::ProcessIdToSessionId,
            StationsAndDesktops::{
                CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS,
                GetUserObjectInformationW, OpenInputDesktop, UOI_NAME,
            },
            Threading::{
                GetProcessTimes, OpenProcess, PROCESS_NAME_WIN32,
                PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
            },
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GetClassNameW, GetForegroundWindow, GetWindowRect, GetWindowTextW,
            GetWindowThreadProcessId, HWND_BOTTOM, IsIconic, IsWindow, IsWindowVisible,
            PostMessageW, SW_MAXIMIZE, SW_RESTORE, SW_SHOWMINNOACTIVE, SW_SHOWNOACTIVATE,
            SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
            SetForegroundWindow, SetWindowPos, ShowWindowAsync, WM_CLOSE,
        },
    },
    core::{BOOL, PWSTR},
};
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

const SECURITY_MANDATORY_MEDIUM_RID: u32 = 0x2000;
const SECURITY_MANDATORY_HIGH_RID: u32 = 0x3000;

#[derive(Clone, Copy, Debug, Serialize)]
pub(super) struct WindowBounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Serialize)]
pub(super) struct Window {
    #[serde(rename = "window_id")]
    pub id: String,
    pub title: String,
    pub app: Option<String>,
    pub executable: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub class_name: Option<String>,
    pub process_id: u32,
    pub minimized: bool,
    pub is_foreground: bool,
    pub elevated: bool,
    pub uipi_blocked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on_current_desktop: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desktop_id: Option<String>,
    pub bounds: WindowBounds,
    #[serde(skip)]
    pub hwnd: HWND,
    #[serde(skip)]
    pub rect: RECT,
}

/// Detect modern UI host frameworks (Chromium, Electron, WinUI 3, UWP CoreWindow)
/// whose input dispatchers check thread `GetKeyState` and silently ignore raw
/// background `PostMessageW` modifier chords (`Ctrl+F`, `Ctrl+L`, `Alt+Left`, etc.).
#[allow(dead_code)]
pub(super) fn is_host_ignoring_bg_chords(window: &Window) -> bool {
    if let Some(cls) = window.class_name.as_deref() {
        let lower = cls.to_ascii_lowercase();
        if lower.starts_with("chrome_widgetwin")
            || lower == "applicationframewindow"
            || lower == "winuidesktopwin32windowclass"
            || lower == "windows.ui.core.corewindow"
        {
            return true;
        }
    }
    if let Some(app) = window.app.as_deref() {
        let lower = app.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "msedge.exe"
                | "chrome.exe"
                | "brave.exe"
                | "opera.exe"
                | "vivaldi.exe"
                | "arc.exe"
                | "firefox.exe"
                | "electron.exe"
                | "code.exe"
                | "discord.exe"
                | "slack.exe"
                | "notion.exe"
                | "spotify.exe"
                | "feishu.exe"
                | "lark.exe"
                | "qq.exe"
                | "wechat.exe"
        ) {
            return true;
        }
    }
    false
}

pub(in crate::computer) fn identity() -> Result<Identity> {
    let mut session = 0;
    unsafe { ProcessIdToSessionId(std::process::id(), &mut session)? };
    Ok(Identity {
        machine: std::env::var("COMPUTERNAME")?.to_ascii_uppercase(),
        session,
    })
}

pub(super) fn require_interactive() -> Result<()> {
    ensure!(
        identity()?.session != 0,
        "an interactive Windows logon is required"
    );
    let desktop = unsafe { OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) }
        .context("the Windows input desktop is locked or unavailable")?;
    let mut name = [0u16; 128];
    let result = unsafe {
        let result = GetUserObjectInformationW(
            HANDLE(desktop.0),
            UOI_NAME,
            Some(name.as_mut_ptr().cast()),
            std::mem::size_of_val(&name) as u32,
            None,
        );
        let _ = CloseDesktop(desktop);
        result
    };
    result?;
    let end = name
        .iter()
        .position(|value| *value == 0)
        .unwrap_or(name.len());
    ensure!(
        String::from_utf16_lossy(&name[..end]).eq_ignore_ascii_case("default"),
        "the Windows input desktop is locked or protected"
    );
    Ok(())
}

pub(super) fn list() -> Result<Vec<Window>> {
    unsafe extern "system" fn collect(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let windows = unsafe { &mut *(lparam.0 as *mut Vec<HWND>) };
        windows.push(hwnd);
        true.into()
    }
    let mut handles = Vec::new();
    unsafe {
        EnumWindows(
            Some(collect),
            LPARAM((&mut handles as *mut Vec<HWND>) as isize),
        )?
    };
    let fg = unsafe { GetForegroundWindow() };
    Ok(handles
        .into_iter()
        .filter_map(|hwnd| info(hwnd, fg))
        .take(180)
        .collect())
}

pub(super) fn get(id: &str) -> Result<Window> {
    let (handle, _) = id
        .split_once('-')
        .context("invalid window ID; list windows first")?;
    let handle = usize::from_str_radix(handle, 16).context("invalid window ID")?;
    let fg = unsafe { GetForegroundWindow() };
    info(HWND(handle as *mut _), fg)
        .filter(|window| window.id == id)
        .context("window is no longer available; list windows again")
}

/// Silently restore a minimized window behind all other windows so DWM produces live frames
/// without stealing foreground focus or popping over the user's current workspace.
pub(super) fn ensure_renderable_in_background(window: &Window, dispatch: &Dispatch<'_>) -> Result<Window> {
    if !window.minimized {
        return get(&window.id);
    }
    dispatch.check()?;
    unsafe {
        let _ = ShowWindowAsync(window.hwnd, SW_SHOWNOACTIVATE);
        let _ = SetWindowPos(
            window.hwnd,
            Some(HWND_BOTTOM),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
        );
    }
    let deadline = Instant::now() + Duration::from_millis(320);
    while Instant::now() < deadline {
        dispatch.wait(Duration::from_millis(35))?;
        if let Ok(fresh) = get(&window.id)
            && !fresh.minimized
            && fresh.bounds.width > 0
            && fresh.bounds.height > 0
        {
            dispatch.check()?;
            // Keep it tucked cleanly behind the user's active window.
            unsafe {
                let _ = SetWindowPos(
                    fresh.hwnd,
                    Some(HWND_BOTTOM),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
            }
            return Ok(fresh);
        }
    }
    get(&window.id)
}

pub(super) fn manage(
    window: &Window,
    operation: &str,
    x: Option<i32>,
    y: Option<i32>,
    width: Option<i32>,
    height: Option<i32>,
    desktop_id: Option<&str>,
    allow_activate: bool,
    dispatch: &Dispatch<'_>,
) -> Result<&'static str> {
    dispatch.check()?;
    match operation.trim().to_ascii_lowercase().as_str() {
        "minimize" => unsafe {
            let _ = ShowWindowAsync(window.hwnd, SW_SHOWMINNOACTIVE);
            Ok("window_minimize")
        },
        "maximize" => unsafe {
            let prev_fg = GetForegroundWindow();
            let _ = ShowWindowAsync(window.hwnd, SW_MAXIMIZE);
            if !allow_activate && !prev_fg.0.is_null() && prev_fg != window.hwnd {
                dispatch.wait(Duration::from_millis(45))?;
                let _ = SetWindowPos(
                    window.hwnd,
                    Some(HWND_BOTTOM),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
                if GetForegroundWindow() == window.hwnd && IsWindow(Some(prev_fg)).as_bool() {
                    let _ = SetForegroundWindow(prev_fg);
                }
            }
            Ok("window_maximize")
        },
        "restore" => unsafe {
            let cmd = if allow_activate {
                SW_RESTORE
            } else {
                SW_SHOWNOACTIVATE
            };
            let _ = ShowWindowAsync(window.hwnd, cmd);
            if !allow_activate {
                let _ = SetWindowPos(
                    window.hwnd,
                    Some(HWND_BOTTOM),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
                );
            }
            Ok("window_restore")
        },
        "move" => {
            let nx = x.context("supply x for move")?;
            let ny = y.context("supply y for move")?;
            unsafe {
                SetWindowPos(
                    window.hwnd,
                    None,
                    nx,
                    ny,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                )?;
            }
            Ok("window_move")
        }
        "resize" => {
            let nw = width.context("supply width for resize")?;
            let nh = height.context("supply height for resize")?;
            ensure!(nw >= 120 && nh >= 80, "window size must be at least 120x80");
            unsafe {
                SetWindowPos(
                    window.hwnd,
                    None,
                    0,
                    0,
                    nw,
                    nh,
                    SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
                )?;
            }
            Ok("window_resize")
        }
        "close" => unsafe {
            PostMessageW(Some(window.hwnd), WM_CLOSE, WPARAM(0), LPARAM(0))?;
            Ok("window_close")
        },
        "move_to_desktop" => {
            let target = desktop_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .context("supply desktop_id (virtual desktop GUID) for move_to_desktop")?;
            virtual_desktop::move_window_to_desktop(window.hwnd, target, dispatch)?;
            Ok("window_move_desktop")
        }
        _ => bail!("unknown window operation; use minimize, maximize, restore, move, resize, move_to_desktop, or close"),
    }
}

fn info(hwnd: HWND, fg: HWND) -> Option<Window> {
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() || !IsWindowVisible(hwnd).as_bool() {
            return None;
        }
        let mut cloak = 0u32;
        let cloaked =
            DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut cloak as *mut u32).cast(), 4).is_ok()
                && cloak != 0;
        // DWM_CLOAKED_APP (1) and DWM_CLOAKED_INHERITED (4) indicate suspended UWP/hidden frames.
        // DWM_CLOAKED_SHELL (2) includes real user windows hosted on other Virtual Desktops.
        if cloaked && cloak != 2 {
            return None;
        }
        let mut name = [0u16; 512];
        let count = GetWindowTextW(hwnd, &mut name);
        if count <= 0 {
            return None;
        }
        let mut process_id = 0;
        let thread = GetWindowThreadProcessId(hwnd, Some(&mut process_id));
        if thread == 0 || process_id == std::process::id() {
            return None;
        }
        let (on_current_desktop, desktop_id) = virtual_desktop::window_desktop_info(hwnd);
        if cloaked && on_current_desktop != Some(false) {
            // Only keep shell-cloaked windows that genuinely live on another Virtual Desktop.
            return None;
        }
        let (executable, app, started, elevated, uipi_blocked) = process(process_id);
        let class_name = window_class_name(hwnd);
        let minimized = IsIconic(hwnd).as_bool();
        let rect = bounds(hwnd).ok()?;
        let width = (rect.right - rect.left).max(0);
        let height = (rect.bottom - rect.top).max(0);
        Some(Window {
            id: format!("{:x}-{process_id:x}-{started:x}", hwnd.0 as usize),
            title: String::from_utf16_lossy(&name[..count as usize]),
            app,
            executable,
            class_name,
            minimized,
            is_foreground: !fg.0.is_null() && hwnd == fg,
            elevated,
            uipi_blocked,
            on_current_desktop,
            desktop_id,
            bounds: WindowBounds {
                x: rect.left,
                y: rect.top,
                width,
                height,
            },
            rect,
            hwnd,
            process_id,
        })
    }
}

pub(super) fn bounds(hwnd: HWND) -> Result<RECT> {
    let mut rect = RECT::default();
    unsafe {
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut rect as *mut RECT).cast(),
            std::mem::size_of::<RECT>() as u32,
        )
        .is_err()
            || rect.right <= rect.left
            || rect.bottom <= rect.top
        {
            GetWindowRect(hwnd, &mut rect)?;
        }
    }
    Ok(rect)
}

fn window_class_name(hwnd: HWND) -> Option<String> {
    let mut buf = [0u16; 128];
    let len = unsafe { GetClassNameW(hwnd, &mut buf) };
    (len > 0).then(|| String::from_utf16_lossy(&buf[..len as usize]))
}

enum TokenIntegrity {
    Level(u32),
    AccessDenied,
    Unknown,
}

fn self_integrity_level() -> u32 {
    static SELF_IL: OnceLock<u32> = OnceLock::new();
    *SELF_IL.get_or_init(|| unsafe {
        let hproc = windows_sys::Win32::System::Threading::GetCurrentProcess();
        match token_integrity_level(hproc) {
            TokenIntegrity::Level(il) => il,
            _ => SECURITY_MANDATORY_MEDIUM_RID,
        }
    })
}

unsafe fn token_integrity_level(
    hproc: windows_sys::Win32::Foundation::HANDLE,
) -> TokenIntegrity {
    use windows_sys::Win32::Foundation::{
        CloseHandle as SysCloseHandle, ERROR_ACCESS_DENIED, GetLastError,
    };
    use windows_sys::Win32::Security::{
        GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TOKEN_MANDATORY_LABEL,
        TOKEN_QUERY, TokenIntegrityLevel,
    };
    use windows_sys::Win32::System::Threading::OpenProcessToken;

    let mut token: windows_sys::Win32::Foundation::HANDLE = std::ptr::null_mut();
    if unsafe { OpenProcessToken(hproc, TOKEN_QUERY, &mut token) } == 0 {
        return if unsafe { GetLastError() } == ERROR_ACCESS_DENIED {
            TokenIntegrity::AccessDenied
        } else {
            TokenIntegrity::Unknown
        };
    }
    let mut needed = 0u32;
    let _ = unsafe {
        GetTokenInformation(
            token,
            TokenIntegrityLevel,
            std::ptr::null_mut(),
            0,
            &mut needed,
        )
    };
    if needed == 0 || needed > 4096 {
        unsafe {
            SysCloseHandle(token);
        }
        return TokenIntegrity::Unknown;
    }
    let mut buf = vec![0u8; needed as usize];
    let ok = unsafe {
        GetTokenInformation(
            token,
            TokenIntegrityLevel,
            buf.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    };
    unsafe {
        SysCloseHandle(token);
    }
    if ok == 0 {
        return TokenIntegrity::Unknown;
    }
    let label = unsafe { &*(buf.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()) };
    if label.Label.Sid.is_null() {
        return TokenIntegrity::Unknown;
    }
    let count_ptr = unsafe { GetSidSubAuthorityCount(label.Label.Sid) };
    if count_ptr.is_null() {
        return TokenIntegrity::Unknown;
    }
    let count = unsafe { *count_ptr };
    if count == 0 {
        return TokenIntegrity::Unknown;
    }
    let rid_ptr = unsafe { GetSidSubAuthority(label.Label.Sid, u32::from(count - 1)) };
    if rid_ptr.is_null() {
        return TokenIntegrity::Unknown;
    }
    TokenIntegrity::Level(unsafe { *rid_ptr })
}

fn process(pid: u32) -> (Option<String>, Option<String>, u64, bool, bool) {
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            // Access denied on OpenProcess for a visible top-level window typically indicates
            // a higher-integrity / protected process blocked by UIPI.
            return (None, None, 0, true, self_integrity_level() < SECURITY_MANDATORY_HIGH_RID);
        };
        let mut buf = vec![0u16; 32768];
        let mut len = buf.len() as u32;
        let path = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .ok()
        .map(|()| String::from_utf16_lossy(&buf[..len as usize]));
        len = buf.len() as u32;
        let app =
            if GetApplicationUserModelId(handle, &mut len, Some(PWSTR(buf.as_mut_ptr()))).0 == 0 {
                Some(String::from_utf16_lossy(
                    &buf[..len.saturating_sub(1) as usize],
                ))
            } else {
                path.as_ref()
                    .and_then(|file| Path::new(file).file_name()?.to_str())
                    .map(str::to_owned)
            };
        let mut start = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let _ = GetProcessTimes(handle, &mut start, &mut exit, &mut kernel, &mut user);
        let self_il = self_integrity_level();
        let target_il = token_integrity_level(handle.0 as windows_sys::Win32::Foundation::HANDLE);
        let (elevated, uipi_blocked) = match target_il {
            TokenIntegrity::Level(il) => (il >= SECURITY_MANDATORY_HIGH_RID, il > self_il),
            TokenIntegrity::AccessDenied => (true, self_il < SECURITY_MANDATORY_HIGH_RID),
            TokenIntegrity::Unknown => (false, false),
        };
        let _ = CloseHandle(handle);
        (
            path,
            app,
            (u64::from(start.dwHighDateTime) << 32) | u64::from(start.dwLowDateTime),
            elevated,
            uipi_blocked,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stub_window(class_name: Option<&str>, app: Option<&str>) -> Window {
        Window {
            id: "1-2-3".into(),
            title: "Test".into(),
            app: app.map(str::to_owned),
            executable: None,
            class_name: class_name.map(str::to_owned),
            process_id: 123,
            minimized: false,
            is_foreground: false,
            elevated: false,
            uipi_blocked: false,
            on_current_desktop: None,
            desktop_id: None,
            bounds: WindowBounds {
                x: 0,
                y: 0,
                width: 800,
                height: 600,
            },
            hwnd: HWND::default(),
            rect: RECT::default(),
        }
    }

    #[test]
    fn modern_hosts_are_flagged_for_background_modifier_chords() {
        assert!(is_host_ignoring_bg_chords(&stub_window(
            Some("Chrome_WidgetWin_1"),
            Some("msedge.exe")
        )));
        assert!(is_host_ignoring_bg_chords(&stub_window(
            Some("ApplicationFrameWindow"),
            None
        )));
        assert!(is_host_ignoring_bg_chords(&stub_window(
            None,
            Some("Code.exe")
        )));
        assert!(!is_host_ignoring_bg_chords(&stub_window(
            Some("Notepad"),
            Some("notepad.exe")
        )));
    }
}
