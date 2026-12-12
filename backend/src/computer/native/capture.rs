mod wgc;

use super::{Region, accessibility::AnnotatableElement, windows::Window};
use ::windows::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BitBlt, CAPTUREBLT, CreateCompatibleDC, CreateDIBSection,
        DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDC, HDC, HGDIOBJ, ReleaseDC, SRCCOPY,
        SelectObject,
    },
    Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow},
    UI::{
        HiDpi::{
            DPI_AWARENESS_CONTEXT, GetWindowDpiAwarenessContext, SetThreadDpiAwarenessContext,
        },
        WindowsAndMessaging::{
            GetSystemMetrics, GetWindowDisplayAffinity, GetWindowRect, SM_CXSCREEN,
            SM_CXVIRTUALSCREEN, SM_CYSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
            SM_YVIRTUALSCREEN,
        },
    },
};
use anyhow::{Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

const SIG_W: usize = 64;
const SIG_H: usize = 36;

pub(super) struct Frame {
    pub base64: String,
    pub image_width: i32,
    pub image_height: i32,
    pub method: &'static str,
    pub details: Value,
    pub signature: Vec<u8>,
}

struct Bitmap {
    pixels: Vec<u8>,
    width: usize,
    height: usize,
    left: i32,
    top: i32,
    /// Bitmap pixels per physical window pixel along X/Y (1.0 for Per-Monitor DPI aware windows;
    /// e.g. 0.8 for a DPI-unaware window captured in its logical context on a 125% display).
    src_scale_x: f64,
    src_scale_y: f64,
}

fn crop_bounds(bitmap: &Bitmap, region: Region) -> Option<(usize, usize, usize, usize)> {
    let sx = bitmap.src_scale_x;
    let sy = bitmap.src_scale_y;
    if !(sx.is_finite() && sy.is_finite() && sx > 0.0 && sy > 0.0) {
        return None;
    }
    let bx = (bitmap.left as f64 + region.x as f64 * sx).round() as i32;
    let by = (bitmap.top as f64 + region.y as f64 * sy).round() as i32;
    let bw = (region.width as f64 * sx).round().max(1.0) as usize;
    let bh = (region.height as f64 * sy).round().max(1.0) as usize;
    if bx < 0 || by < 0 {
        return None;
    }
    let bx = bx as usize;
    let by = by as usize;
    if bx >= bitmap.width || by >= bitmap.height {
        return None;
    }
    // Allow up to 2px rounding slack at the right/bottom edge before rejecting geometry mismatch.
    if bx + bw > bitmap.width + 2 || by + bh > bitmap.height + 2 {
        return None;
    }
    let bw = bw.min(bitmap.width - bx).max(1);
    let bh = bh.min(bitmap.height - by).max(1);
    Some((bx, by, bw, bh))
}

pub(super) fn screenshot(
    window: &Window,
    region: Region,
    annotations: &[AnnotatableElement],
) -> Result<Frame> {
    screenshot_scaled(window, region, 1600.0, 1200.0, annotations)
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
        &[],
    )
}

/// Fast visual signature (64x36 grayscale luma grid) for pre/post action pixel diff verification.
pub(super) fn capture_signature(window: &Window) -> Option<Vec<u8>> {
    if window.minimized {
        return None;
    }
    let mut affinity = 0;
    unsafe {
        let _ = GetWindowDisplayAffinity(window.hwnd, &mut affinity);
    }
    if affinity != 0 {
        return None;
    }
    let bitmap = wgc::capture(window)
        .or_else(|_| print_window(window))
        .ok()?;
    Some(frame_signature(&bitmap))
}

fn frame_signature(bitmap: &Bitmap) -> Vec<u8> {
    if bitmap.width == 0 || bitmap.height == 0 {
        return Vec::new();
    }
    let mut sig = Vec::with_capacity(SIG_W * SIG_H);
    for gy in 0..SIG_H {
        let sy = (gy * bitmap.height) / SIG_H;
        for gx in 0..SIG_W {
            let sx = (gx * bitmap.width) / SIG_W;
            let p = (sy * bitmap.width + sx) * 4;
            let b = u32::from(bitmap.pixels[p]);
            let g = u32::from(bitmap.pixels[p + 1]);
            let r = u32::from(bitmap.pixels[p + 2]);
            let luma = ((r * 77 + g * 150 + b * 29) >> 8) as u8;
            sig.push(luma);
        }
    }
    sig
}

/// Compute the percentage of sampled cells whose luma changed meaningfully (>= 12/255).
pub(super) fn diff_percent(before: &[u8], after: &[u8]) -> f64 {
    if before.is_empty() || before.len() != after.len() {
        return 0.0;
    }
    let changed = before
        .iter()
        .zip(after.iter())
        .filter(|(a, b)| a.abs_diff(**b) >= 12)
        .count();
    ((changed as f64 / before.len() as f64) * 10000.0).round() / 100.0
}

fn screenshot_scaled(
    window: &Window,
    region: Region,
    max_width: f64,
    max_height: f64,
    annotations: &[AnnotatableElement],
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
    let (bitmap, (crop_x, crop_y, crop_w, crop_h), method) = match wgc::capture(window) {
        Ok(bmp) => {
            if let Some(crop) = crop_bounds(&bmp, region) {
                (bmp, crop, "windows_graphics_capture")
            } else {
                // WGC texture did not cover `region` (e.g., DPI-virtualized or maximized border
                // mismatch): fall back to PrintWindow in target DPI context instead of hard-failing.
                let fallback = print_window(window)?;
                let Some(crop) = crop_bounds(&fallback, region) else {
                    bail!("the captured window geometry changed");
                };
                (fallback, crop, "print_window")
            }
        }
        Err(_) => {
            let fallback = print_window(window)?;
            let Some(crop) = crop_bounds(&fallback, region) else {
                bail!("the captured window geometry changed");
            };
            (fallback, crop, "print_window")
        }
    };
    let signature = frame_signature(&bitmap);
    let (native_width, native_height) = (region.width as usize, region.height as usize);
    let source_scale = bitmap.src_scale_x.min(bitmap.src_scale_y).min(1.0);
    let scale = (max_width / native_width as f64)
        .min(max_height / native_height as f64)
        .min(source_scale)
        .min(1.0);
    let mut width = ((native_width as f64 * scale).round() as usize).max(1);
    let mut height = ((native_height as f64 * scale).round() as usize).max(1);
    // Avoid 1px rounding resample when the cropped source bitmap already fits cleanly 1:1.
    if (width as isize - crop_w as isize).abs() <= 1
        && (height as isize - crop_h as isize).abs() <= 1
        && crop_w <= max_width as usize
        && crop_h <= max_height as usize
    {
        width = crop_w;
        height = crop_h;
    }
    let mut rgb = downsample_cropped_rgb(
        &bitmap,
        crop_x,
        crop_y,
        crop_w,
        crop_h,
        width,
        height,
    );
    let scale_x = width as f64 / native_width.max(1) as f64;
    let scale_y = height as f64 / native_height.max(1) as f64;

    let annotated_count = if annotations.is_empty() {
        0
    } else {
        draw_som_annotations(&mut rgb, width, height, region, scale_x, scale_y, annotations)
    };
    let png = encode_rgb_png(&rgb, width, height)?;

    let mut details = json!({
        "width": width,
        "height": height,
        "window_width": window.rect.right - window.rect.left,
        "window_height": window.rect.bottom - window.rect.top,
        "scale_x": scale_x,
        "scale_y": scale_y,
        "coordinate_space": "image_pixels",
        "method": method,
        "region": {"x": region.x, "y": region.y, "width": region.width, "height": region.height}
    });
    if !annotations.is_empty() {
        details["annotated"] = json!(true);
        details["annotated_count"] = json!(annotated_count);
    }
    Ok(Frame {
        base64: STANDARD.encode(png),
        image_width: width as i32,
        image_height: height as i32,
        method,
        details,
        signature,
    })
}

/// Capture the Windows desktop across all monitors (default) or primary monitor only,
/// without activating or moving any window.
pub(super) fn desktop_screenshot(primary_only: bool) -> Result<Frame> {
    unsafe {
        let (vx, vy, w, h) = if primary_only {
            (0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN))
        } else {
            let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if vw > 0 && vh > 0 && i64::from(vw) * i64::from(vh) <= 64_000_000 {
                (
                    GetSystemMetrics(SM_XVIRTUALSCREEN),
                    GetSystemMetrics(SM_YVIRTUALSCREEN),
                    vw,
                    vh,
                )
            } else {
                (0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN))
            }
        };
        ensure!(
            w > 0 && h > 0 && i64::from(w) * i64::from(h) <= 64_000_000,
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
        let blt = BitBlt(
            dc.0,
            0,
            0,
            w,
            h,
            Some(screen_dc.0),
            vx,
            vy,
            SRCCOPY | CAPTUREBLT,
        );
        let _ = SelectObject(dc.0, previous);
        blt?;
        let pixels = std::slice::from_raw_parts(data.cast(), w as usize * h as usize * 4).to_vec();
        let raw = Bitmap {
            pixels,
            width: w as usize,
            height: h as usize,
            left: 0,
            top: 0,
            src_scale_x: 1.0,
            src_scale_y: 1.0,
        };
        let signature = frame_signature(&raw);
        let max_w = if primary_only { 1600.0 } else { 1920.0 };
        let max_h = 1200.0;
        let scale = (max_w / w as f64).min(max_h / h as f64).min(1.0);
        let out_w = ((w as f64 * scale).round() as usize).max(1);
        let out_h = ((h as f64 * scale).round() as usize).max(1);
        let rgb = downsample_cropped_rgb(&raw, 0, 0, w as usize, h as usize, out_w, out_h);
        let png = encode_rgb_png(&rgb, out_w, out_h)?;
        Ok(Frame {
            base64: STANDARD.encode(png),
            image_width: out_w as i32,
            image_height: out_h as i32,
            method: if primary_only {
                "desktop_bitblt_primary"
            } else {
                "desktop_bitblt_virtual"
            },
            details: json!({
                "width": out_w,
                "height": out_h,
                "screen_width": w,
                "screen_height": h,
                "virtual_origin": {"x": vx, "y": vy},
                "primary_only": primary_only,
                "scale_x": out_w as f64 / w as f64,
                "scale_y": out_h as f64 / h as f64,
                "coordinate_space": "image_pixels",
                "method": if primary_only { "desktop_bitblt_primary" } else { "desktop_bitblt_virtual" }
            }),
            signature,
        })
    }
}

/// Area-box averaging filter when downscaling (preserves crisp small text and thin UI borders),
/// with zero-overhead direct BGRA->RGB copy when 1:1.
fn downsample_cropped_rgb(
    bitmap: &Bitmap,
    x: usize,
    y: usize,
    native_width: usize,
    native_height: usize,
    width: usize,
    height: usize,
) -> Vec<u8> {
    let mut pixels = Vec::with_capacity(width * height * 3);
    if native_width == width && native_height == height {
        for row in 0..height {
            let row_base = (y + row) * bitmap.width + x;
            for col in 0..width {
                let p = (row_base + col) * 4;
                pixels.extend([bitmap.pixels[p + 2], bitmap.pixels[p + 1], bitmap.pixels[p]]);
            }
        }
        return pixels;
    }

    let x_limit = x + native_width;
    let y_limit = y + native_height;
    for row in 0..height {
        let sy0 = y + (row * native_height) / height;
        let sy1 = (y + ((row + 1) * native_height) / height)
            .max(sy0 + 1)
            .min(y_limit);
        for col in 0..width {
            let sx0 = x + (col * native_width) / width;
            let sx1 = (x + ((col + 1) * native_width) / width)
                .max(sx0 + 1)
                .min(x_limit);
            let mut sum_r = 0u32;
            let mut sum_g = 0u32;
            let mut sum_b = 0u32;
            let mut count = 0u32;
            for sy in sy0..sy1 {
                let row_start = sy * bitmap.width;
                for sx in sx0..sx1 {
                    let p = (row_start + sx) * 4;
                    sum_b += u32::from(bitmap.pixels[p]);
                    sum_g += u32::from(bitmap.pixels[p + 1]);
                    sum_r += u32::from(bitmap.pixels[p + 2]);
                    count += 1;
                }
            }
            let half = count / 2;
            pixels.push(((sum_r + half) / count) as u8);
            pixels.push(((sum_g + half) / count) as u8);
            pixels.push(((sum_b + half) / count) as u8);
        }
    }
    pixels
}

fn encode_rgb_png(rgb: &[u8], width: usize, height: usize) -> Result<Vec<u8>> {
    let mut png = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png, width as u32, height as u32);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        encoder.write_header()?.write_image_data(rgb)?;
    }
    Ok(png)
}

// Crisp 5x7 pixel bitmap font for digits 0-9 (each byte stores 5 bits MSB-left: bits 4..=0).
const DIGIT_FONT_5X7: [[u8; 7]; 10] = [
    [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110], // 0
    [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110], // 1
    [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111], // 2
    [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110], // 3
    [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010], // 4
    [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110], // 5
    [0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110], // 6
    [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000], // 7
    [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110], // 8
    [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b11100], // 9
];

const SOM_PALETTE: [[u8; 3]; 6] = [
    [220, 38, 38],  // red
    [37, 99, 235],  // royal blue
    [5, 150, 105],  // emerald
    [217, 119, 6],  // amber
    [124, 58, 237], // violet
    [8, 145, 178],  // cyan
];

fn set_pixel(rgb: &mut [u8], w: usize, h: usize, x: i32, y: i32, color: [u8; 3]) {
    if x >= 0 && y >= 0 && (x as usize) < w && (y as usize) < h {
        let p = (y as usize * w + x as usize) * 3;
        rgb[p] = color[0];
        rgb[p + 1] = color[1];
        rgb[p + 2] = color[2];
    }
}

fn fill_rect(
    rgb: &mut [u8],
    w: usize,
    h: usize,
    x: i32,
    y: i32,
    rw: i32,
    rh: i32,
    color: [u8; 3],
) {
    let x0 = x.max(0);
    let y0 = y.max(0);
    let x1 = (x + rw).min(w as i32);
    let y1 = (y + rh).min(h as i32);
    for py in y0..y1 {
        for px in x0..x1 {
            set_pixel(rgb, w, h, px, py, color);
        }
    }
}

fn draw_rect_outline(
    rgb: &mut [u8],
    w: usize,
    h: usize,
    x: i32,
    y: i32,
    rw: i32,
    rh: i32,
    color: [u8; 3],
) {
    if rw < 2 || rh < 2 {
        return;
    }
    let x1 = x + rw - 1;
    let y1 = y + rh - 1;
    for px in x..=x1 {
        set_pixel(rgb, w, h, px, y, color);
        set_pixel(rgb, w, h, px, y1, color);
    }
    for py in y..=y1 {
        set_pixel(rgb, w, h, x, py, color);
        set_pixel(rgb, w, h, x1, py, color);
    }
}

/// Pure-Rust Set-of-Mark (SoM) annotator: draws numbered boxes matching UIA `element_index`
/// so vision models can click interactive targets directly by index or verify coordinates.
fn draw_som_annotations(
    rgb: &mut [u8],
    img_w: usize,
    img_h: usize,
    region: Region,
    scale_x: f64,
    scale_y: f64,
    annotations: &[AnnotatableElement],
) -> usize {
    let mut drawn = 0usize;
    for item in annotations.iter().take(150) {
        let ix = (((item.x - region.x) as f64) * scale_x).round() as i32;
        let iy = (((item.y - region.y) as f64) * scale_y).round() as i32;
        let iw = ((item.width as f64) * scale_x).round() as i32;
        let ih = ((item.height as f64) * scale_y).round() as i32;
        if iw < 4 || ih < 4 || ix + iw <= 0 || iy + ih <= 0 || ix >= img_w as i32 || iy >= img_h as i32 {
            continue;
        }
        let color = SOM_PALETTE[item.index % SOM_PALETTE.len()];
        draw_rect_outline(rgb, img_w, img_h, ix, iy, iw, ih, color);

        let label = item.index.to_string();
        let digits: Vec<usize> = label.bytes().map(|b| (b - b'0') as usize).collect();
        let badge_w = (digits.len() as i32) * 6 + 3;
        let badge_h = 11;
        let bx = ix.clamp(0, (img_w as i32 - badge_w).max(0));
        let by = if iy >= badge_h {
            iy - badge_h + 1
        } else {
            iy.clamp(0, (img_h as i32 - badge_h).max(0))
        };
        fill_rect(rgb, img_w, img_h, bx, by, badge_w, badge_h, color);
        for (di, &digit) in digits.iter().enumerate() {
            let glyph = DIGIT_FONT_5X7[digit.min(9)];
            let gx = bx + 2 + (di as i32) * 6;
            let gy = by + 2;
            for (row_idx, &bits) in glyph.iter().enumerate() {
                for bit_idx in 0..5 {
                    if (bits & (1 << (4 - bit_idx))) != 0 {
                        set_pixel(
                            rgb,
                            img_w,
                            img_h,
                            gx + bit_idx,
                            gy + row_idx as i32,
                            [255, 255, 255],
                        );
                    }
                }
            }
        }
        drawn += 1;
    }
    drawn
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

struct ThreadDpiGuard(Option<DPI_AWARENESS_CONTEXT>);
impl ThreadDpiGuard {
    unsafe fn enter_window(hwnd: HWND) -> Self {
        let target_ctx = unsafe { GetWindowDpiAwarenessContext(hwnd) };
        if target_ctx.0.is_null() {
            return Self(None);
        }
        let prev = unsafe { SetThreadDpiAwarenessContext(target_ctx) };
        if prev.0.is_null() {
            Self(None)
        } else {
            Self(Some(prev))
        }
    }
}
impl Drop for ThreadDpiGuard {
    fn drop(&mut self) {
        if let Some(prev) = self.0.take() {
            unsafe {
                let _ = SetThreadDpiAwarenessContext(prev);
            }
        }
    }
}

fn print_window(window: &Window) -> Result<Bitmap> {
    unsafe {
        // Query physical GetWindowRect first in our Per-Monitor V2 thread context so we know
        // the exact ratio between physical coordinates (`window.rect`) and the target window's
        // native DPI backing surface.
        let mut phys_rect = RECT::default();
        GetWindowRect(window.hwnd, &mut phys_rect)?;
        let phys_w = (phys_rect.right - phys_rect.left).max(1);
        let phys_h = (phys_rect.bottom - phys_rect.top).max(1);

        // Temporarily switch to the target window's DPI context so PrintWindow renders
        // DPI-unaware / system-aware windows edge-to-edge without black padding.
        let _dpi_guard = ThreadDpiGuard::enter_window(window.hwnd);
        let mut log_rect = RECT::default();
        GetWindowRect(window.hwnd, &mut log_rect)?;
        let w = log_rect.right - log_rect.left;
        let h = log_rect.bottom - log_rect.top;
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
        let captured = PrintWindow(window.hwnd, dc.0, PRINT_WINDOW_FLAGS(2)).as_bool()
            || PrintWindow(window.hwnd, dc.0, PRINT_WINDOW_FLAGS(0)).as_bool();
        let _ = SelectObject(dc.0, previous);
        ensure!(captured, "Windows could not capture the selected window");
        let pixels = std::slice::from_raw_parts(data.cast(), w as usize * h as usize * 4).to_vec();
        let src_scale_x = w as f64 / phys_w as f64;
        let src_scale_y = h as f64 / phys_h as f64;
        let left = (((window.rect.left - phys_rect.left) as f64) * src_scale_x)
            .round()
            .max(0.0) as i32;
        let top = (((window.rect.top - phys_rect.top) as f64) * src_scale_y)
            .round()
            .max(0.0) as i32;
        Ok(Bitmap {
            pixels,
            width: w as usize,
            height: h as usize,
            left,
            top,
            src_scale_x,
            src_scale_y,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn box_filter_averages_checkerboard_instead_of_dropping_pixels() {
        // 4x4 alternating black/white checkerboard (BGRA) downscaled to 2x2 should average to ~128.
        let mut pixels = Vec::with_capacity(4 * 4 * 4);
        for y in 0..4 {
            for x in 0..4 {
                let v = if (x + y) % 2 == 0 { 255u8 } else { 0u8 };
                pixels.extend([v, v, v, 255]);
            }
        }
        let bmp = Bitmap {
            pixels,
            width: 4,
            height: 4,
            left: 0,
            top: 0,
            src_scale_x: 1.0,
            src_scale_y: 1.0,
        };
        let rgb = downsample_cropped_rgb(&bmp, 0, 0, 4, 4, 2, 2);
        assert_eq!(rgb.len(), 2 * 2 * 3);
        for channel in rgb {
            assert!((126..=129).contains(&channel), "expected ~128, got {channel}");
        }
    }

    #[test]
    fn som_annotations_render_badges_and_valid_png() {
        let mut rgb = vec![240u8; 200 * 120 * 3];
        let boxes = [
            AnnotatableElement {
                index: 3,
                x: 20,
                y: 30,
                width: 80,
                height: 28,
            },
            AnnotatableElement {
                index: 42,
                x: 110,
                y: 40,
                width: 60,
                height: 24,
            },
        ];
        let count = draw_som_annotations(
            &mut rgb,
            200,
            120,
            Region {
                x: 0,
                y: 0,
                width: 200,
                height: 120,
            },
            1.0,
            1.0,
            &boxes,
        );
        assert_eq!(count, 2);
        let png = encode_rgb_png(&rgb, 200, 120).unwrap();
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
    }

    #[test]
    fn diff_percent_detects_visual_mutation_and_ignores_identical() {
        let before = vec![100u8; SIG_W * SIG_H];
        let mut after = before.clone();
        assert_eq!(diff_percent(&before, &after), 0.0);
        // Tiny subpixel noise (<12) is ignored
        after[0] = 105;
        assert_eq!(diff_percent(&before, &after), 0.0);
        // Real UI change across 10% of sampled grid
        let tenth = (SIG_W * SIG_H) / 10;
        for px in after.iter_mut().take(tenth) {
            *px = 200;
        }
        let pct = diff_percent(&before, &after);
        assert!(pct > 9.0 && pct < 11.0, "expected ~10%, got {pct}");
    }

    #[test]
    fn crop_bounds_maps_dpi_scaled_bitmap_and_rejects_undersized_texture() {
        // DPI-unaware window on 125% monitor: physical window 1250x1000, logical bitmap 1011x806
        // with 6px scaled border on the left.
        let bmp = Bitmap {
            pixels: Vec::new(),
            width: 1011,
            height: 806,
            left: 6,
            top: 0,
            src_scale_x: 0.8,
            src_scale_y: 0.8,
        };
        let crop = crop_bounds(
            &bmp,
            Region {
                x: 0,
                y: 0,
                width: 1250,
                height: 1000,
            },
        )
        .expect("scaled bitmap should cover full physical region");
        assert_eq!(crop, (6, 0, 1000, 800));

        // Undersized 1:1 WGC texture should return None so screenshot_scaled falls back.
        let small = Bitmap {
            pixels: Vec::new(),
            width: 800,
            height: 600,
            left: 0,
            top: 0,
            src_scale_x: 1.0,
            src_scale_y: 1.0,
        };
        assert!(crop_bounds(
            &small,
            Region {
                x: 0,
                y: 0,
                width: 1250,
                height: 1000,
            },
        )
        .is_none());
    }
}
