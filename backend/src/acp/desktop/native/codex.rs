//! The installed ChatGPT package ships the Codex App Server. Reading does
//! not load or resume a thread. Only an explicit turn starts a session lease.
use super::transport::Pipe;
use super::*;

pub(super) struct Server {
    pipe: Pipe,
    seq: u64,
}

pub(crate) struct Turn {
    server: Server,
    id: String,
}

fn thread_ok(t: &Value) -> bool {
    t["id"].as_str().is_some_and(valid_id)
        && matches!(t["source"].as_str(), Some("vscode" | "appServer"))
        && !t["ephemeral"].as_bool().unwrap_or(false)
        && t["attachedToThreadId"].is_null()
}

fn state(t: &Value) -> &str {
    t["status"]["type"].as_str().unwrap_or("")
}

fn check_idle(t: &Value) -> Result<()> {
    if t["canAcceptDirectInput"] == false || !matches!(state(t), "idle" | "notLoaded") {
        return Err(Fault::conflict(
            "ChatGPT 暂不接受此会话的输入。请先处理原会话中正在运行或待确认的任务。",
        ));
    }
    Ok(())
}

fn session(t: &Value) -> Option<Value> {
    let id = t["id"].as_str()?;
    if !thread_ok(t) {
        return None;
    }
    let title = t["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| t["preview"].as_str())
        .unwrap_or_default();
    Some(json!({
        "title":compact_title(title), "command":key(GPT,id),
        "project_id":t["projectId"].as_str(), "cwd":t["cwd"].as_str(),
        "updated":t["updatedAt"].as_i64().map(|n|n.saturating_mul(1000)),
        "model":t["model"].as_str(), "busy":check_idle(t).is_err(),
    }))
}

fn visible_item(i: &Value) -> Option<Value> {
    match i["type"].as_str()? {
        "agentMessage" => message("assistant", i["text"].as_str()?),
        "userMessage" => {
            let text = i["content"]
                .as_array()?
                .iter()
                .filter(|b| b["type"] == "text")
                .filter_map(|b| b["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            message("user", &text)
        }
        _ => None,
    }
}

fn server_error(method: &str, error: &Value) -> Fault {
    // Server errors may include prompt text, local paths and HTTP headers.
    let msg = error["message"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if error["code"] == -32601 {
        return Fault::conflict("此版本的 ChatGPT App Server 缺少所需接口，请更新桌面应用。");
    }
    if method == "turn/start" {
        return not_sent("ChatGPT 后端拒绝启动本轮。请确认会话空闲且允许输入。");
    }
    if msg.contains("in use") || msg.contains("another app") || msg.contains("already active") {
        return busy();
    }
    if msg.contains("not found") || msg.contains("archived") {
        return missing();
    }
    Fault::conflict("ChatGPT App Server 未能打开该会话。请核对本机账号与会话状态。")
}

// Thread titles, probes and history are often requested together. Reuse an
// idle metadata connection briefly. Never cache a resumed thread, a partial
// response or a user's transcript. Cancellation drops the checked-out pipe.
const READER_IDLE: Duration = Duration::from_secs(30);
static READER: tokio::sync::Mutex<Option<Reader>> = tokio::sync::Mutex::const_new(None);

struct Reader {
    server: Server,
    signature: Profile,
    at: std::time::Instant,
}

#[derive(PartialEq)]
struct Profile {
    home: std::path::PathBuf,
    engine: std::path::PathBuf,
    settings: Option<std::time::SystemTime>,
    account: Option<std::time::SystemTime>,
}

impl Profile {
    fn current() -> Result<Self> {
        #[cfg(windows)]
        let engine = crate::acp::installed::codex_engine();
        #[cfg(not(windows))]
        let engine: Option<std::path::PathBuf> = None;
        let engine = engine
            .ok_or_else(|| Fault::conflict("未找到 ChatGPT Desktop 随附的 Codex App Server。"))?;
        let home = std::env::var_os("CODEX_HOME")
            .map(std::path::PathBuf::from)
            .or_else(|| {
                std::env::var_os("USERPROFILE").map(|h| std::path::PathBuf::from(h).join(".codex"))
            })
            .filter(|p| p.is_absolute())
            .ok_or_else(unsupported)?;
        let modified = |file: &str| {
            std::fs::metadata(home.join(file))
                .and_then(|m| m.modified())
                .ok()
        };
        Ok(Self {
            engine,
            settings: modified("config.toml"),
            account: modified("auth.json"),
            home,
        })
    }
}

pub(super) enum Browse<'a> {
    List(&'a Query),
    Lookup(&'a str),
    History(&'a str, &'a Query),
}

pub(super) async fn browse(request: Browse<'_>) -> Result<Value> {
    let mut slot = READER.lock().await;
    let signature = Profile::current()?;
    let mut server = Server::checkout(&mut slot, &signature).await?;
    let result = match request {
        Browse::List(query) => server.list(query).await,
        Browse::Lookup(id) => server.lookup(id).await,
        Browse::History(id, query) => server.messages(id, query).await,
    }?;
    let at = std::time::Instant::now();
    *slot = Some(Reader {
        server,
        signature,
        at,
    });
    tokio::spawn(async move {
        tokio::time::sleep(READER_IDLE).await;
        let mut slot = READER.lock().await;
        if slot.as_ref().is_some_and(|s| s.at == at) {
            slot.take();
        }
    });
    Ok(result)
}

impl Server {
    async fn checkout(slot: &mut Option<Reader>, profile: &Profile) -> Result<Self> {
        if let Some(mut cached) = slot.take()
            && cached.signature == *profile
            && cached.at.elapsed() < READER_IDLE
            && matches!(
                tokio::time::timeout(Duration::from_secs(2), cached.server.signed_in()).await,
                Ok(Ok(()))
            )
        {
            return Ok(cached.server);
        }
        let exe = &profile.engine;
        let pipe = Pipe::spawn(
            exe,
            exe.parent().ok_or_else(unsupported)?,
            &["app-server", "--listen", "stdio://"],
        )?;
        let mut server = Self { pipe, seq: 0 };
        server.call("initialize",json!({
            "clientInfo":{"name":"subwake","title":"Subwake","version":env!("CARGO_PKG_VERSION")},
            "capabilities":{"experimentalApi":true}
        })).await?;
        server
            .pipe
            .write(json!({"method":"initialized","params":{}}))
            .await?;
        server.signed_in().await?;
        Ok(server)
    }

    pub async fn connect() -> Result<Self> {
        // A send gets exclusive ownership. A resumed connection is never
        // returned to the reader pool and never blocks another thread's turn.
        let mut spare = READER.lock().await.take();
        Self::checkout(&mut spare, &Profile::current()?).await
    }

    async fn signed_in(&mut self) -> Result<()> {
        let account = self
            .call("account/read", json!({"refreshToken":false}))
            .await?;
        if account["account"]["type"] != "chatgpt" {
            return Err(Fault::conflict(
                "请先在 ChatGPT Desktop 的 Codex 模式登录 ChatGPT 账号。",
            ));
        }
        Ok(())
    }

    async fn read(&mut self) -> Result<Value> {
        loop {
            let m = self.pipe.read().await?;
            // No implicit approvals on a desktop user's behalf. This connection
            // has no UI for server-initiated tools, auth or permission requests.
            if let (Some(id), Some(_)) = (m.get("id"), m.get("method")) {
                self.pipe.write(json!({"id":id,"error":{"code":-32601,"message":"Interactive requests are unavailable on this connection."}})).await?;
                continue;
            }
            return Ok(m);
        }
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        self.seq += 1;
        self.pipe
            .write(json!({"method":method,"id":self.seq,"params":params}))
            .await?;
        loop {
            let mut r = self.read().await?;
            if r["id"].as_u64() != Some(self.seq) {
                continue;
            }
            if !r["error"].is_null() {
                return Err(server_error(method, &r["error"]));
            }
            return Ok(r["result"].take());
        }
    }

    async fn threads(&mut self, query: &Query, target: Option<&str>) -> Result<Value> {
        // This is a title picker. A full rollout repair can take minutes on
        // installations with large histories, particularly on each search.
        let mut p = json!({"limit":PAGE,"currentAccountOnly":true,"archived":false,"useStateDbOnly":true,
            "modelProviders":[], "sourceKinds":["vscode","appServer"]});
        if let Some(id) = target {
            p["includedThreadIds"] = json!([id]);
        }
        if let Some(c) = &query.cursor {
            p["cursor"] = json!(c);
        }
        if let Some(s) = query
            .search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            p["searchTerm"] = json!(s);
        }
        self.call("thread/list", p).await
    }

    async fn projects(&mut self) -> Result<Vec<Value>> {
        let mut projects = Vec::new();
        let mut cursor = Value::Null;
        loop {
            let r = self
                .call("project/list", json!({"limit":100, "cursor":cursor}))
                .await?;
            for project in r["data"].as_array().ok_or_else(unsupported)? {
                let Some(id) = project["id"].as_str() else {
                    continue;
                };
                projects.push(json!({
                    "id":id, "name":project["name"].as_str(),
                    "roots":project["roots"].as_array().into_iter().flatten()
                       .filter_map(|r| r["path"].as_str()).collect::<Vec<_>>(),
                }));
            }
            if r["nextCursor"].as_str().is_none_or(str::is_empty) {
                break;
            }
            if cursor == r["nextCursor"] || projects.len() >= 10000 {
                return Err(unsupported());
            }
            cursor = r["nextCursor"].clone();
        }
        Ok(projects)
    }

    pub async fn list(&mut self, query: &Query) -> Result<Value> {
        let r = self.threads(query, None).await?;
        let items: Vec<_> = r["data"]
            .as_array()
            .ok_or_else(unsupported)?
            .iter()
            .filter_map(session)
            .collect();
        let projects = if query.cursor.is_none() {
            self.projects().await.unwrap_or_default()
        } else {
            vec![]
        };
        Ok(json!({"items":items,"next_cursor":r["nextCursor"].as_str(), "projects":projects}))
    }

    pub async fn lookup(&mut self, id: &str) -> Result<Value> {
        // Scope reads and sends to a visible, non-archived thread of this login.
        let mut r = self.threads(&Query::default(), Some(id)).await?;
        r["data"]
            .as_array_mut()
            .and_then(|rows| rows.iter_mut().find(|t| t["id"] == id && thread_ok(t)))
            .map(Value::take)
            .ok_or_else(missing)
    }

    pub async fn messages(&mut self, id: &str, query: &Query) -> Result<Value> {
        let row = self.lookup(id).await?;
        let mut cursor = query.cursor.clone();
        let mut items = Vec::new();
        // Skip tool-only pages. Only public messages cross the renderer boundary.
        for _ in 0..4 {
            let r = self
                .call(
                    "thread/items/list",
                    json!({"threadId":id,"sortDirection":"desc",
                "limit":HISTORY,"cursor":cursor}),
                )
                .await?;
            items.extend(
                r["data"]
                    .as_array()
                    .ok_or_else(unsupported)?
                    .iter()
                    .filter_map(|v| visible_item(&v["item"])),
            );
            let next = r["nextCursor"].as_str().map(str::to_owned);
            if next == cursor {
                cursor = None;
                break;
            }
            cursor = next;
            if cursor.is_none() || !items.is_empty() {
                break;
            }
        }
        items.reverse();
        Ok(history(items, state(&row) == "active", cursor))
    }

    pub async fn start(mut self, cwd: &std::path::Path) -> Result<(String, Turn)> {
        let mut params = json!({"cwd":cwd,"ephemeral":false});
        let projects = self.projects().await.unwrap_or_default();
        if let Some(project) = projects.iter().find(|p| {
            p["roots"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .any(|s| super::same_root(cwd, s))
        }) {
            params["projectId"] = project["id"].clone();
        }
        let created = self.call("thread/start", params).await?;
        let id = created["thread"]["id"]
            .as_str()
            .filter(|s| valid_id(s))
            .ok_or_else(unsupported)?
            .to_owned();
        Ok((id.clone(), Turn { server: self, id }))
    }

    pub async fn prepare(mut self, id: &str) -> Result<Turn> {
        let row = self.lookup(id).await?;
        check_idle(&row)?;
        let mut args = json!({"threadId":id,"excludeTurns":true});
        if let Some(model) = row["model"].as_str().filter(|v| !v.is_empty()) {
            args["model"] = json!(model);
        }
        let active = self.call("thread/resume", args).await?;
        if active["thread"]["id"] != id {
            return Err(missing());
        }
        check_idle(&active["thread"])?;
        Ok(Turn {
            server: self,
            id: id.into(),
        })
    }
}

impl Turn {
    pub async fn send(mut self, text: &str) -> Result<String> {
        let r = self
            .server
            .call(
                "turn/start",
                json!({
                    "threadId":self.id,"clientUserMessageId":uuid::Uuid::new_v4().to_string(),
                    "input":[{"type":"text","text":text}]
                }),
            )
            .await?;
        let id = r["turn"]["id"].as_str().ok_or_else(uncertain)?;
        let mut final_text = String::new();
        loop {
            let event = self.server.read().await?;
            let data = &event["params"];
            if data["threadId"] != self.id {
                continue;
            }
            match event["method"].as_str() {
                Some("item/completed")
                    if data["turnId"] == id && data["item"]["type"] == "agentMessage" =>
                {
                    let i = &data["item"];
                    if i["phase"] != "commentary"
                        && let Some(s) = i["text"].as_str().filter(|s| !s.trim().is_empty())
                    {
                        final_text = s.to_owned();
                    }
                }
                Some("turn/completed") if data["turn"]["id"] == id => {
                    if data["turn"]["status"] != "completed" {
                        return Err(Fault::conflict(
                            "ChatGPT 已接收消息，但本轮未完成。请查看原会话。",
                        ));
                    }
                    break;
                }
                _ => {}
            }
        }
        if final_text.is_empty() {
            return Err(uncertain());
        }
        // Release the subscription before returning control to the desktop.
        let _ = tokio::time::timeout(
            Duration::from_secs(2),
            self.server
                .call("thread/unsubscribe", json!({"threadId":self.id})),
        )
        .await;
        Ok(final_text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_transcript_only() {
        let id = uuid::Uuid::new_v4().to_string();
        let mut row = json!({"id":id,"source":"vscode","name":"Example","status":{"type":"idle"}});
        assert_eq!(session(&row).unwrap()["busy"], false);
        row["canAcceptDirectInput"] = json!(false);
        assert!(check_idle(&row).is_err());
        row["source"] = json!("subAgent");
        assert!(session(&row).is_none());
        for kind in ["reasoning", "mcpToolCall", "commandExecution"] {
            assert!(visible_item(&json!({"type":kind,"text":"not public"})).is_none());
        }
        assert_eq!(
            visible_item(&json!({"type":"userMessage","content":[
            {"type":"text","text":"ok"},{"type":"image","url":"not text"}]}))
            .unwrap()["text"],
            "ok"
        );
    }
}
