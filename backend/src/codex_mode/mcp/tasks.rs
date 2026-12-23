//! An accepted task is a receipt, never permission to reissue tools/call.
use super::{AsyncMutex, CodexMcpTool, LiveMcpServer, TransportPeer};
use crate::{
    error::{Fault, Result},
    store::Store,
    types::{Run, digest, now},
};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::time::{Duration, Instant, sleep, timeout};

type Connection = Arc<AsyncMutex<LiveMcpServer>>;
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Mode {
    Required,
    Optional,
}
impl Mode {
    pub(super) fn parse(value: &Value) -> Option<Self> {
        match value.as_str()? {
            "required" => Some(Self::Required),
            "optional" => Some(Self::Optional),
            _ => None,
        }
    }
}

pub(super) struct Progress<'a> {
    store: &'a Store,
    run: &'a Run,
    call: &'a str,
    tool: &'a str,
    last: Option<(Value, Instant)>,
}
impl<'a> Progress<'a> {
    pub(super) fn new(store: &'a Store, run: &'a Run, call: &'a str, tool: &'a str) -> Self {
        Self {
            store,
            run,
            call,
            tool,
            last: None,
        }
    }
    fn emit(&mut self, phase: &str, value: &Value) {
        let message = value["statusMessage"]
            .as_str()
            .or_else(|| value["message"].as_str())
            .unwrap_or_default()
            .chars()
            .filter(|c| !c.is_control())
            .take(240)
            .collect::<String>();
        let data = json!({"call_id":self.call,"name":self.tool,"phase":phase,"message":message,
        "progress":value["progress"].as_f64(),"total":value["total"].as_f64()});
        if self.last.as_ref().is_some_and(|(prev, at)| {
            prev == &data
                || (prev["phase"] == phase
                    && at.elapsed() < Duration::from_millis(150)
                    && value["progress"] != value["total"])
        }) {
            return;
        }
        self.store
            .emit_ephemeral(self.run, "tool.progress", data.clone());
        self.last = Some((data, Instant::now()));
    }
    pub(super) fn observe(&mut self, msg: &Value) {
        let p = &msg["params"];
        if msg["method"] == "notifications/progress"
            && p["progressToken"] == self.call
            && p["progress"].is_number()
        {
            self.emit("progress", p);
        }
    }
}

// Dropping a future on service shutdown must leave the task resumable.
// Only explicit user cancellation, or expiry, may request remote cancellation.
struct Watch {
    handle: Connection,
    store: Store,
    run: String,
    id: String,
    cancel: bool,
    expired: bool,
}
impl Drop for Watch {
    fn drop(&mut self) {
        if !self.cancel {
            return;
        }
        let (store, handle, run, id, expired) = (
            self.store.clone(),
            self.handle.clone(),
            self.run.clone(),
            self.id.clone(),
            self.expired,
        );
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async move {
                let cancelled = expired
                    || sqlx::query_scalar::<_, bool>(
                        "SELECT cancel_requested OR state='cancelled' FROM runs WHERE id=?",
                    )
                    .bind(run)
                    .fetch_optional(&store.pool)
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or(false);
                if cancelled {
                    let _ = timeout(Duration::from_secs(3), async {
                        handle
                            .lock()
                            .await
                            .request("tasks/cancel", json!({"taskId":id}), 2.0)
                            .await
                    })
                    .await;
                }
            });
        }
    }
}

fn task_id(task: &Value) -> Result<&str> {
    task["taskId"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 4096)
        .ok_or_else(|| {
            Fault::upstream(
                "Invalid MCP task receipt. Check the original operation before retrying.",
            )
        })
}
fn delay(task: &Value, previous: u64) -> u64 {
    task["pollInterval"]
        .as_u64()
        .unwrap_or_else(|| previous.saturating_mul(2).clamp(300, 5000))
        .clamp(100, 60000)
}

async fn read(handle: &Connection, method: &str, id: &str, p: &mut Progress<'_>) -> Result<Value> {
    // The outer deadline also bounds waiting for the server lock and all retries.
    for attempt in 0..=3 {
        let mut srv = handle.lock().await;
        let result = srv
            .tracked_request(method, json!({"taskId":id}), 15.0, Some(p))
            .await;
        match result {
            Ok(value) => return Ok(value),
            Err(error) if attempt < 3 && !error.message.starts_with("MCP error (") => {
                p.emit("reconnecting", &Value::Null);
                // Expired HTTP sessions require a new initialize before querying this ID.
                if error.message.contains("endpoint returned status 404")
                    && let TransportPeer::Http(http) = &mut srv.peer
                {
                    http.session_id = None;
                    srv.initialize().await?;
                }
                drop(srv);
                sleep(Duration::from_millis(250 << attempt)).await;
            }
            Err(_) => {
                return Err(Fault::upstream(
                    "Cannot read the accepted MCP task. The operation was not resubmitted. Check its status before retrying.",
                ));
            }
        }
    }
    unreachable!()
}

async fn follow(
    handle: &Connection,
    id: &str,
    mut task: Value,
    p: &mut Progress<'_>,
) -> Result<Value> {
    let mut interval = 150;
    loop {
        if task_id(&task)? != id {
            return Err(Fault::upstream(
                "Unexpected MCP task id. Operation not resubmitted.",
            ));
        }
        match task["status"].as_str() {
            Some("completed") => return read(handle, "tasks/result", id, p).await,
            Some("cancelled") => return Err(Fault::upstream("MCP task cancelled")),
            Some("failed") => {
                return Err(Fault::upstream(format!(
                    "MCP task failed: {}",
                    task["statusMessage"]
                        .as_str()
                        .unwrap_or_default()
                        .chars()
                        .take(500)
                        .collect::<String>()
                )));
            }
            Some(phase @ ("working" | "input_required")) => p.emit(phase, &task),
            _ => {
                return Err(Fault::upstream(
                    "Unknown MCP task status. Operation not resubmitted.",
                ));
            }
        }
        interval = delay(&task, interval);
        sleep(Duration::from_millis(interval)).await;
        task = read(handle, "tasks/get", id, p).await?;
    }
}
pub(super) async fn invoke(
    handle: &Connection,
    tool: &CodexMcpTool,
    arguments: Value,
    p: &mut Progress<'_>,
) -> Result<Value> {
    let saved: Option<(String, String, i64)> = sqlx::query_as(
        "SELECT binding,remote_id,deadline_ms FROM mcp_task_receipts WHERE call_id=?",
    )
    .bind(p.call)
    .fetch_optional(&p.store.pool)
    .await?;
    let mut srv = handle.lock().await;
    let binding = digest(
        &serde_json::to_vec(&(
            &srv.config_fingerprint,
            &tool.server_name,
            &tool.raw_tool_name,
            &arguments,
        ))
        .expect("serializable tool"),
    );
    let secs = tool
        .tool_timeout_sec
        .max(srv.tool_timeout_sec)
        .clamp(1.0, 3600.0);
    let (id, deadline, initial) = if let Some((original, id, deadline)) = saved {
        if original != binding {
            return Err(Fault::conflict(
                "MCP server or arguments changed. Original operation was not resubmitted.",
            ));
        }
        (id, deadline, None)
    } else {
        let mode = srv.task_modes.get(&tool.raw_tool_name).copied();
        if mode == Some(Mode::Required) && !srv.tasks_supported {
            return Err(Fault::upstream(
                "MCP tool requires tasks but server did not negotiate task support",
            ));
        }
        let async_call = srv.tasks_supported && mode.is_some();
        let mut params = json!({"name":tool.raw_tool_name,"arguments":arguments,"_meta":{"progressToken":p.call}});
        if async_call {
            params["task"] = json!({});
        }
        let deadline = now() + (secs * 1000.0) as i64;
        let response = srv
            .tracked_request("tools/call", params, secs, Some(p))
            .await?;
        if !async_call || response.get("task").is_none() {
            if !async_call
                || response.get("content").is_some()
                || response.get("structuredContent").is_some()
            {
                return Ok(response);
            }
            return Err(Fault::upstream(
                "Missing MCP task receipt. Check the original operation before retrying.",
            ));
        }
        let task = response["task"].clone();
        let id = task_id(&task)?.to_owned();
        sqlx::query(
            "INSERT INTO mcp_task_receipts(call_id,binding,remote_id,deadline_ms) VALUES(?,?,?,?)",
        )
        .bind(p.call)
        .bind(binding)
        .bind(&id)
        .bind(deadline)
        .execute(&p.store.pool)
        .await?;
        (id, deadline, Some(task))
    };
    let mut watch = Watch {
        handle: handle.clone(),
        store: p.store.clone(),
        run: p.run.id.clone(),
        id: id.clone(),
        cancel: srv.task_cancellation,
        expired: false,
    };
    drop(srv);
    let remaining = deadline.saturating_sub(now());
    if remaining <= 0 {
        watch.expired = true;
        p.emit("timeout", &Value::Null);
        return Err(Fault::upstream("Original MCP task expired. Operation not resubmitted."));
    }
    let follow_task = async {
        let first = match initial {
            Some(task) => task,
            None => {
                p.emit("reconnecting", &Value::Null);
                read(handle, "tasks/get", &id, p).await?
            }
        };
        follow(handle, &id, first, p).await
    };
    if let Ok(result) = timeout(Duration::from_millis(remaining as u64), follow_task).await
    {
        watch.cancel = false;
        return result;
    }
    watch.expired = true;
    p.emit("timeout", &Value::Null);
    Err(Fault::upstream(
        "MCP task timed out. The original operation was not resubmitted.",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn invalid_or_duplicate_requests_are_never_inferred_from_untrusted_fields() {
        assert!(task_id(&json!({"taskId":" "})).is_err());
        assert!(Mode::parse(&json!("forbidden")).is_none());
        assert!(Mode::parse(&Value::Null).is_none());
        assert_eq!(delay(&json!({"pollInterval":0}), 150), 100);
        assert_eq!(delay(&json!({}), 300), 600);
    }
}
