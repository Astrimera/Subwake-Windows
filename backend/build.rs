use std::{env, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=qq-native-shim/lib.rs");
    println!("cargo:rerun-if-changed=qq-native-shim/forwards.def");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows")
        || env::var("CARGO_CFG_TARGET_ARCH").as_deref() != Ok("x86_64")
    {
        return;
    }
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let exports = out.join("qq-native-forwards.lib");
    let status = Command::new(msvc_lib())
        .args([
            "/nologo",
            "/machine:x64",
            "/def:qq-native-shim/forwards.def",
            &format!("/out:{}", exports.display()),
        ])
        .status()
        .expect("MSVC lib.exe is required for the native QQ adapter");
    assert!(status.success(), "Could not build QQ export forwarders");
    let rustc = env::var_os("RUSTC").unwrap_or_else(|| "rustc".into());
    let status = Command::new(rustc)
        .args([
            "--crate-type",
            "cdylib",
            "--edition",
            "2024",
            "--crate-name",
            "cyqq_native",
            "--target",
            &env::var("TARGET").unwrap(),
            "-C",
            "opt-level=2",
            "-C",
            &format!("link-arg={}", exports.with_extension("exp").display()),
            "qq-native-shim/lib.rs",
            "-o",
        ])
        .arg(out.join("CYQQ.dll"))
        .status()
        .expect("Could not compile the QQ N-API adapter");
    assert!(status.success(), "Could not compile the QQ N-API adapter");
}

fn msvc_lib() -> PathBuf {
    if let Some(tools) = env::var_os("VCToolsInstallDir") {
        let candidate = PathBuf::from(tools).join("bin/Hostx64/x64/lib.exe");
        if candidate.is_file() {
            return candidate;
        }
    }
    if let Some(root) = env::var_os("ProgramFiles(x86)") {
        let locator = PathBuf::from(root).join("Microsoft Visual Studio/Installer/vswhere.exe");
        if let Ok(result) = Command::new(locator)
            .args([
                "-latest",
                "-products",
                "*",
                "-requires",
                "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
                "-find",
                "VC/Tools/MSVC/**/bin/Hostx64/x64/lib.exe",
            ])
            .output()
        {
            if result.status.success() {
                for path in String::from_utf8_lossy(&result.stdout).lines() {
                    let candidate = PathBuf::from(path.trim());
                    if candidate.is_file() {
                        return candidate;
                    }
                }
            }
        }
    }
    "lib.exe".into()
}
