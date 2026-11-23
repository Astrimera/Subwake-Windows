use crate::coordinator::{composer_context, receipt, request_result};
use crate::supervisor::{Rejection, Supervisor};
use crate::{database, id, items, key, now, read_json, str_field};
use anyhow::{Context, Result, ensure};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, Semaphore, watch};
use uuid::Uuid;

const SOURCES: &[&str] = &[
    "cli",
    "vscode",
    "exec",
    "appServer",
    "subAgent",
    "subAgentReview",
    "subAgentCompact",
    "subAgentThreadSpawn",
    "subAgentOther",
    "unknown",
];
pub const HISTORY_RPC: &[&str] = &[
    "thread/read",
    "thread/resume",
    "thread/unarchive",
    "thread/items/list",
    "thread/loaded/list",
    "thread/turns/list",
    "thread/attachment/add",
    "turn/start",
    "model/list",
];

type SearchResult = Option<std::result::Result<Value, String>>;

#[derive(Default, Serialize, Deserialize)]
struct SearchPage {
    cursor: Option<String>,
    done: bool,
    #[serde(default)]
    pending: bool,
    buffer: VecDeque<Value>,
}

#[derive(Serialize, Deserialize)]
struct Search {
    query: String,
    project: String,
    search_id: String,
    archived: bool,
    seen: HashSet<String>,
    streams: HashMap<String, SearchPage>,
    project_paths: Option<Vec<String>>,
}

#[derive(Clone)]
struct Peer {
    origin: Url,
    token: String,
}

impl Peer {
    fn read(path: &Path) -> Result<Self> {
        let value = read_json(path)?;
        let url = Url::parse(&key(&value, "url")?)?;
        ensure!(
            url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.username().is_empty()
                && url.password().is_none()
                && url.port().is_some(),
            "历史对话后端地址无效"
        );
        let mut origin = url.clone();
        origin.set_path("/");
        origin.set_fragment(None);
        origin.set_query(None);
        let token = url
            .fragment()
            .filter(|value| !value.is_empty())
            .context("历史对话后端地址无效")?;
        Ok(Self {
            origin,
            token: token.into(),
        })
    }
}

pub struct History {
    db: SqlitePool,
    client: Client,
    requests: Mutex<HashMap<String, Value>>,
    search_slots: Arc<Semaphore>,
    content: Mutex<HashMap<String, watch::Receiver<SearchResult>>>,
}

impl History {
    pub async fn open(directory: &Path) -> Result<Self> {
        let db = database(&directory.join("history.sqlite3")).await?;
        sqlx::raw_sql("CREATE TABLE IF NOT EXISTS deliveries (
            id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,payload TEXT NOT NULL,status TEXT NOT NULL,
            run_id TEXT,response TEXT,created REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS searches (id TEXT PRIMARY KEY,state TEXT NOT NULL,created REAL NOT NULL);")
            .execute(&db).await?;
        Ok(Self {
            db,
            client: Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            requests: Mutex::default(),
            search_slots: Arc::new(Semaphore::new(2)),
            content: Mutex::default(),
        })
    }

    async fn peer(
        &self,
        peer: &Peer,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<Value> {
        let url = peer.origin.join(path)?;
        let req = if let Some(body) = body {
            self.client.post(url).json(body)
        } else {
            self.client.get(url)
        };
        let response = req
            .bearer_auth(&peer.token)
            .header("Origin", peer.origin.origin().ascii_serialization())
            .timeout(timeout)
            .send()
            .await
            .context("历史对话后端未响应")?;
        let status = response.status();
        let response: Value = response.json().await.context("历史对话后端返回格式无效")?;
        if status.is_success() {
            return Ok(response);
        }
        let message = response["error"].as_str().unwrap_or("历史对话请求失败");
        if response["definite"] == true {
            return Err(Rejection(
                json!({"message":message,"code":response["code"],"data":response["data"]}),
            )
            .into());
        }
        anyhow::bail!("{message}")
    }

    async fn rpc(
        &self,
        runtime: &Supervisor,
        owner: Option<&Peer>,
        method: &str,
        params: Value,
    ) -> Result<Value> {
        if let Some(owner) = owner {
            self.peer(
                owner,
                "/api/history/rpc",
                Some(&json!({"method":method,"params":params})),
                Duration::from_secs(35),
            )
            .await
        } else {
            runtime.rpc(method, params).await
        }
    }

    async fn loaded(
        &self,
        runtime: &Supervisor,
        peer: Option<&Peer>,
        thread: &str,
    ) -> Result<bool> {
        let mut cursor = Value::Null;
        loop {
            let page = self
                .rpc(
                    runtime,
                    peer,
                    "thread/loaded/list",
                    json!({"limit":100,"cursor":cursor}),
                )
                .await?;
            if items(&page["data"]).iter().any(|id| id == thread) {
                return Ok(true);
            }
            let next = &page["nextCursor"];
            if next.is_null() || *next == cursor {
                return Ok(false);
            }
            cursor = next.clone();
        }
    }

    async fn owner(&self, runtime: &Supervisor, thread: &str) -> (Option<Peer>, String) {
        if runtime.threads().await.contains_key(thread)
            && self.loaded(runtime, None, thread).await.unwrap_or_default()
        {
            return (None, runtime.run_id().await);
        }
        let Some(parent) = runtime.directory.parent() else {
            return (None, runtime.run_id().await);
        };
        let mut paths: BTreeSet<_> = std::fs::read_dir(parent.join("runtime-connections"))
            .into_iter()
            .flatten()
            .flatten()
            .filter(|entry| entry.path().extension().and_then(|s| s.to_str()) == Some("json"))
            .map(|entry| entry.path())
            .collect();
        for name in ["runtime", "coordinator-runtime"] {
            paths.insert(parent.join(name).join("connection.json"));
        }
        let mut origins = HashSet::new();
        for peer in paths.into_iter().filter_map(|path| Peer::read(&path).ok()) {
            let origin = peer.origin.origin().ascii_serialization();
            if origin == runtime.origin || !origins.insert(origin) {
                continue;
            }
            if let Ok(state) = self
                .peer(&peer, "/api/state", None, Duration::from_secs(1))
                .await
            {
                let known = items(&state["threads"])
                    .iter()
                    .any(|entry| entry["id"] == thread)
                    || state["threads"]
                        .as_object()
                        .is_some_and(|threads| threads.contains_key(thread));
                if known
                    && self
                        .loaded(runtime, Some(&peer), thread)
                        .await
                        .unwrap_or_default()
                {
                    return (Some(peer), str_field(&state, "run_id").into());
                }
            }
        }
        (None, runtime.run_id().await)
    }

    async fn project_paths(
        &self,
        runtime: &Supervisor,
        project: &str,
        archived: bool,
    ) -> Result<Vec<String>> {
        if Path::new(project).is_absolute() {
            return Ok(vec![project.into()]);
        }
        let term = folded(project);
        let mut roots = BTreeSet::new();
        let mut cursor = Value::Null;
        loop {
            let page = runtime
                .rpc("project/list", json!({"limit":100,"cursor":cursor}))
                .await?;
            for entry in items(&page["data"]) {
                let paths: Vec<_> = items(&entry["roots"])
                    .iter()
                    .filter_map(|root| root["path"].as_str())
                    .collect();
                if folded(str_field(entry, "name")).contains(&term)
                    || paths.iter().any(|path| folded(path).contains(&term))
                {
                    roots.extend(paths.into_iter().map(str::to_owned));
                }
            }
            let next = &page["nextCursor"];
            if next.is_null() || *next == cursor {
                break;
            }
            cursor = next.clone();
        }
        cursor = Value::Null;
        loop {
            let page = runtime
                .rpc(
                    "thread/list",
                    json!({"limit":100,"cursor":cursor,"archived":archived,"sourceKinds":SOURCES,
                "modelProviders":[],"sortKey":"updated_at","useStateDbOnly":true}),
                )
                .await?;
            roots.extend(
                items(&page["data"])
                    .iter()
                    .filter_map(|thread| thread["cwd"].as_str())
                    .filter(|path| folded(path).contains(&term))
                    .map(str::to_owned),
            );
            let next = &page["nextCursor"];
            if next.is_null() || *next == cursor {
                break;
            }
            cursor = next.clone();
        }
        Ok(roots.into_iter().collect())
    }

    pub async fn search(&self, runtime: &Arc<Supervisor>, body: &Value) -> Result<Value> {
        let query = body
            .get("query")
            .map_or(Some(""), Value::as_str)
            .context("搜索词需要是文本")?
            .trim();
        let project = body
            .get("project")
            .map_or(Some(""), Value::as_str)
            .context("项目需要是文本")?
            .trim();
        let codey = body["codey"] == true;
        let limit = body
            .get("limit")
            .map_or(Some(if codey { 100 } else { 30 }), Value::as_u64)
            .filter(|limit| (1..=100).contains(limit))
            .context("每页需要包含 1 至 100 个对话")? as usize;
        if codey {
            let coordinator = runtime
                .coordinator
                .as_ref()
                .context("此后端未连接 CodeY 协调服务")?;
            let data = coordinator.sidebar(runtime, None).await?;
            let query = folded(query);
            let project = folded(project);
            let rows: Vec<_> = items(&data["sessions"]).iter().filter(|session| folded(str_field(session,"title")).contains(&query)
                && folded(str_field(session,"cwd")).contains(&project)).take(limit).map(|session| json!({
                "thread":{"id":format!("codey:{}",str_field(session,"id")),"name":session["title"],
                    "cwd":if session["scope"] == "global" {Value::Null} else {session["cwd"].clone()},
                    "scope":session["scope"],"status":session["status"],"running":session["running"]},"snippet":""
            })).collect();
            return Ok(json!({"data":rows,"nextCursor":null}));
        }
        let archived = body["archived"] == true;
        let mut params = json!({"limit":limit,"archived":archived,"sourceKinds":SOURCES,
            "includeAttachedThreads":!query.is_empty(),"sortKey":"updated_at"});
        if query.is_empty() {
            params["cursor"] = body["cursor"].clone();
            params["modelProviders"] = json!([]);
            params["useStateDbOnly"] = json!(true);
            if !project.is_empty() {
                let paths = self.project_paths(runtime, project, archived).await?;
                if paths.is_empty() {
                    return Ok(json!({"data":[],"nextCursor":null}));
                }
                params["cwd"] = json!(paths);
            }
            let page = runtime.rpc("thread/list", params).await?;
            return Ok(json!({"data":entries(&page),"nextCursor":page["nextCursor"]}));
        }
        let mut search = if let Some(cursor) =
            body["cursor"].as_str().filter(|cursor| !cursor.is_empty())
        {
            let serialized: String =
                sqlx::query_scalar("SELECT state FROM searches WHERE id=? AND created>?")
                    .bind(cursor)
                    .bind(now() - 86400.0)
                    .fetch_optional(&self.db)
                    .await?
                    .context("搜索页已过期，请重新搜索")?;
            let search: Search = serde_json::from_str(&serialized)?;
            ensure!(
                search.query == query && search.project == project && search.archived == archived,
                "搜索页与当前筛选条件不同"
            );
            search
        } else {
            Search {
                query: query.into(),
                project: project.into(),
                archived,
                seen: HashSet::new(),
                search_id: id(),
                streams: ["title", "content"]
                    .into_iter()
                    .map(|name| (name.into(), SearchPage::default()))
                    .collect(),
                project_paths: None,
            }
        };
        if !project.is_empty() && search.project_paths.is_none() {
            search.project_paths = Some(self.project_paths(runtime, project, archived).await?);
        }
        if search.project_paths.as_ref().is_some_and(Vec::is_empty) {
            return Ok(json!({"data":[],"nextCursor":null,"pending":false}));
        }
        let allowed = search
            .project_paths
            .as_ref()
            .map(|paths| paths.iter().map(|p| normalized(p)).collect::<HashSet<_>>());
        let mut found = Vec::new();
        let mut pages = 0;
        while found.len() < limit && pages < 16 {
            for name in ["title", "content"] {
                let stream = search.streams.entry(name.into()).or_default();
                if stream.done || !stream.buffer.is_empty() || stream.pending {
                    continue;
                }
                let mut request = params.clone();
                request["cursor"] = json!(stream.cursor);
                request["searchTerm"] = json!(query);
                let page = if name == "title" {
                    request["modelProviders"] = json!([]);
                    request["useStateDbOnly"] = json!(true);
                    if let Some(paths) = &search.project_paths {
                        request["cwd"] = json!(paths);
                    }
                    Some(runtime.rpc("thread/list", request).await?)
                } else {
                    request["limit"] = json!(100);
                    self.content_page(runtime, &search.search_id, request)
                        .await?
                };
                let Some(page) = page else {
                    stream.pending = true;
                    continue;
                };
                pages += 1;
                stream.buffer = entries(&page)
                    .into_iter()
                    .filter(|entry| {
                        allowed.as_ref().is_none_or(|paths| {
                            paths.contains(&normalized(str_field(&entry["thread"], "cwd")))
                        })
                    })
                    .collect();
                let cursor = page["nextCursor"].as_str().map(str::to_owned);
                stream.done = cursor.is_none() || cursor == stream.cursor;
                stream.cursor = cursor;
            }
            let next = search
                .streams
                .values_mut()
                .filter(|source| !source.buffer.is_empty())
                .max_by(|a, b| {
                    let a = &a.buffer[0]["thread"];
                    let b = &b.buffer[0]["thread"];
                    a["updatedAt"]
                        .as_i64()
                        .cmp(&b["updatedAt"].as_i64())
                        .then(str_field(a, "id").cmp(str_field(b, "id")))
                });
            if let Some(entry) = next.and_then(|source| source.buffer.pop_front()) {
                let identifier = key(&entry["thread"], "id")?;
                if search.seen.insert(identifier) {
                    found.push(entry);
                }
            } else if search.streams.values().all(|page| page.done)
                || search.streams.values().any(|page| page.pending)
            {
                break;
            }
        }
        let pending = search.streams.values().any(|page| page.pending);
        let cursor = if search
            .streams
            .values()
            .any(|page| !page.done || !page.buffer.is_empty())
        {
            for page in search.streams.values_mut() {
                page.pending = false;
            }
            let cursor = id();
            let mut tx = self.db.begin().await?;
            sqlx::query("DELETE FROM searches WHERE created<?")
                .bind(now() - 86400.0)
                .execute(&mut *tx)
                .await?;
            sqlx::query("INSERT INTO searches VALUES(?,?,?)")
                .bind(&cursor)
                .bind(serde_json::to_string(&search)?)
                .bind(now())
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
            Some(cursor)
        } else {
            None
        };
        Ok(json!({"data":found,"nextCursor":cursor,"pending":pending,"retryAfterMs":1000}))
    }

    async fn content_page(
        &self,
        runtime: &Arc<Supervisor>,
        search: &str,
        params: Value,
    ) -> Result<Option<Value>> {
        let name = json!([search, params]).to_string();
        let mut cache = self.content.lock().await;
        if cache.len() > 32 {
            cache.retain(|key, value| key == &name || value.borrow().is_none());
        }
        ensure!(
            cache.len() < 100 || cache.contains_key(&name),
            "历史搜索繁忙，请稍后重试"
        );
        let mut receive = cache
            .entry(name)
            .or_insert_with(|| {
                let (sender, receiver) = watch::channel(None);
                let runtime = runtime.clone();
                let slots = self.search_slots.clone();
                tokio::spawn(async move {
                    let Ok(_slot) = slots.acquire().await else {
                        return;
                    };
                    let page = runtime
                        .rpc_timeout("thread/search", params, Duration::from_secs(300))
                        .await
                        .map_err(|error| error.to_string());
                    sender.send_replace(Some(page));
                });
                receiver
            })
            .clone();
        drop(cache);
        let result =
            tokio::time::timeout(Duration::from_millis(50), receive.wait_for(Option::is_some))
                .await;
        if let Ok(Ok(value)) = result {
            return value.clone().transpose().map_err(anyhow::Error::msg);
        }
        Ok(None)
    }

    pub async fn read(&self, runtime: &Supervisor, body: &Value) -> Result<Value> {
        let target = key(body, "thread_id")?;
        if let Some(session) = target.strip_prefix("codey:") {
            let coordinator = runtime
                .coordinator
                .as_ref()
                .context("此后端未连接 CodeY 协调服务")?;
            coordinator.session(session).await?;
            return coordinator.snapshot(runtime, Some(session), None).await;
        }
        let thread = Uuid::parse_str(&target)?.to_string();
        let (peer, _) = self.owner(runtime, &thread).await;
        let meta = self
            .rpc(
                runtime,
                peer.as_ref(),
                "thread/read",
                json!({"threadId":thread,"includeTurns":false}),
            )
            .await?;
        let page = self
            .rpc(
                runtime,
                peer.as_ref(),
                "thread/turns/list",
                json!({"threadId":thread,"cursor":body["cursor"],
            "limit":15,"sortDirection":"desc","itemsView":"full"}),
            )
            .await?;
        let turns: Vec<_> = items(&page["data"]).iter().rev().collect();
        let requests = if let Some(peer) = &peer {
            self.peer(
                peer,
                "/api/history/requests",
                Some(&json!({"thread_id":thread})),
                Duration::from_secs(15),
            )
            .await?
        } else {
            self.requests(runtime, &thread).await
        };
        Ok(
            json!({"thread":meta["thread"],"turns":turns,"nextCursor":page["nextCursor"],"requests":requests["requests"]}),
        )
    }

    pub async fn send(&self, runtime: &Supervisor, body: &Value) -> Result<Value> {
        let target = key(body, "thread_id")?;
        let identifier = Uuid::parse_str(&key(body, "id")?)?.to_string();
        if let Some(session) = target.strip_prefix("codey:") {
            let coordinator = runtime
                .coordinator
                .as_ref()
                .context("此后端未连接 CodeY 协调服务")?;
            if body["model"].is_string() || body["effort"].is_string() {
                let settings: serde_json::Map<_, _> = ["model", "effort"]
                    .into_iter()
                    .filter_map(|name| {
                        body.get(name)
                            .filter(|value| !value.is_null())
                            .map(|value| (name.into(), value.clone()))
                    })
                    .collect();
                coordinator
                    .settings(runtime, session, &Value::Object(settings))
                    .await?;
            }
            let mut result = coordinator
                .message(session, body, body["caller_thread_id"].is_null())
                .await?;
            result["thread_id"] = json!(target);
            return Ok(result);
        }
        let thread = Uuid::parse_str(&target)?.to_string();
        let text = key(body, "text")?;
        let context = body
            .get("context")
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or_else(|| json!({}));
        let options = body
            .get("options")
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or_else(|| json!({}));
        ensure!(
            !text.trim().is_empty() && text.chars().count() <= 48000 && context.is_object(),
            "消息需要包含 1 至 48000 个字符，并使用有效输入上下文"
        );
        ensure!(options.is_object(), "发送选项格式无效");
        ensure!(
            context
                .get("input")
                .is_none_or(|input| input.is_array() && !items(input).is_empty()),
            "原生消息输入不能为空"
        );
        let model = &body["model"];
        let effort = &body["effort"];
        ensure!(
            (model.is_null() || model.is_string()) && (effort.is_null() || effort.is_string()),
            "模型和思考等级需要是文本"
        );
        let payload = json!({"thread_id":thread,"text":text,"context":context,"model":model,"effort":effort,"options":options});
        let (owner, run) = self.owner(runtime, &thread).await;
        let peer = owner.as_ref();
        let mut tx = self.db.begin().await?;
        sqlx::query("INSERT OR IGNORE INTO deliveries VALUES(?,?,?,'queued',NULL,NULL,?)")
            .bind(&identifier)
            .bind(&thread)
            .bind(payload.to_string())
            .bind(now())
            .execute(&mut *tx)
            .await?;
        let (old, status, previous_run, response): (
            String,
            String,
            Option<String>,
            Option<String>,
        ) = sqlx::query_as("SELECT payload,status,run_id,response FROM deliveries WHERE id=?")
            .bind(&identifier)
            .fetch_one(&mut *tx)
            .await?;
        ensure!(
            serde_json::from_str::<Value>(&old)? == payload,
            "消息标识已用于另一条消息或模型配置"
        );
        if status == "delivered" {
            return Ok(serde_json::from_str(
                response.as_deref().context("缺少发送回执")?,
            )?);
        }
        let uncertain = json!({"id":identifier,"thread_id":thread,"status":"uncertain"});
        if status == "dispatching" && previous_run.as_ref() == Some(&run) {
            return Ok(uncertain);
        }
        sqlx::query("UPDATE deliveries SET status='dispatching',run_id=? WHERE id=?")
            .bind(&run)
            .bind(&identifier)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        let mut submitted = false;
        let attempt = async {
            if matches!(status.as_str(),"uncertain"|"dispatching") {
                let history = self.rpc(runtime,peer,"thread/read",json!({"threadId":thread,"includeTurns":true})).await?;
                if receipt(&history,&identifier) { return Ok(json!({"id":identifier,"thread_id":thread,"status":"delivered"})); }
                if previous_run.as_ref() == Some(&run) { return Ok(uncertain.clone()); }
            }
            if model.is_string() || effort.is_string() {
                let catalog = self.rpc(runtime,peer,"model/list",json!({"includeHidden":true})).await?;
                if model.is_string() {
                    let selected = items(&catalog["data"]).iter().find(|entry| entry["id"] == *model)
                        .context("请选择当前后端支持的模型")?;
                    let supported = items(&selected["supportedReasoningEfforts"]);
                    ensure!(effort.is_null() || supported.is_empty() || supported.iter().any(|level|
                        level["reasoningEffort"] == *effort || level["effort"] == *effort),"请选择该模型支持的思考等级");
                }
            }
            if !self.loaded(runtime,peer,&thread).await? {
                let params = json!({"threadId":thread,"excludeTurns":true});
                if let Err(error) = self.rpc(runtime,peer,"thread/resume",params.clone()).await {
                    if !error.to_string().to_lowercase().contains("archived") { return Err(error); }
                    self.rpc(runtime,peer,"thread/unarchive",json!({"threadId":thread})).await?;
                    self.rpc(runtime,peer,"thread/resume",params).await?;
                }
            }
            let mut params = json!({"threadId":thread,"clientUserMessageId":identifier,
                "input":context.get("input").cloned().unwrap_or_else(|| json!([{"type":"text","text":text,"text_elements":[]}]))});
            for name in ["model","effort"] {
                if let Some(value) = body.get(name).filter(|value| !value.is_null()) { params[name] = value.clone(); }
            }
            for name in ["approvalPolicy","approvalsReviewer","sandboxPolicy","permissions","serviceTier","cwd"] {
                if let Some(value) = options.get(name) { params[name] = value.clone(); }
            }
            if let Some(plugins) = context.get("disabledPluginIds") { params["disabledPluginIds"] = plugins.clone(); }
            let extra = composer_context(&context);
            if extra != json!({}) { params["additionalContext"] = extra; }
            for attachment in items(&context["attachments"]) {
                let identity = format!("{:x}",Sha256::digest(attachment.to_string()));
                self.rpc(runtime,peer,"thread/attachment/add",json!({"threadId":thread,"attachmentType":"codey-file",
                    "identityKey":identity,"payload":attachment})).await?;
            }
            submitted = true;
            let result = self.rpc(runtime,peer,"turn/start",params).await?;
            Ok(json!({"id":identifier,"thread_id":thread,"status":"delivered","turn":result["turn"],"model":model,"effort":effort}))
        }.await;
        match attempt {
            Ok(result) => {
                sqlx::query("UPDATE deliveries SET status=?,response=? WHERE id=?")
                    .bind(str_field(&result, "status"))
                    .bind(result.to_string())
                    .bind(&identifier)
                    .execute(&self.db)
                    .await?;
                Ok(result)
            }
            Err(error) => {
                let definite = error.is::<Rejection>();
                let status = if definite {
                    "failed"
                } else if submitted || matches!(status.as_str(), "uncertain" | "dispatching") {
                    "uncertain"
                } else {
                    "queued"
                };
                sqlx::query("UPDATE deliveries SET status=? WHERE id=?")
                    .bind(status)
                    .bind(identifier)
                    .execute(&self.db)
                    .await?;
                if submitted && !definite {
                    Ok(uncertain)
                } else {
                    Err(error)
                }
            }
        }
    }

    pub async fn observe(&self, runtime: &Supervisor, message: &Value) {
        let method = str_field(message, "method");
        if !matches!(method, "turn/completed" | "serverRequest/resolved")
            && !method.contains("requestApproval")
            && !method.ends_with("requestUserInput")
        {
            return;
        }
        let params = &message["params"];
        let thread = &params["threadId"];
        let run = runtime.run_id().await;
        let mut requests = self.requests.lock().await;
        requests.retain(|_, request| request["generation"] == run);
        if let Some(native_id) = message.get("id")
            && (method.contains("requestApproval") || method.ends_with("requestUserInput"))
        {
            let id = format!("{run}:{native_id}");
            requests.insert(
                id.clone(),
                json!({"id":id,"thread_id":thread,"method":method,"params":params,
                "native_id":native_id,"generation":run}),
            );
        } else if method == "turn/completed" {
            requests.retain(|_, request| request["thread_id"] != *thread);
        } else if method == "serverRequest/resolved" {
            requests.retain(|_, request| {
                request["thread_id"] != *thread || request["native_id"] != params["requestId"]
            });
        }
    }

    pub async fn requests(&self, runtime: &Supervisor, thread: &str) -> Value {
        let run = runtime.run_id().await;
        let selected: Vec<_> = self
            .requests
            .lock()
            .await
            .values()
            .filter(|entry| entry["thread_id"] == thread && entry["generation"] == run)
            .cloned()
            .collect();
        json!({"requests":selected})
    }

    pub async fn reply(&self, runtime: &Supervisor, body: &Value) -> Result<Value> {
        let thread = Uuid::parse_str(&key(body, "thread_id")?)?.to_string();
        let (owner, run) = self.owner(runtime, &thread).await;
        if let Some(owner) = owner {
            return self
                .peer(
                    &owner,
                    "/api/history/reply",
                    Some(body),
                    Duration::from_secs(15),
                )
                .await;
        }
        let identifier = key(body, "request_id")?;
        let mut requests = self.requests.lock().await;
        let request = requests
            .get(&identifier)
            .filter(|request| request["thread_id"] == thread && request["generation"] == run)
            .context("此请求已结束，请刷新对话")?;
        let result = request_result(str_field(request, "method"), &request["params"], body)?;
        runtime.answer(request["native_id"].clone(), result).await?;
        requests.remove(&identifier);
        Ok(json!({"ok":true}))
    }
}

fn entries(page: &Value) -> Vec<Value> {
    items(&page["data"])
        .iter()
        .map(|entry| {
            if let Some(thread) = entry.get("thread") {
                json!({"thread":thread,"snippet":str_field(entry,"snippet")})
            } else {
                json!({"thread":entry,"snippet":str_field(entry,"preview")})
            }
        })
        .collect()
}

fn normalized(path: &str) -> String {
    folded(path.replace('\\', "/").trim_end_matches('/'))
}

fn folded(value: &str) -> String {
    unicase::UniCase::new(value).to_folded_case()
}
