use super::{Dispatch, windows};
use ::windows::{
    Win32::{
        System::Com::CoTaskMemFree,
        UI::{
            Shell::{
                BHID_EnumItems, IEnumShellItems, IShellItem, SHCreateItemFromParsingName,
                SIGDN_DESKTOPABSOLUTEPARSING, SIGDN_NORMALDISPLAY, ShellExecuteW,
            },
            WindowsAndMessaging::{SW_SHOWNOACTIVATE, SW_SHOWNORMAL},
        },
    },
    core::{HSTRING, PCWSTR, w},
};
use anyhow::{Result, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path};

#[derive(Serialize)]
struct App {
    id: String,
    display_name: String,
    windows: Vec<windows::Window>,
}

pub(super) fn list() -> Result<Value> {
    let mut apps = installed().unwrap_or_default();
    for window in windows::list()? {
        let key = window
            .app
            .as_deref()
            .and_then(|id| {
                apps.keys().find(|entry| {
                    entry
                        .rsplit('\\')
                        .next()
                        .is_some_and(|key| key.eq_ignore_ascii_case(id))
                })
            })
            .cloned()
            .or_else(|| window.executable.clone())
            .or_else(|| window.app.clone());
        if let Some(id) = key {
            let app = apps.entry(id.clone()).or_insert_with(|| App {
                id,
                display_name: window.app.clone().unwrap_or_else(|| window.title.clone()),
                windows: vec![],
            });
            app.windows.push(window);
        }
    }
    Ok(json!({"ok":true,"apps":apps.into_values().collect::<Vec<_>>()}))
}

fn installed() -> Result<BTreeMap<String, App>> {
    let mut apps = BTreeMap::new();
    unsafe {
        let folder: IShellItem = SHCreateItemFromParsingName(w!("shell:AppsFolder"), None)?;
        let list: IEnumShellItems = folder.BindToHandler(None, &BHID_EnumItems)?;
        for _ in 0..420 {
            let mut items = [None];
            if list.Next(&mut items, None).is_err() {
                break;
            }
            let Some(item) = items[0].take() else {
                break;
            };
            let Ok(id) = item.GetDisplayName(SIGDN_DESKTOPABSOLUTEPARSING) else {
                continue;
            };
            let value = id.to_string();
            CoTaskMemFree(Some(id.0.cast()));
            let Ok(id) = value else {
                continue;
            };
            let name = item
                .GetDisplayName(SIGDN_NORMALDISPLAY)
                .ok()
                .and_then(|name| {
                    let display = name.to_string().ok();
                    CoTaskMemFree(Some(name.0.cast()));
                    display
                })
                .unwrap_or_else(|| id.clone());
            apps.insert(
                id.clone(),
                App {
                    id,
                    display_name: name,
                    windows: vec![],
                },
            );
        }
    }
    Ok(apps)
}

pub(super) fn launch(app: &str, background: bool, dispatch: &Dispatch<'_>) -> Result<()> {
    ensure!(
        !app.contains('\0') && app.len() <= 3072,
        "invalid application identifier"
    );
    let path = Path::new(app);
    let explicit_program = path.is_absolute()
        && path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        && path.is_file();
    ensure!(
        explicit_program || installed().is_ok_and(|entries| entries.contains_key(app)),
        "select an installed app ID or an absolute executable path in this Windows session"
    );
    let name = HSTRING::from(app);
    let show = if background {
        SW_SHOWNOACTIVATE
    } else {
        SW_SHOWNORMAL
    };
    dispatch.check()?;
    let status = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            &name,
            PCWSTR::null(),
            PCWSTR::null(),
            show,
        )
    };
    ensure!(
        status.0 as usize > 32,
        "Windows could not launch this application"
    );
    Ok(())
}
