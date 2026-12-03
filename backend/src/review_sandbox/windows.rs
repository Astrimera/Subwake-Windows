//! A capability-free Windows AppContainer runs against a separate read-only
//! project snapshot. Only the per-check scratch directory is granted write access.
mod launch;
use crate::error::{Fault, Result};
use crate::files::{Directory, workspace};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::ffi::OsStr;
use std::io::{self, Read};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::MetadataExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(Some(0)).collect()
}

fn grant(dir: &Path, system: &Path, args: &[String]) -> Result<()> {
    let result = Command::new(system.join("icacls.exe"))
        .arg(dir)
        .args(args)
        .current_dir(system)
        .creation_flags(0x08000000)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(Fault::internal)?;
    if !result.success() {
        return Err(Fault::invalid(
            "unable to set temporary review directory permissions",
        ));
    }
    Ok(())
}

fn snapshot(root: &Path, target: &Path) -> Result<()> {
    let mut todo = vec![PathBuf::new()];
    let mut entries = 0;
    let mut remaining = 512 * 1024 * 1024;
    while let Some(relative) = todo.pop() {
        let dir = root.join(&relative);
        let pinned = Directory::pin(root, &dir, false)?;
        for entry in std::fs::read_dir(&dir).map_err(Fault::internal)? {
            let entry = entry.map_err(Fault::internal)?;
            entries += 1;
            if entries > 50_000 {
                return Err(Fault::invalid("project exceeds the review snapshot limit"));
            }
            let meta = std::fs::symlink_metadata(entry.path()).map_err(Fault::internal)?;
            if meta.file_attributes() & 0x400 != 0 {
                continue;
            } // Reparse points cannot import outside files.
            let next = relative.join(entry.file_name());
            let dest = target.join(&next);
            if meta.is_dir() {
                std::fs::create_dir(dest).map_err(Fault::internal)?;
                todo.push(next);
            } else if meta.is_file() {
                if meta.len() > remaining as u64 {
                    return Err(Fault::invalid("project exceeds the review snapshot limit"));
                }
                let data = workspace::read_scoped(root, &entry.path(), remaining)?;
                remaining -= data.len();
                std::fs::write(dest, data).map_err(Fault::internal)?;
            }
        }
        pinned.verify()?;
    }
    Ok(())
}

fn capture(mut reader: std::io::PipeReader) -> io::Result<(Vec<u8>, bool)> {
    let mut out = Vec::new();
    let mut truncated = false;
    let mut buf = [0; 8192];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            return Ok((out, truncated));
        }
        let take = n.min(48 * 1024 - out.len());
        out.extend_from_slice(&buf[..take]);
        truncated |= take < n;
    }
}

pub(super) async fn check(root: &Path, script: &str, seconds: u64) -> Result<Value> {
    let root = root.to_owned();
    let script = script.to_owned();
    let (child, files) = tokio::task::spawn_blocking(move || {
        let (sid, profile) = launch::Sid::new()?;
        let profile_root = sid.folder()?;
        let packages = profile_root
            .ancestors()
            .find(|dir| {
                dir.file_name()
                    .is_some_and(|v| v.eq_ignore_ascii_case("Packages"))
            })
            .ok_or_else(|| Fault::invalid("Windows did not return a package storage path"))?;
        // A package can virtualize writes to its own profile. Keep the snapshot
        // outside that profile, in an owner-only sibling with an explicit read grant.
        let dir = tempfile::Builder::new()
            .prefix("subwake-review-")
            .tempdir_in(packages)
            .map_err(Fault::internal)?;
        let work = dir.path().join("workspace");
        let scratch = profile_root.join("review-scratch");
        let system = crate::process::windows_system_dir()?;
        let sid_text = sid.text()?;
        grant(
            dir.path(),
            &system,
            &[
                "/inheritance:r".into(),
                "/grant:r".into(),
                format!("*{}:(OI)(CI)F", launch::owner_sid()?),
                "*S-1-5-18:(OI)(CI)F".into(),
                format!("*{sid_text}:(OI)(CI)RX"),
            ],
        )?;
        grant(
            dir.path(),
            &system,
            &["/setintegritylevel".into(), "(OI)(CI)M".into()],
        )?;
        std::fs::create_dir(&work).map_err(Fault::internal)?;
        std::fs::create_dir(&scratch).map_err(Fault::internal)?;
        grant(
            &scratch,
            &system,
            &["/grant".into(), format!("*{sid_text}:(OI)(CI)M")],
        )?;
        grant(
            &scratch,
            &system,
            &["/setintegritylevel".into(), "(OI)(CI)L".into()],
        )?;
        snapshot(&root, &work)?;
        let pins = Directory::pin(dir.path(), &work, false)?;
        let prefix = r#"$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
$reviewRoot = [Environment]::CurrentDirectory
New-PSDrive -Name Review -PSProvider FileSystem -Root $reviewRoot -ErrorAction Stop | Out-Null
Set-Location -LiteralPath 'Review:\' -ErrorAction Stop
"#;
        let encoded = STANDARD.encode(
            format!("{prefix}{script}")
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        );
        let child = launch::start(&sid, &work, &scratch, &system, &encoded)?;
        Ok::<_, Fault>((child, (pins, dir, profile)))
    })
    .await
    .map_err(Fault::internal)??;
    let launch::Child {
        job,
        process,
        stdout,
        stderr,
    } = child;
    let out = tokio::task::spawn_blocking(move || capture(stdout));
    let err = tokio::task::spawn_blocking(move || capture(stderr));
    let status = tokio::task::spawn_blocking(move || launch::wait(process, seconds)).await;
    // Terminate remaining descendants before draining their pipe handles.
    drop(job);
    let status = status.map_err(Fault::internal)??;
    let (out, err) = tokio::try_join!(out, err).map_err(Fault::internal)?;
    let (stdout, trunc_out) = out.map_err(Fault::internal)?;
    let (stderr, trunc_err) = err.map_err(Fault::internal)?;
    drop(files);
    Ok(
        json!({"ok":status==0,"exit_code":status,"stdout":String::from_utf8_lossy(&stdout),
        "stderr":String::from_utf8_lossy(&stderr),"output_truncated":trunc_out || trunc_err,"sandbox":"read_only"}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn project_is_readable_and_only_scratch_is_writable() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = dunce::canonicalize(tmp.path())?;
        std::fs::write(root.join("fixture.txt"), "original")?;
        let script = r#"$ErrorActionPreference='Stop'
if ((Get-Content -LiteralPath './fixture.txt' -Raw) -ne 'original') { exit 11 }
$checked = (Resolve-Path -LiteralPath './fixture.txt').ProviderPath
if ([IO.File]::ReadAllText($checked) -ne 'original') {exit 14}
try { [IO.File]::OpenWrite($checked).Dispose(); exit 12 } catch [UnauthorizedAccessException] {}
try { [IO.File]::WriteAllText([IO.Path]::Combine([IO.Path]::GetDirectoryName($checked),'new.txt'),'denied'); exit 13 } catch [UnauthorizedAccessException] {}
[IO.File]::WriteAllText(([IO.Path]::Combine($env:TEMP,'scratch.txt')),'scratch')
Write-Output 'review ok'"#;
        let source = root
            .join("fixture.txt")
            .to_string_lossy()
            .replace('\'', "''");
        let script = format!(
            "{script}\ntry {{ [IO.File]::OpenWrite('{source}').Dispose(); exit 15 }} catch [UnauthorizedAccessException] {{}}\nexit 0"
        );
        let result = check(&root, &script, 20).await?;
        assert_eq!(result["exit_code"], 0, "{result}");
        assert_eq!(
            std::fs::read_to_string(root.join("fixture.txt"))?,
            "original"
        );
        assert!(result["stdout"].as_str().unwrap().contains("review ok"));
        Ok(())
    }
}
