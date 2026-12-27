//! Interactive turns for the external Codex CLI. The worker retains ownership
//! of model transport, credentials, sandbox, and its on-disk thread.
use super::*;
use std::path::{Path, PathBuf};
use tokio::time::Instant;

pub(super) fn params(
    worker: &AcpWorker,
    run: &Run,
    cwd: &Path,
    opts: &CliTurnOptions,
    full: bool,
    model: Option<&str>,
) -> Option<Value> {
    if worker.kind != "codex"
        || !run.model_id.starts_with("cli:codex")
        || run.task_id.is_some()
        || run.wakeup_cause.is_some()
        || !matches!(
            Path::new(&worker.command)
                .file_name()?
                .to_str()?
                .to_ascii_lowercase()
                .as_str(),
            "codex" | "codex.exe" | "codex.cmd"
        )
    {
        return None;
    }
    let mut params = json!({"cwd":cwd, "approvalPolicy":"never",
        "sandbox":if opts.read_only {"read-only"} else if full {"danger-full-access"} else {"workspace-write"}});
    if let Some(model) = model {
        params["model"] = json!(model);
    }
    let args = worker.parsed_args();
    let name = match args.as_slice() {
        [] => return Some(params),
        [key, name] if key == "-p" || key == "--profile" => name.as_str(),
        [flag] => flag.strip_prefix("--profile=")?,
        _ => return None, // never silently ignore a custom exec flag
    };
    let env = worker.parsed_env();
    let home = env.get("CODEX_HOME").map(PathBuf::from).or_else(|| {
        let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        env.get(key)
            .map(PathBuf::from)
            .or_else(|| std::env::var_os(key).map(PathBuf::from))
            .map(|p| p.join(".codex"))
    })?;
    let profile = load_provider(&home, name)?;
    params["modelProvider"] = profile["model_provider"].clone();
    params["config"] = profile;
    Some(params)
}

// app-server has no -p. Only translate a provider-only profile over the
// child's private stdio. Complex profiles and static secrets stay on exec.
fn load_provider(home: &Path, name: &str) -> Option<Value> {
    if !home.is_absolute()
        || name.is_empty()
        || name.len() > 80
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    let path = home.join(format!("{name}.config.toml"));
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > 65536 {
        return None;
    }
    let v: Value = toml::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    if v.as_object()?.keys().any(|k| {
        !matches!(
            k.as_str(),
            "model_provider"
                | "model"
                | "model_reasoning_effort"
                | "service_tier"
                | "model_providers"
        )
    }) {
        return None;
    }
    let key = v["model_provider"].as_str()?;
    let providers = v["model_providers"].as_object()?;
    if providers.len() != 1
        || providers.get(key)?.as_object()?.keys().any(|k| {
            !matches!(
                k.as_str(),
                "name"
                    | "base_url"
                    | "wire_api"
                    | "env_key"
                    | "auth"
                    | "requires_openai_auth"
                    | "supports_websockets"
                    | "request_max_retries"
                    | "stream_max_retries"
                    | "stream_idle_timeout_ms"
            )
        })
    {
        return None;
    }
    Some(v)
}

// An app-server thread is indexed as a desktop conversation even though the
// originator is Subwake. Give standalone API profiles their own durable store.
// Never copy auth.json, replace a user-selected home or move imported threads.
pub(super) struct PrivateHome(PathBuf);

impl PrivateHome {
    pub(super) fn select(
        root: &Path,
        worker_id: &str,
        env: &std::collections::BTreeMap<String, String>,
        params: &Value,
        sid: Option<&str>,
    ) -> Result<Option<Self>> {
        if env.keys().any(|k| k.eq_ignore_ascii_case("CODEX_HOME")) {
            return Ok(None);
        }
        let Some(provider) = params["modelProvider"].as_str() else {
            return Ok(None);
        };
        let spec = &params["config"]["model_providers"][provider];
        if spec["requires_openai_auth"] == true
            || (!spec["env_key"].is_string() && !spec["auth"]["command"].is_string())
        {
            return Ok(None);
        }
        let key = crate::types::digest(format!("{worker_id}\0{provider}").as_bytes());
        let home = Self(root.join("cli").join("codex").join(&key[..24]));
        if let Some(sid) = sid {
            // Existing exec sessions must still resume in their original home.
            if !home.marker(sid).try_exists().map_err(Fault::internal)? {
                return Ok(None);
            }
        }
        std::fs::create_dir_all(home.0.join("subwake-threads")).map_err(Fault::internal)?;
        Ok(Some(home))
    }

    fn marker(&self, sid: &str) -> PathBuf {
        self.0.join("subwake-threads").join(crate::types::digest(sid.as_bytes()))
    }

    pub(super) fn apply(&self, cmd: &mut tokio::process::Command) {
        cmd.env("CODEX_HOME", &self.0).env_remove("CODEX_SQLITE_HOME");
    }

    pub(super) fn remember(&self, sid: &str) -> Result<()> {
        // Only an opaque marker. Codex owns the actual session and index.
        std::fs::File::options().write(true).create_new(true).open(self.marker(sid))
            .map(|_| ())
            .map_err(Fault::internal)
    }
}

pub(crate) struct CliProgress<'a> {
    store: &'a Store,
    run: &'a Run,
    task: &'a str,
    idle: Duration,
    pub(crate) deadline: Instant,
    bubble: Option<(i64, String)>,
    final_answer: bool,
}
impl<'a> CliProgress<'a> {
    pub(crate) fn new(
        store: &'a Store,
        run: &'a Run,
        task: &'a str,
        idle: Duration,
        sid: &str,
    ) -> Self {
        let c = Self {
            store,
            run,
            task,
            idle,
            deadline: Instant::now() + idle,
            bubble: None,
            final_answer: false,
        };
        c.status(Some("已连接 CLI 会话，正在分析请求…"), Some(sid), "");
        c
    }
    fn status(&self, activity: Option<&str>, sid: Option<&str>, text: &str) {
        if let Some(snap) = self
            .store
            .cli_runtime
            .update_turn(self.task, activity, sid, text)
            && activity.is_some()
        {
            emit_cli_status_event(self.store, Some(self.run), &snap, "running", None);
        }
    }
    pub(crate) async fn flush(&mut self) -> Result<()> {
        if let Some((at, text)) = self.bubble.take() {
            self.store.append_cli_progress(self.run, text, at).await?;
            self.store.emit_ephemeral(
                self.run,
                "model.delta",
                json!({"step":self.run.steps+1,"reset":true}),
            );
        }
        Ok(())
    }
    pub(crate) async fn before_steer(&mut self) -> Result<()> {
        if !self.final_answer {
            self.flush().await?;
        }
        self.deadline = Instant::now() + self.idle;
        self.status(Some("已接收补充指令"), None, "");
        Ok(())
    }
    pub(crate) fn finish(&mut self) -> Result<String> {
        self.bubble
            .take()
            .map(|(_, s)| s)
            .ok_or_else(|| Fault::conflict("Codex CLI 未返回可显示的回复，请核对原会话。"))
    }
    pub(crate) async fn event(&mut self, method: &str, data: &Value) -> Result<()> {
        self.deadline = Instant::now() + self.idle;
        let item = &data["item"];
        let kind = item["type"].as_str().unwrap_or_default();
        match (method, kind) {
            ("item/completed", "agentMessage") => {
                if let Some(text) = item["text"].as_str().filter(|t| !t.trim().is_empty()) {
                    self.flush().await?;
                    self.final_answer = item["phase"] == "final_answer";
                    self.bubble = Some((now(), text.to_owned()));
                    self.status(Some("正在回复…"), None, text);
                    self.store.emit_ephemeral(
                        self.run,
                        "model.delta",
                        json!({"step":self.run.steps+1,"text":text}),
                    );
                }
            }
            (
                "item/started",
                "commandExecution"
                | "fileChange"
                | "mcpToolCall"
                | "webSearch"
                | "dynamicToolCall"
                | "collabAgentToolCall",
            ) => {
                let activity = match kind {
                    "commandExecution" => format!(
                        "执行命令: {}",
                        item["command"]
                            .as_str()
                            .unwrap_or_default()
                            .chars()
                            .take(160)
                            .collect::<String>()
                    ),
                    "fileChange" => "正在修改文件".into(),
                    "webSearch" => "正在搜索".into(),
                    _ => "正在调用工具".into(),
                };
                let activity = crate::store::secret_history::scrub_inline_secrets(&activity)
                    .unwrap_or(activity);
                self.status(Some(&activity), None, "");
                self.store.emit_ephemeral(
                    self.run,
                    "model.reasoning",
                    json!({"step":self.run.steps+1,"text":format!("\n• [Codex CLI] {activity}\n")}),
                );
            }
            (
                "item/completed",
                "commandExecution"
                | "fileChange"
                | "mcpToolCall"
                | "webSearch"
                | "dynamicToolCall"
                | "collabAgentToolCall",
            ) => self.status(Some("正在分析结果…"), None, ""),
            _ => self.status(None, None, ""),
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn separate_codex_history_keeps_imports_and_explicit_homes_intact() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let mut env = std::collections::BTreeMap::new();
        let params = json!({"modelProvider":"api","config":{"model_providers":{"api":{
            "env_key":"LOCAL_TEST_KEY"
        }}}});
        let select = |worker: &str, env: &_, params: &Value, sid: Option<&str>| {
            PrivateHome::select(dir.path(), worker, env, params, sid)
        };
        assert!(select("a", &env, &params, Some("old"))?.is_none());
        let first = select("a", &env, &params, None)?.unwrap();
        first.remember("fresh")?;
        assert_eq!(select("a", &env, &params, Some("fresh"))?.unwrap().0, first.0);
        assert!(select("a", &env, &params, Some("old"))?.is_none());
        assert!(select("b", &env, &params, Some("fresh"))?.is_none());
        assert!(select("a", &env, &json!({}), None)?.is_none());
        let mut signed_in = params.clone();
        signed_in["config"]["model_providers"]["api"]["requires_openai_auth"] = json!(true);
        assert!(select("a", &env, &signed_in, None)?.is_none());
        env.insert("CODEX_HOME".into(), "other".into());
        assert!(select("a", &env, &params, None)?.is_none());
        Ok(())
    }

    #[test]
    fn profile_is_scoped_and_does_not_strip_custom_settings() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("local.config.toml");
        let cfg = "model_provider='test'\n[model_providers.test]\nname='test'\nenv_key='LOCAL_TEST_KEY'\n";
        std::fs::write(&file, cfg).unwrap();
        assert_eq!(
            load_provider(dir.path(), "local").unwrap()["model_provider"],
            "test"
        );
        assert!(load_provider(dir.path(), "../local").is_none());
        for extra in ["experimental_bearer_token='dummy'", "[features]\nfoo=true"] {
            std::fs::write(&file, format!("{cfg}{extra}")).unwrap();
            assert!(load_provider(dir.path(), "local").is_none());
        }
    }
}
