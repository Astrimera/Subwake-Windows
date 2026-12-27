use super::{AcpWorker, Profile, Store, files};
use crate::{
    error::{Fault, Result},
    types::digest,
};
use std::{
    io::Write,
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
use tokio::process::Command;

fn root_path(root: &Path, w: &AcpWorker, p: &Profile) -> PathBuf {
    let key = digest(format!("{}\0{}\0{}", w.id, w.kind, p.service_id).as_bytes());
    root.join("cli").join("profiles").join(&key[..32])
}

fn validate_directory(dir: &Path) -> Result<()> {
    std::fs::create_dir_all(dir).map_err(Fault::internal)?;
    let meta = dir.symlink_metadata().map_err(Fault::internal)?;
    #[cfg(windows)]
    let linked = {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    };
    #[cfg(not(windows))]
    let linked = meta.is_symlink();
    if linked || !meta.is_dir() {
        return Err(Fault::invalid("CLI 配置目录不可用。"));
    }
    Ok(())
}

// This is a dedicated home; the source of truth remains the validated
// database record. Do not replace the CLI's login files or its transcripts.
pub(super) fn write_config(
    root: &Path,
    w: &AcpWorker,
    p: &Profile,
    content: &str,
) -> Result<PathBuf> {
    let home = root_path(root, w, p);
    let target = home.join(files::file_name(&w.kind));
    let dir = target
        .parent()
        .ok_or_else(|| Fault::invalid("CLI configuration path"))?;
    let mut cursor = root.to_owned();
    for segment in dir.strip_prefix(root).map_err(Fault::internal)? {
        cursor.push(segment);
        validate_directory(&cursor)?;
    }
    if let Ok(meta) = target.symlink_metadata() {
        if !meta.is_file() {
            return Err(Fault::invalid("CLI 配置路径不可用。"));
        }
        if meta.len() == content.len() as u64
            && std::fs::read(&target).is_ok_and(|v| v == content.as_bytes())
        {
            return Ok(home);
        }
    }
    let mut tmp = NamedTempFile::new_in(dir).map_err(Fault::internal)?;
    tmp.write_all(content.as_bytes()).map_err(Fault::internal)?;
    crate::files::persist_state(tmp, &target).map_err(Fault::internal)?;
    Ok(home)
}

// Skip a legacy CLI profile/model in managed mode only. Keep the original
// settings in acp_workers for Restore. Do not allow flags to redirect a key.
pub(super) fn check_launcher(w: &AcpWorker) -> Result<()> {
    let file = Path::new(&w.command)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !["", ".cmd", ".exe", ".bat"]
        .iter()
        .any(|s| file == format!("{}{s}", w.kind))
    {
        return Err(Fault::invalid("请使用所选 CLI 的原生启动程序。"));
    }
    let mut args = w.parsed_args().into_iter();
    while let Some(arg) = args.next() {
        let flag = arg.split('=').next().unwrap_or_default();
        if !(matches!(flag, "--model" | "-m" | "--effort")
            || w.kind == "codex" && matches!(flag, "--profile" | "-p"))
            || (!arg.contains('=') && args.next().is_none())
        {
            return Err(Fault::invalid(
                "此 CLI 有自定义启动参数，请先移除冲突参数，或另建一个 CLI 连接。",
            ));
        }
    }
    Ok(())
}

pub(crate) struct Launch {
    kind: String,
    home: PathBuf,
    base: String,
    version: &'static str,
    key: String,
    trusted_workspace: bool,
}

impl Launch {
    pub(crate) fn apply(&self, cmd: &mut Command) {
        for key in [
            "OPENAI_API_KEY",
            "OPENAI_BASE_URL",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "GOOGLE_APPLICATION_CREDENTIALS",
            "GOOGLE_CLOUD_PROJECT",
            "GOOGLE_CLOUD_LOCATION",
            "OPENROUTER_API_KEY",
            "DASHSCOPE_API_KEY",
            "QWEN_API_KEY",
            "QWEN_BASE_URL",
            "ANTIGRAVITY_API_KEY",
            "MISTRAL_API_KEY",
            "MOONSHOT_API_KEY",
            "KIMI_API_KEY",
            "DEEPSEEK_API_KEY",
            "AMP_API_KEY",
            "AUGMENT_API_TOKEN",
            "FACTORY_API_KEY",
            "COPILOT_GITHUB_TOKEN",
            "GOOSE_PROVIDER",
            "GOOSE_MODEL",
            "CURSOR_API_KEY",
            "IFLOW_API_KEY",
            "VERTEX_LOCATION",
            "VERTEX_PROJECT",
            "AGY_ACCOUNT",
            "AZURE_OPENAI_API_KEY",
            "CODEX_SQLITE_HOME",
            "GEMINI_CLI_AUTH_OVERRIDE",
            "GOOGLE_GENAI_USE_VERTEXAI",
            "GOOGLE_GENAI_USE_GCA",
        ] {
            cmd.env_remove(key);
        }
        match self.kind.as_str() {
            "codex" => {
                cmd.env("CODEX_HOME", &self.home)
                    .env("SUBWAKE_CLI_API_KEY", &self.key);
            }
            "claude" => {
                cmd.env("CLAUDE_CONFIG_DIR", &self.home)
                    .env("ANTHROPIC_BASE_URL", &self.base)
                    .env("ANTHROPIC_API_KEY", &self.key)
                    .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
            }
            "gemini" => {
                if self.trusted_workspace {
                    cmd.env("GEMINI_CLI_TRUST_WORKSPACE", "true");
                }
                cmd.env("GEMINI_CLI_HOME", &self.home)
                    .env("GOOGLE_GEMINI_BASE_URL", &self.base)
                    .env("GOOGLE_GENAI_API_VERSION", self.version)
                    .env("GEMINI_API_KEY", &self.key)
                    .env("GEMINI_API_KEY_AUTH_MECHANISM", "x-goog-api-key")
                    .env("GEMINI_CLI_AUTH_OVERRIDE", "gemini-api-key");
            }
            _ => unreachable!(),
        }
    }
    pub(crate) fn redact(&self, s: &mut String) {
        if !self.key.is_empty() && s.contains(&self.key) {
            *s = s.replace(&self.key, "[redacted]");
        }
    }
}

impl Store {
    pub(crate) async fn cli_library_worker(&self, mut w: AcpWorker) -> Result<AcpWorker> {
        if let Some(p) = self.active_cli_profile(&w).await? {
            let key = match w.kind.as_str() {
                "codex" => "CODEX_HOME",
                "claude" => "CLAUDE_CONFIG_DIR",
                _ => return Ok(w),
            };
            w.env_json =
                serde_json::to_string(&serde_json::json!({(key):root_path(&self.root,&w,&p)}))?;
        }
        Ok(w)
    }
    pub(crate) async fn prepare_cli_profile(
        &self,
        w: &mut AcpWorker,
        project: &str,
        cwd: &Path,
    ) -> Result<Option<Launch>> {
        let Some(profile) = self.active_cli_profile(w).await? else {
            return Ok(None);
        };
        check_launcher(w)?;
        let (url, secret) = self.model_service_credentials(&profile.service_id).await?;
        let key = secret.unwrap_or_else(|| "subwake-no-key".into());
        if key.is_empty() || key.chars().any(char::is_control) {
            return Err(Fault::invalid("服务密钥不可用。"));
        }
        let config = files::render(&w.kind, &profile, &url)?;
        let home = write_config(&self.root, w, &profile, &config)?;
        let base = files::endpoint(&w.kind, &url)?;
        let version = match url.path().trim_end_matches('/').rsplit('/').next() {
            Some("v1") => "v1",
            Some("v1alpha") => "v1alpha",
            _ => "v1beta",
        };
        let mut env = w.parsed_env();
        env.retain(|k, _| {
            matches!(
                k.as_str(),
                "SUBWAKE_CLI_IDLE_TIMEOUT_SECS" | "SUBWAKE_CLI_MAX_TIMEOUT_SECS"
            )
        });
        w.env_json = serde_json::to_string(&env)?;
        w.model = Some(profile.model);
        w.args_json = if w.kind == "claude" {
            r#"["--setting-sources","user"]"#.to_string()
        } else {
            "[]".into()
        };
        // A fresh Gemini home has no folder trust history. Only use a
        // workspace already trusted by Subwake, never an arbitrary imported cwd.
        let trusted_workspace = if w.kind == "gemini" {
            let own = self.root.join("cli-workspaces");
            let known=sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM projects WHERE id=? AND root=? AND workspace_trusted=1)")
                .bind(project).bind(cwd.to_string_lossy().as_ref()).fetch_one(&self.pool).await?;
            let approved =
                known || (cwd.parent() == Some(own.as_path()) && project == "__global__");
            approved && dunce::canonicalize(cwd).is_ok_and(|real| real == cwd)
        } else {
            false
        };
        Ok(Some(Launch {
            trusted_workspace,
            kind: w.kind.clone(),
            home,
            base,
            key,
            version,
        }))
    }
}
