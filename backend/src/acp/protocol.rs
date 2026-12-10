use crate::error::{Fault, Result};
use axum::http::StatusCode;
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_UNRELATED_LINES: usize = 4096;

async fn write_frame(writer: &mut (impl AsyncWrite + Unpin), frame: Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(&frame)?;
    bytes.push(b'\n');
    writer.write_all(&bytes).await.map_err(|e| {
        Fault::upstream_transport(format!("ACP connection failed while writing: {e}"))
    })?;
    writer.flush().await.map_err(|e| {
        Fault::upstream_transport(format!("ACP connection failed while flushing: {e}"))
    })
}

fn turn_stopped(reason: &str) -> Fault {
    Fault::new(
        StatusCode::CONFLICT,
        "acp_turn_stopped",
        format!("ACP worker stopped the turn with reason {reason}"),
    )
}

fn rpc_error(method: &str, error: &Value) -> Fault {
    let code = error["code"].as_i64();
    let message = error["message"].as_str().unwrap_or("unspecified error");
    match (method, code) {
        ("session/load", Some(-32002)) => Fault::new(
            StatusCode::CONFLICT,
            "acp_session_not_found",
            format!("ACP worker could not load the saved session: {message}"),
        ),
        ("session/prompt", Some(-32800)) => turn_stopped("cancelled"),
        (_, Some(code)) => Fault::upstream(format!("ACP {method} failed ({code}): {message}")),
        _ => Fault::upstream(format!("ACP {method} failed: {message}")),
    }
}

fn one_time_allow(params: &Value) -> Option<&str> {
    let options = params["options"].as_array()?;
    let option = options
        .iter()
        .find(|option| option["kind"] == "allow_once")?;
    let id = option["optionId"].as_str().filter(|id| !id.is_empty())?;
    (options
        .iter()
        .filter(|other| other["optionId"] == id)
        .count()
        == 1)
        .then_some(id)
}

pub(super) async fn rpc_call(
    store: Option<&crate::store::Store>,
    writer: &mut (impl AsyncWrite + Unpin),
    reader: &mut (impl AsyncBufRead + Unpin),
    req_id: u64,
    method: &str,
    params: Value,
) -> Result<Value> {
    rpc_call_streaming(store, None, writer, reader, req_id, method, params).await
}

pub(super) async fn rpc_call_streaming(
    store: Option<&crate::store::Store>,
    run: Option<&crate::types::Run>,
    writer: &mut (impl AsyncWrite + Unpin),
    reader: &mut (impl AsyncBufRead + Unpin),
    req_id: u64,
    method: &str,
    params: Value,
) -> Result<Value> {
    rpc_call_streaming_tracked(store, run, None, None, writer, reader, req_id, method, params).await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn rpc_call_streaming_tracked(
    store: Option<&crate::store::Store>,
    run: Option<&crate::types::Run>,
    task_id: Option<&str>,
    idle_timeout: Option<std::time::Duration>,
    writer: &mut (impl AsyncWrite + Unpin),
    reader: &mut (impl AsyncBufRead + Unpin),
    req_id: u64,
    method: &str,
    params: Value,
) -> Result<Value> {
    write_frame(
        writer,
        json!({"jsonrpc":"2.0","id":req_id,"method":method,"params":params}),
    )
    .await?;
    let session = params["sessionId"].as_str();
    let mut text = String::new();
    let mut skipped = 0usize;
    let mut raw = Vec::new();
    loop {
        raw.clear();
        let mut limited = (&mut *reader).take((MAX_LINE_BYTES + 1) as u64);
        let read_fut = limited.read_until(b'\n', &mut raw);
        let count = match idle_timeout {
            Some(idle) => tokio::time::timeout(idle, read_fut)
                .await
                .map_err(|_| {
                    Fault::upstream_transport(format!(
                        "ACP worker idle timeout after {}s on {method}",
                        idle.as_secs()
                    ))
                })?
                .map_err(|e| {
                    Fault::upstream_transport(format!("ACP read failed on {method}: {e}"))
                })?,
            None => read_fut.await.map_err(|e| {
                Fault::upstream_transport(format!("ACP read failed on {method}: {e}"))
            })?,
        };
        if count == 0 {
            return Err(Fault::upstream_transport(format!(
                "ACP worker exited before replying to {method}"
            )));
        }
        if count > MAX_LINE_BYTES {
            return Err(Fault::upstream(format!(
                "ACP worker line exceeded size limit on {method}"
            )));
        }
        if let Ok(frame) = serde_json::from_slice::<Value>(&raw)
            && frame["jsonrpc"] == "2.0"
        {
            if let Some(incoming) = frame["method"].as_str() {
                // Each peer owns its own request ID namespace. A client-method request
                // can legally carry the same ID as our outstanding agent-method request.
                if let Some(id) = frame.get("id") {
                    let reply = if incoming == "session/request_permission" {
                        let mut outcome = json!({"outcome":"cancelled"});
                        if let Some(store) = store
                            && method == "session/prompt" && session.is_some()
                            && frame["params"]["sessionId"].as_str() == session
                            && let Some(id) = one_time_allow(&frame["params"])
                            && store.global_permissions().await?.full_access
                        {
                            outcome = json!({"outcome":"selected","optionId":id});
                        }
                        json!({"jsonrpc":"2.0","id":id,"result":{"outcome":outcome}})
                    } else {
                        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not supported by this client"}})
                    };
                    write_frame(writer, reply).await?;
                } else if incoming == "session/update"
                    && session.is_some()
                    && frame["params"]["sessionId"].as_str() == session
                {
                    // session/load can replay an entire transcript. Consume that stream
                    // before sending the new prompt, and return only this turn's text.
                    if method == "session/prompt" {
                        let update = &frame["params"]["update"];
                        let update_kind = update["sessionUpdate"].as_str().unwrap_or("");
                        if update_kind == "agent_message_chunk"
                            && update["content"]["type"] == "text"
                            && let Some(chunk) = update["content"]["text"].as_str()
                        {
                            if text.len() + chunk.len() > MAX_OUTPUT_BYTES {
                                return Err(Fault::upstream(
                                    "ACP reply exceeded the output size limit",
                                ));
                            }
                            text.push_str(chunk);
                            if let Some(st) = store {
                                if let Some(tid) = task_id {
                                    if let Some(snap) = st.cli_runtime.update_turn(
                                        tid,
                                        Some("正在生成回复…"),
                                        session,
                                        chunk.len(),
                                    ) {
                                        super::lifecycle::emit_cli_status_event(
                                            st, run, &snap, "running", None,
                                        );
                                    }
                                }
                                if let Some(r) = run {
                                    st.emit_ephemeral(
                                        r,
                                        "model.delta",
                                        json!({"step": r.steps + 1, "text": chunk}),
                                    );
                                }
                            }
                        } else if update_kind == "agent_thought_chunk"
                            && update["content"]["type"] == "text"
                            && let Some(chunk) = update["content"]["text"].as_str()
                            && !chunk.is_empty()
                        {
                            if let Some(st) = store {
                                if let Some(tid) = task_id {
                                    if let Some(snap) = st.cli_runtime.update_turn(
                                        tid,
                                        Some("正在深度思考…"),
                                        session,
                                        0,
                                    ) {
                                        super::lifecycle::emit_cli_status_event(
                                            st, run, &snap, "running", None,
                                        );
                                    }
                                }
                                if let Some(r) = run {
                                    st.emit_ephemeral(
                                        r,
                                        "model.reasoning",
                                        json!({"step": r.steps + 1, "text": chunk}),
                                    );
                                }
                            }
                        } else if matches!(update_kind, "tool_call" | "tool_call_update") {
                            let title = update["title"]
                                .as_str()
                                .or_else(|| update["name"].as_str())
                                .unwrap_or("tool");
                            let status = update["status"].as_str().unwrap_or("");
                            let act = if status == "completed" {
                                format!("完成工具: {title}")
                            } else if status == "failed" {
                                format!("工具失败: {title}")
                            } else {
                                format!("调用工具: {title}")
                            };
                            if let Some(st) = store {
                                if let Some(tid) = task_id {
                                    if let Some(snap) =
                                        st.cli_runtime.update_turn(tid, Some(&act), session, 0)
                                    {
                                        super::lifecycle::emit_cli_status_event(
                                            st, run, &snap, "running", None,
                                        );
                                    }
                                }
                                if let Some(r) = run {
                                    st.emit_ephemeral(
                                        r,
                                        "model.reasoning",
                                        json!({"step": r.steps + 1, "text": format!("\n• {act}\n")}),
                                    );
                                }
                            }
                        }
                    }
                    continue;
                }
            } else if frame["id"].as_u64() == Some(req_id) {
                if let Some(error) = frame.get("error") {
                    return Err(rpc_error(method, error));
                }
                let mut result = frame.get("result").cloned().ok_or_else(|| {
                    Fault::upstream(format!("ACP {method} response has no result"))
                })?;
                if !text.is_empty() {
                    result
                        .as_object_mut()
                        .ok_or_else(|| Fault::upstream("Invalid ACP prompt result"))?
                        .insert("text".into(), Value::String(text));
                }
                return Ok(result);
            }
        }
        skipped += 1;
        if skipped > MAX_UNRELATED_LINES {
            return Err(Fault::upstream(format!(
                "Too many unrelated ACP messages while waiting for {method}"
            )));
        }
    }
}

pub(super) fn prompt_output(result: &Value) -> Result<String> {
    let text = result["text"]
        .as_str()
        .or_else(|| result["output"].as_str());
    match result.get("stopReason") {
        Some(reason) => match reason.as_str() {
            Some("end_turn") => Ok(text.unwrap_or_default().to_owned()),
            Some(reason @ ("cancelled" | "max_tokens" | "max_turn_requests" | "refusal")) => {
                Err(turn_stopped(reason))
            }
            _ => Err(Fault::upstream(
                "ACP worker returned an unrecognized stop reason",
            )),
        },
        // Some existing adapters send a final text field instead of a stop reason.
        None => text.map(str::to_owned).ok_or_else(|| {
            Fault::upstream("ACP prompt response contains neither text nor a stop reason")
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::BufReader;

    fn chunk(session: &str, kind: &str, text: &str) -> Value {
        json!({"jsonrpc":"2.0","method":"session/update","params":{
            "sessionId":session,"update":{"sessionUpdate":kind,"content":{"type":"text","text":text}}
        }})
    }

    fn wire(frames: Vec<Value>) -> Vec<u8> {
        let mut bytes = Vec::new();
        for frame in frames {
            serde_json::to_writer(&mut bytes, &frame).unwrap();
            bytes.push(b'\n');
        }
        bytes
    }

    #[tokio::test]
    async fn load_replay_and_foreign_updates_stay_out_of_prompt_output() {
        let bytes = wire(vec![
            chunk("saved", "agent_message_chunk", "old reply"),
            json!({"jsonrpc":"2.0","id":2,"result":{}}),
            chunk("other", "agent_message_chunk", "foreign"),
            chunk("saved", "user_message_chunk", "user"),
            chunk("saved", "agent_thought_chunk", "thought"),
            chunk("saved", "agent_message_chunk", "Hel"),
            chunk("saved", "agent_message_chunk", "lo"),
            json!({"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}),
        ]);
        let mut reader = BufReader::new(bytes.as_slice());
        let mut writer = Vec::new();
        let session = json!({"sessionId":"saved"});
        let load = rpc_call(None, &mut writer, &mut reader, 2, "session/load", session.clone())
            .await
            .unwrap();
        assert_eq!(load, json!({}));
        let prompt = rpc_call(None, &mut writer, &mut reader, 3, "session/prompt", session)
            .await
            .unwrap();
        assert_eq!(prompt_output(&prompt).unwrap(), "Hello");
    }

    #[tokio::test]
    async fn peer_requests_with_colliding_ids_get_their_own_replies() {
        let bytes = wire(vec![
            json!({"jsonrpc":"2.0","id":3,"method":"session/request_permission","params":{"sessionId":"saved"}}),
            json!({"jsonrpc":"2.0","id":"fs-1","method":"fs/read_text_file","params":{"sessionId":"saved"}}),
            json!({"jsonrpc":"2.0","id":3,"result":{"text":"done"}}),
        ]);
        let mut writer = Vec::new();
        let prompt = rpc_call(
            None,
            &mut writer,
            &mut BufReader::new(bytes.as_slice()),
            3,
            "session/prompt",
            json!({"sessionId":"saved"}),
        )
        .await
        .unwrap();
        assert_eq!(prompt_output(&prompt).unwrap(), "done");
        let sent = serde_json::Deserializer::from_slice(&writer)
            .into_iter::<Value>()
            .collect::<std::result::Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(sent.len(), 3);
        assert_eq!(
            sent[1],
            json!({"jsonrpc":"2.0","id":3,"result":{"outcome":{"outcome":"cancelled"}}})
        );
        assert_eq!(sent[2]["id"], "fs-1");
        assert_eq!(sent[2]["error"]["code"], -32601);
    }

    #[test]
    fn only_completed_turns_expose_final_text() {
        for reason in ["cancelled", "max_tokens", "max_turn_requests", "refusal"] {
            assert_eq!(
                prompt_output(&json!({"stopReason":reason,"text":"partial"}))
                    .unwrap_err()
                    .code,
                "acp_turn_stopped"
            );
        }
        assert!(prompt_output(&json!({"stopReason":"unknown"})).is_err());
        assert!(prompt_output(&json!({})).is_err());
        assert_eq!(
            prompt_output(&json!({"stopReason":"end_turn"})).unwrap(),
            ""
        );
        assert_eq!(
            prompt_output(&json!({"output":"legacy"})).unwrap(),
            "legacy"
        );
    }

    #[tokio::test]
    async fn acp_permission_reads_live_policy_for_each_active_session_request() -> anyhow::Result<()>
    {
        let tmp = tempfile::tempdir()?;
        let store = crate::store::Store::open(dunce::canonicalize(tmp.path())?).await?;
        for (enabled, session, kind, selected) in [
            (false, "active", "allow_once", false),
            (true, "active", "allow_once", true),
            (true, "other", "allow_once", false),
            (true, "active", "allow_always", false),
            (false, "active", "allow_once", false),
        ] {
            store
                .change_global_permissions(serde_json::from_value(json!({"full_access":enabled}))?)
                .await?;
            let bytes = wire(vec![
                json!({"jsonrpc":"2.0","id":"permission","method":"session/request_permission",
                    "params":{"sessionId":session,"options":[{"kind":kind,"optionId":"choice"}]}}),
                json!({"jsonrpc":"2.0","id":3,"result":{"text":"done"}}),
            ]);
            let mut writer = Vec::new();
            rpc_call(
                Some(&store),
                &mut writer,
                &mut BufReader::new(bytes.as_slice()),
                3,
                "session/prompt",
                json!({"sessionId":"active"}),
            )
            .await?;
            let response: Value =
                serde_json::from_slice(writer.split(|b| *b == b'\n').nth(1).unwrap())?;
            let expected = if selected {
                json!({"outcome":"selected","optionId":"choice"})
            } else {
                json!({"outcome":"cancelled"})
            };
            assert_eq!(response["result"]["outcome"], expected);
        }
        Ok(())
    }

    #[tokio::test]
    async fn load_not_found_and_transport_failure_are_distinct() {
        let bytes = wire(vec![
            json!({"jsonrpc":"2.0","id":2,"error":{"code":-32002,"message":"Resource not found"}}),
        ]);
        let mut reader = BufReader::new(bytes.as_slice());
        let session = json!({"sessionId":"saved"});
        let error = rpc_call(
            None,
            &mut Vec::new(),
            &mut reader,
            2,
            "session/load",
            session.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "acp_session_not_found");
        assert!(!error.is_transient_transport());
        let eof = rpc_call(None, &mut Vec::new(), &mut reader, 2, "session/load", session)
            .await
            .unwrap_err();
        assert!(eof.is_transient_transport());
    }
}
