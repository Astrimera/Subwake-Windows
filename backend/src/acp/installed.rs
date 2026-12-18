//! Read-only desktop installation and process discovery. No chat, window or input access.
use std::collections::BTreeSet;
#[cfg(any(windows, test))]
use std::path::Path;

#[cfg(not(windows))]
pub(super) fn app_kinds() -> BTreeSet<&'static str> {
    BTreeSet::new()
}

#[cfg(not(windows))]
pub(super) fn running() -> BTreeSet<&'static str> {
    BTreeSet::new()
}

#[cfg(windows)]
pub(super) use windows::{codex_engine, image_path, running};

#[cfg(windows)]
pub(super) fn app_kinds() -> BTreeSet<&'static str> {
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    // Installed apps change rarely. Process discovery stays live, including an
    // app opened immediately after an install while a negative result is cached.
    static CACHE: Mutex<Option<(Instant, BTreeSet<&'static str>)>> = Mutex::new(None);
    let mut entry = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, apps)) = entry.as_ref()
        && at.elapsed() < Duration::from_secs(45)
    {
        return apps.clone();
    }
    let apps = windows::discover();
    *entry = Some((Instant::now(), apps.clone()));
    apps
}

#[cfg(any(windows, test))]
fn process_product(name: &str) -> Option<(&'static str, &'static str)> {
    [
        ("chatgpt-desktop", "ChatGPT", "ChatGPT.exe"),
        ("claude-desktop", "Claude", "Claude.exe"),
        ("antigravity-desktop", "Antigravity", "Antigravity.exe"),
    ]
    .into_iter()
    .find(|(_, _, exe)| name.eq_ignore_ascii_case(exe))
    .map(|(kind, product, _)| (kind, product))
}

#[cfg(any(windows, test))]
fn desktop_executable(path: &Path, product: &str) -> bool {
    // A standalone claude.exe or codex.exe on PATH can just be a CLI.
    path.file_stem()
        .is_some_and(|s| s.eq_ignore_ascii_case(product))
        && path
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("exe"))
        && path.is_file()
        && path.parent().is_some_and(|dir| {
            dir.join("resources/app.asar").is_file()
                || dir.join("resources/app/package.json").is_file()
        })
}

#[cfg(windows)]
mod windows {
    use super::*;
    use ::windows::{
        Win32::{
            Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS},
            Storage::Packaging::Appx::{GetPackagePathByFullName, GetPackagesByPackageFamily},
            System::Com::{
                CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
                CoUninitialize, IPersistFile, STGM_READ,
            },
            System::RemoteDesktop::{
                ProcessIdToSessionId, WTSEnumerateProcessesExW, WTSFreeMemoryExW,
                WTSTypeProcessInfoLevel0,
            },
            System::Threading::{
                OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
                QueryFullProcessImageNameW,
            },
            UI::Shell::{IShellLinkW, SLGP_RAWPATH, ShellLink},
        },
        core::{HSTRING, Interface, PWSTR},
    };
    use std::path::PathBuf;

    pub(crate) fn image_path(pid: u32) -> Option<PathBuf> {
        let mut path = [0u16; 2048];
        let mut len = path.len() as u32;
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let result = QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(path.as_mut_ptr()),
                &mut len,
            );
            let _ = CloseHandle(handle);
            result.ok()?;
        }
        String::from_utf16(&path[..len as usize])
            .ok()
            .map(PathBuf::from)
    }

    // WTS_PROCESS_INFOW (level zero). The SID is opaque and never dereferenced.
    #[repr(C)]
    struct ProcessInfo {
        session_id: u32,
        pid: u32,
        name: PWSTR,
        sid: *mut std::ffi::c_void,
    }

    pub(crate) fn running() -> BTreeSet<&'static str> {
        let mut apps = BTreeSet::new();
        let (mut session, mut level, mut count) = (0, 0, 0);
        let mut buffer = PWSTR::null();
        // Only query process names in this Windows session. Verify the app
        // layout for matches, since a Claude CLI process also uses Claude.exe.
        unsafe {
            if ProcessIdToSessionId(std::process::id(), &mut session).is_err()
                || WTSEnumerateProcessesExW(None, &mut level, session, &mut buffer, &mut count)
                    .is_err()
                || buffer.is_null()
            {
                return apps;
            }
            let entries =
                std::slice::from_raw_parts(buffer.0.cast::<ProcessInfo>(), count as usize);
            for entry in entries {
                if entry.session_id != session || entry.name.is_null() {
                    continue;
                }
                if let Ok(name) = entry.name.to_string()
                    && let Some((kind, product)) = process_product(&name)
                    && !apps.contains(kind)
                    && let Some(path) = image_path(entry.pid)
                    && desktop_executable(&path, product)
                {
                    apps.insert(kind);
                }
            }
            let _ = WTSFreeMemoryExW(WTSTypeProcessInfoLevel0, buffer.0.cast(), count);
        }
        apps
    }

    fn registered(family: &str) -> bool {
        // A zero-size query returns just the count for the current Windows user.
        let (mut count, mut length) = (0, 0);
        let status = unsafe {
            GetPackagesByPackageFamily(&HSTRING::from(family), &mut count, None, &mut length, None)
        };
        (status == ERROR_INSUFFICIENT_BUFFER || status == ERROR_SUCCESS) && count > 0
    }

    // Resolve the desktop app's own executable. An unrelated codex on PATH
    // may use a different account, address space or protocol version.
    pub(crate) fn codex_engine() -> Option<PathBuf> {
        for family in [
            "OpenAI.Codex_2p2nqsd0c76g0",
            "OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0",
        ] {
            let family = HSTRING::from(family);
            let (mut count, mut length) = (0, 0);
            unsafe {
                if GetPackagesByPackageFamily(&family, &mut count, None, &mut length, None)
                    != ERROR_INSUFFICIENT_BUFFER
                    || count == 0
                    || count > 64
                    || length > 65536
                {
                    continue;
                }
                let mut names = vec![PWSTR::null(); count as usize];
                let mut buffer = vec![0u16; length as usize];
                if GetPackagesByPackageFamily(
                    &family,
                    &mut count,
                    Some(names.as_mut_ptr()),
                    &mut length,
                    Some(PWSTR(buffer.as_mut_ptr())),
                ) != ERROR_SUCCESS
                {
                    continue;
                }
                for name in names
                    .into_iter()
                    .take(count as usize)
                    .filter(|n| !n.is_null())
                {
                    let mut path = vec![0u16; 32768];
                    let mut len = path.len() as u32;
                    if GetPackagePathByFullName(name, &mut len, Some(PWSTR(path.as_mut_ptr())))
                        == ERROR_SUCCESS
                        && len > 1
                        && len as usize <= path.len()
                    {
                        let root =
                            PathBuf::from(String::from_utf16_lossy(&path[..len as usize - 1]));
                        let exe = root.join("app/resources/codex.exe");
                        if exe.is_file() {
                            return Some(exe);
                        }
                    }
                }
            }
        }
        None
    }

    fn shortcut_target(path: &Path) -> Option<PathBuf> {
        if !path.is_file() {
            return None;
        }
        // Read a known Start menu link's stored path. No Resolve, ShellExecute or search.
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok().ok()?;
            let result = (|| {
                let link: IShellLinkW =
                    CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
                let file = link.cast::<IPersistFile>().ok()?;
                file.Load(&HSTRING::from(path.as_os_str()), STGM_READ)
                    .ok()?;
                let mut target = [0u16; 1024];
                link.GetPath(&mut target, std::ptr::null_mut(), SLGP_RAWPATH.0 as u32)
                    .ok()?;
                let end = target.iter().position(|c| *c == 0)?;
                let target = String::from_utf16(&target[..end]).ok()?;
                // Skip network paths, shell URIs and environment placeholders.
                (target.as_bytes().get(1) == Some(&b':') && Path::new(&target).is_absolute())
                    .then(|| PathBuf::from(target))
            })();
            CoUninitialize();
            result
        }
    }

    fn paths(vars: &[&str]) -> impl Iterator<Item = PathBuf> {
        vars.iter()
            .filter_map(std::env::var_os)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    }

    fn unpackaged(product: &str) -> bool {
        let exe = format!("{product}.exe");
        let roots = paths(&["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"])
            .chain(paths(&["LOCALAPPDATA"]).map(|root| root.join("Programs")));
        for root in roots {
            let dir = root.join(product);
            if desktop_executable(&dir.join(&exe), product) {
                return true;
            }
            // Legacy Squirrel installs put the main executable in app-<version>.
            if dir.join("Update.exe").is_file()
                && let Ok(entries) = dir.read_dir()
                && entries.flatten().take(64).any(|entry| {
                    entry.file_name().to_string_lossy().starts_with("app-")
                        && desktop_executable(&entry.path().join(&exe), product)
                })
            {
                return true;
            }
        }
        let shortcut = format!("{product}.lnk");
        paths(&["APPDATA", "ProgramData"]).any(|root| {
            let menu = root.join("Microsoft/Windows/Start Menu/Programs");
            [menu.join(&shortcut), menu.join(product).join(&shortcut)]
                .iter()
                .filter_map(|path| shortcut_target(path))
                .any(|target| desktop_executable(&target, product))
        })
    }

    pub(super) fn discover() -> BTreeSet<&'static str> {
        let mut apps = BTreeSet::new();
        if registered("OpenAI.Codex_2p2nqsd0c76g0")
            || registered("OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0")
            || unpackaged("ChatGPT")
            || unpackaged("Codex")
        {
            apps.insert("chatgpt-desktop");
        }
        if registered("Claude_pzs8sxrjxfjjc") || unpackaged("Claude") {
            apps.insert("claude-desktop");
        }
        if unpackaged("Antigravity") {
            apps.insert("antigravity-desktop");
        }
        apps
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_detection_ignores_standalone_cli_and_partial_installs() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let exe = tmp.path().join("claude.exe");
        std::fs::write(&exe, [])?;
        assert!(!desktop_executable(&exe, "Claude"));
        std::fs::create_dir(tmp.path().join("resources"))?;
        std::fs::write(tmp.path().join("resources/app.asar"), [])?;
        assert!(desktop_executable(&exe, "Claude"));
        assert!(!desktop_executable(&exe, "Codex"));
        assert!(!desktop_executable(&tmp.path().join("Codex.exe"), "Codex"));
        Ok(())
    }

    #[test]
    fn only_desktop_product_names_are_process_candidates() {
        assert_eq!(process_product("chatgpt.exe").unwrap().0, "chatgpt-desktop");
        assert_eq!(process_product("Claude.exe").unwrap().0, "claude-desktop");
        assert_eq!(
            process_product("Antigravity.exe").unwrap().0,
            "antigravity-desktop"
        );
        for name in ["codex.exe", "agy.exe", "claude-code.exe", "node.exe"] {
            assert!(process_product(name).is_none());
        }
    }
}
