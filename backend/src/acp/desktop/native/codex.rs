//! The installed ChatGPT package ships the Codex App Server. Reading does
//! not load or resume a thread. Only an explicit turn starts a session lease.
use super::transport::Pipe;
use super::*;

use crate::acp::lifecycle::steer::CliProgress;

pub(crate) struct Server {
    pipe: Pipe,
    seq: u64,
}

pub(crate) struct Turn {
    server: Server,
    id: String,
}

// A CLI gateway may include full request details in errors. Only return
// allowlisted diagnostics; never surface provider bodies or auth values.
fn cli_failure(error: &Value) -> &'static str {
    let message = error["message"].as_str().unwrap_or_default();
    let limited = ["codexErrorInfo", "codex_error_info"].iter().any(|key| {
        error[*key].as_object().is_some_and(|info| {
            info.values().any(|reason| {
                reason["httpStatusCode"] == 429 || reason["http_status_code"] == 429
            })
        })
    });
    if message.contains("100 轮") {
        "Codex CLI 已达到 100 轮上限，请选择保留上下文重连。"
    } else if limited || message.contains("429 Too Many Requests")
        || message.contains("last status: 429") || message.contains("HTTP 429")
    {
        "Codex CLI 上游限流（HTTP 429），请稍后再试。重连无法解除限流。"
    } else {
        "Codex CLI 本轮未完成，请核对原会话和服务状态。"
    }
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
        let mut server = Self::initialize(pipe).await?;
        server.signed_in().await?;
        Ok(server)
    }

    async fn initialize(pipe: Pipe) -> Result<Self> {
        let mut server = Self { pipe, seq: 0 };
        server.call("initialize",json!({
            "clientInfo":{"name":"subwake","title":"Subwake","version":env!("CARGO_PKG_VERSION")},
            "capabilities":{"experimentalApi":true}
        })).await?;
        server
            .pipe
            .write(json!({"method":"initialized","params":{}}))
            .await?;
        Ok(server)
    }

    // This is a new, short-lived child of the configured CLI worker. Never
    // borrow the desktop reader, its environment or its account.
    pub(crate) async fn cli_thread(
        cmd: tokio::process::Command,
        sid: Option<&str>,
        mut params: Value,
    ) -> Result<(String, Turn)> {
        let mut server = Self::initialize(Pipe::from_command(cmd)?).await?;
        let method = if let Some(sid) = sid {
            params["threadId"] = json!(sid);
            params["excludeTurns"] = json!(true);
            "thread/resume"
        } else {
            "thread/start"
        };
        let provider = params["modelProvider"].clone();
        let sandbox = match params["sandbox"].as_str() {
            Some("read-only") => "readOnly",
            Some("workspace-write") => "workspaceWrite",
            Some("danger-full-access") => "dangerFullAccess",
            _ => return Err(unsupported()),
        };
        let reply = server.call(method, params).await?;
        let thread = reply["thread"]["id"].as_str().filter(|s| valid_id(s))
            .ok_or_else(unsupported)?;
        if sid.is_some_and(|id| id != thread)
            || (!provider.is_null() && reply["modelProvider"] != provider)
            || !(reply["sandbox"]["type"] == sandbox || reply["sandbox"]["type"] == "readOnly"
                || (sandbox == "dangerFullAccess" && reply["sandbox"]["type"] == "workspaceWrite"))
        {
            return Err(Fault::conflict("Codex CLI 会话、服务商或权限不一致，未发送消息。"));
        }
        Ok((thread.to_owned(), Turn { server, id: thread.to_owned() }))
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

    pub(super) async fn models(&mut self) -> Result<Vec<Value>> {
        let mut cursor = Value::Null;
        let mut rows = Vec::new();
        for _ in 0..6 {
            let r = self
                .call(
                    "model/list",
                    json!({"limit":100,"cursor":cursor,"includeHidden":false}),
                )
                .await?;
            rows.extend(crate::acp::choices::codex_rows(&r["data"]));
            if !r["nextCursor"].is_string() || r["nextCursor"] == cursor {
                break;
            }
            cursor = r["nextCursor"].clone();
        }
        Ok(rows)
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

fn turn_input(thread: &str, run: Option<&Run>, seq: Option<i64>, text: &str) -> Value {
    let key = run
        .map(|r| {
            let hash = crate::types::digest(format!("{}:{}:{seq:?}", r.id, r.steps).as_bytes());
            uuid::Uuid::parse_str(&hash[..32]).expect("SHA256 hex")
        })
        .unwrap_or_else(uuid::Uuid::new_v4);
    json!({"threadId":thread,"clientUserMessageId":key.to_string(),"input":[{"type":"text","text":text}]})
}

impl Turn {
    pub async fn send(
        self,
        text: &str,
        opts: &CliTurnOptions,
        store: &Store,
        run: Option<&Run>,
    ) -> Result<String> {
        self.send_inner(text, opts, store, run, None).await
    }

    pub(crate) async fn send_inner(
        mut self,
        text: &str,
        opts: &CliTurnOptions,
        store: &Store,
        run: Option<&Run>,
        mut cli: Option<&mut CliProgress<'_>>,
    ) -> Result<String> {
        let mut params = turn_input(&self.id, run, None, text);
        if let Some(model) = &opts.model_override {
            params["model"] = json!(model);
        }
        if let Some(effort) = &opts.effort_override {
            params["effort"] = json!(if effort == "ultra" { "max" } else { effort.as_str() });
        }
        let r = self.server.call("turn/start", params).await?;
        let id = r["turn"]["id"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or_else(uncertain)?;
        let mut final_text = String::new();
        let mut pending: Option<(u64, i64)> = None;
        let mut done = false;
        let mut steer = run.is_some();
        let mut tick = tokio::time::interval(Duration::from_millis(450));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            let event = tokio::select! {
                msg=self.server.pipe.read()=>msg?,
                _=async {
                    if let Some(c) = cli.as_ref() {
                        tokio::time::sleep_until(c.deadline).await
                    } else {
                        std::future::pending::<()>().await
                    }
                }=>return Err(Fault::conflict("Codex CLI 长时间未响应，请核对会话后再试。")),
                _=tick.tick(), if steer && pending.is_none() && !done=>{
                    if let Some(run)=run && let Some((seq,text))=store.pending_desktop_text(run).await? {
                        let mut params=turn_input(&self.id,Some(run),Some(seq),&text);
                        params["expectedTurnId"]=json!(id);
                        self.server.seq+=1;
                        pending=Some((self.server.seq,seq));
                        self.server.pipe.write(json!({"method":"turn/steer","id":self.server.seq,"params":params})).await?;
                    }
                    continue;
                }
            };
            if let (Some(key), Some(_)) = (event.get("id"), event.get("method")) {
                self.server.pipe.write(json!({"id":key,"error":{"code":-32601,"message":"Interactive requests are unavailable."}})).await?;
                continue;
            }
            if let Some((rpc, seq)) = pending
                && event["id"] == rpc
            {
                if !event["error"].is_null() {
                    // Only definitive non-delivery is safe to retry on the next turn.
                    // An internal error could arrive after the host accepted the input.
                    let error = &event["error"];
                    let reason = error["message"].as_str().unwrap_or_default();
                    if !matches!(error["code"].as_i64(), Some(-32601 | -32602))
                        && !reason.starts_with("expected active turn id ")
                        && !matches!(
                            reason,
                            "no active turn to steer"
                                | "cannot steer a review turn"
                                | "cannot steer a compact turn"
                        )
                    {
                        return Err(uncertain());
                    }
                    steer = false;
                } else if event["result"]["turnId"] == id {
                    // A delayed ACK must never consume a completed final reply.
                    if !done && let Some(c) = cli.as_mut() {
                        c.before_steer().await?;
                    }
                    store
                        .accept_desktop_text(run.ok_or_else(uncertain)?, seq)
                        .await?;
                } else {
                    return Err(uncertain());
                }
                pending = None;
                if done {
                    break;
                }
                continue;
            }
            let data = &event["params"];
            if data["threadId"] != self.id {
                continue;
            }
            if let Some(c) = cli.as_mut() && data["turnId"] == id {
                c.event(event["method"].as_str().unwrap_or_default(), data).await?;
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
                        if cli.is_some() {
                            return Err(Fault::upstream(cli_failure(&data["turn"]["error"])));
                        }
                        return Err(Fault::conflict(
                            "ChatGPT 已接收消息，但本轮未完成。请查看原会话。",
                        ));
                    }
                    done = true;
                    if pending.is_none() {
                        break;
                    }
                }
                _ => {}
            }
        }
        if let Some(c) = cli {
            return c.finish();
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
    fn cli_limit_is_clear_without_echoing_provider_details() {
        for error in [
            json!({"message":"exceeded retry limit, last status: 429 Too Many Requests (private)"}),
            json!({"codexErrorInfo":{"responseStreamDisconnected":{"httpStatusCode":429}}}),
            json!({"codex_error_info":{"other":{"http_status_code":429}}}),
        ] {
            assert!(cli_failure(&error).contains("429"));
            assert!(!cli_failure(&error).contains("private"));
        }
        assert!(cli_failure(&json!({"message":"当前会话已达 100 轮上限"})).contains("100 轮"));
        let msg = cli_failure(&json!({"message":"private unknown error 1429"}));
        assert!(!msg.contains("private") && !msg.contains("429"));
    }

    #[tokio::test]
    async fn steering_ack_after_completion_is_bound_to_the_exact_turn() -> anyhow::Result<()> {
        let Some(node) = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
            .map(|p| p.join(if cfg!(windows) { "node.exe" } else { "node" }))
            .find(|p| p.is_absolute() && p.is_file())
        else {
            // The desktop test runner ships Node. Rust-only builds may not have it.
            return Ok(());
        };
        let script = r#"
          const emit = obj => console.log(JSON.stringify(obj));
          let first;
          require("node:readline").createInterface({input:process.stdin}).on("line", line=>{
            const {id,method,params:p}=JSON.parse(line);
            if(method==="turn/start"){
              const expectedEffort = process.argv[1] === "active" ? "persistent" : "high";
              if(p.model!=="fixture" || p.effort!==expectedEffort || !p.clientUserMessageId) process.exit(1);
              first=p.clientUserMessageId;
              emit({id,result:{turn:{id:"active"}}});
            } else if(method==="turn/steer"){
              if(!first || p.expectedTurnId!=="active" || p.input[0].text!=="follow" ||
                 !p.clientUserMessageId || first===p.clientUserMessageId) process.exit(2);
              emit({method:"item/completed",params:{threadId:"thread",turnId:"active",
                    item:{type:"agentMessage",text:"complete"}}});
              emit({method:"turn/completed",params:{threadId:"thread",turn:{id:"active",status:"completed"}}});
              switch(process.argv[1]){
                case "closed": process.exit(0);
                case "rejected": return emit({id,error:{code:-32602,message:"no active turn to steer"}});
                case "unknown": return emit({id,error:{code:-32603,message:"internal error"}});
                default: emit({id,result:{turnId:process.argv[1]}});
              }
            } else if(method==="thread/unsubscribe") emit({id,result:{}});
          });
        "#;
        for (outcome, is_cli) in ["active", "other", "rejected", "unknown", "closed"]
            .into_iter().flat_map(|outcome| [(outcome, false), (outcome, true)]) {
            let (dir, store, run) = crate::store::desktop_steer_fixture().await?;
            let pipe = Pipe::spawn(&node, dir.path(), &["-e", script, outcome])?;
            let turn = Turn {
                server: Server { pipe, seq: 0 },
                id: "thread".into(),
            };
            let options = CliTurnOptions {
                model_override: Some("fixture".into()),
                effort_override: Some(if outcome == "active" { "persistent" } else { "high" }.into()),
                ..Default::default()
            };
            let mut live = is_cli.then(|| CliProgress::new(
                &store, &run, "chat:test", Duration::from_secs(5), "thread"
            ));
            let result = tokio::time::timeout(
                Duration::from_secs(8),
                turn.send_inner("original", &options, &store, Some(&run), live.as_mut()),
            )
            .await?;
            assert_eq!(
                result.is_ok(),
                matches!(outcome, "active" | "rejected"),
                "{outcome}: {result:?}"
            );
            if let Ok(text) = &result {
                assert_eq!(text, "complete");
            }
            assert_eq!(
                store.pending_desktop_text(&run).await?.is_none(),
                outcome == "active"
            );
        }
        Ok(())
    }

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
