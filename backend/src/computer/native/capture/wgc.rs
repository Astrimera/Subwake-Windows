use super::{Bitmap, Window};
use ::windows::{
    Graphics::{
        Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession},
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
    },
    Win32::{
        Foundation::HMODULE,
        Graphics::{
            Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP},
            Direct3D11::*,
            Dxgi::IDXGIDevice,
        },
        System::WinRT::{
            Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
            Graphics::Capture::IGraphicsCaptureItemInterop,
        },
        UI::WindowsAndMessaging::GetWindowRect,
    },
    core::{Interface, factory},
};
use anyhow::{Context, Result, ensure};
use std::cell::RefCell;
use std::time::{Duration, Instant};

#[derive(Clone)]
struct CachedWgc {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    winrt_device: IDirect3DDevice,
}

thread_local! {
    static WGC_DEVICE: RefCell<Option<CachedWgc>> = const { RefCell::new(None) };
}

fn acquire_cached_device() -> Result<CachedWgc> {
    if let Some(cached) = WGC_DEVICE.with(|cell| {
        let guard = cell.borrow();
        guard.as_ref().and_then(|entry| {
            let healthy = unsafe { entry.device.GetDeviceRemovedReason().is_ok() };
            healthy.then(|| entry.clone())
        })
    }) {
        return Ok(cached);
    }

    let (device, context) = create_d3d11_device()?;
    let dxgi: IDXGIDevice = device.cast()?;
    let interop = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi)? };
    let winrt_device: IDirect3DDevice = interop.cast()?;
    let fresh = CachedWgc {
        device,
        context,
        winrt_device,
    };
    WGC_DEVICE.with(|cell| {
        *cell.borrow_mut() = Some(fresh.clone());
    });
    Ok(fresh)
}

fn invalidate_cached_device() {
    WGC_DEVICE.with(|cell| {
        *cell.borrow_mut() = None;
    });
}

pub(super) fn capture(window: &Window) -> Result<Bitmap> {
    ensure!(
        GraphicsCaptureSession::IsSupported()?,
        "Windows Graphics Capture is unavailable"
    );
    match capture_once(window) {
        Ok(bitmap) => Ok(bitmap),
        Err(first_err) => {
            // Reinitialize the cached D3D11 device once in case the GPU reset or RDP reconnected.
            invalidate_cached_device();
            capture_once(window).or(Err(first_err))
        }
    }
}

fn capture_once(window: &Window) -> Result<Bitmap> {
    let interop: IGraphicsCaptureItemInterop = factory::<GraphicsCaptureItem, _>()?;
    let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(window.hwnd)? };
    let size = item.Size()?;
    ensure!(
        size.Width > 0
            && size.Height > 0
            && i64::from(size.Width) * i64::from(size.Height) <= 18_000_000,
        "window capture size is unsupported"
    );
    let wgc = acquire_cached_device()?;
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &wgc.winrt_device,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        2,
        size,
    )?;
    let session = pool.CreateCaptureSession(&item)?;
    let _ = session.SetIsCursorCaptureEnabled(false);
    let _ = session.SetIsBorderRequired(false);
    let result = capture_frame(window, &wgc.device, &wgc.context, &pool, &session);
    let _ = session.Close();
    let _ = pool.Close();
    result
}

fn capture_frame(
    window: &Window,
    device: &ID3D11Device,
    context: &ID3D11DeviceContext,
    pool: &Direct3D11CaptureFramePool,
    session: &GraphicsCaptureSession,
) -> Result<Bitmap> {
    session.StartCapture()?;
    let until = Instant::now() + Duration::from_millis(1100);
    let frame = loop {
        if let Ok(frame) = pool.TryGetNextFrame() {
            break frame;
        }
        ensure!(Instant::now() < until, "no frame was delivered");
        std::thread::sleep(Duration::from_millis(8));
    };
    let content = frame.ContentSize()?;
    let pixels = frame.Surface()?.cast::<IDirect3DDxgiInterfaceAccess>()?;
    let texture: ID3D11Texture2D = unsafe { pixels.GetInterface()? };
    unsafe {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        texture.GetDesc(&mut desc);
        ensure!(
            content.Width > 0
                && content.Height > 0
                && content.Width as u32 <= desc.Width
                && content.Height as u32 <= desc.Height,
            "the window changed size during capture"
        );
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        desc.BindFlags = 0;
        desc.MiscFlags = 0;
        let mut staging = None;
        device.CreateTexture2D(&desc, None, Some(&mut staging))?;
        let staging = staging.context("Windows could not allocate screenshot staging")?;
        context.CopyResource(&staging, &texture);
        let mut data = D3D11_MAPPED_SUBRESOURCE::default();
        context.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut data))?;
        let (w, h) = (content.Width as usize, content.Height as usize);
        let mut buffer = Vec::with_capacity(w * h * 4);
        for row in 0..h {
            let start = data.pData.cast::<u8>().add(data.RowPitch as usize * row);
            buffer.extend_from_slice(std::slice::from_raw_parts(start, w * 4));
        }
        context.Unmap(&staging, 0);
        // Reconcile WGC's ContentSize against DWMWA_EXTENDED_FRAME_BOUNDS (`window.rect`)
        // vs GetWindowRect (which includes the invisible Win10/11 drop-shadow / maximized border).
        let ext_w = (window.rect.right - window.rect.left).max(1);
        let ext_h = (window.rect.bottom - window.rect.top).max(1);
        let mut win_rect = window.rect;
        let _ = GetWindowRect(window.hwnd, &mut win_rect);
        let win_w = (win_rect.right - win_rect.left).max(1);
        let win_h = (win_rect.bottom - win_rect.top).max(1);
        let cw = content.Width;
        let ch = content.Height;
        let (left, top) = if (cw - ext_w).abs() <= 2 && (ch - ext_h).abs() <= 2 {
            (0, 0)
        } else if (win_w != ext_w || win_h != ext_h)
            && (cw - win_w).abs() <= 4
            && (ch - win_h).abs() <= 4
        {
            (
                (window.rect.left - win_rect.left).max(0),
                (window.rect.top - win_rect.top).max(0),
            )
        } else {
            let cand_left = (window.rect.left - win_rect.left).max(0);
            let cand_top = (window.rect.top - win_rect.top).max(0);
            if cand_left + ext_w <= cw && cand_top + ext_h <= ch {
                (cand_left, cand_top)
            } else {
                (0, 0)
            }
        };
        Ok(Bitmap {
            pixels: buffer,
            width: w,
            height: h,
            left,
            top,
            src_scale_x: 1.0,
            src_scale_y: 1.0,
        })
    }
}

fn create_d3d11_device() -> Result<(ID3D11Device, ID3D11DeviceContext)> {
    for driver in [D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP] {
        let (mut device, mut context) = (None, None);
        unsafe {
            if D3D11CreateDevice(
                None,
                driver,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .is_ok()
                && let (Some(device), Some(context)) = (device, context)
            {
                return Ok((device, context));
            }
        }
    }
    anyhow::bail!("Windows could not initialize Direct3D 11 capture")
}
