use super::Identity;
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
            EnumWindows, GetForegroundWindow, GetWindowRect, GetWindowTextW,
            GetWindowThreadProcessId, HWND_BOTTOM, IsIconic, IsWindow, IsWindowVisible,
            PostMessageW, SW_MAXIMIZE, SW_RESTORE, SW_SHOWMINNOACTIVE, SW_SHOWNOACTIVATE,
            SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
            SetWindowPos, ShowWindowAsync, WM_CLOSE,
        },
    },
    core::{BOOL, PWSTR},
};
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use std::path::Path;
use std::time::{Duration, Instant};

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
    pub process_id: u32,
    pub minimized: bool,
    pub is_foreground: bool,
    pub bounds: WindowBounds,
    #[serde(skip)]
    pub hwnd: HWND,
    #[serde(skip)]
    pub rect: RECT,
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
pub(super) fn ensure_renderable_in_background(window: &Window) -> Result<Window> {
    if !window.minimized {
        return get(&window.id);
    }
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
        std::thread::sleep(Duration::from_millis(35));
        if let Ok(fresh) = get(&window.id)
            && !fresh.minimized
            && fresh.bounds.width > 0
            && fresh.bounds.height > 0
        {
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
    allow_activate: bool,
) -> Result<&'static str> {
    match operation.trim().to_ascii_lowercase().as_str() {
        "minimize" => unsafe {
            let _ = ShowWindowAsync(window.hwnd, SW_SHOWMINNOACTIVE);
            Ok("window_minimize")
        },
        "maximize" => unsafe {
            let prev_fg = GetForegroundWindow();
            let _ = ShowWindowAsync(window.hwnd, SW_MAXIMIZE);
            if !allow_activate && !prev_fg.0.is_null() && prev_fg != window.hwnd {
                std::thread::sleep(Duration::from_millis(30));
                let _ = SetWindowPos(
                    window.hwnd,
                    Some(HWND_BOTTOM),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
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
        _ => bail!("unknown window operation; use minimize, maximize, restore, move, resize, or close"),
    }
}

fn info(hwnd: HWND, fg: HWND) -> Option<Window> {
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() || !IsWindowVisible(hwnd).as_bool() {
            return None;
        }
        let mut cloak = 0u32;
        if DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut cloak as *mut u32).cast(), 4).is_ok()
            && cloak != 0
        {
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
        let (executable, app, started) = process(process_id);
        let minimized = IsIconic(hwnd).as_bool();
        let rect = bounds(hwnd).ok()?;
        let width = (rect.right - rect.left).max(0);
        let height = (rect.bottom - rect.top).max(0);
        Some(Window {
            id: format!("{:x}-{process_id:x}-{started:x}", hwnd.0 as usize),
            title: String::from_utf16_lossy(&name[..count as usize]),
            app,
            executable,
            minimized,
            is_foreground: !fg.0.is_null() && hwnd == fg,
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

fn process(pid: u32) -> (Option<String>, Option<String>, u64) {
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return (None, None, 0);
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
        let _ = CloseHandle(handle);
        (
            path,
            app,
            (u64::from(start.dwHighDateTime) << 32) | u64::from(start.dwLowDateTime),
        )
    }
}
