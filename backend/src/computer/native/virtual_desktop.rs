//! Windows Virtual Desktop integration via documented COM `IVirtualDesktopManager`.
//! Allows inspecting which virtual desktop hosts a window and moving compatible
//! windows to a specified virtual desktop GUID so foreground actions stay isolated
//! from the user's primary workspace.

use ::windows::{
    Win32::{
        Foundation::HWND,
        System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance},
        UI::Shell::{IVirtualDesktopManager, VirtualDesktopManager},
    },
    core::GUID,
};
use anyhow::{Context, Result, anyhow};

fn manager() -> Option<IVirtualDesktopManager> {
    unsafe { CoCreateInstance(&VirtualDesktopManager, None, CLSCTX_INPROC_SERVER).ok() }
}

pub(super) fn window_desktop_info(hwnd: HWND) -> (Option<bool>, Option<String>) {
    let Some(mgr) = manager() else {
        return (None, None);
    };
    let on_current = unsafe { mgr.IsWindowOnCurrentVirtualDesktop(hwnd) }
        .ok()
        .map(|b| b.as_bool());
    let desktop_id = unsafe { mgr.GetWindowDesktopId(hwnd) }
        .ok()
        .filter(|g| *g != GUID::zeroed())
        .map(format_guid);
    (on_current, desktop_id)
}

pub(super) fn move_window_to_desktop(hwnd: HWND, desktop_guid: &str, dispatch: &super::Dispatch<'_>) -> Result<()> {
    let guid = parse_guid(desktop_guid)
        .with_context(|| format!("invalid virtual desktop GUID '{desktop_guid}'"))?;
    let mgr = manager().ok_or_else(|| anyhow!("Windows VirtualDesktopManager is unavailable"))?;
    dispatch.check()?;
    unsafe { mgr.MoveWindowToDesktop(hwnd, &guid) }.map_err(|err| {
        anyhow!(
            "Windows declined moving this window to virtual desktop {desktop_guid}: {err}. \
             Note: Windows restricts IVirtualDesktopManager::MoveWindowToDesktop for third-party \
             cross-process windows; move the app manually via Win+Tab or use background UIA / subwake_browser."
        )
    })
}

pub(super) fn format_guid(g: GUID) -> String {
    format!(
        "{:08x}-{:04x}-{:04x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        g.data1,
        g.data2,
        g.data3,
        g.data4[0],
        g.data4[1],
        g.data4[2],
        g.data4[3],
        g.data4[4],
        g.data4[5],
        g.data4[6],
        g.data4[7],
    )
}

pub(super) fn parse_guid(raw: &str) -> Result<GUID> {
    let clean = raw.trim().trim_start_matches('{').trim_end_matches('}');
    let parts: Vec<&str> = clean.split('-').collect();
    if parts.len() != 5
        || parts[0].len() != 8
        || parts[1].len() != 4
        || parts[2].len() != 4
        || parts[3].len() != 4
        || parts[4].len() != 12
    {
        anyhow::bail!("expected canonical GUID xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx");
    }
    let data1 = u32::from_str_radix(parts[0], 16)?;
    let data2 = u16::from_str_radix(parts[1], 16)?;
    let data3 = u16::from_str_radix(parts[2], 16)?;
    let mut data4 = [0u8; 8];
    data4[0] = u8::from_str_radix(&parts[3][0..2], 16)?;
    data4[1] = u8::from_str_radix(&parts[3][2..4], 16)?;
    for i in 0..6 {
        data4[2 + i] = u8::from_str_radix(&parts[4][i * 2..i * 2 + 2], 16)?;
    }
    Ok(GUID::from_values(data1, data2, data3, data4))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guid_roundtrip_parses_braced_and_canonical_forms() {
        let g = parse_guid("{12345678-9abc-def0-1234-56789abcdef0}").unwrap();
        assert_eq!(format_guid(g), "12345678-9abc-def0-1234-56789abcdef0");
        assert!(parse_guid("not-a-guid").is_err());
    }
}
