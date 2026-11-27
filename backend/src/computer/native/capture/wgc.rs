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
    },
    core::{Interface, factory},
};
use anyhow::{Context, Result, ensure};
use std::time::{Duration, Instant};

pub(super) fn capture(window: &Window) -> Result<Bitmap> {
    ensure!(
        GraphicsCaptureSession::IsSupported()?,
        "Windows Graphics Capture is unavailable"
    );
    let interop: IGraphicsCaptureItemInterop = factory::<GraphicsCaptureItem, _>()?;
    let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(window.hwnd)? };
    let size = item.Size()?;
    ensure!(
        size.Width > 0
            && size.Height > 0
            && i64::from(size.Width) * i64::from(size.Height) <= 18_000_000,
        "window capture size is unsupported"
    );
    let (device, context) = device()?;
    let dxgi: IDXGIDevice = device.cast()?;
    let interop = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi)? };
    let controls: IDirect3DDevice = interop.cast()?;
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &controls,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        2,
        size,
    )?;
    let session = pool.CreateCaptureSession(&item)?;
    let _ = session.SetIsCursorCaptureEnabled(false);
    let _ = session.SetIsBorderRequired(false);
    let result = capture_frame(&device, &context, &pool, &session);
    let _ = session.Close();
    let _ = pool.Close();
    result
}

fn capture_frame(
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
        std::thread::sleep(Duration::from_millis(25));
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
        Ok(Bitmap {
            pixels: buffer,
            width: w,
            height: h,
            left: 0,
            top: 0,
        })
    }
}

fn device() -> Result<(ID3D11Device, ID3D11DeviceContext)> {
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
