//! A capability-free Windows AppContainer runs against a separate read-only
//! project snapshot. Only the per-check scratch directory is granted write access.
mod changes;
mod launch;
pub(crate) use launch::{owner_sid as current_user_sid, sid_text as sid_string};
mod stage;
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
use tokio_util::sync::CancellationToken;

fn ensure_active(cancel: &CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        return Err(Fault::conflict("command cancelled"));
    }
    Ok(())
}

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

fn snapshot(
    root: &Path,
    target: &Path,
    track: bool,
    cancel: &CancellationToken,
) -> Result<changes::Manifest> {
    let mut baseline = changes::Manifest::default();
    let mut todo = vec![PathBuf::new()];
    let mut entries = 0;
    let mut remaining = 512 * 1024 * 1024;
    while let Some(relative) = todo.pop() {
        let dir = root.join(&relative);
        let pinned = Directory::pin(root, &dir, false)?;
        for entry in std::fs::read_dir(&dir).map_err(Fault::internal)? {
            ensure_active(cancel)?;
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
                if track {
                    baseline.directories.insert(next.clone());
                }
                std::fs::create_dir(dest).map_err(Fault::internal)?;
                todo.push(next);
            } else if meta.is_file() {
                if meta.len() > remaining as u64 {
                    return Err(Fault::invalid("project exceeds the review snapshot limit"));
                }
                let data = workspace::read_scoped(root, &entry.path(), remaining)?;
                remaining -= data.len();
                if track {
                    baseline.files.insert(next, crate::types::digest(&data));
                }
                std::fs::write(dest, data).map_err(Fault::internal)?;
            }
        }
        pinned.verify()?;
    }
    Ok(baseline)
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

#[cfg(test)]
pub(super) async fn check(root: &Path, script: &str, seconds: u64) -> Result<Value> {
    run(root, script, seconds, &[], false, CancellationToken::new()).await
}

struct Snapshot {
    _source: Directory,
    _pins: Directory,
    _directory: stage::Stage,
    _profile: launch::Profile,
    work: PathBuf,
    root: PathBuf,
    baseline: changes::Manifest,
}

impl Snapshot {
    fn commit(self, cancel: CancellationToken) -> Result<()> {
        changes::commit(&self.root, &self.work, self.baseline, &cancel)
    }

    async fn publish(self, cancel: CancellationToken) -> Result<()> {
        tokio::task::spawn_blocking(move || self.commit(cancel))
            .await
            .map_err(Fault::internal)?
    }
}

pub(super) async fn interactive(
    root: &Path,
    script: &str,
    writable: bool,
    cancel: CancellationToken,
) -> Result<super::InteractiveChild> {
    use super::interactive::pipe_file;
    let (reader, writer) = io::pipe().map_err(Fault::internal)?;
    let (child, files) = prepare(
        root,
        script,
        writable,
        pipe_file(reader),
        None,
        cancel.clone(),
    )
    .await?;
    let launch::Child {
        job,
        process,
        stdout,
        stderr,
    } = child;
    let stop = cancel.clone();
    let wait = tokio::spawn(async move {
        let mut exited = tokio::task::spawn_blocking(move || launch::wait(process, None));
        let result = tokio::select! {
            biased;
            _ = stop.cancelled() => Err(Fault::conflict("terminal cancelled")),
            status = &mut exited => status.map_err(Fault::internal)?,
        };
        // Freeze the entire tree before inspecting a private snapshot for publication.
        tokio::task::spawn_blocking(move || launch::stop_tree(job))
            .await
            .map_err(Fault::internal)??;
        let status = result?.ok_or_else(|| Fault::internal("unexpected terminal wait timeout"))?;
        if stop.is_cancelled() {
            return Err(Fault::conflict("terminal cancelled"));
        }
        if writable {
            files.publish(stop).await?;
        }
        Ok(status as i32)
    });
    Ok(super::InteractiveChild {
        stdin: tokio::fs::File::from_std(pipe_file(writer)),
        stdout: tokio::fs::File::from_std(pipe_file(stdout)),
        stderr: tokio::fs::File::from_std(pipe_file(stderr)),
        wait,
        cancel,
    })
}

async fn prepare(
    root: &Path,
    script: &str,
    writable: bool,
    stdin: std::fs::File,
    deadline: Option<std::time::Instant>,
    cancel: CancellationToken,
) -> Result<(launch::Child, Snapshot)> {
    let source = Directory::pin(root, root, false)?;
    let root = root.to_path_buf();
    let script = script.to_owned();
    tokio::task::spawn_blocking(move || {
        ensure_active(&cancel)?;
        let (sid, profile) = launch::Sid::new()?;
        let profile_root = sid.folder()?;
        let packages = profile_root
            .ancestors()
            .find(|dir| {
                dir.file_name()
                    .is_some_and(|v| v.eq_ignore_ascii_case("Packages"))
            })
            .ok_or_else(|| Fault::invalid("Windows did not return a package storage path"))?;
        let system = crate::process::windows_system_dir()?;
        let sid_text = sid.text()?;
        let dir = stage::Stage::create(packages, &launch::owner_sid()?, &sid_text)?;
        let work = dir.path().join("workspace");
        let scratch = profile_root.join("review-scratch");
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
        if writable {
            grant(
                &work,
                &system,
                &["/grant".into(), format!("*{sid_text}:(OI)(CI)M")],
            )?;
            grant(
                &work,
                &system,
                &["/setintegritylevel".into(), "(OI)(CI)L".into()],
            )?;
        }
        let baseline = snapshot(&root, &work, writable, &cancel)?;
        let pins = Directory::pin(dir.path(), &work, false)?;
        let prefix = r#"$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [Console]::OutputEncoding
$OutputEncoding = [Console]::OutputEncoding
$reviewRoot = [Environment]::CurrentDirectory
$env:SUBWAKE_WORKSPACE_ROOT = $reviewRoot
New-PSDrive -Name Review -PSProvider FileSystem -Root $reviewRoot -ErrorAction Stop | Out-Null
Set-Location -LiteralPath 'Review:\' -ErrorAction Stop
"#;
        let encoded = STANDARD.encode(
            format!("{prefix}{script}")
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        );
        if deadline.is_some_and(|end| std::time::Instant::now() >= end) {
            return Err(Fault::invalid("sandbox setup exceeded its deadline"));
        }
        ensure_active(&cancel)?;
        // This directory inherits the private stage's read/execute-only
        // grant. It is not part of the project snapshot or write-back.
        let rg = crate::process::ripgrep::bundled()
            .map(|tool| tool.stage(dir.path()))
            .transpose()
            .map_err(Fault::internal)?;
        let child = launch::start(&sid, &work, &scratch, &system, writable, &encoded, stdin, rg.as_deref())?;
        Ok((
            child,
            Snapshot {
                _source: source,
                _pins: pins,
                _directory: dir,
                _profile: profile,
                work,
                root,
                baseline,
            },
        ))
    })
    .await
    .map_err(Fault::internal)?
}

pub(super) async fn run(
    root: &Path,
    script: &str,
    seconds: u64,
    input: &[u8],
    writable: bool,
    cancel: CancellationToken,
) -> Result<Value> {
    let deadline =
        std::time::Instant::now() + std::time::Duration::from_secs(seconds.clamp(1, 600));
    let stdin = super::input_file(input)?;
    let (child, files) = prepare(
        root,
        script,
        writable,
        stdin,
        Some(deadline),
        cancel.clone(),
    )
    .await?;
    let launch::Child {
        job,
        process,
        stdout,
        stderr,
    } = child;
    let out = tokio::task::spawn_blocking(move || capture(stdout));
    let err = tokio::task::spawn_blocking(move || capture(stderr));
    let mut exited = tokio::task::spawn_blocking(move || {
        launch::wait(
            process,
            Some(deadline.saturating_duration_since(std::time::Instant::now())),
        )
    });
    let status = tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(Fault::conflict("command cancelled")),
        status = &mut exited => status.map_err(Fault::internal)?,
    };
    // Terminate remaining descendants before draining their pipe handles.
    tokio::task::spawn_blocking(move || launch::stop_tree(job))
        .await
        .map_err(Fault::internal)??;
    let status = status?;
    let (out, err) = tokio::try_join!(out, err).map_err(Fault::internal)?;
    let (stdout, trunc_out) = out.map_err(Fault::internal)?;
    let (stderr, trunc_err) = err.map_err(Fault::internal)?;
    let mode = if writable {
        "workspace_write"
    } else {
        "read_only"
    };
    let Some(status) = status else {
        return Ok(json!({
            "ok": false, "exit_code": null, "timed_out": true, "timeout_seconds": seconds.clamp(1,600),
            "error": "Command timed out. The process tree was stopped and its private workspace changes were discarded.",
            "stdout": String::from_utf8_lossy(&stdout), "stderr": String::from_utf8_lossy(&stderr),
            "output_truncated": true, "sandbox": mode
        }));
    };
    if writable {
        files.publish(cancel).await?;
    }
    Ok(
        json!({"ok":status==0,"exit_code":status,"stdout":String::from_utf8_lossy(&stdout),
        "stderr":String::from_utf8_lossy(&stderr),"output_truncated":trunc_out || trunc_err,"sandbox":mode}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn native_commands_resolve_and_write_output_without_exe_suffix() -> anyhow::Result<()> {
        let project = tempfile::tempdir()?;
        let root = dunce::canonicalize(project.path())?;
        let script = r#"$ErrorActionPreference='Stop'
if ((Get-Command cmd -CommandType Application).Source -ne $env:ComSpec) { exit 11 }
cmd /d /c echo native-tool-ok
exit $LASTEXITCODE"#;
        let result = check(&root, script, 20).await?;
        assert_eq!(result["exit_code"], 0, "{result}");
        assert_eq!(result["stdout"].as_str().unwrap().trim(), "native-tool-ok");
        Ok(())
    }

    #[tokio::test]
    async fn workspace_changes_are_committed_from_an_isolated_process() -> anyhow::Result<()> {
        let project = tempfile::tempdir()?;
        let root = dunce::canonicalize(project.path())?;
        std::fs::write(root.join("previous.txt"), "before")?;
        std::fs::create_dir(root.join("obsolete"))?;
        let external = tempfile::tempdir()?;
        let outside = external.path().join("outside.txt");
        std::fs::write(&outside, "unchanged")?;
        let outside = outside.display().to_string().replace('\'', "''");
        let script = format!(
            r#"$ErrorActionPreference='Stop'
Set-Content -LiteralPath 'previous.txt' -Value 'after' -NoNewline
New-Item -ItemType Directory -Path 'sub' | Out-Null
New-Item -ItemType Directory -Path 'empty' | Out-Null
Remove-Item -LiteralPath ([IO.Path]::Combine($env:SUBWAKE_WORKSPACE_ROOT,'obsolete')) -ErrorAction Stop
Set-Content -LiteralPath 'sub/new.txt' -Value 'created' -NoNewline
try {{ [IO.File]::WriteAllText('{outside}','wrong'); exit 1 }} catch [UnauthorizedAccessException] {{}}
exit 0"#
        );
        let result = run(&root, &script, 30, &[], true, CancellationToken::new()).await?;
        assert_eq!(result["exit_code"], 0, "{result}");
        assert!(root.join("empty").is_dir());
        assert!(!root.join("obsolete").exists());
        assert_eq!(std::fs::read_to_string(root.join("previous.txt"))?, "after");
        assert_eq!(
            std::fs::read_to_string(root.join("sub/new.txt"))?,
            "created"
        );
        assert_eq!(
            std::fs::read_to_string(external.path().join("outside.txt"))?,
            "unchanged"
        );
        Ok(())
    }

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
