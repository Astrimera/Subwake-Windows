//! Transparent click-through synthetic agent cursor overlay (`Cua.AgentCursorOverlay` style).
//! Renders a subtle violet/cyan targeting ring at the screen coordinate where Computer Use
//! Ultra is acting, without ever hijacking the user's physical mouse or stealing focus.
//! Automatically fades/hides after 900ms of inactivity.

use ::windows::{
    Win32::{
        Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, POINT, SIZE, WPARAM},
        Graphics::Gdi::{
            AC_SRC_ALPHA, AC_SRC_OVER, BI_RGB, BITMAPINFO, BLENDFUNCTION, CreateCompatibleDC,
            CreateDIBSection, DIB_RGB_COLORS, DeleteDC, DeleteObject, SelectObject,
        },
        UI::WindowsAndMessaging::*,
    },
    core::PCWSTR,
};
use std::sync::mpsc::{self, Sender};
use std::thread;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetModuleHandleW(lp_module_name: *const u16) -> *mut std::ffi::c_void;
}

const OVERLAY_SIZE: i32 = 44;
const HIDE_TIMER_ID: usize = 1;
const HIDE_AFTER_MS: u32 = 900;
const WM_APP_SHOW_CURSOR: u32 = WM_APP + 17;
const WM_APP_SHUTDOWN: u32 = WM_APP + 18;
const WDA_EXCLUDEFROMCAPTURE_FLAG: u32 = 0x0000_0011;

pub(super) struct CursorOverlay {
    hwnd: isize,
}

impl CursorOverlay {
    pub(super) fn spawn() -> Self {
        let (ready_tx, ready_rx) = mpsc::channel::<isize>();
        let _ = thread::Builder::new()
            .name("subwake-cua-cursor".into())
            .spawn(move || {
                overlay_thread(ready_tx);
            });
        match ready_rx.recv_timeout(std::time::Duration::from_millis(600)) {
            Ok(hwnd) => Self { hwnd },
            _ => Self { hwnd: 0 },
        }
    }

    /// Show the synthetic cursor ring centered at screen physical pixels `(sx, sy)`.
    pub(super) fn show_at(&self, sx: i32, sy: i32) {
        if self.hwnd != 0 {
            unsafe {
                let _ = PostMessageW(
                    Some(HWND(self.hwnd as *mut _)),
                    WM_APP_SHOW_CURSOR,
                    WPARAM(sx as isize as usize),
                    LPARAM(sy as isize),
                );
            }
        }
    }
}

impl Drop for CursorOverlay {
    fn drop(&mut self) {
        if self.hwnd != 0 {
            unsafe {
                let _ = PostMessageW(
                    Some(HWND(self.hwnd as *mut _)),
                    WM_APP_SHUTDOWN,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        }
    }
}

fn overlay_thread(ready: Sender<isize>) {
    unsafe {
        let class_name: Vec<u16> = "SubwakeSyntheticCursorOverlay\0".encode_utf16().collect();
        let hinstance = HINSTANCE(GetModuleHandleW(std::ptr::null()));
        let wc = WNDCLASSW {
            lpfnWndProc: Some(wnd_proc),
            hInstance: hinstance,
            lpszClassName: PCWSTR(class_name.as_ptr()),
            ..Default::default()
        };
        let _ = RegisterClassW(&wc);

        let ex_style = WS_EX_LAYERED
            | WS_EX_TRANSPARENT
            | WS_EX_TOPMOST
            | WS_EX_TOOLWINDOW
            | WS_EX_NOACTIVATE;
        let Ok(hwnd) = CreateWindowExW(
            ex_style,
            PCWSTR(class_name.as_ptr()),
            PCWSTR(class_name.as_ptr()),
            WS_POPUP,
            -1000,
            -1000,
            OVERLAY_SIZE,
            OVERLAY_SIZE,
            None,
            None,
            Some(hinstance),
            None,
        ) else {
            let _ = ready.send(0);
            return;
        };

        // Visible to the human user, completely invisible to WGC/BitBlt screenshots & pixel-diff verification.
        let _ = SetWindowDisplayAffinity(hwnd, WINDOW_DISPLAY_AFFINITY(WDA_EXCLUDEFROMCAPTURE_FLAG));

        if !paint_ring_surface(hwnd) {
            let _ = DestroyWindow(hwnd);
            let _ = ready.send(0);
            return;
        }

        let _ = ready.send(hwnd.0 as isize);

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        let _ = DestroyWindow(hwnd);
    }
}

unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    unsafe {
        match msg {
            WM_APP_SHOW_CURSOR => {
                let sx = wparam.0 as isize as i32;
                let sy = lparam.0 as i32;
                let left = sx - OVERLAY_SIZE / 2;
                let top = sy - OVERLAY_SIZE / 2;
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_TOPMOST),
                    left,
                    top,
                    OVERLAY_SIZE,
                    OVERLAY_SIZE,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
                let _ = SetTimer(Some(hwnd), HIDE_TIMER_ID, HIDE_AFTER_MS, None);
                LRESULT(0)
            }
            WM_TIMER if wparam.0 == HIDE_TIMER_ID => {
                let _ = KillTimer(Some(hwnd), HIDE_TIMER_ID);
                let _ = ShowWindow(hwnd, SW_HIDE);
                LRESULT(0)
            }
            WM_APP_SHUTDOWN => {
                let _ = KillTimer(Some(hwnd), HIDE_TIMER_ID);
                PostQuitMessage(0);
                LRESULT(0)
            }
            WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }
}

/// Draw a crisp premultiplied-alpha violet/cyan concentric target ring onto a
/// layered DIB surface using `UpdateLayeredWindow`.
unsafe fn paint_ring_surface(hwnd: HWND) -> bool {
    let size = OVERLAY_SIZE as usize;
    let dc = unsafe { CreateCompatibleDC(None) };
    if dc.0.is_null() {
        return false;
    }
    let mut info = BITMAPINFO::default();
    info.bmiHeader.biSize = std::mem::size_of_val(&info.bmiHeader) as u32;
    info.bmiHeader.biWidth = OVERLAY_SIZE;
    info.bmiHeader.biHeight = -OVERLAY_SIZE;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB.0;
    let mut ptr = std::ptr::null_mut();
    let Ok(hbmp) = (unsafe { CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut ptr, None, 0) })
    else {
        unsafe { let _ = DeleteDC(dc); }
        return false;
    };
    if ptr.is_null() {
        unsafe {
            let _ = DeleteObject(hbmp.into());
            let _ = DeleteDC(dc);
        }
        return false;
    }

    let pixels = unsafe { std::slice::from_raw_parts_mut(ptr.cast::<u8>(), size * size * 4) };
    let center = (OVERLAY_SIZE as f32) / 2.0 - 0.5;
    for y in 0..size {
        for x in 0..size {
            let dx = x as f32 - center;
            let dy = y as f32 - center;
            let r = (dx * dx + dy * dy).sqrt();
            // Outer glow ring (14..18.5px), sharp inner ring (12..14.5px), center dot (0..3.5px)
            let (rr, gg, bb, aa): (u8, u8, u8, u8) = if r <= 3.2 {
                (56, 189, 248, 240) // bright cyan core
            } else if r <= 4.4 {
                (255, 255, 255, 230) // crisp white halo
            } else if (12.0..=15.0).contains(&r) {
                (139, 92, 246, 235) // vibrant Subwake violet ring
            } else if (15.0..=18.5).contains(&r) {
                (167, 139, 250, 95) // soft outer aura
            } else if (4.4..12.0).contains(&r) {
                (139, 92, 246, 36) // subtle translucent interior
            } else {
                (0, 0, 0, 0)
            };
            // Premultiplied BGRA for AC_SRC_ALPHA
            let a = u16::from(aa);
            let idx = (y * size + x) * 4;
            pixels[idx] = ((u16::from(bb) * a) / 255) as u8;
            pixels[idx + 1] = ((u16::from(gg) * a) / 255) as u8;
            pixels[idx + 2] = ((u16::from(rr) * a) / 255) as u8;
            pixels[idx + 3] = aa;
        }
    }

    let prev = unsafe { SelectObject(dc, hbmp.into()) };
    let pt_src = POINT { x: 0, y: 0 };
    let win_size = SIZE {
        cx: OVERLAY_SIZE,
        cy: OVERLAY_SIZE,
    };
    let blend = BLENDFUNCTION {
        BlendOp: AC_SRC_OVER as u8,
        BlendFlags: 0,
        SourceConstantAlpha: 255,
        AlphaFormat: AC_SRC_ALPHA as u8,
    };
    let ok = unsafe {
        UpdateLayeredWindow(
            hwnd,
            None,
            None,
            Some(&win_size),
            Some(dc),
            Some(&pt_src),
            COLORREF(0),
            Some(&blend),
            ULW_ALPHA,
        )
        .is_ok()
    };
    let _ = unsafe { SelectObject(dc, prev) };
    let _ = unsafe { DeleteObject(hbmp.into()) };
    let _ = unsafe { DeleteDC(dc) };
    ok
}
