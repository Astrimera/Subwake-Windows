//! Only the fields below are editable. The config sent to a CLI is always
//! regenerated, never a raw document supplied by the renderer.
use super::Profile;
use crate::{
    acp::choices,
    error::{Fault, Result},
    store::secret_history::scrub_inline_secrets,
};
use reqwest::Url;
use serde_json::{Value, json};

const CODEX_EXTRAS: &[&str] = &["service_tier", "model_context_window"];
const CLAUDE_ALIASES: &[&str] = &[
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
];

pub(super) fn file_name(kind: &str) -> &'static str {
    match kind {
        "codex" => "config.toml",
        "claude" => "settings.json",
        "gemini" => ".gemini/settings.json",
        _ => "",
    }
}

fn unsupported() -> Fault {
    Fault::invalid("此 CLI 不支持托管供应商配置。")
}

/// Input comes from the shared service store, which checks HTTP consent.
/// Adjust the version segment only on the path, not the host or a proxy prefix.
pub(super) fn endpoint(kind: &str, base: &Url) -> Result<String> {
    if !matches!(base.scheme(), "https" | "http")
        || base.host().is_none()
        || !base.username().is_empty()
        || base.password().is_some()
        || base.fragment().is_some()
        || base.query().is_some()
        || scrub_inline_secrets(base.as_str()).is_some()
    {
        return Err(Fault::invalid("请使用不含密钥、查询参数和片段的服务地址。"));
    }
    let origin = &base.as_str()[..base.as_str().len() - base.path().len()];
    let path = base.path().trim_end_matches('/');
    let path = match kind {
        "codex" => {
            let prefix = path
                .strip_suffix("/responses")
                .or_else(|| path.strip_suffix("/chat/completions"))
                .unwrap_or(path);
            if prefix.is_empty() { "/v1" } else { prefix }
        }
        "claude" => {
            let prefix = path.strip_suffix("/messages").unwrap_or(path);
            prefix.strip_suffix("/v1").unwrap_or(prefix)
        }
        "gemini" => {
            let prefix = path.strip_suffix("/models").unwrap_or(path);
            prefix
                .strip_suffix("/v1beta")
                .or_else(|| prefix.strip_suffix("/v1alpha"))
                .or_else(|| prefix.strip_suffix("/v1"))
                .unwrap_or(prefix)
        }
        _ => return Err(unsupported()),
    };
    Ok(format!("{origin}{}", path.trim_end_matches('/')))
}

fn validate_model(kind: &str, model: &str, effort: Option<&str>) -> Result<()> {
    choices::validate(kind, Some(model), effort)?;
    if model.as_bytes().get(1..3) == Some(b":/")
        || model.split('/').any(|part| matches!(part, "" | "." | ".."))
        || scrub_inline_secrets(model).is_some()
    {
        return Err(Fault::invalid("请填写有效的模型 ID。"));
    }
    Ok(())
}

fn extra_fields(kind: &str) -> Result<&'static [&'static str]> {
    match kind {
        "codex" => Ok(CODEX_EXTRAS),
        "claude" => Ok(CLAUDE_ALIASES),
        "gemini" => Ok(&["maxSessionTurns"]),
        _ => Err(unsupported()),
    }
}

fn document(kind: &str, profile: &Profile, base: &Url) -> Result<Value> {
    let url = endpoint(kind, base)?;
    validate_model(kind, &profile.model, profile.effort.as_deref())?;
    let mut doc = match kind {
        "codex" => json!({
            "model": profile.model,
            "model_provider": "subwake",
            "model_providers": {
                "subwake": {
                    "name": "Subwake",
                    "base_url": url,
                    "wire_api": "responses",
                    "env_key": "SUBWAKE_CLI_API_KEY",
                    "requires_openai_auth": false,
                    "supports_websockets": false
                }
            },
            "shell_environment_policy": {"exclude": ["SUBWAKE_CLI_API_KEY"]}
        }),
        "claude" => json!({
            "model": profile.model,
            "env": {"ANTHROPIC_BASE_URL": url}
        }),
        "gemini" => json!({
            "model": {"name": profile.model},
            "security": {"auth": {"selectedType": "gemini-api-key"}},
            "advanced": {"ignoreLocalEnv": true}
        }),
        _ => return Err(unsupported()),
    };
    if let Some(effort) = &profile.effort {
        match kind {
            "codex" => {
                doc["model_reasoning_effort"] = json!(if effort == "ultra" {
                    "max"
                } else {
                    effort.as_str()
                })
            }
            "claude" => doc["effortLevel"] = json!(effort),
            _ => return Err(unsupported()),
        }
    }
    let allowed = extra_fields(kind)?;
    for (key, value) in &profile.extras {
        if !allowed.contains(&key.as_str()) {
            return Err(Fault::invalid("此 CLI 不支持该配置字段。"));
        }
        let fields = match kind {
            "codex" => {
                match key.as_str() {
                    "service_tier"
                        if !matches!(value.as_str(), Some("fast" | "flex" | "default")) =>
                    {
                        return Err(Fault::invalid(
                            "service_tier 仅支持 fast、flex 或 default。",
                        ));
                    }
                    "model_context_window"
                        if !matches!(value.as_i64(), Some(1..=2_147_483_647)) =>
                    {
                        return Err(Fault::invalid("model_context_window 应为正整数。"));
                    }
                    _ => {}
                }
                &mut doc
            }
            "claude" => {
                validate_model(kind, value.as_str().unwrap_or_default(), None)?;
                &mut doc["env"]
            }
            "gemini" => {
                if !matches!(value.as_i64(), Some(-1 | 1..=2_147_483_647)) {
                    return Err(Fault::invalid("maxSessionTurns 应为正整数或 -1。"));
                }
                &mut doc["model"]
            }
            _ => return Err(unsupported()),
        };
        fields[key.as_str()] = value.clone();
    }
    Ok(doc)
}

pub(super) fn render(kind: &str, profile: &Profile, base: &Url) -> Result<String> {
    let doc = document(kind, profile, base)?;
    if kind == "codex" {
        toml::to_string_pretty(&doc).map_err(Fault::internal)
    } else {
        serde_json::to_string_pretty(&doc).map_err(Fault::internal)
    }
}

pub(super) fn parse(kind: &str, profile: &Profile, base: &Url, content: &str) -> Result<Profile> {
    if content.len() > 32 * 1024 {
        return Err(Fault::invalid("CLI 配置不能超过 32 KB。"));
    }
    // Do not echo parser diagnostics. User input can contain a misplaced API key.
    let doc: Value = if kind == "codex" {
        toml::from_str(content).map_err(|_| Fault::invalid("请检查 config.toml 的 TOML 格式。"))?
    } else {
        serde_json::from_str(content)
            .map_err(|_| Fault::invalid("请检查 settings.json 的 JSON 格式。"))?
    };
    let (model, effort, extra) = match kind {
        "codex" => (&doc["model"], doc["model_reasoning_effort"].as_str(), &doc),
        "claude" => (&doc["model"], doc["effortLevel"].as_str(), &doc["env"]),
        "gemini" => (&doc["model"]["name"], None, &doc["model"]),
        _ => return Err(unsupported()),
    };
    let mut draft = profile.clone();
    draft.model = model.as_str().unwrap_or_default().to_owned();
    draft.effort = effort.map(str::to_owned);
    draft.extras = extra_fields(kind)?
        .iter()
        .filter_map(|key| {
            extra
                .get(*key)
                .map(|value| ((*key).to_owned(), value.clone()))
        })
        .collect();
    // Compare the complete tree, including fixed auth and endpoint fields.
    // Changes to permissions, hooks, URLs, env variables etc. cannot pass through.
    if document(kind, &draft, base)? != doc {
        return Err(Fault::invalid(
            "只能编辑模型、推理强度和支持的可选字段。请在供应商列表切换服务。",
        ));
    }
    Ok(draft)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(kind: &str) -> Profile {
        Profile {
            service_id: "service-a".to_string(),
            model: "vendor/model:fast".to_string(),
            effort: (kind != "gemini").then(|| "high".to_string()),
            extras: Default::default(),
        }
    }

    #[test]
    fn cli_addresses_preserve_prefixes_and_cannot_embed_auth() -> anyhow::Result<()> {
        for (kind, path, expected) in [
            ("codex", "", "/v1"),
            ("codex", "/v1/", "/v1"),
            ("codex", "/proxy/v1/responses", "/proxy/v1"),
            ("claude", "/proxy/v1/messages/", "/proxy"),
            ("claude", "/proxy/v1", "/proxy"),
            ("gemini", "/proxy/v1beta/", "/proxy"),
            ("gemini", "/proxy/v1alpha/", "/proxy"),
            ("gemini", "/v1/models", ""),
            ("gemini", "/proxy%20path/v1", "/proxy%20path"),
        ] {
            let base = Url::parse(&format!("https://v1{path}"))?;
            assert_eq!(endpoint(kind, &base)?, format!("https://v1{expected}"));
        }
        for base in [
            "https://user:password@example.com/",
            "https://example.com/?key=test",
            "https://example.com/#fragment",
            "ftp://example.com/",
        ] {
            assert!(endpoint("codex", &Url::parse(base)?).is_err());
        }
        Ok(())
    }

    #[test]
    fn managed_files_round_trip_and_accept_scoped_edits() -> anyhow::Result<()> {
        let base = Url::parse("https://gateway.example/v1")?;
        for kind in ["codex", "claude", "gemini"] {
            let mut saved = profile(kind);
            match kind {
                "codex" => {
                    saved.extras.insert("service_tier".into(), json!("fast"));
                    saved
                        .extras
                        .insert("model_context_window".into(), json!(272000));
                }
                "claude" => {
                    saved
                        .extras
                        .insert(CLAUDE_ALIASES[1].into(), json!("sonnet-test"));
                }
                _ => {
                    saved.extras.insert("maxSessionTurns".into(), json!(-1));
                }
            }
            let content = render(kind, &saved, &base)?;
            assert!(parse(kind, &saved, &base, &content)? == saved);
            let edited = content.replace(&saved.model, "updated");
            let draft = parse(kind, &saved, &base, &edited)?;
            assert_eq!(draft.model, "updated");
            assert_eq!(draft.service_id, saved.service_id);
            assert_eq!(draft.extras, saved.extras);
            assert_eq!(draft.effort, saved.effort);
            let clear = render(kind, &profile(kind), &base)?;
            assert!(parse(kind, &saved, &base, &clear)?.extras.is_empty());
        }
        Ok(())
    }

    #[test]
    fn raw_files_cannot_change_endpoints_auth_or_execution() -> anyhow::Result<()> {
        let base = Url::parse("https://gateway.example/v1")?;
        let codex = profile("codex");
        let content = render("codex", &codex, &base)?;
        for changed in [
            content.replace("gateway.example", "other.example"),
            content.replace("SUBWAKE_CLI_API_KEY", "OTHER"),
            format!("{content}\n[mcp_servers.other]\ncommand = 'command'"),
            format!("notify = ['command']\n{content}"),
            format!("service_tier = 'invalid'\n{content}"),
            format!("model_context_window = -1\n{content}"),
        ] {
            assert!(parse("codex", &codex, &base, &changed).is_err());
        }
        for (kind, key, value) in [
            ("claude", "/env/ANTHROPIC_API_KEY", json!("not-a-key")),
            (
                "claude",
                "/env/ANTHROPIC_BASE_URL",
                json!("https://other.example"),
            ),
            (
                "claude",
                "/env/ANTHROPIC_DEFAULT_OPUS_MODEL",
                json!("../path"),
            ),
            ("claude", "/hooks", json!({})),
            (
                "gemini",
                "/security/auth/selectedType",
                json!("oauth-personal"),
            ),
            ("gemini", "/advanced/ignoreLocalEnv", json!(false)),
            ("gemini", "/model/maxSessionTurns", json!(-2)),
            ("gemini", "/model/maxSessionTurns", json!(1.5)),
        ] {
            let profile = profile(kind);
            let mut doc = document(kind, &profile, &base)?;
            let (path, field) = key.rsplit_once('/').unwrap();
            doc.pointer_mut(path).unwrap()[field] = value;
            assert!(parse(kind, &profile, &base, &doc.to_string()).is_err());
        }
        Ok(())
    }

    #[test]
    fn structured_edits_cannot_bypass_validation_or_leak_keys() -> anyhow::Result<()> {
        let base = Url::parse("https://gateway.example")?;
        for kind in ["codex", "claude", "gemini"] {
            let mut p = profile(kind);
            let secret = "sk-ant-this-is-not-a-real-secret";
            let error = parse(kind, &p, &base, secret).err().unwrap();
            assert!(!error.message.contains(secret));
            p.extras.insert("command".into(), json!("command"));
            assert!(render(kind, &p, &base).is_err());
            p.extras.clear();
            p.model = secret.to_string();
            assert!(render(kind, &p, &base).is_err());
            for candidate in [
                "--permission-mode",
                "/absolute",
                "C:/absolute",
                "prefix/../../../other",
            ] {
                p.model = candidate.to_string();
                assert!(render(kind, &p, &base).is_err());
            }
        }
        Ok(())
    }
}
