//! Resolve the read-only shortcut to a system cmdlet or an installed executable.
//! Never hand a workspace-supplied program name back to the shell for lookup.
use std::path::PathBuf;

enum Program {
    File(PathBuf),
    #[cfg(windows)]
    Cmdlet(&'static str),
    #[cfg(windows)]
    BundledRipgrep,
}

fn system_executable(name: &str, roots: &[PathBuf], search: &[PathBuf]) -> Option<PathBuf> {
    search
        .iter()
        .filter(|dir| dir.is_absolute() && roots.iter().any(|root| dir.starts_with(root)))
        .filter_map(|dir| dunce::canonicalize(dir.join(name)).ok())
        .find(|file| file.is_file() && roots.iter().any(|root| file.starts_with(root)))
}

#[cfg(windows)]
fn program_roots() -> &'static [PathBuf] {
    use std::sync::OnceLock;
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::{
        FOLDERID_ProgramFiles, FOLDERID_ProgramFilesX86, KF_FLAG_DEFAULT, SHGetKnownFolderPath,
    };
    static ROOTS: OnceLock<Vec<PathBuf>> = OnceLock::new();
    ROOTS.get_or_init(|| {
        let mut roots = crate::process::windows_system_dir()
            .ok()
            .into_iter()
            .collect::<Vec<_>>();
        for id in [FOLDERID_ProgramFiles, FOLDERID_ProgramFilesX86] {
            if let Ok(raw) = unsafe { SHGetKnownFolderPath(&id, KF_FLAG_DEFAULT, None) } {
                let path = unsafe { raw.to_string() };
                unsafe { CoTaskMemFree(Some(raw.0.cast())) };
                if let Ok(path) = path {
                    roots.push(PathBuf::from(path));
                }
            }
        }
        roots
            .into_iter()
            .filter_map(|dir| dunce::canonicalize(dir).ok())
            .collect()
    })
}

#[cfg(windows)]
pub(crate) fn readonly_search_dirs() -> Vec<PathBuf> {
    let roots = program_roots();
    let mut candidates = roots.to_vec();
    candidates.extend(
        roots
            .iter()
            .flat_map(|root| ["Git/cmd", "nodejs", "ripgrep"].map(|suffix| root.join(suffix))),
    );
    if let Some(path) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&path));
    }
    let mut dirs = Vec::new();
    for candidate in candidates
        .iter()
        .filter(|dir| roots.iter().any(|root| dir.starts_with(root)))
    {
        if let Ok(dir) = dunce::canonicalize(candidate)
            && roots.iter().any(|root| dir.starts_with(root))
            && !dirs.contains(&dir)
        {
            dirs.push(dir);
        }
    }
    dirs
}

fn resolve(raw: &str) -> Option<Program> {
    let name = super::plain_program(raw)?;
    #[cfg(windows)]
    {
        if name == "rg" && crate::process::ripgrep::bundled().is_some() {
            return Some(Program::BundledRipgrep);
        }
        if !raw.to_ascii_lowercase().ends_with(".exe") {
            let cmdlet = match name.as_str() {
                "ls" | "dir" | "get-childitem" => {
                    Some(r"Microsoft.PowerShell.Management\Get-ChildItem")
                }
                "pwd" | "get-location" => Some(r"Microsoft.PowerShell.Management\Get-Location"),
                "cat" => Some(r"Microsoft.PowerShell.Management\Get-Content"),
                "select-string" => Some(r"Microsoft.PowerShell.Utility\Select-String"),
                "where" => Some(r"Microsoft.PowerShell.Core\Where-Object"),
                _ => None,
            };
            if let Some(cmdlet) = cmdlet {
                return Some(Program::Cmdlet(cmdlet));
            }
        }
        system_executable(
            &format!("{name}.exe"),
            program_roots(),
            &readonly_search_dirs(),
        )
        .map(Program::File)
    }
    #[cfg(not(windows))]
    {
        if name != raw {
            return None;
        }
        let dirs: Vec<_> = ["/usr/bin", "/bin"]
            .into_iter()
            .filter_map(|dir| dunce::canonicalize(dir).ok())
            .collect();
        system_executable(&name, &dirs, &dirs).map(Program::File)
    }
}

pub(super) fn available(raw: &str) -> bool {
    resolve(raw).is_some()
}

#[cfg(windows)]
fn literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

#[cfg(not(windows))]
fn literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub(super) fn bind(tokens: &[String]) -> Option<String> {
    let program = resolve(tokens.first()?)?;
    let mut script = match &program {
        Program::File(path) => {
            let prefix = if cfg!(windows) { "& " } else { "" };
            format!("{prefix}{}", literal(path.to_str()?))
        }
        #[cfg(windows)]
        Program::Cmdlet(name) => (*name).to_owned(),
        // The restricted launcher sets this to a verified, read-only copy.
        #[cfg(windows)]
        Program::BundledRipgrep => "& $env:SUBWAKE_RG".to_owned(),
    };
    for arg in &tokens[1..] {
        script.push(' ');
        #[cfg(windows)]
        if matches!(program, Program::Cmdlet(_)) && arg.starts_with('-') {
            // Only switches already checked by the per-command option list reach here.
            script.push_str(arg);
            continue;
        }
        script.push_str(&literal(arg));
    }
    Some(script)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[tokio::test]
    async fn runs_the_resolved_cmdlet_and_its_checked_arguments_in_the_sandbox()
    -> anyhow::Result<()> {
        let project = tempfile::tempdir()?;
        std::fs::write(project.path().join("entry file.txt"), "test")?;
        let mode = crate::codex_mode::config::CodexSandboxMode::ReadOnly;
        let script = super::super::prepare_shell("ls -Name", &mode, false)?;
        assert_eq!(
            script,
            r"Microsoft.PowerShell.Management\Get-ChildItem -Name"
        );
        let result = crate::review_sandbox::command(
            &mode,
            &dunce::canonicalize(project.path())?,
            &script,
            15,
            tokio_util::sync::CancellationToken::new(),
        )
        .await?;
        assert_eq!(result["ok"], true, "{result}");
        assert!(
            result["stdout"]
                .as_str()
                .unwrap()
                .contains("entry file.txt")
        );
        Ok(())
    }

    #[test]
    fn selects_only_the_canonical_file_inside_the_install_root() -> anyhow::Result<()> {
        let install = tempfile::tempdir()?;
        let project = tempfile::tempdir()?;
        let trusted = dunce::canonicalize(install.path())?;
        let other = dunce::canonicalize(project.path())?;
        // The resolver only inspects these ordinary data files.
        std::fs::write(other.join("fixture"), "workspace")?;
        let roots = vec![trusted.clone()];
        let search = vec![other, trusted.clone()];
        assert_eq!(system_executable("fixture", &roots, &search), None);
        std::fs::write(trusted.join("fixture"), "installed")?;
        assert_eq!(
            system_executable("fixture", &roots, &search),
            Some(trusted.join("fixture"))
        );
        Ok(())
    }
}
