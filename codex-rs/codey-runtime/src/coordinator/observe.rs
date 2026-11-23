use super::*;
use crate::read_json;

pub(super) async fn event(
    tx: &mut SqliteConnection,
    session: &str,
    kind: &str,
    text: &str,
) -> Result<()> {
    sqlx::query("INSERT INTO events(session_id,kind,text,created) VALUES(?,?,?,?)")
        .bind(session)
        .bind(kind)
        .bind(text)
        .bind(now())
        .execute(tx)
        .await?;
    Ok(())
}

pub(super) async fn register_reply(
    tx: &mut SqliteConnection,
    session: &str,
    message: &str,
) -> Result<()> {
    let record = sqlx::query(
        "SELECT role,text FROM messages WHERE id=? AND session_id=? AND status<>'streaming'
        AND notification_sequence=0 AND trim(text)<>'' AND role IN ('assistant','progress')",
    )
    .bind(message)
    .bind(session)
    .fetch_optional(&mut *tx)
    .await?
    .map(row);
    let Some(record) = record else {
        return Ok(());
    };
    let sequence: i64 = sqlx::query_scalar(
        "UPDATE sessions SET message_sequence=message_sequence+1
        WHERE id=? RETURNING message_sequence",
    )
    .bind(session)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query("UPDATE messages SET notification_sequence=? WHERE id=?")
        .bind(sequence)
        .bind(message)
        .execute(&mut *tx)
        .await?;
    if record["role"] == "assistant" {
        let source_title: String = sqlx::query_scalar("SELECT title FROM sessions WHERE id=?")
            .bind(session)
            .fetch_one(&mut *tx)
            .await?;
        let body = str_field(&record, "text");
        let start = body
            .char_indices()
            .rev()
            .nth(23_999)
            .map_or(0, |(index, _)| index);
        let report = json!({"source_session_id":session,"source_title":source_title,"message_id":message,"text":&body[start..]});
        sqlx::query(
            "INSERT OR IGNORE INTO inbox(id,session_id,kind,text,created)
            SELECT ?,parent_id,'worker',?,? FROM session_links WHERE child_id=?",
        )
        .bind(format!("session-report:{session}:{message}"))
        .bind(report.to_string())
        .bind(now())
        .bind(session)
        .execute(&mut *tx)
        .await?;
    }
    Ok(())
}

async fn save_agent(tx: &mut SqliteConnection, session: &str, agent: &Value) -> Result<()> {
    sqlx::query(
        "INSERT INTO agents(thread_id,session_id,parent_id,data) VALUES(?,?,?,?)
        ON CONFLICT(thread_id) DO UPDATE SET data=excluded.data,parent_id=excluded.parent_id",
    )
    .bind(str_field(agent, "thread_id"))
    .bind(session)
    .bind(agent["parentThreadId"].as_str())
    .bind(agent.to_string())
    .execute(tx)
    .await?;
    Ok(())
}

impl Coordinator {
    pub async fn observe(
        &self,
        runtime: &Supervisor,
        method: &str,
        params: &Value,
        native_id: Option<&Value>,
    ) -> Result<()> {
        if !matches!(
            method,
            "thread/started"
                | "thread/name/updated"
                | "turn/started"
                | "turn/completed"
                | "item/agentMessage/delta"
                | "item/started"
                | "item/completed"
                | "error"
                | "serverRequest/resolved"
        ) && !method.contains("requestApproval")
            && !method.ends_with("requestUserInput")
        {
            return Ok(());
        }
        let thread = &params["thread"];
        let Some(thread_id) = params["threadId"].as_str().or(thread["id"].as_str()) else {
            return Ok(());
        };
        let run = runtime.run_id().await;
        let mut tx = self.db.begin().await?;
        let root: Option<String> = sqlx::query_scalar("SELECT id FROM sessions WHERE thread_id=?")
            .bind(thread_id)
            .fetch_optional(&mut *tx)
            .await?;
        let member = sqlx::query("SELECT session_id,data FROM agents WHERE thread_id=?")
            .bind(thread_id)
            .fetch_optional(&mut *tx)
            .await?
            .map(row);
        let parent = thread["parentThreadId"].as_str();
        let session = if let Some(root) = root.clone() {
            Some(root)
        } else if let Some(member) = &member {
            member["session_id"].as_str().map(str::to_owned)
        } else if let Some(parent) = parent {
            sqlx::query_scalar("SELECT session_id FROM agents WHERE thread_id=?")
                .bind(parent)
                .fetch_optional(&mut *tx)
                .await?
        } else {
            None
        };
        let Some(session) = session else {
            return Ok(());
        };
        let revision = self.next_revision();
        let mut agent = member
            .as_ref()
            .map_or_else(|| json!({}), |member| decoded(member, "data"));
        agent["thread_id"] = json!(thread_id);
        agent["runtime_instance"] = json!(run);
        for field in [
            "name",
            "model",
            "reasoningEffort",
            "cwd",
            "parentThreadId",
            "agentRole",
            "agentPath",
        ] {
            if let Some(value) = thread.get(field) {
                agent[field] = value.clone();
            }
        }
        let role = if root.is_some() {
            "assistant"
        } else {
            "worker"
        };
        match method {
            "turn/started" => {
                let turn_id = key(&params["turn"], "id")?;
                agent["status"] = json!("model");
                agent["turn_id"] = json!(turn_id);
                if root.is_some() {
                    sqlx::query(
                        "UPDATE sessions SET status='model',turn_id=?,error=NULL WHERE id=?",
                    )
                    .bind(turn_id)
                    .bind(&session)
                    .execute(&mut *tx)
                    .await?;
                }
            }
            "turn/completed" => {
                let turn = &params["turn"];
                let status = str_field(turn, "status");
                let error = turn["error"]["message"].as_str().or(turn["error"].as_str());
                agent["status"] = json!(status);
                agent["turn_id"] = turn["id"].clone();
                agent["error"] = json!(error);
                sqlx::query("UPDATE requests SET resolved=1 WHERE session_id=? AND resolved=0 AND json_extract(params,'$.threadId')=?")
                    .bind(&session).bind(thread_id).execute(&mut *tx).await?;
                let streaming: Vec<String> = sqlx::query_scalar(
                    "UPDATE messages SET status=?,updated_revision=? WHERE thread_id=?
                    AND status='streaming' RETURNING id",
                )
                .bind(status)
                .bind(revision)
                .bind(thread_id)
                .fetch_all(&mut *tx)
                .await?;
                for identifier in streaming {
                    register_reply(&mut tx, &session, &identifier).await?;
                }
                if root.is_some() {
                    sqlx::query("UPDATE sessions SET status=?,turn_id=NULL,error=? WHERE id=?")
                        .bind(status)
                        .bind(error)
                        .bind(&session)
                        .execute(&mut *tx)
                        .await?;
                } else {
                    let identifier = format!("worker:{thread_id}:{}", str_field(turn, "id"));
                    let payload = json!({"agent":thread_id,"status":status,"error":turn["error"]});
                    sqlx::query("INSERT OR IGNORE INTO inbox(id,session_id,kind,text,created) VALUES(?,?,'worker',?,?)")
                        .bind(identifier).bind(&session).bind(payload.to_string()).bind(now()).execute(&mut *tx).await?;
                }
                event(
                    &mut tx,
                    &session,
                    "turn_completed",
                    &format!(
                        "{} · {status}",
                        agent["name"].as_str().unwrap_or(if root.is_some() {
                            "协调代理"
                        } else {
                            "执行代理"
                        })
                    ),
                )
                .await?;
            }
            "item/agentMessage/delta" => {
                let identifier = format!("{thread_id}:{}", key(params, "itemId")?);
                sqlx::query("INSERT INTO messages(id,session_id,thread_id,role,text,status,created,updated_revision)
                    VALUES(?,?,?,?,?,'streaming',?,?) ON CONFLICT(id) DO UPDATE SET text=text||excluded.text,updated_revision=excluded.updated_revision
                    WHERE messages.status='streaming'")
                    .bind(identifier).bind(&session).bind(thread_id).bind(role).bind(str_field(params,"delta"))
                    .bind(now()).bind(revision).execute(&mut *tx).await?;
            }
            "item/started" | "item/completed" => {
                let item = &params["item"];
                let complete = method == "item/completed";
                match str_field(item, "type") {
                    "subAgentActivity" if item["kind"] == "started" => {
                        let child_id = key(item, "agentThreadId")?;
                        let stored: Option<String> =
                            sqlx::query_scalar("SELECT data FROM agents WHERE thread_id=?")
                                .bind(&child_id)
                                .fetch_optional(&mut *tx)
                                .await?;
                        let mut child: Value = stored
                            .as_deref()
                            .and_then(|value| serde_json::from_str(value).ok())
                            .unwrap_or_else(|| json!({"thread_id":child_id,"status":"model"}));
                        child["parentThreadId"] = json!(thread_id);
                        child["runtime_instance"] = json!(run);
                        for (from, to) in [
                            ("agentPath", "name"),
                            ("model", "model"),
                            ("reasoningEffort", "reasoningEffort"),
                        ] {
                            if let Some(value) = item.get(from).filter(|value| !value.is_null()) {
                                child[to] = value.clone();
                            }
                        }
                        if child["task_summary"].is_null()
                            && let Ok(id) = uuid::Uuid::parse_str(&child_id)
                            && let Ok(record) = read_json(
                                &self
                                    .directory
                                    .join("agent-assignments")
                                    .join(format!("{id}.json")),
                            )
                            && let Some(summary) = record["task_summary"].as_str()
                        {
                            child["task_summary"] = json!(excerpt(summary));
                        }
                        save_agent(&mut tx, &session, &child).await?;
                        if !complete {
                            let name = child["name"].as_str().unwrap_or(&child_id);
                            event(
                                &mut tx,
                                &session,
                                "agent_dispatched",
                                &format!("已派发 {name}"),
                            )
                            .await?;
                        }
                    }
                    "agentMessage" => {
                        let identifier = format!("{thread_id}:{}", key(item, "id")?);
                        let status = if complete { "completed" } else { "streaming" };
                        sqlx::query("INSERT INTO messages(id,session_id,thread_id,role,text,status,created,phase,updated_revision)
                            VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET text=excluded.text,status=excluded.status,updated_revision=excluded.updated_revision,
                            phase=coalesce(excluded.phase,messages.phase) WHERE messages.status='streaming' OR excluded.status='completed'")
                            .bind(&identifier).bind(&session).bind(thread_id).bind(role).bind(str_field(item,"text"))
                            .bind(status).bind(now()).bind(item["phase"].as_str()).bind(revision).execute(&mut *tx).await?;
                        if complete {
                            register_reply(&mut tx, &session, &identifier).await?;
                        }
                    }
                    "reasoning" if root.is_none() && complete => {
                        let summary = excerpt(
                            &items(&item["summary"])
                                .iter()
                                .filter_map(Value::as_str)
                                .collect::<Vec<_>>()
                                .join("\n\n"),
                        );
                        if !summary.is_empty() {
                            agent["reasoning_summary"] = json!(summary);
                        }
                    }
                    "reasoning" | "userMessage" | "subAgentActivity" => {}
                    "" => {}
                    kind => {
                        let activity = item["command"]
                            .as_str()
                            .or(item["tool"].as_str())
                            .unwrap_or(kind);
                        agent["activity"] = json!(activity);
                        if complete {
                            let label: String = activity.chars().take(500).collect();
                            event(&mut tx, &session, "tool_completed", &label).await?;
                            if let Some(prompt) = item["prompt"].as_str() {
                                event(&mut tx, &session, "assignment", prompt).await?;
                            }
                        }
                    }
                }
            }
            "serverRequest/resolved" => {
                sqlx::query("UPDATE requests SET resolved=1 WHERE native_id=? AND generation=?")
                    .bind(params["requestId"].to_string())
                    .bind(&run)
                    .execute(&mut *tx)
                    .await?;
            }
            "error" => {
                if params["willRetry"] == true {
                    agent["retrying"] = json!(true);
                    agent["retry_error"] = params["error"]["message"].clone();
                } else {
                    agent["error"] = params["error"]["message"].clone();
                }
            }
            _ if (method.contains("requestApproval") || method.ends_with("requestUserInput"))
                && native_id.is_some() =>
            {
                let native_id = native_id.expect("request id").to_string();
                let identifier = format!("{run}:{native_id}");
                sqlx::query("INSERT OR IGNORE INTO requests(id,session_id,generation,native_id,method,params) VALUES(?,?,?,?,?,?)")
                    .bind(identifier).bind(&session).bind(&run).bind(native_id).bind(method).bind(params.to_string())
                    .execute(&mut *tx).await?;
                agent["status"] = json!("waiting_user");
            }
            _ => {}
        }
        save_agent(&mut tx, &session, &agent).await?;
        tx.commit().await?;
        self.publish(revision);
        Ok(())
    }

    pub(super) async fn worker_progress(&self, runtime: &Supervisor) -> Result<()> {
        let threads = runtime.threads().await;
        let time = now();
        let mut workers: HashMap<String, Vec<(f64, bool)>> = HashMap::new();
        for (thread, session) in sqlx::query_as::<_, (String, String)>(
            "SELECT a.thread_id,a.session_id FROM agents a
            JOIN sessions s ON s.id=a.session_id WHERE a.thread_id<>s.thread_id AND s.paused=0",
        )
        .fetch_all(&self.db)
        .await?
        {
            if let Some(current) = threads.get(&thread)
                && current["turn"]["status"] == "inProgress"
                && let Some(started) = current["started_at"].as_f64()
            {
                workers
                    .entry(session)
                    .or_default()
                    .push((started / 1000.0, current["status"] == "waiting_user"));
            }
        }
        for (session, worker) in workers {
            let started = worker
                .iter()
                .map(|(start, _)| *start)
                .fold(f64::INFINITY, f64::min);
            if time - started < 600.0 {
                continue;
            }
            let mut tx = self.db.begin().await?;
            let previous: Option<f64> = sqlx::query_scalar(
                "SELECT max(created) FROM messages WHERE session_id=? AND role='progress'",
            )
            .bind(&session)
            .fetch_one(&mut *tx)
            .await?;
            if previous.is_some_and(|previous| time - previous < 600.0) {
                continue;
            }
            let waiting = worker.iter().filter(|(_, waiting)| *waiting).count();
            let finished: i64 = sqlx::query_scalar("SELECT count(DISTINCT json_extract(text,'$.agent')) FROM inbox
                WHERE session_id=? AND kind='worker' AND created>? AND json_valid(text) AND json_extract(text,'$.status')='completed'")
                .bind(&session).bind(started.max(previous.unwrap_or(started))).fetch_one(&mut *tx).await?;
            let mut stages = Vec::new();
            if finished > 0 {
                stages.push(format!("{finished} 个子代理已完成一轮"));
            }
            if worker.len() > waiting {
                stages.push(format!("{} 个子代理仍在处理", worker.len() - waiting));
            }
            if waiting > 0 {
                stages.push(format!("{waiting} 个子代理等待你确认或回复"));
            }
            let minutes = ((time - started) / 60.0) as u64;
            let text = format!("子代理任务已持续 {minutes} 分钟，{}。", stages.join("，"));
            let identifier = id();
            let revision = self.next_revision();
            sqlx::query("INSERT INTO messages(id,session_id,role,text,status,created,updated_revision) VALUES(?,?,'progress',?,'completed',?,?)")
                .bind(&identifier).bind(&session).bind(text).bind(time).bind(revision).execute(&mut *tx).await?;
            register_reply(&mut tx, &session, &identifier).await?;
            tx.commit().await?;
            self.publish(revision);
        }
        Ok(())
    }
}
