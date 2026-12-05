mod catalog;
pub(crate) mod hooks;
pub(crate) mod http_endpoint;
mod import;
mod mcp;
mod mcp_http;
mod mcp_modern;
mod mcp_transport;
pub(crate) mod oauth;
pub(crate) mod project;
pub(crate) mod roles;
mod stdio;
mod snapshot;
mod ownership;

pub use catalog::{McpEntry, McpImport, McpSpec, PluginInstall, SkillInstall};
pub(crate) use import::mcp_config::FORMATS as MCP_IMPORT_FORMATS;
pub use import::skills::SkillsImport;
pub(crate) use import::stable_id;
pub use mcp::McpSet;

use crate::error::{Fault, Result};
use crate::files::{paths, workspace};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Skill {
    pub id: String,
    pub name: String,
    pub description: String,
    pub root: PathBuf,
}

#[derive(Deserialize)]
struct SkillHeader {
    name: Option<String>,
    description: Option<String>,
}

impl Skill {
    pub(crate) fn read(root: &Path) -> Result<Self> {
        let root = dunce::canonicalize(root)
            .map_err(|_| Fault::invalid("skill directory cannot be opened"))?;
        let text = read_skill(&root, "SKILL.md")?;
        Self::parse(root, &text)
    }

    pub(crate) fn parse(root: PathBuf, text: &str) -> Result<Self> {
        let text = text.trim_start_matches('\u{feff}');
        let mut lines = text.lines();
        let mut header = SkillHeader {
            name: None,
            description: None,
        };
        if lines.next() == Some("---") {
            let mut yaml = String::new();
            let mut ended = false;
            for line in lines {
                if line == "---" {
                    ended = true;
                    break;
                }
                yaml.push_str(line);
                yaml.push('\n');
            }
            if !ended {
                return Err(Fault::invalid(
                    "SKILL.md front matter has no closing delimiter",
                ));
            }
            header = serde_saphyr::from_str(&yaml)
                .map_err(|_| Fault::invalid("invalid SKILL.md front matter"))?;
        }
        let name = header.name.unwrap_or_else(|| {
            root.file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        });
        crate::types::nonempty(&name, 160, "skill name")?;
        let description = header.description.unwrap_or_default();
        crate::types::nonempty(&format!(" {description} ."), 1024, "skill description")?;
        Ok(Self {
            id: crate::types::id(),
            name,
            description,
            root,
        })
    }

    pub fn file(&self, path: Option<&str>) -> Result<String> {
        let root =
            dunce::canonicalize(&self.root).map_err(|_| Fault::missing("skill directory"))?;
        if root != self.root {
            return Err(Fault::conflict(
                "skill directory changed after registration",
            ));
        }
        read_skill(&root, path.unwrap_or("SKILL.md"))
    }
}

fn read_skill(root: &Path, path: &str) -> Result<String> {
    let path = paths::existing(root, path)?;
    String::from_utf8(workspace::read_scoped(root, &path, 64 * 1024)?)
        .map_err(|_| Fault::invalid("skill file must be UTF-8"))
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Transport {
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<PathBuf>,
    },
    Http {
        url: String,
        bearer_env: Option<String>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        headers_env: BTreeMap<String, String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        oauth: Option<oauth::OAuthConfig>,
    },
}

impl Transport {
    pub fn has_oauth(&self) -> bool {
        matches!(self, Self::Http { oauth: Some(_), .. })
    }

    fn validate(&self) -> Result<()> {
        use crate::provider::secret::validate_env;
        match self {
            Self::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                crate::types::nonempty(command, 4096, "MCP command")?;
                if args.len() > 64
                    || args
                        .iter()
                        .any(|arg| arg.len() > 8192 || arg.contains('\0'))
                    || env.len() > 32
                {
                    return Err(Fault::invalid("invalid MCP process arguments"));
                }
                for (key, value) in env {
                    validate_env(key)?;
                    validate_env(value)?;
                }
                if cwd
                    .as_ref()
                    .is_some_and(|path| !path.is_absolute() || !path.is_dir())
                {
                    return Err(Fault::invalid(
                        "MCP cwd must be an existing absolute directory",
                    ));
                }
            }
            Self::Http {
                url,
                bearer_env,
                headers_env,
                oauth,
            } => {
                let address =
                    reqwest::Url::parse(url).map_err(|_| Fault::invalid("invalid MCP URL"))?;
                if !matches!(address.scheme(), "http" | "https")
                    || address.host().is_none()
                    || !address.username().is_empty()
                    || address.password().is_some()
                    || address.query().is_some()
                    || address.fragment().is_some()
                {
                    return Err(Fault::invalid(
                        "MCP endpoint must be HTTP(S) without embedded credentials, query or fragment",
                    ));
                }
                if (bearer_env.is_some() || !headers_env.is_empty() || oauth.is_some())
                    && !http_endpoint::permits_credentials(&address)
                {
                    return Err(Fault::invalid(
                        "MCP credentials require HTTPS or loopback HTTP",
                    ));
                }
                if let Some(env) = bearer_env {
                    validate_env(env)?;
                }
                if headers_env.len() > 16 || (bearer_env.is_some() && oauth.is_some()) {
                    return Err(Fault::invalid("invalid MCP credential configuration"));
                }
                for (header, env) in headers_env {
                    let lower = header.to_ascii_lowercase();
                    if reqwest::header::HeaderName::from_bytes(header.as_bytes()).is_err()
                        || matches!(
                            lower.as_str(),
                            "authorization"
                                | "proxy-authorization"
                                | "cookie"
                                | "host"
                                | "content-type"
                                | "content-length"
                                | "transfer-encoding"
                                | "origin"
                                | "connection"
                                | "accept"
                                | "last-event-id"
                        )
                        || lower.starts_with("mcp-")
                    {
                        return Err(Fault::invalid("reserved or invalid MCP header"));
                    }
                    validate_env(env)?;
                }
                if let Some(config) = oauth {
                    config.validate()?;
                }
            }
        }
        Ok(())
    }
}
