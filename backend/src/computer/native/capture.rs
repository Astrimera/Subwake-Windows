mod wgc;

use super::{Region, windows::Window};
use ::windows::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BitBlt, CAPTUREBLT, CreateCompatibleDC, CreateDIBSection,
        DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDC, HDC, HGDIOBJ, ReleaseDC, SRCCOPY,
        SelectObject,
    },
    Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow},
    UI::WindowsAndMessaging::{
        GetSystemMetrics, GetWindowDisplayAffinity, GetWindowRect, SM_CXSCREEN, SM_CYSCREEN,
    },
};
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

pub(super) struct Frame {
    pub base64: String,
    pub image_width: i32,
    pub image_height: i32,
    pub method: &'static str,
    pub details: Value,
}

struct Bitmap {
    pixels: Vec<u8>,
    width: usize,
    height: usize,
    left: i32,
    top: i32,
}

pub(super) fn screenshot(window: &Window, region: Region) -> Result<Frame> {
    screenshot_scaled(window, region, 1600.0, 1200.0)
}

pub(super) fn thumbnail(window: &Window) -> Result<Frame> {
    let width = (window.rect.right - window.rect.left).max(1);
    let height = (window.rect.bottom - window.rect.top).max(1);
    screenshot_scaled(
        window,
        Region {
            x: 0,
            y: 0,
            width,
            height,
        },
        680.0,
        440.0,
    )
}

fn screenshot_scaled(
    window: &Window,
    region: Region,
    max_width: f64,
    max_height: f64,
) -> Result<Frame> {
    ensure!(
        !window.minimized,
        "restore the minimized window before capture"
    );
    let mut affinity = 0;
    unsafe {
        let _ = GetWindowDisplayAffinity(window.hwnd, &mut affinity);
    }
    ensure!(
        affinity == 0,
        "this window protects its contents from capture"
    );
    let (bitmap, method) = match wgc::capture(window) {
        Ok(bitmap) => (bitmap, "windows_graphics_capture"),
        Err(_) => (print_window(window)?, "print_window"),
    };
    let x = bitmap.left + region.x;
    let y = bitmap.top + region.y;
    ensure!(
        x >= 0
            && y >= 0
            && x as usize + region.width as usize <= bitmap.width
            && y as usize + region.height as usize <= bitmap.height,
        "the captured window geometry changed"
    );
    let (native_width, native_height) = (region.width as usize, region.height as usize);
    let scale = (max_width / native_width as f64)
        .min(max_height / native_height as f64)
        .min(1.0);
    let width = ((native_width as f64 * scale).round() as usize).max(1);
    let height = ((native_height as f64 * scale).round() as usize).max(1);
    let png = encode_cropped_rgb(&bitmap, x as usize, y as usize, native_width, native_height, width, height)?;
    let scale_x = width as f64 / native_width.max(1) as f64;
    let scale_y = height as f64 / native_height.max(1) as f64;
    Ok(Frame {
        base64: STANDARD.encode(png),
        image_width: width as i32,
        image_height: height as i32,
        method,
        details: json!({
            "width": width,
            "height": height,
            "window_width": window.rect.right - window.rect.left,
            "window_height": window.rect.bottom - window.rect.top,
            "scale_x": scale_x,
            "scale_y": scale_y,
            "coordinate_space": "image_pixels",
            "method": method,
            "region": {"x": region.x, "y": region.y, "width": region.width, "height": region.height}
        }),
    })
}

/// Capture the primary Windows desktop (taskbar, popups, notifications, multi-window context)
/// without activating or moving any window.
pub(super) fn desktop_screenshot() -> Result<Frame> {
    unsafe {
        let w = GetSystemMetrics(SM_CXSCREEN);
        let h = GetSystemMetrics(SM_CYSCREEN);
        ensure!(
            w > 0 && h > 0 && i64::from(w) * i64::from(h) <= 36_000_000,
            "desktop capture size is unsupported"
        );
        let screen_dc = ScreenDc(GetDC(None));
        ensure!(!screen_dc.0.0.is_null(), "Windows could not access screen DC");
        let dc = Dc(CreateCompatibleDC(Some(screen_dc.0)));
        ensure!(!dc.0.0.is_null(), "Windows could not allocate a capture surface");
        let mut info = BITMAPINFO::default();
        info.bmiHeader.biSize = std::mem::size_of_val(&info.bmiHeader) as u32;
        info.bmiHeader.biWidth = w;
        info.bmiHeader.biHeight = -h;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB.0;
        let mut data = std::ptr::null_mut();
        let hbitmap = CreateDIBSection(Some(dc.0), &info, DIB_RGB_COLORS, &mut data, None, 0)?;
        let bitmap = GdiBitmap(HGDIOBJ(hbitmap.0));
        ensure!(!data.is_null(), "Windows did not return a capture buffer");
        let previous = SelectObject(dc.0, bitmap.0);
        ensure!(!previous.0.is_null(), "Windows could not select the capture bitmap");
        let blt = BitBlt(dc.0, 0, 0, w, h, Some(screen_dc.0), 0, 0, SRCCOPY | CAPTUREBLT);
        let _ = SelectObject(dc.0, previous);
        blt?;
        let pixels = std::slice::from_raw_parts(data.cast(), w as usize * h as usize * 4).to_vec();
        let raw = Bitmap {
            pixels,
            width: w as usize,
            height: h as usize,
            left: 0,
            top: 0,
        };
        let scale = (1600.0 / w as f64).min(1200.0 / h as f64).min(1.0);
        let out_w = ((w as f64 * scale).round() as usize).max(1);
        let out_h = ((h as f64 * scale).round() as usize).max(1);
        let png = encode_cropped_rgb(&raw, 0, 0, w as usize, h as usize, out_w, out_h)?;
        Ok(Frame {
            base64: STANDARD.encode(png),
            image_width: out_w as i32,
            image_height: out_h as i32,
            method: "desktop_bitblt",
            details: json!({
                "width": out_w,
                "height": out_h,
                "screen_width": w,
                "screen_height": h,
                "scale_x": out_w as f64 / w as f64,
                "scale_y": out_h as f64 / h as f64,
                "coordinate_space": "image_pixels",
                "method": "desktop_bitblt"
            }),
        })
    }
}

fn encode_cropped_rgb(
    bitmap: &Bitmap,
    x: usize,
    y: usize,
    native_width: usize,
    native_height: usize,
    width: usize,
    height: usize,
) -> Result<Vec<u8>> {
    let mut pixels = Vec::with_capacity(width * height * 3);
    for row in 0..height {
        let from_y = y + row * native_height / height;
        for column in 0..width {
            let from_x = x + column * native_width / width;
            let p = (from_y * bitmap.width + from_x) * 4;
            pixels.extend([bitmap.pixels[p + 2], bitmap.pixels[p + 1], bitmap.pixels[p]]);
        }
    }
    let mut png = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png, width as u32, height as u32);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        encoder.write_header()?.write_image_data(&pixels)?;
    }
    Ok(png)
}

struct ScreenDc(HDC);
impl Drop for ScreenDc {
    fn drop(&mut self) {
        if !self.0.0.is_null() {
            unsafe {
                let _ = ReleaseDC(Some(HWND::default()), self.0);
            }
        }
    }
}

struct Dc(HDC);
impl Drop for Dc {
    fn drop(&mut self) {
        unsafe {
            let _ = DeleteDC(self.0);
        }
    }
}

struct GdiBitmap(HGDIOBJ);
impl Drop for GdiBitmap {
    fn drop(&mut self) {
        unsafe {
            let _ = DeleteObject(self.0);
        }
    }
}

fn print_window(window: &Window) -> Result<Bitmap> {
    unsafe {
        let mut rect = RECT::default();
        GetWindowRect(window.hwnd, &mut rect)?;
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        ensure!(
            w > 0 && h > 0 && i64::from(w) * i64::from(h) <= 18_000_000,
            "window capture size is unsupported"
        );
        let dc = Dc(CreateCompatibleDC(None));
        ensure!(
            !dc.0.0.is_null(),
            "Windows could not allocate a capture surface"
        );
        let mut info = BITMAPINFO::default();
        info.bmiHeader.biSize = std::mem::size_of_val(&info.bmiHeader) as u32;
        info.bmiHeader.biWidth = w;
        info.bmiHeader.biHeight = -h;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB.0;
        let mut data = std::ptr::null_mut();
        let hbitmap = CreateDIBSection(Some(dc.0), &info, DIB_RGB_COLORS, &mut data, None, 0)?;
        let bitmap = GdiBitmap(HGDIOBJ(hbitmap.0));
        ensure!(!data.is_null(), "Windows did not return a capture buffer");
        let previous = SelectObject(dc.0, bitmap.0);
        ensure!(
            !previous.0.is_null(),
            "Windows could not select the capture bitmap"
        );
        let captured = PrintWindow(window.hwnd, dc.0, PRINT_WINDOW_FLAGS(2));
        let _ = SelectObject(dc.0, previous);
        ensure!(
            captured.as_bool(),
            "Windows could not capture the selected window"
        );
        let pixels = std::slice::from_raw_parts(data.cast(), w as usize * h as usize * 4).to_vec();
        Ok(Bitmap {
            pixels,
            width: w as usize,
            height: h as usize,
            left: window.rect.left - rect.left,
            top: window.rect.top - rect.top,
        })
    }
}
