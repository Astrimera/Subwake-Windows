use super::*;
use crate::supervisor::Rejection;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use tokio::task::JoinSet;

impl Coordinator {
    pub async fn settings(
        &self,
        runtime: &Supervisor,
        identifier: &str,
        body: &Value,
    ) -> Result<Value> {
        let lock = self.mutex(identifier).await;
        let pause_only = body.as_object().is_some_and(|fields| {
            fields
                .keys()
                .all(|key| matches!(key.as_str(), "session_id" | "paused"))
        });
        let _guard = if pause_only {
            None
        } else {
            Some(lock.lock().await)
        };
        let mut session = self.session(identifier).await?;
        let mut changes = serde_json::Map::new();
        let mut options = serde_json::Map::new();
        for name in NATIVE_SETTINGS {
            if let Some(setting) = body.get(name) {
                options.insert(name.into(), setting.clone());
            }
        }
        if let Some(value) = body.get("task_intensity") {
            ensure!(
                value.as_str().and_then(intensity).is_some(),
                "请选择有效的任务强度"
            );
        }
        for name in ["pinned", "paused"] {
            if let Some(value) = body.get(name) {
                ensure!(value.is_boolean(), "设置需要是布尔值");
            }
        }
        let title = body
            .get("title")
            .map(|value| {
                value
                    .as_str()
                    .map(str::trim)
                    .filter(|title| (1..=120).contains(&title.chars().count()))
                    .context("会话名称需要包含 1 至 120 个字符")
            })
            .transpose()?;
        if let Some(cwd) = options.get_mut("cwd") {
            if session["scope"] == "global" {
                *cwd = session["cwd"].clone();
            } else {
                *cwd = json!(directory(cwd.as_str().context("项目路径无效")?)?);
            }
        }
        ensure!(
            !options
                .get("permissions")
                .is_some_and(|value| !value.is_null())
                || !options
                    .get("sandboxPolicy")
                    .is_some_and(|value| !value.is_null()),
            "权限配置需要选择一种原生表示"
        );
        if body.get("model").is_some() || body.get("effort").is_some() {
            let choice = body
                .get("model")
                .unwrap_or(&session["model"])
                .as_str()
                .filter(|model| !model.is_empty());
            let find = |models: &[Value]| {
                models
                    .iter()
                    .find(|model| choice.map_or(model["isDefault"] == true, |id| model["id"] == id))
                    .cloned()
            };
            let model = match find(&runtime.models().await) {
                Some(model) => model,
                None => find(&runtime.refresh_models().await?).with_context(|| {
                    format!("当前后端的模型列表没有 {}", choice.unwrap_or("默认模型"))
                })?,
            };
            if body.get("model").is_some() {
                changes.insert("model".into(), model["id"].clone());
            }
            if let Some(effort) = body.get("effort") {
                let effort = effort
                    .as_str()
                    .filter(|value| !value.is_empty())
                    .or(model["defaultReasoningEffort"].as_str());
                let supported = items(&model["supportedReasoningEfforts"]);
                if let Some(effort) = effort {
                    ensure!(
                        supported.is_empty()
                            || supported
                                .iter()
                                .any(|preset| preset["reasoningEffort"] == effort
                                    || preset["effort"] == effort),
                        "该模型不支持所选思考等级"
                    );
                }
                changes.insert("effort".into(), json!(effort));
            }
        }
        if !session["thread_id"].is_null()
            && (title.is_some() || !changes.is_empty() || !options.is_empty())
        {
            session = self.load_thread(runtime, session).await?;
            let thread_id = str_field(&session, "thread_id");
            if let Some(title) = title {
                runtime
                    .rpc(
                        "thread/name/set",
                        json!({"threadId":thread_id,"name":format!("CodeY · {title}")}),
                    )
                    .await?;
            }
            if !changes.is_empty() || !options.is_empty() {
                let mut parameters = Value::Object(options.clone());
                merge(&mut parameters, changes.clone());
                parameters["threadId"] = json!(thread_id);
                runtime
                    .rpc("thread/settings/update", parameters.clone())
                    .await?;
                let threads = runtime.threads().await;
                if let Some(current) = threads.get(thread_id)
                    && current["turn"]["status"] == "inProgress"
                {
                    let mut live = json!({"threadId":thread_id,"turnId":current["turn"]["id"]});
                    for name in ["model", "effort", "serviceTier", "approvalsReviewer"] {
                        if let Some(value) = parameters.get(name) {
                            live[name] = value.clone();
                        }
                    }
                    if live.as_object().is_some_and(|fields| fields.len() > 2)
                        && let Err(error) = runtime.rpc("turn/settings/update", live).await
                        && !turn_race(&error)
                    {
                        return Err(error);
                    }
                }
            }
        }
        let mut tx = self.db.begin().await?;
        if let Some(title) = title {
            sqlx::query("UPDATE sessions SET title=? WHERE id=?")
                .bind(title)
                .bind(identifier)
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query("UPDATE sessions SET task_intensity=coalesce(?,task_intensity),
            pinned=coalesce(?,pinned),paused=coalesce(?,paused),
            model=CASE WHEN ? THEN ? ELSE model END,effort=CASE WHEN ? THEN ? ELSE effort END WHERE id=?")
            .bind(body["task_intensity"].as_str()).bind(body["pinned"].as_bool()).bind(body["paused"].as_bool())
            .bind(changes.contains_key("model")).bind(changes.get("model").and_then(Value::as_str))
            .bind(changes.contains_key("effort")).bind(changes.get("effort").and_then(Value::as_str))
            .bind(identifier).execute(&mut *tx).await?;
        if !options.is_empty() {
            let mut stored = decoded(&session, "options");
            if options.contains_key("sandboxPolicy") || options.contains_key("permissions") {
                let current = stored.as_object_mut().context("已存权限设置格式无效")?;
                current.remove("permissions");
                current.remove("sandboxPolicy");
            }
            merge(&mut stored, options);
            sqlx::query("UPDATE sessions SET options=?,cwd=? WHERE id=?")
                .bind(stored.to_string())
                .bind(stored["cwd"].as_str().unwrap_or(str_field(&session, "cwd")))
                .bind(identifier)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        self.touch();
        if body["paused"] == true {
            let live = self.session(identifier).await?;
            if !live["turn_id"].is_null()
                && let Err(error) = runtime
                    .rpc(
                        "turn/interrupt",
                        json!({"threadId":live["thread_id"],"turnId":live["turn_id"]}),
                    )
                    .await
                && !turn_race(&error)
            {
                return Err(error);
            }
        }
        Ok(json!({"ok":true}))
    }

    async fn load_thread(&self, runtime: &Supervisor, session: Value) -> Result<Value> {
        let identifier = str_field(&session, "id");
        let run = runtime.run_id().await;
        if self.loaded.lock().await.get(identifier) == Some(&run) {
            return Ok(session);
        }
        let desktop = runtime.project.join("desktop");
        let mut prompt = tokio::fs::read_to_string(desktop.join("coordinator_prompt.md")).await?;
        if session["scope"] == "global" {
            prompt.push('\n');
            prompt.push_str(
                &tokio::fs::read_to_string(desktop.join("global_coordinator_prompt.md")).await?,
            );
        }
        let reference_dir = desktop
            .join("references")
            .to_string_lossy()
            .replace('\\', "/");
        let prompt = prompt.replace("{reference_dir}", &reference_dir);
        let result = if let Some(thread_id) = session["thread_id"].as_str() {
            if let Some(owned) = runtime.threads().await.get(thread_id) {
                json!({"thread":owned})
            } else {
                runtime
                    .rpc(
                        "thread/resume",
                        json!({"threadId":thread_id,"developerInstructions":prompt}),
                    )
                    .await?
            }
        } else {
            let mut args = json!({"cwd":session["cwd"],"developerInstructions":prompt,"dynamicTools":[crate::reference::tool()]});
            if !session["model"].is_null() {
                args["model"] = session["model"].clone();
            }
            runtime.rpc("thread/start", args).await?
        };
        let thread = key(&result["thread"], "id")?;
        {
            let mut tx = self.db.begin().await?;
            sqlx::query(
                "UPDATE sessions SET thread_id=?,model=coalesce(model,?),error=NULL WHERE id=?",
            )
            .bind(&thread)
            .bind(
                result["model"]
                    .as_str()
                    .or(result["thread"]["model"].as_str()),
            )
            .bind(identifier)
            .execute(&mut *tx)
            .await?;
            sqlx::query("INSERT INTO agents(thread_id,session_id,data) VALUES(?,?,?) ON CONFLICT(thread_id) DO NOTHING")
                .bind(&thread).bind(identifier).bind(json!({"thread_id":thread,"name":"CodeY","cwd":session["cwd"],
                    "model":result["model"],"runtime_instance":run,"status":"idle"}).to_string()).execute(&mut *tx).await?;
            tx.commit().await?;
        }
        runtime.rpc("thread/name/set", json!({"threadId":thread,"name":format!("CodeY · {}", str_field(&session,"title"))})).await?;
        let mut options = decoded(&session, "options");
        if options
            .as_object()
            .is_some_and(|options| !options.is_empty())
        {
            options["threadId"] = json!(thread);
            runtime.rpc("thread/settings/update", options).await?;
        }
        ensure!(runtime.run_id().await == run, "CodeY 后端正在恢复");
        self.loaded.lock().await.insert(identifier.into(), run);
        self.touch();
        self.session(identifier).await
    }

    pub async fn dispatch_loop(self: Arc<Self>, runtime: Arc<Supervisor>) {
        let mut jobs: JoinSet<(String, Result<()>)> = JoinSet::new();
        let mut dispatching = HashSet::new();
        let mut next_attempt = HashMap::new();
        let mut tick = tokio::time::interval(Duration::from_millis(350));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut next_progress = 0.0;
        loop {
            tokio::select! {
                _ = runtime.stop.cancelled() => return,
                Some(result) = jobs.join_next(), if !jobs.is_empty() => {
                    if let Ok((session, result)) = result {
                        dispatching.remove(&session);
                        let delay = if result.is_ok() {1.0} else {5.0};
                        next_attempt.insert(session, now()+delay);
                    }
                }
                _ = tick.tick() => {},
            }
            if runtime.ready().await {
                if now() > next_progress {
                    let _ = self.worker_progress(&runtime).await;
                    next_progress = now() + 10.0;
                }
                if jobs.len() >= 8 {
                    continue;
                }
                let run = runtime.run_id().await;
                let candidates = sqlx::query("SELECT id,
                    EXISTS(SELECT 1 FROM inbox WHERE session_id=s.id AND status IN ('queued','uncertain')) AS pending
                    FROM sessions s WHERE paused=0 AND (pending=1 OR (thread_id IS NOT NULL AND (
                    status IN ('model','tool','waiting_agents','waiting_user','inProgress')
                    OR EXISTS(SELECT 1 FROM agents WHERE agents.session_id=s.id
                        AND json_extract(data,'$.status') IN ('model','tool','waiting_agents','waiting_user','inProgress')))))
                    ORDER BY updated DESC").fetch_all(&self.db).await.unwrap_or_default();
                let loaded = self.loaded.lock().await;
                for candidate in candidates {
                    let identifier: String = candidate.get(0);
                    let pending: bool = candidate.get(1);
                    if jobs.len() >= 8 {
                        break;
                    }
                    if (!pending && loaded.get(&identifier) == Some(&run))
                        || dispatching.contains(&identifier)
                        || next_attempt
                            .get(&identifier)
                            .is_some_and(|time| *time > now())
                    {
                        continue;
                    }
                    dispatching.insert(identifier.clone());
                    let coordinator = self.clone();
                    let runtime = runtime.clone();
                    jobs.spawn(async move {
                        let result = coordinator.deliver(&runtime, &identifier).await;
                        if let Err(error) = &result {
                            let _ = sqlx::query("UPDATE sessions SET error=? WHERE id=?")
                                .bind(error.to_string())
                                .bind(&identifier)
                                .execute(&coordinator.db)
                                .await;
                            coordinator.touch();
                        }
                        (identifier, result)
                    });
                }
            }
        }
    }

    async fn deliver(&self, runtime: &Supervisor, identifier: &str) -> Result<()> {
        let lock = self.mutex(identifier).await;
        let _serial = lock.lock().await;
        let session = self.session(identifier).await?;
        if session["paused"] == 1 {
            return Ok(());
        }
        let run = runtime.run_id().await;
        let recovering = self.loaded.lock().await.get(identifier) != Some(&run) && session["thread_id"].is_string()
            && (active(str_field(&session,"status")) || sqlx::query_scalar::<_,i64>("SELECT EXISTS(SELECT 1 FROM agents
                WHERE session_id=? AND json_extract(data,'$.status') IN ('model','tool','waiting_agents','waiting_user','inProgress'))")
                .bind(identifier).fetch_one(&self.db).await? != 0);
        let session = self.load_thread(runtime, session).await?;
        let thread_id = key(&session, "thread_id")?;
        if recovering
            && !runtime
                .threads()
                .await
                .get(&thread_id)
                .is_some_and(|thread| thread["turn"]["status"] == "inProgress")
        {
            sqlx::query("INSERT OR IGNORE INTO inbox(id,session_id,kind,text,created) VALUES(?,?,'worker',?,?)")
                .bind(format!("recovery:{run}:{identifier}")).bind(identifier).bind(RECOVERY_MESSAGE).bind(now())
                .execute(&self.db).await?;
            self.touch();
        }
        let jobs = sqlx::query("SELECT * FROM inbox WHERE session_id=? AND status IN ('queued','uncertain') ORDER BY created")
            .bind(identifier).fetch_all(&self.db).await?;
        for job in jobs.into_iter().map(row) {
            if runtime.stop.is_cancelled() || self.session(identifier).await?["paused"] == 1 {
                break;
            }
            let job_id = key(&job, "id")?;
            if job["status"] == "uncertain" {
                let history = runtime
                    .rpc(
                        "thread/read",
                        json!({"threadId":thread_id,"includeTurns":true}),
                    )
                    .await?;
                if receipt(&history, &job_id) {
                    self.set_delivery(identifier, &job_id, "delivered", None)
                        .await?;
                    continue;
                }
                if job["generation"] == run {
                    break;
                }
            }
            let params = match self
                .delivery_params(runtime, &session, &job, &thread_id)
                .await
            {
                Ok(params) => params,
                Err(error) => {
                    self.set_delivery(identifier, &job_id, "error", Some(&error.to_string()))
                        .await?;
                    continue;
                }
            };
            let thread = runtime
                .threads()
                .await
                .remove(&thread_id)
                .unwrap_or(Value::Null);
            let mut params = params;
            let method = if thread["turn"]["status"] == "inProgress" {
                params["expectedTurnId"] = thread["turn"]["id"].clone();
                "turn/steer"
            } else {
                merge(
                    &mut params,
                    decoded(&session, "options")
                        .as_object()
                        .cloned()
                        .unwrap_or_default(),
                );
                for name in ["model", "effort"] {
                    if !session[name].is_null() {
                        params[name] = session[name].clone();
                    }
                }
                if let Some(plugins) = decoded(&job, "context").get("disabledPluginIds") {
                    params["disabledPluginIds"] = plugins.clone();
                }
                "turn/start"
            };
            sqlx::query("UPDATE inbox SET status='dispatching',generation=? WHERE id=?")
                .bind(&run)
                .bind(&job_id)
                .execute(&self.db)
                .await?;
            match runtime.rpc(method, params).await {
                Ok(_) => {
                    self.set_delivery(identifier, &job_id, "delivered", None)
                        .await?
                }
                Err(error) if method == "turn/steer" && turn_race(&error) => {
                    self.set_delivery(identifier, &job_id, "queued", None)
                        .await?;
                    break;
                }
                Err(error) => {
                    let status = if error.is::<Rejection>() {
                        "error"
                    } else {
                        "uncertain"
                    };
                    self.set_delivery(identifier, &job_id, status, Some(&error.to_string()))
                        .await?;
                    if status == "uncertain" {
                        break;
                    }
                }
            }
        }
        Ok(())
    }

    async fn set_delivery(
        &self,
        session: &str,
        identifier: &str,
        status: &str,
        error: Option<&str>,
    ) -> Result<()> {
        let mut tx = self.db.begin().await?;
        let revision = self.next_revision();
        sqlx::query("UPDATE inbox SET status=?,error=? WHERE id=?")
            .bind(status)
            .bind(error)
            .bind(identifier)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE messages SET status=?,updated_revision=? WHERE id=?")
            .bind(if status == "error" { "failed" } else { status })
            .bind(revision)
            .bind(identifier)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE sessions SET error=? WHERE id=?")
            .bind(error)
            .bind(session)
            .execute(&mut *tx)
            .await?;
        if let Some(error) = error {
            observe::event(&mut tx, session, "error", error).await?;
        }
        tx.commit().await?;
        self.publish(revision);
        Ok(())
    }

    async fn delivery_params(
        &self,
        runtime: &Supervisor,
        session: &Value,
        job: &Value,
        thread: &str,
    ) -> Result<Value> {
        let native = decoded(job, "context");
        let identifier = str_field(job, "id");
        let message = str_field(job, "text");
        let marker = format!("[CodeY message {identifier}]");
        let mut input = Vec::new();
        let format_text = |text: String| json!({"type":"text","text":text,"text_elements":[]});
        if job["kind"] == "worker" {
            input.push(format_text(format!("[CodeY worker event {identifier}]\nExecution status data\n{message}\nReview results and acceptance checks. Update the user or request follow-up work.")));
        } else if items(&native["input"]).is_empty() {
            input.push(format_text(format!("{marker}\n{message}")));
        } else {
            input.push(format_text(marker));
            input.extend(items(&native["input"]).iter().cloned());
        }
        let mut extra = composer_context(&native);
        let connected = matches!(runtime.account().await.as_deref(), Ok("chatgpt" | "apiKey"));
        let models = runtime.preference_models(connected).await?;
        let catalog: Vec<_> = models
            .iter()
            .map(|model| {
                json!({"model_id":model["id"],"provider_model_id":model["model"],
            "name":model["name"],"reasoning_efforts":model["efforts"]})
            })
            .collect();
        let mut ranked = Vec::new();
        for (rank, choice) in self.preferences().await?.iter().enumerate() {
            if let Some(model) = models
                .iter()
                .find(|model| model["id"].as_str() == choice.as_deref())
            {
                ranked.push(json!({"rank":rank+1,"model_id":model["id"],"provider_model_id":model["model"]}));
            }
        }
        extra["codey_available_models"] = json!({"kind":"application","value":format!(
            "Current connected CodeY routes for delegation: {}. Use exact model_id and listed effort. Use codey.list_models to refresh.",json!(catalog))});
        extra["codey_model_preferences"] = json!({"kind":"application","value":format!(
            "User model preferences by rank (1 is highest): {}. Apply when routes are comparably suited. Explicit model selections take priority.",json!(ranked))});
        let strength = native["taskIntensity"]
            .as_str()
            .unwrap_or(str_field(session, "task_intensity"));
        extra["codey_task_intensity"] = json!({"kind":"application","value":format!(
            "User-selected task intensity: {}. Apply to analysis, execution and verification. Consult the CodeY model reference for delegation. This is separate from the coordinator's reasoning effort.",
            intensity(strength).unwrap_or("Standard (标准)"))});
        for attachment in items(&native["attachments"]) {
            let identity = format!("{:x}", Sha256::digest(attachment.to_string().as_bytes()));
            runtime
                .rpc(
                    "thread/attachment/add",
                    json!({"threadId":thread,"attachmentType":"codey-file",
                "identityKey":identity,"payload":attachment}),
                )
                .await?;
        }
        Ok(
            json!({"threadId":thread,"input":input,"clientUserMessageId":identifier,"additionalContext":extra}),
        )
    }
}

fn merge(target: &mut Value, extra: serde_json::Map<String, Value>) {
    if let Some(target) = target.as_object_mut() {
        target.extend(extra);
    }
}

pub(crate) fn turn_race(error: &anyhow::Error) -> bool {
    let message = error.to_string().to_lowercase();
    error.is::<Rejection>()
        && ["no active turn", "expected active turn id"]
            .iter()
            .any(|part| message.contains(part))
}
