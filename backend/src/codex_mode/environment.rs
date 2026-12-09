//! 100% Codex-compatible `<environment_context>` XML generator & shell detection.
//!
//! Mirrors `codex-rs/core/src/context/environment_context.rs`,
//! `world_state/environment.rs`, and `shell-command/src/shell_detect.rs`.

use super::config::CodexSandboxMode;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DetectedShell {
    pub name: String,
    pub binary: String,
    pub is_powershell: bool,
    pub is_cmd: bool,
}

/// Detect the platform default shell matching `codex-rs/shell-command/src/shell_detect.rs`.
pub fn detect_default_shell() -> DetectedShell {
    #[cfg(windows)]
    {
        if let Some(p) = which_in_path("pwsh.exe").or_else(|| which_in_path("pwsh")) {
            return DetectedShell {
                name: "powershell".into(),
                binary: p.to_string_lossy().into_owned(),
                is_powershell: true,
                is_cmd: false,
            };
        }
        if let Some(p) = which_in_path("powershell.exe").or_else(|| which_in_path("powershell")) {
            return DetectedShell {
                name: "powershell".into(),
                binary: p.to_string_lossy().into_owned(),
                is_powershell: true,
                is_cmd: false,
            };
        }
        let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let win_ps = PathBuf::from(sys_root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        if win_ps.is_file() {
            return DetectedShell {
                name: "powershell".into(),
                binary: win_ps.to_string_lossy().into_owned(),
                is_powershell: true,
                is_cmd: false,
            };
        }
        DetectedShell {
            name: "cmd".into(),
            binary: "cmd.exe".into(),
            is_powershell: false,
            is_cmd: true,
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(shell_env) = std::env::var("SHELL")
            && !shell_env.trim().is_empty()
        {
            let name = Path::new(&shell_env)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("sh")
                .to_owned();
            return DetectedShell {
                name,
                binary: shell_env,
                is_powershell: false,
                is_cmd: false,
            };
        }
        for (name, bin) in [("bash", "/bin/bash"), ("zsh", "/bin/zsh"), ("sh", "/bin/sh")] {
            if Path::new(bin).exists() {
                return DetectedShell {
                    name: name.into(),
                    binary: bin.into(),
                    is_powershell: false,
                    is_cmd: false,
                };
            }
        }
        DetectedShell {
            name: "sh".into(),
            binary: "/bin/sh".into(),
            is_powershell: false,
            is_cmd: false,
        }
    }
}

fn which_in_path(exe: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(exe);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Build the exact Codex `<environment_context>...</environment_context>` XML block
/// (`role = "user"`).
pub fn render_environment_context(
    cwd: Option<&Path>,
    shell: &DetectedShell,
    sandbox: &CodexSandboxMode,
    network_enabled: bool,
    subagents: &[(String, String)],
) -> String {
    let mut lines = Vec::new();
    lines.push("<environment_context>".to_owned());
    if let Some(dir) = cwd {
        lines.push(format!("  <cwd>{}</cwd>", xml_escape(&dir.display().to_string())));
    }
    lines.push(format!("  <shell>{}</shell>", xml_escape(&shell.name)));

    let date = current_utc_date();
    lines.push(format!("  <current_date>{date}</current_date>"));
    if let Some(tz) = detect_timezone() {
        lines.push(format!("  <timezone>{}</timezone>", xml_escape(&tz)));
    }
    lines.push(format!(
        "  <network enabled=\"{}\" />",
        if network_enabled { "true" } else { "false" }
    ));

    let (profile_type, fs_type) = match sandbox {
        CodexSandboxMode::DangerFullAccess => ("disabled", "unrestricted"),
        CodexSandboxMode::WorkspaceWrite => ("managed", "restricted"),
        CodexSandboxMode::ReadOnly => ("managed", "restricted"),
    };
    if let Some(dir) = cwd {
        lines.push(format!(
            "  <filesystem><workspace_roots><root>{}</root></workspace_roots><permission_profile type=\"{profile_type}\"><file_system type=\"{fs_type}\" /></permission_profile></filesystem>",
            xml_escape(&dir.display().to_string())
        ));
    }

    if !subagents.is_empty() {
        lines.push("  <subagents>".to_owned());
        for (agent_id, nickname) in subagents.iter().take(8) {
            if nickname.is_empty() {
                lines.push(format!("    <agent id=\"{}\" />", xml_escape(agent_id)));
            } else {
                lines.push(format!(
                    "    <agent id=\"{}\" name=\"{}\" />",
                    xml_escape(agent_id),
                    xml_escape(nickname)
                ));
            }
        }
        lines.push("  </subagents>".to_owned());
    }
    lines.push("</environment_context>".to_owned());
    lines.join("\n")
}

fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

fn detect_timezone() -> Option<String> {
    std::env::var("TZ")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

/// Pure-std UTC YYYY-MM-DD (Howard Hinnant's civil-from-days algorithm).
fn current_utc_date() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let z = secs.div_euclid(86_400) + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_codex_environment_xml() {
        let shell = DetectedShell {
            name: "powershell".into(),
            binary: "pwsh.exe".into(),
            is_powershell: true,
            is_cmd: false,
        };
        let xml = render_environment_context(
            Some(Path::new("F:\\codey")),
            &shell,
            &CodexSandboxMode::WorkspaceWrite,
            true,
            &[("agent_1".into(), "reviewer".into())],
        );
        assert!(xml.starts_with("<environment_context>\n"));
        assert!(xml.contains("  <cwd>F:\\codey</cwd>"));
        assert!(xml.contains("  <shell>powershell</shell>"));
        assert!(xml.contains("<subagents>"));
        assert!(xml.ends_with("</environment_context>"));
    }
}
