//! Native desktop sessions and legacy MCP Apps channels have separate identities.
//! Only the latter depend on a visible card. Neither backend drives the UI.
pub(crate) mod native;
mod protocol;
pub(crate) use protocol::{bridge_token, config, configure, rpc, stdio};

use super::{AcpWorker, adapters::CliProbeResult};
use crate::error::{Fault, Result};
use crate::types::id;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

#[derive(Clone, Debug, Serialize)]
pub struct DesktopChannel {
    pub command: String,
    pub title: String,
}

pub(crate) fn is_kind(kind: &str) -> bool {
    super::adapters::DESKTOP_APPS
        .iter()
        .any(|(k, _, _)| *k == kind)
}

struct Turn {
    id: String,
    text: String,
    claimed: bool,
    accepted: bool,
    result: oneshot::Sender<Result<String>>,
}

struct Peer {
    kind: String,
    instance: String,
    host_session: Option<String>,
    capability: String,
    title: String,
    last: Instant,
    enabled: bool,
    turn: Option<Turn>,
    history: VecDeque<Value>,
}

impl Peer {
    fn online(&self) -> bool {
        self.enabled && self.last.elapsed() < Duration::from_secs(15)
    }
    fn record(&mut self, role: &str, text: &str) {
        while self.history.len() >= 12 {
            self.history.pop_front();
        }
        self.history.push_back(json!({"role":role,"text":text}));
    }
    fn matches(&self, kind: &str, instance: &str, session: Option<&str>) -> bool {
        self.kind == kind
            && self.instance == instance
            && !matches!((self.host_session.as_deref(),session), (Some(a),Some(b)) if a!=b)
    }
}

static CHANNELS: LazyLock<Mutex<BTreeMap<String, Peer>>> = LazyLock::new(Default::default);
fn channels() -> MutexGuard<'static, BTreeMap<String, Peer>> {
    CHANNELS.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn online_channels() -> BTreeMap<String, Vec<DesktopChannel>> {
    let mut result = BTreeMap::<String, Vec<DesktopChannel>>::new();
    for (channel, peer) in channels().iter().filter(|(_, peer)| peer.online()) {
        result
            .entry(peer.kind.clone())
            .or_default()
            .push(DesktopChannel {
                command: format!("peer:{channel}"),
                title: peer.title.clone(),
            });
    }
    result
}

fn unavailable() -> Fault {
    Fault::conflict("目标会话的前端通道未在线。请在该对话中开启 Subwake 卡片，必要时重新绑定。")
}

fn channel_id(command: &str) -> Result<&str> {
    command
        .strip_prefix("peer:")
        .filter(|s| !s.is_empty())
        .ok_or_else(unavailable)
}

pub(crate) async fn validate(kind: &str, command: &str) -> Result<()> {
    if native::is_target(command) {
        return native::validate(kind, command).await;
    }
    channels()
        .get(channel_id(command)?)
        .filter(|p| p.online() && p.kind == kind)
        .map(|_| ())
        .ok_or_else(unavailable)
}

pub(crate) async fn bind(kind: &str, command: &str) -> Result<String> {
    validate(kind, command).await?;
    if native::is_target(command) {
        return Ok(command.to_owned());
    }
    Ok(channel_id(command)?.to_owned())
}

pub(crate) async fn probe(kind: &str, command: &str) -> CliProbeResult {
    let result = validate(kind, command).await;
    CliProbeResult {
        ok: result.is_ok(),
        resolved_command: None,
        version: None,
        effective_protocol: "desktop".into(),
        error: result.err().map(|e| e.message),
    }
}
pub(crate) async fn probe_bound(worker: &AcpWorker) -> CliProbeResult {
    probe(&worker.kind, &worker.command).await
}

impl crate::store::Store {
    pub(crate) async fn desktop_history(
        &self,
        id: &str,
        command: &str,
        cursor: Option<String>,
    ) -> Result<Value> {
        let worker = self.enabled_acp_worker(id).await?;
        if worker.protocol != "desktop" || !native::is_app(&worker.kind, &worker.command) {
            return Err(Fault::invalid("请选择已接入的桌面应用。"));
        }
        native::messages(
            &worker.kind,
            command,
            native::Query {
                cursor,
                search: None,
            },
        )
        .await
    }

    pub(crate) async fn open_desktop_chat(
        &self,
        id: &str,
        command: &str,
        title: &str,
    ) -> Result<crate::types::Chat> {
        use crate::store::{NewChat, insert_chat, insert_message, require_chat};
        use crate::types::{ChatSettings, Item, now};
        let _lifetime = self
            .cli_runtime
            .worker_lifetime(id)?
            .try_read_owned()
            .map_err(|_| Fault::conflict("该应用的连接正在更改。"))?;
        let _lease = self.desktop_channel_lease(command).await?;
        let worker = self.enabled_acp_worker(id).await?;
        let (origin,history) = if worker.protocol=="desktop" {
            (None,self.desktop_history(id, command, None).await?)
        } else {
            let scoped = self.cli_library_worker(worker.clone()).await?;
            let (cwd,snapshot) = super::library::open(&scoped,command).await?;
            (Some(cwd),snapshot)
        };
        let mut tx = self.write().await?;
        let existing: Option<String> = sqlx::query_scalar(
            "SELECT c.id FROM chats c JOIN acp_sessions s ON s.task_id='chat:'||c.id
             WHERE s.worker_id=? AND s.external_session_id=? AND c.archived=0
             AND json_extract(c.settings,'$.acp_worker_id')=? LIMIT 1",
        )
        .bind(id)
        .bind(command)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(chat_id) = existing {
            return require_chat(&mut tx, &chat_id).await;
        }
        let project_id:Option<String>=if let Some(cwd)=origin.as_deref().filter(|s|!s.is_empty()){
            sqlx::query_scalar("SELECT id FROM projects WHERE root=? COLLATE NOCASE LIMIT 1")
                .bind(cwd).fetch_optional(&mut *tx).await?
        }else{None};
        let cleaned = crate::store::secret_history::scrub_inline_secrets(title);
        let title = cleaned.as_deref().unwrap_or(title).trim();
        let mut chat = insert_chat(
            &mut tx,
            NewChat {
                project_id: project_id.clone(),
                title: (!title.is_empty())
                    .then(|| title[..title.floor_char_boundary(256)].to_owned()),
                settings: ChatSettings {
                    agent_mode: Some("subwake".into()),
                    acp_worker_id: Some(id.into()),
                    ..Default::default()
                },
                ..Default::default()
            },
            None,
        )
        .await?;
        sqlx::query(
            "INSERT INTO acp_sessions(task_id,worker_id,external_session_id,project_id,updated_at)
                     VALUES(?,?,?,?,?)",
        )
        .bind(format!("chat:{}", chat.id))
        .bind(id)
        .bind(command)
        .bind(project_id.as_deref().unwrap_or("__global__"))
        .bind(now())
        .execute(&mut *tx)
        .await?;
        if let Some(cwd) = origin {
            sqlx::query("INSERT INTO cli_chat_workspaces(chat_id,cwd) VALUES(?,?)")
                .bind(&chat.id).bind(&cwd).execute(&mut *tx).await?;
            sqlx::query("INSERT INTO cli_session_origins(task_id,external_id,cwd) VALUES(?,?,?)")
                .bind(format!("chat:{}",chat.id)).bind(command).bind(cwd).execute(&mut *tx).await?;
        }
        // Only copy the latest public page on explicit open. The native engine
        // resumes its own context, never a replay of this display snapshot.
        for row in history["messages"].as_array().into_iter().flatten() {
            let Some(text) = row["text"].as_str() else {
                continue;
            };
            let item = match row["role"].as_str() {
                Some("user") => Item::User {
                    text: text.into(),
                    files: vec![],
                    injected_prefix: None,
                },
                Some("assistant") => Item::Assistant {
                    text: text.into(),
                    calls: vec![],
                    provider_items: vec![],
                },
                _ => continue,
            };
            chat.read_seq = insert_message(&mut tx, &chat.id, None, &item, now()).await?;
        }
        sqlx::query("UPDATE chats SET read_seq=? WHERE id=?")
            .bind(chat.read_seq)
            .bind(&chat.id)
            .execute(&mut *tx)
            .await?;
        self.commit(tx).await?;
        Ok(chat)
    }

    pub(crate) async fn desktop_messages(&self, id: &str, query: native::Query) -> Result<Value> {
        let worker = self.enabled_acp_worker(id).await?;
        if worker.protocol != "desktop" {
            return Err(Fault::invalid("请选择桌面会话通道。"));
        }
        if native::is_target(&worker.command) {
            return native::messages(&worker.kind, &worker.command, query).await;
        }
        let registry = channels();
        let peer = registry
            .get(channel_id(&worker.command)?)
            .filter(|p| p.kind == worker.kind)
            .ok_or_else(unavailable)?;
        Ok(json!({"messages":peer.history, "busy":peer.turn.is_some(), "online":peer.online()}))
    }
}

/// Drop on timeout, caller cancellation or shutdown. An unread prompt must
/// not surface later when a previously hidden card is mounted again.
pub(super) struct Delivery {
    channel: String,
    request: String,
    reply: oneshot::Receiver<Result<String>>,
}

impl Drop for Delivery {
    fn drop(&mut self) {
        if let Some(peer) = channels().get_mut(&self.channel)
            && peer.turn.as_ref().is_some_and(|t| t.id == self.request)
        {
            peer.turn = None;
        }
    }
}

impl Delivery {
    pub(super) async fn wait(mut self) -> Result<String> {
        loop {
            tokio::select! {
                result = &mut self.reply => return result.map_err(|_| unavailable())?,
                _ = tokio::time::sleep(Duration::from_secs(2)) => {
                    if let Some(peer) = channels().get_mut(&self.channel) && !peer.online() {
                        peer.expire_unclaimed();
                    }
                }
            }
        }
    }
}

impl Peer {
    // After acceptance the model can still return a reply even if the host
    // has unmounted the card. Only withdraw messages that were never seen.
    fn expire_unclaimed(&mut self) {
        if self.turn.as_ref().is_some_and(|t| !t.claimed)
            && let Some(turn) = self.turn.take()
        {
            let _ = turn.result.send(Err(Fault::new(
                axum::http::StatusCode::CONFLICT,
                "desktop_not_delivered",
                "前端未接收这条消息。请确认会话卡片已开启。",
            )));
        }
    }
}

pub(super) fn enqueue(worker: &AcpWorker, text: &str) -> Result<Delivery> {
    let channel = channel_id(&worker.command)?.to_owned();
    let mut registry = channels();
    let peer = registry
        .get_mut(&channel)
        .filter(|p| p.kind == worker.kind && p.online())
        .ok_or_else(unavailable)?;
    if peer.turn.is_some() {
        return Err(Fault::conflict("该会话正在处理上一条消息。"));
    }
    let (result, reply) = oneshot::channel();
    let request = id();
    peer.turn = Some(Turn {
        id: request.clone(),
        text: text.to_owned(),
        claimed: false,
        accepted: false,
        result,
    });
    Ok(Delivery {
        channel,
        request,
        reply,
    })
}

fn field<'a>(args: &'a Value, key: &str) -> Result<&'a str> {
    args[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| Fault::invalid(format!("缺少参数 {key}")))
}

fn tool(kind: &str, instance: &str, params: &Value, bound: bool) -> Result<Value> {
    let name = field(params, "name")?;
    let args = &params["arguments"];
    let session = params["_meta"]["openai/session"].as_str();
    let mut registry = channels();
    if name == "subwake_connect" {
        registry.retain(|_, p| p.turn.is_some() || p.last.elapsed() < Duration::from_secs(86400));
        if registry.len() >= 128 {
            return Err(Fault::conflict(
                "会话通道过多，请关闭未使用的卡片并重启 Subwake。",
            ));
        }
        let title = field(args, "title")?.trim();
        crate::types::nonempty(title, 160, "title")?;
        let channel = id();
        let capability = format!("{}{}", id(), id());
        registry.insert(
            channel.clone(),
            Peer {
                kind: kind.into(),
                instance: instance.into(),
                host_session: session.map(str::to_owned),
                title: title.into(),
                capability: capability.clone(),
                last: Instant::now(),
                enabled: false,
                turn: None,
                history: VecDeque::new(),
            },
        );
        return Ok(json!({
            "content":[{"type":"text","text":"请在会话卡片中启用连接，再到 Subwake 绑定该通道。收到带请求编号的 Subwake 消息时，用 subwake_reply 回传最终文本。"}],
            "_meta":{"subwake":{"channel":channel,"capability":capability,"title":title}}
        }));
    }
    if name == "subwake_reply" {
        let request = field(args, "request_id")?;
        let text = field(args, "text")?;
        crate::types::nonempty(text, 128 * 1024, "text")?;
        let peer = registry
            .values_mut()
            .find(|p| {
                p.matches(kind, instance, session)
                    && p.host_session.as_deref().is_none_or(|s| Some(s) == session)
                    && p.turn
                        .as_ref()
                        .is_some_and(|t| t.id == request && t.claimed && t.accepted)
            })
            .ok_or_else(|| Fault::conflict("请求不属于此连接、未确认投递、已结束或已超时。"))?;
        let turn = peer.turn.take().ok_or_else(unavailable)?;
        turn.result
            .send(Ok(text.into()))
            .map_err(|_| unavailable())?;
        peer.record("assistant", text);
        return Ok(json!({"content":[{"type":"text","text":"已将回复交给 Subwake。"}]}));
    }
    let peer = registry
        .get_mut(field(args, "channel")?)
        .filter(|p| {
            p.matches(kind, instance, session)
                && args["capability"].as_str() == Some(p.capability.as_str())
        })
        .ok_or_else(unavailable)?;
    let data = match name {
        "subwake_poll" => {
            if !peer.online() {
                peer.expire_unclaimed();
            }
            peer.last = Instant::now();
            peer.enabled = true;
            if !bound {
                json!({"state":"unbound"})
            } else if let Some(turn) = &mut peer.turn {
                if turn.claimed {
                    json!({"state":"idle","active_request_id":turn.id})
                } else {
                    turn.claimed = true;
                    json!({"state":"pending","request_id":turn.id,"text":turn.text})
                }
            } else {
                json!({"state":"idle"})
            }
        }
        "subwake_pause" => {
            peer.enabled = false;
            peer.expire_unclaimed();
            json!({"state":"offline"})
        }
        "subwake_ack" => {
            let request = field(args, "request_id")?;
            let accepted = args["accepted"]
                .as_bool()
                .ok_or_else(|| Fault::invalid("缺少投递状态"))?;
            let turn = peer
                .turn
                .as_mut()
                .filter(|t| t.id == request && t.claimed && !t.accepted)
                .ok_or_else(|| Fault::conflict("请求已结束或尚未领取。"))?;
            if accepted {
                turn.accepted = true;
                let text = turn.text.clone();
                peer.record("user", &text);
            } else if let Some(turn) = peer.turn.take() {
                let _ = turn.result.send(Err(Fault::new(
                    axum::http::StatusCode::CONFLICT,
                    "desktop_not_delivered",
                    "宿主前端拒绝了该消息，未自动重发。",
                )));
            }
            json!({"ok":true})
        }
        _ => return Err(Fault::invalid("未知会话工具")),
    };
    Ok(json!({"content":[],"structuredContent":data}))
}
