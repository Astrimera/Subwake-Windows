//! Model selections belong to one chat and one harness. They must never be
//! resolved through Subwake's own provider registry or applied to other chats.
use super::{
    AcpWorker, CliTurnOptions,
    adapters::{EffectiveProtocol, check_cli_model, effective_protocol, supports_cli_model},
    desktop::native,
};
use crate::error::{Fault, Result};
use serde_json::{Value, json};

pub(crate) fn valid_model(m: &str) -> bool {
    !m.is_empty()
        && m.len() < 180
        && !m.starts_with('-')
        && m.chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_./:[]@+".contains(c))
}

pub(super) fn levels(kind: &str) -> &'static [&'static str] {
    match kind {
        "chatgpt-desktop" | "codex" => &[
            "none",
            "minimal",
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
            "persistent",
        ],
        "claude" | "claude-desktop" | "antigravity" | "antigravity-desktop" => {
            &["low", "medium", "high", "xhigh", "max"]
        }
        "opencode" => &["minimal", "low", "medium", "high", "max"],
        _ => &[],
    }
}
pub(crate) fn validate(kind: &str, model: Option<&str>, effort: Option<&str>) -> Result<()> {
    if !super::desktop::is_kind(kind) {
        check_cli_model(kind, model)?;
    }
    if model.is_some_and(|s| !valid_model(s)) {
        return Err(Fault::invalid("外部模型标识无效。"));
    }
    if kind == "antigravity-desktop" && model.is_some_and(|s| !s.starts_with("MODEL_")) {
        return Err(Fault::invalid("请选择 Antigravity 返回的桌面模型。"));
    }
    if effort.is_some_and(|e| !levels(kind).contains(&e) && !(matches!(kind, "codex" | "chatgpt-desktop") && e == "ultra")) {
        return Err(Fault::invalid("该外部代理不支持指定的推理强度。"));
    }
    Ok(())
}

pub(super) fn cli_args(worker: &AcpWorker, opts: &CliTurnOptions) -> Result<Vec<String>> {
    let mut args = worker.parsed_args();
    let effort = opts.effort_override.as_deref().map(|e| if worker.kind == "codex" && e == "ultra" { "max" } else { e });
    let model = opts.model_override.as_deref();
    validate(&worker.kind, model, effort)?;
    // Keep unrelated user flags (especially permissions) intact.
    if matches!(
        worker.kind.as_str(),
        "codex" | "claude" | "antigravity" | "opencode" | "gemini"
    ) {
        let mut out = vec![];
        let mut it = args.into_iter().peekable();
        while let Some(x) = it.next() {
            if x == "--" {
                out.push(x);
                out.extend(it);
                break;
            }
            if model.is_some() && (x == "--model" || x == "-m")
                || effort.is_some() && (x == "--effort" || x == "--variant")
                || effort.is_some()
                    && worker.kind == "codex"
                    && (x == "-c" || x == "--config")
                    && it.peek().is_some_and(|v| {
                        v.split('=').next().unwrap_or("").trim() == "model_reasoning_effort"
                    })
            {
                it.next();
                continue;
            }
            if model.is_some() && (x.starts_with("--model=") || x.starts_with("-m="))
                || effort.is_some()
                    && (x.starts_with("--effort=")
                        || x.starts_with("--variant=")
                        || x.starts_with("--config=model_reasoning_effort="))
            {
                continue;
            }
            out.push(x);
        }
        args = out;
    }
    if let Some(level) = effort {
        let pair = match worker.kind.as_str() {
            "codex" => [
                "-c".to_owned(),
                format!("model_reasoning_effort=\"{level}\""),
            ],
            "opencode" => ["--variant".to_owned(), level.to_owned()],
            "claude" | "antigravity" => ["--effort".to_owned(), level.to_owned()],
            _ => return Err(Fault::invalid("该 CLI 未提供推理强度选项。")),
        };
        args.splice(0..0, pair);
    }
    Ok(args)
}

async fn cache_models(worker: &AcpWorker) -> Vec<Value> {
    let env = worker.parsed_env();
    let home = env
        .get("CODEX_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("CODEX_HOME").map(Into::into))
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .map(|p| std::path::PathBuf::from(p).join(".codex"))
        });
    let Some(path) = home.map(|h| h.join("models_cache.json")) else {
        return vec![];
    };
    if !path.is_absolute()
        || !tokio::fs::metadata(&path)
            .await
            .is_ok_and(|m| m.len() <= 16 * 1024 * 1024)
    {
        return vec![];
    }
    let Ok(data) = tokio::fs::read(path).await else {
        return vec![];
    };
    let Ok(v) = serde_json::from_slice::<Value>(&data) else {
        return vec![];
    };
    codex_rows(&v["models"])
}
pub(crate) fn codex_rows(v: &Value) -> Vec<Value> {
    v.as_array().into_iter().flatten().filter_map(|m|{
   if m["hidden"]==true || m["visibility"]=="hide" {return None;}
   let id=m["slug"].as_str().or_else(||m["id"].as_str()).or_else(||m["model"].as_str()).filter(|s|valid_model(s))?;
   let choices=m["supportedReasoningEfforts"].as_array().or_else(||m["supported_reasoning_levels"].as_array());
   let canonical = |e| if e == "ultra" { "max" } else { e };
   let mut seen = std::collections::HashSet::new();
   let efforts:Vec<_>=choices.into_iter().flatten().filter_map(|v|v["reasoningEffort"].as_str().or_else(||v["effort"].as_str()).or_else(||v.as_str()))
     .map(canonical).filter(|s|levels("codex").contains(s) && seen.insert(*s)).collect();
   Some(json!({"id":id,"label":m["displayName"].as_str().or_else(||m["display_name"].as_str()).unwrap_or(id),
    "efforts":efforts,"default_effort":m["defaultReasoningEffort"].as_str().or_else(||m["default_reasoning_level"].as_str()).map(canonical)}))
 }).take(256).collect()
}
pub(crate) async fn catalog(worker: &AcpWorker) -> Result<Value> {
    let kind = worker.kind.as_str();
    let mut source = "configured";
    let proto = effective_protocol(kind, &worker.protocol);
    let supported = match proto {
        EffectiveProtocol::Desktop => {
            native::is_app(kind, &worker.command) || native::is_target(&worker.command)
        }
        EffectiveProtocol::Acp => false,
        EffectiveProtocol::Cli => supports_cli_model(kind)
            && !matches!(kind, "iflow" | "crush" | "roocode" | "openhands"),
    };
    let mut items = if !supported {
        vec![]
    } else {
        match kind {
            "chatgpt-desktop" | "antigravity-desktop" => {
                source = "desktop";
                native::models(kind).await?
            }
            "codex" => {
                source = "cache";
                cache_models(worker).await
            }
            "claude" | "claude-desktop" => {
                source = "aliases";
                ["sonnet","opus","haiku"].into_iter().map(|name|json!({"id":name,"label":name,"efforts":if name=="haiku"{&[][..]}else{levels(kind)}})).collect()
            }
            _ => vec![],
        }
    };
    if let Some(id) = worker
        .model
        .as_deref()
        .filter(|v| supported && valid_model(v))
        && !items.iter().any(|m| m["id"] == id)
    {
        items.insert(0, json!({"id":id,"label":id,"efforts":levels(kind)}));
    }
    Ok(
        json!({"items":items,"source":source,"supported":supported,"custom":supported && kind!="antigravity-desktop",
  "efforts":if supported && kind!="antigravity-desktop" {levels(kind)}else{&[][..]},"default_model":worker.model.as_deref().filter(|_| supported)}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn amp_rejects_overrides_and_allows_clearing_legacy_default() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let store = crate::store::Store::open(dunce::canonicalize(tmp.path())?).await?;
        let worker = store.save_acp_worker(serde_json::from_value(json!({
            "kind":"amp","name":"Fixture","command":"offline","protocol":"cli"
        }))?).await?;
        assert!(validate("amp", Some("selected"), None).is_err());
        assert!(validate("amp", None, None).is_ok());
        assert!(validate("claude", Some("sonnet"), None).is_ok());
        assert!(store.update_acp_worker(&worker.id,
            serde_json::from_value(json!({"model":"selected"}))?).await.is_err());
        sqlx::query("UPDATE acp_workers SET model='legacy' WHERE id=?")
            .bind(&worker.id).execute(&store.pool).await?;
        let legacy = store.acp_worker(&worker.id).await?;
        let menu = catalog(&legacy).await?;
        assert_eq!(menu["supported"], false);
        assert_eq!(menu["custom"], false);
        assert!(menu["default_model"].is_null());
        assert_eq!(menu["items"], json!([]));
        let cleared = store.update_acp_worker(&worker.id,
            serde_json::from_value(json!({"model":""}))?).await?;
        assert!(cleared.model.is_none());
        Ok(())
    }

    #[test]
    fn separate_menus() {
        let rows = codex_rows(
            &json!([{"id":"a","supportedReasoningEfforts":[{"reasoningEffort":"high"}]},
    {"slug":"b","supported_reasoning_levels":[{"effort":"low"}]},{"slug":"c","visibility":"hide"}]),
        );
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["efforts"], json!(["high"]));
        assert_eq!(rows[1]["efforts"], json!(["low"]));
        assert!(validate("codex", Some("--foo"), None).is_err());
        assert!(validate("claude", Some("opus"), Some("ultra")).is_err());
    }
}
