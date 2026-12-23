//! Antigravity App host bridge. Use the current user's live Hub registration,
//! never a guessed port or the separate antigravity-cli profile.
use super::*;
use reqwest::header::HeaderValue;
use std::path::Path;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registration {
    pid: u32,
    http_port: u16,
    csrf_token: String,
}

pub(super) struct Hub {
    client: reqwest::Client,
    port: u16,
    auth: HeaderValue,
    pid: u32,
}

pub(crate) struct Turn {
    hub: Hub,
    id: String,
    offset: usize,
    model: String,
}

fn offline() -> Fault {
    Fault::conflict("未连接到本机 Antigravity 后端。请打开 Antigravity App，等待它启动后刷新。")
}

#[cfg(windows)]
fn owns_listener(pid: u32, port: u16) -> bool {
    use windows_sys::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER;
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
    };
    // Confirm the process behind this exact registered loopback listener,
    // including after upgrades or an unclean shutdown left a stale registration.
    let mut size = 0u32;
    let get = |buf, size: &mut u32| unsafe {
        GetExtendedTcpTable(buf, size, 0, 2, TCP_TABLE_OWNER_PID_LISTENER, 0)
    };
    if get(std::ptr::null_mut(), &mut size) != ERROR_INSUFFICIENT_BUFFER
        || !(4..=1024 * 1024).contains(&size)
    {
        return false;
    }
    let mut raw = vec![0u32; (size as usize).div_ceil(4) + 256];
    size = (raw.len() * 4) as u32;
    if get(raw.as_mut_ptr().cast(), &mut size) != 0 {
        return false;
    }
    let n = raw[0] as usize;
    if n > (raw.len() - 1) * 4 / std::mem::size_of::<MIB_TCPROW_OWNER_PID>() {
        return false;
    }
    // MIB_TCPTABLE_OWNER_PID is a DWORD count followed by n DWORD-aligned rows.
    let rows =
        unsafe { std::slice::from_raw_parts(raw[1..].as_ptr().cast::<MIB_TCPROW_OWNER_PID>(), n) };
    rows.iter().any(|r| {
        r.dwOwningPid == pid
            && r.dwLocalAddr.to_ne_bytes() == [127, 0, 0, 1]
            && u16::from_be(r.dwLocalPort as u16) == port
    })
}

#[cfg(windows)]
fn genuine(pid: u32, port: u16) -> bool {
    let Some(path) = crate::acp::installed::image_path(pid) else {
        return false;
    };
    let Some(root) = path.ancestors().nth(3) else {
        return false;
    };
    let app = root.join("Antigravity.exe");
    if path != root.join("resources/bin/language_server.exe")
        || !app.is_file()
        || !root.join("resources/app.asar").is_file()
    {
        return false;
    }
    owns_listener(pid, port)
}

#[cfg(not(windows))]
fn genuine(_: u32, _: u16) -> bool {
    false
}

fn registration(dir: &Path) -> Result<Registration> {
    let mut files = std::fs::read_dir(dir)
        .map_err(|_| offline())?
        .flatten()
        .filter_map(|entry| {
            let p = entry.path();
            let port = p
                .file_name()?
                .to_str()?
                .strip_prefix("hub_")?
                .strip_suffix(".json")?
                .parse::<u16>()
                .ok()?;
            if !entry.file_type().ok()?.is_file() || port < 1024 {
                return None;
            }
            let m = entry.metadata().ok()?;
            if m.len() > 4096 {
                return None;
            }
            Some((m.modified().ok()?, p, port))
        })
        .collect::<Vec<_>>();
    files.sort_unstable_by_key(|row| std::cmp::Reverse(row.0));
    for (_, path, port) in files.into_iter().take(64) {
        let Some(info) = std::fs::read(path)
            .ok()
            .and_then(|b| serde_json::from_slice::<Registration>(&b).ok())
        else {
            continue;
        };
        if info.http_port == port && !info.csrf_token.is_empty() && genuine(info.pid, port) {
            return Ok(info);
        }
    }
    Err(offline())
}

fn visible(id: &str, t: &Value) -> bool {
    valid_id(id)
        && t["trajectoryType"] == "CORTEX_TRAJECTORY_TYPE_CASCADE"
        && t["trajectoryMetadata"]["rootConversationId"]
            .as_str()
            .is_none_or(|root| root.is_empty() || root == id)
        && t["annotations"]["archived"] != true
        && t["annotations"]["isArchived"] != true
}

fn title(t: &Value) -> String {
    compact_title(
        t["annotations"]["title"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| t["summary"].as_str())
            .unwrap_or_default(),
    )
}

fn idle(t: &Value) -> bool {
    t["status"] == "CASCADE_RUN_STATUS_IDLE"
}
fn count(t: &Value) -> Result<usize> {
    // The protobuf JSON encoding omits a zero step count.
    if t.get("stepCount").is_none() {
        return Ok(0);
    }
    t["stepCount"]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .filter(|n| *n <= 10_000_000)
        .ok_or_else(unsupported)
}
fn answer(s: &Value) -> Option<&str> {
    let a = &s["plannerResponse"];
    a["modifiedResponse"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| a["response"].as_str())
        .filter(|s| !s.trim().is_empty())
}
fn visible_step(s: &Value) -> Option<Value> {
    if let Some(u) = s.get("userInput") {
        if let Some(text) = u["userResponse"].as_str().filter(|v| !v.is_empty()) {
            return message("user", text);
        }
        let text = u["items"]
            .as_array()?
            .iter()
            .filter_map(|item| item["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        return message("user", &text);
    }
    message("assistant", answer(s)?)
}
fn selected_model(s: &Value) -> Option<&str> {
    let user = s.get("userInput")?;
    let p = &user["userConfig"]["plannerConfig"];
    p["planModel"]
        .as_str()
        .or_else(|| p["requestedModel"]["model"].as_str())
        .filter(|s| {
            s.starts_with("MODEL_")
                && s.len() <= 150
                && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        })
}

fn matched_reply(steps: &[Value], mid: &str) -> Result<Option<String>> {
    let Some(start) = steps
        .iter()
        .position(|s| s["userInput"]["clientMessageId"] == mid)
    else {
        return Ok(None);
    };
    let run = steps[start]["metadata"]["executionId"].as_str();
    let mut reply = None;
    for step in &steps[start + 1..] {
        if step.get("userInput").is_some() {
            break;
        }
        if run.is_some() && step["metadata"]["executionId"].as_str() != run {
            continue;
        }
        if let Some(text) = answer(step) {
            reply = Some(text.to_owned());
        }
    }
    Ok(reply)
}

impl Hub {
    pub async fn connect() -> Result<Self> {
        let home = std::env::var_os("USERPROFILE").ok_or_else(offline)?;
        let dir = Path::new(&home).join(".gemini/antigravity/daemon");
        let info = tokio::task::spawn_blocking(move || registration(&dir))
            .await
            .map_err(|_| offline())??;
        let mut auth = HeaderValue::from_str(&info.csrf_token).map_err(|_| offline())?;
        auth.set_sensitive(true);
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| offline())?;
        Ok(Self {
            client,
            port: info.http_port,
            auth,
            pid: info.pid,
        })
    }

    async fn call(&self, method: &'static str, request: Value) -> Result<Value> {
        let pid = self.pid;
        let port = self.port;
        let write = method == "SendUserCascadeMessage";
        if !tokio::task::spawn_blocking(move || genuine(pid, port))
            .await
            .unwrap_or(false)
        {
            return Err(if write {
                not_sent("Antigravity 后端已重启，消息未发送。")
            } else {
                offline()
            });
        }
        let transport = || if write { uncertain() } else { offline() };
        let mut response = self
            .client
            .post(format!(
                "http://127.0.0.1:{port}/exa.language_server_pb.LanguageServerService/{method}"
            ))
            .header("Connect-Protocol-Version", "1")
            .header("X-Codeium-Csrf-Token", self.auth.clone())
            .json(&request)
            .send()
            .await
            .map_err(|_| transport())?;
        if !response.status().is_success() {
            if write && response.status().is_client_error() {
                return Err(not_sent(
                    "Antigravity 拒绝了本轮请求。请检查应用版本、模型及会话状态。",
                ));
            }
            return Err(transport());
        }
        let mut bytes = Vec::new();
        while let Some(part) = response.chunk().await.map_err(|_| transport())? {
            if bytes.len() + part.len() > 32 * 1024 * 1024 {
                return Err(Fault::conflict("Antigravity 会话数据超过单次读取上限。"));
            }
            bytes.extend_from_slice(&part);
        }
        serde_json::from_slice(&bytes).map_err(|_| transport())
    }

    async fn index(&self) -> Result<Value> {
        let mut r = self.call("GetAllCascadeTrajectories", json!({})).await?;
        if r == json!({}) {
            return Ok(json!({}));
        }
        if !r["trajectorySummaries"].is_object() {
            return Err(unsupported());
        }
        Ok(r["trajectorySummaries"].take())
    }

    pub async fn list(&self, query: &Query) -> Result<Value> {
        let index = self.index().await?;
        let mut list = Vec::new();
        for (id, t) in index.as_object().ok_or_else(unsupported)? {
            if !visible(id, t) {
                continue;
            }
            let name = title(t);
            if !query.matches(&name, id) {
                continue;
            }
            let cwd = t["trajectoryMetadata"]["workspaceUris"][0]
                .as_str()
                .and_then(local_path);
            list.push(json!({"command":key(AG,id),"title":name,"updated":t["lastModifiedTime"].as_str(),"busy":!idle(t),"cwd":cwd,
                "project_id":t["trajectoryMetadata"]["projectId"].as_str()}));
        }
        list.sort_by(|a, b| b["updated"].as_str().cmp(&a["updated"].as_str()));
        let mut result = page(list, query)?;
        if query.cursor.is_none() {
            result["projects"] = json!(self.projects().await.unwrap_or_default());
        }
        Ok(result)
    }

    async fn projects(&self) -> Result<Vec<Value>> {
        let index = self.call("ListProjects", json!({})).await?;
        let Some(ids) = index["projectIds"].as_array().filter(|v| !v.is_empty()) else {
            return Ok(vec![]);
        };
        let data = self.call("ReadProjects", json!({"ids":ids})).await?;
        Ok(data["projects"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| {
                let id = p["id"].as_str()?;
                let roots = p["projectResources"]["resources"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|r| local_path(r["folderUri"].as_str()?))
                    .collect::<Vec<_>>();
                Some(json!({"id":id,"name":p["name"].as_str(),"roots":roots}))
            })
            .collect())
    }

    pub(super) async fn models(&self) -> Result<Vec<Value>> {
        let v = self.call("GetCascadeModelConfigData", json!({})).await?;
        Ok(catalog_rows(&v))
    }

    async fn choose_model(&self, opts: &super::CliTurnOptions) -> Result<String> {
        if let Some(requested) = opts.model_override.as_deref() {
            let rows = self.models().await?;
            let row = rows
                .iter()
                .find(|r| r["id"] == requested)
                .ok_or_else(|| Fault::conflict("该桌面模型已不可用，请刷新模型列表。"))?;
            if let Some(e) = opts.effort_override.as_deref() {
                return row["variants"][e]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| Fault::invalid("该桌面模型不提供所选推理强度。"));
            }
            return Ok(requested.to_owned());
        }
        if opts.effort_override.is_some() {
            return Err(Fault::invalid("请先选择桌面模型。"));
        }
        self.default_model().await
    }

    async fn default_model(&self) -> Result<String> {
        let configs = self.call("GetCascadeModelConfigData", json!({})).await?;
        let model = configs["defaultOverrideModelConfig"]["modelOrAlias"]["model"]
            .as_str()
            .filter(|s| s.starts_with("MODEL_"))
            .ok_or_else(unsupported)?;
        Ok(model.to_owned())
    }

    pub async fn start(self, cwd: &Path, opts: &super::CliTurnOptions) -> Result<(String, Turn)> {
        let uri = reqwest::Url::from_directory_path(cwd).map_err(|_| unsupported())?;
        let model = self.choose_model(opts).await?;
        let result = self.call("StartCascade", start_request(&uri)).await?;
        let id = result["cascadeId"]
            .as_str()
            .filter(|s| valid_id(s))
            .ok_or_else(unsupported)?;
        Ok((
            id.into(),
            Turn {
                hub: self,
                id: id.into(),
                offset: 0,
                model,
            },
        ))
    }

    pub async fn lookup(&self, id: &str) -> Result<Value> {
        let mut index = self.index().await?;
        index
            .get_mut(id)
            .filter(|t| visible(id, t))
            .map(Value::take)
            .ok_or_else(missing)
    }

    // Desktop 2.39 paginates with stepOffset. Some versions ignore
    // startIndex/maxSteps and return the entire trajectory instead.
    async fn steps(&self, id: &str, from: usize, to: usize, total: usize) -> Result<Vec<Value>> {
        let mut rows = Vec::new();
        for _ in 0..8 {
            let at = from + rows.len();
            if at >= to {
                break;
            }
            let mut r = self
                .call(
                    "GetCascadeTrajectorySteps",
                    json!({"cascadeId":id,"stepOffset":at}),
                )
                .await?;
            let Some(items) = r["steps"].as_array_mut() else {
                break;
            };
            if items.is_empty() {
                break;
            }
            let skip = if at > 0 && items.len() == total {
                at
            } else {
                0
            };
            let before = rows.len();
            rows.extend(items.drain(..).skip(skip).take(to - at));
            if before == rows.len() {
                break;
            }
        }
        Ok(rows)
    }

    pub async fn messages(&self, id: &str, query: &Query) -> Result<Value> {
        let t = self.lookup(id).await?;
        let total = count(&t)?;
        let end = if query.cursor.is_none() {
            total
        } else {
            query.offset()?.min(total)
        };
        let start = end.saturating_sub(HISTORY);
        let steps = self.steps(id, start, end, total).await?;
        let messages = steps.iter().filter_map(visible_step).collect();
        Ok(history(
            messages,
            !idle(&t),
            (start > 0).then(|| start.to_string()),
        ))
    }

    pub async fn prepare(self, id: &str, opts: &super::CliTurnOptions) -> Result<Turn> {
        let t = self.lookup(id).await?;
        if !idle(&t) {
            return Err(busy());
        }
        let offset = count(&t)?;
        if offset == 0 {
            let model = self.choose_model(opts).await?;
            return Ok(Turn {
                hub: self,
                id: id.into(),
                offset,
                model,
            });
        }
        let user_index = t["lastUserInputStepIndex"]
            .as_u64()
            .and_then(|i| usize::try_from(i).ok())
            .filter(|&i| i < offset);
        let start = user_index.unwrap_or_else(|| offset.saturating_sub(100));
        let steps = self.steps(id, start, offset, offset).await?;
        let override_model = if opts.model_override.is_some() || opts.effort_override.is_some() {
            Some(self.choose_model(opts).await?)
        } else {
            None
        };
        let model = override_model
            .as_deref()
            .or_else(|| steps.iter().rev().find_map(selected_model))
            .ok_or_else(|| {
                Fault::conflict(
                    "无法确认 Antigravity 原会话的模型。请先在原应用选择模型并发送一条消息。",
                )
            })?;
        Ok(Turn {
            hub: self,
            id: id.into(),
            offset,
            model: model.to_owned(),
        })
    }
}

// Use only plan model identifiers returned by the connected desktop.
fn catalog_rows(value: &Value) -> Vec<Value> {
    fn collect(v: &Value, out: &mut Vec<(String, String)>, depth: u8) {
        if depth > 7 || out.len() >= 256 || v["disabled"] == true || v["isDisabled"] == true {
            return;
        }
        if let Some(id) = v["modelOrAlias"]["model"]
            .as_str()
            .or_else(|| v["model"].as_str())
            .filter(|s| s.starts_with("MODEL_") && crate::acp::choices::valid_model(s))
        {
            let label = v["label"]
                .as_str()
                .or_else(|| v["displayName"].as_str())
                .unwrap_or(id);
            if !out.iter().any(|(i, _)| i == id) {
                out.push((id.into(), label.chars().take(128).collect()));
            }
            return;
        }
        if let Some(rows) = v.as_array() {
            for x in rows {
                collect(x, out, depth + 1);
            }
        }
        if let Some(map) = v.as_object() {
            for x in map.values() {
                collect(x, out, depth + 1);
            }
        }
    }
    let mut found = Vec::new();
    collect(value, &mut found, 0);
    let mut rows: Vec<Value> = Vec::new();
    for (id, label) in found {
        let clean = label.trim_end_matches(')').trim();
        let lower = clean.to_ascii_lowercase();
        let level = ["xhigh", "medium", "high", "low", "max"]
            .into_iter()
            .find(|s| {
                lower
                    .strip_suffix(s)
                    .is_some_and(|p| p.ends_with([' ', '-', '_', '(']))
            });
        let stem = level
            .map(|e| clean[..clean.len() - e.len()].trim_end_matches([' ', '-', '_', '(']))
            .unwrap_or(&label);
        if let Some(e) = level {
            if let Some(prev) = rows
                .iter_mut()
                .find(|r| r["label"] == stem && r["variants"].is_object())
            {
                prev["variants"][e] = json!(id);
                prev["efforts"].as_array_mut().unwrap().push(json!(e));
            } else {
                rows.push(json!({"label":stem,"id":id,"default_effort":e,"efforts":[e],"variants":{(e):id}}));
            }
        } else {
            rows.push(json!({"id":id,"label":label,"efforts":[]}));
        }
    }
    rows
}

fn local_path(value: &str) -> Option<std::path::PathBuf> {
    let url = reqwest::Url::parse(value).ok()?;
    if url.scheme() != "file" || url.host().is_some() {
        return None;
    }
    url.to_file_path().ok()
}

fn start_request(uri: &reqwest::Url) -> Value {
    json!({
        "workspaceUris":[uri.as_str()],
        "source":"CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
        "trajectoryType":"CORTEX_TRAJECTORY_TYPE_CASCADE"
    })
}

impl Turn {
    pub async fn send(self, text: &str) -> Result<String> {
        let check = self
            .hub
            .lookup(&self.id)
            .await
            .map_err(|_| not_sent("未能核对 Antigravity 会话，消息未发送。"))?;
        if !idle(&check) || count(&check).ok() != Some(self.offset) {
            return Err(not_sent(
                "会话已收到其他输入，请先检查原会话。未发送新消息。",
            ));
        }
        let mid = uuid::Uuid::new_v4().to_string();
        self.hub
            .call(
                "SendUserCascadeMessage",
                json!({
                    "cascadeId":self.id,"items":[{"text":text}],"clientMessageId":mid,
                    "cascadeConfig":{"plannerConfig":{"planModel":self.model}}
                }),
            )
            .await?;
        let mut delay = 400;
        let mut quiet = 0;
        loop {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            delay = (delay + 300).min(2500);
            let current = self.hub.lookup(&self.id).await.map_err(|_| uncertain())?;
            if !idle(&current) {
                quiet = 0;
                continue;
            }
            let total = count(&current)?;
            if total > self.offset {
                let rows = self
                    .hub
                    .steps(&self.id, self.offset, total, total)
                    .await
                    .map_err(|_| uncertain())?;
                if let Some(answer) = matched_reply(&rows, &mid)? {
                    return Ok(answer);
                }
            }
            // Persisted steps can briefly trail the live status.
            quiet += 1;
            if quiet >= 5 {
                return Err(uncertain());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn new_cascade_sets_client_source_and_uses_local_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let uri = reqwest::Url::from_directory_path(dir.path()).unwrap();
        let req = start_request(&uri);
        assert_eq!(req["source"], "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT");
        assert!(super::super::same_root(
            dir.path(),
            &local_path(req["workspaceUris"][0].as_str().unwrap())
                .unwrap()
                .to_string_lossy()
        ));
        assert!(local_path("file://remote/share").is_none());
        assert!(local_path("https://example.com").is_none());
        assert_eq!(count(&json!({})).unwrap(), 0);
    }

    #[test]
    fn matches_the_submitted_message_and_execution_only() {
        let steps = vec![
            json!({"userInput":{"clientMessageId":"earlier"}}),
            json!({"plannerResponse":{"response":"old"}}),
            json!({"userInput":{"clientMessageId":"mine"},"metadata":{"executionId":"a"}}),
            json!({"plannerResponse":{"thinking":"private"}}),
            json!({"plannerResponse":{"response":"answer"},"metadata":{"executionId":"a"}}),
            json!({"plannerResponse":{"response":"other run"},"metadata":{"executionId":"b"}}),
            json!({"userInput":{"clientMessageId":"theirs"}}),
            json!({"plannerResponse":{"response":"their answer"},"metadata":{"executionId":"a"}}),
        ];
        assert_eq!(
            matched_reply(&steps, "mine").unwrap().as_deref(),
            Some("answer")
        );
        assert_eq!(matched_reply(&steps, "absent").unwrap(), None);
        assert!(visible_step(&steps[3]).is_none());
        assert!(visible_step(&json!({"mcpTool":{"input":"private"}})).is_none());
    }
}
