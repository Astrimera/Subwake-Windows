//! Claude Desktop's Code tab references a local SDK transcript. The desktop
//! listing id and current transcript id are both part of the binding: Desktop
//! can replace the transcript on a later resume without changing the title.
use super::transport::Pipe;
use super::*;
use std::collections::{BTreeSet, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

struct Profile {
    desktop: PathBuf,
    config: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Entry {
    session_id: String,
    cli_session_id: String,
    cwd: PathBuf,
    title: Option<String>,
    model: Option<String>,
    last_activity_at: Option<i64>,
    is_archived: Option<bool>,
}

pub(crate) struct Turn {
    pipe: Pipe,
    id: String,
    new_listing: Option<(PathBuf, PathBuf, String)>,
}

fn profile() -> Result<Profile> {
    let local = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .ok_or_else(unsupported)?;
    let mut candidates = vec![
        local.join("Claude-Data/claude_pzs8sxrjxfjjc"),
        local.join("Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming/Claude"),
    ];
    if let Some(appdata) = std::env::var_os("APPDATA") {
        candidates.push(PathBuf::from(appdata).join("Claude"));
    }
    let desktop = candidates
        .into_iter()
        .find(|p| {
            p.is_absolute()
                && (p.join("claude-code-sessions").is_dir() || p.join("claude-code").is_dir())
        })
        .ok_or_else(|| {
            Fault::conflict("未找到 Claude Desktop 的 Code 数据，请在桌面应用中先打开 Code。")
        })?;
    let config = std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join(".claude")))
        .filter(|p| p.is_absolute())
        .ok_or_else(unsupported)?;
    Ok(Profile { desktop, config })
}

fn children(path: &Path) -> impl Iterator<Item = PathBuf> + use<> {
    fs::read_dir(path)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let ty = e.file_type().ok()?;
            if !ty.is_dir() || ty.is_symlink() {
                return None;
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if e.metadata().ok()?.file_attributes() & 0x400 != 0 {
                    return None;
                }
            }
            Some(e.path())
        })
}

fn regular(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && !m.is_symlink())
}

fn read_entry(path: &Path) -> Option<Entry> {
    let stem = path.file_stem()?.to_str()?;
    if path.extension()?.to_str()? != "json"
        || !valid_id(stem.strip_prefix("local_")?)
        || !regular(path)
        || path.metadata().ok()?.len() > 4 * 1024 * 1024
    {
        return None;
    }
    let row: Entry = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (row.session_id == stem
        && valid_id(&row.cli_session_id)
        && row.cwd.is_absolute()
        && row.is_archived != Some(true))
    .then_some(row)
}

impl Entry {
    fn id(&self) -> String {
        format!(
            "{}:{}",
            &self.session_id["local_".len()..],
            self.cli_session_id
        )
    }
}

impl Profile {
    fn engine(&self) -> Result<PathBuf> {
        let mut builds = Vec::new();
        for dir in children(&self.desktop.join("claude-code")) {
            let Ok(v) = dir
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .split('.')
                .map(str::parse::<u32>)
                .collect::<std::result::Result<Vec<_>, _>>()
            else {
                continue;
            };
            if v.len() != 3 {
                continue;
            }
            for sub in children(&dir)
                .filter(|s| {
                    s.file_name().and_then(|n| n.to_str()).is_some_and(|s| {
                        (12..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
                    })
                })
                .chain(std::iter::once(dir.clone()))
            {
                let exe = sub.join("claude.exe");
                if regular(&exe) {
                    builds.push((v.clone(), exe));
                }
            }
        }
        builds.into_iter().max().map(|(_, p)| p).ok_or_else(|| {
            Fault::conflict(
                "未找到 Claude Desktop 随附的 Code 引擎，请在桌面应用中打开 Code 并完成初始化。",
            )
        })
    }

    fn entries(&self, which: Option<&str>) -> Vec<Entry> {
        let mut out = Vec::new();
        let base = self.desktop.join("claude-code-sessions");
        for org in children(&base)
            .flat_map(|account| children(&account))
            .chain(std::iter::once(
                self.config.join("subwake-desktop-sessions"),
            ))
        {
            if let Some(id) = which {
                let Some((row, _)) = id.split_once(':') else {
                    continue;
                };
                if let Some(t) = read_entry(&org.join(format!("local_{row}.json")))
                    && t.id() == id
                {
                    out.push(t);
                }
            } else {
                for e in fs::read_dir(org).into_iter().flatten().flatten() {
                    if let Some(t) = read_entry(&e.path()) {
                        out.push(t);
                    }
                }
            }
        }
        out.sort_by_key(|s| std::cmp::Reverse(s.last_activity_at));
        out
    }

    fn lookup(&self, id: &str) -> Result<Entry> {
        let mut entries = self.entries(Some(id));
        if entries.len() != 1 {
            return Err(missing());
        }
        entries.pop().ok_or_else(missing)
    }

    fn transcript(&self, t: &Entry) -> Result<PathBuf> {
        let name = format!("{}.jsonl", t.cli_session_id);
        let mut candidates = children(&self.config.join("projects"))
            .map(|d| d.join(&name))
            .filter(|p| regular(p));
        let p = candidates.next().ok_or_else(|| {
            Fault::conflict(
                "Claude Desktop 保留了会话索引，但未找到本机 Code 历史。请先在 Code 标签页恢复原对话。",
            )
        })?;
        if candidates.next().is_some() {
            return Err(Fault::conflict(
                "发现多份同一会话的 Claude Code 历史，请在桌面应用中核对。",
            ));
        }
        Ok(p)
    }
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce(Profile) -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(move || f(profile()?))
        .await
        .map_err(|_| unsupported())?
}

pub(super) async fn list(query: Query) -> Result<Value> {
    let offset = query.offset()?;
    blocking(move |profile| {
        profile.engine()?;
        let folders = children(&profile.config.join("projects")).collect::<Vec<_>>();
        let mut seen = BTreeSet::new();
        let mut matches = profile
            .entries(None)
            .into_iter()
            .filter(|t| seen.insert(t.cli_session_id.clone()))
            .filter(|t| query.matches(t.title.as_deref().unwrap_or_default(), &t.id()))
            .skip(offset);
        let mut rows = Vec::new();
        for t in matches.by_ref().take(PAGE) {
            let name = format!("{}.jsonl", t.cli_session_id);
            let files = folders
                .iter()
                .filter(|d| regular(&d.join(&name)))
                .take(2)
                .count();
            rows.push(json!({
                "title": compact_title(t.title.as_deref().unwrap_or_default()),
                "command": key(CLAUDE, &t.id()),
                "cwd": t.cwd,
                "updated": t.last_activity_at,
                "model": t.model,
                "missing_transcript": files == 0,
                "ambiguous_transcript": files > 1,
            }));
        }
        let next = matches.next().map(|_| (offset + PAGE).to_string());
        Ok(json!({"items": rows, "next_cursor": next}))
    })
    .await
}

pub(super) async fn lookup(id: &str) -> Result<Entry> {
    let id = id.to_owned();
    blocking(move |p| {
        let row = p.lookup(&id)?;
        p.transcript(&row)?;
        p.engine()?;
        Ok(row)
    })
    .await
}

fn public_message(o: &Value, id: &str) -> Option<Value> {
    if o["sessionId"] != id
        || o["isMeta"] == true
        || o["isSidechain"] == true
        || o["isCompactSummary"] == true
    {
        return None;
    }
    let role = o["type"].as_str()?;
    if !matches!(role, "user" | "assistant") || o["message"]["role"] != role {
        return None;
    }
    let c = &o["message"]["content"];
    if let Some(text) = c.as_str() {
        return message(role, text);
    }
    let text = c
        .as_array()?
        .iter()
        .filter(|b| b["type"] == "text")
        .filter_map(|b| b["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    message(role, &text)
}

fn read_history(file: &Path, id: &str, before: Option<usize>) -> Result<Value> {
    use std::io::Read;
    let src = fs::File::open(file).map_err(|_| missing())?;
    let mut input = BufReader::new(src);
    let mut rows = VecDeque::new();
    let mut index = 0;
    let mut raw = Vec::new();
    let mut more = false;
    const MAX_LINE: u64 = 8 * 1024 * 1024;
    while before.is_none_or(|n| index < n) {
        raw.clear();
        let n = (&mut input)
            .take(MAX_LINE + 1)
            .read_until(b'\n', &mut raw)
            .map_err(|_| missing())?;
        if n == 0 {
            break;
        }
        index += 1;
        if n as u64 > MAX_LINE {
            if !raw.ends_with(b"\n") {
                input.skip_until(b'\n').map_err(|_| missing())?;
            }
            continue;
        }
        if let Ok(o) = serde_json::from_slice::<Value>(&raw)
            && let Some(msg) = public_message(&o, id)
        {
            if rows.len() == HISTORY {
                rows.pop_front();
                more = true;
            }
            rows.push_back((index - 1, msg));
        }
    }
    let next = if more {
        rows.front().map(|(n, _)| n.to_string())
    } else {
        None
    };
    Ok(history(
        rows.into_iter().map(|(_, v)| v).collect(),
        false,
        next,
    ))
}

pub(super) async fn messages(id: &str, query: Query) -> Result<Value> {
    let id = id.to_owned();
    blocking(move |profile| {
        let t = profile.lookup(&id)?;
        let before = if query.cursor.is_some() {
            Some(query.offset()?)
        } else {
            None
        };
        read_history(&profile.transcript(&t)?, &t.cli_session_id, before)
    })
    .await
}

pub(super) async fn prepare(id: &str, opts:&super::CliTurnOptions) -> Result<Turn> {
    let id = id.to_owned();
    let (exe, row) = blocking(move |p| {
        let t = p.lookup(&id)?;
        p.transcript(&t)?;
        if !t.cwd.is_dir() {
            return Err(Fault::conflict("Claude Code 的原工作目录已不存在。"));
        }
        Ok((p.engine()?, t))
    })
    .await?;
    launch(
        exe,
        &row.cwd,
        row.cli_session_id,
        opts.model_override.as_deref().or(row.model.as_deref()),
        opts.effort_override.as_deref(),
        None,
    )
    .await
}

// Keep our listing separate from Claude's account-specific metadata. Only
// the bundled Code engine creates and writes the actual transcript.
pub(super) async fn start(cwd: &Path, opts:&super::CliTurnOptions) -> Result<(String, Turn)> {
    let (exe, dir) = blocking(|p| {
        let dir = p.config.join("subwake-desktop-sessions");
        fs::create_dir_all(&dir).map_err(Fault::internal)?;
        Ok((p.engine()?, dir))
    })
    .await?;
    let listing = uuid::Uuid::new_v4().to_string();
    let id = uuid::Uuid::new_v4().to_string();
    let key = format!("{listing}:{id}");
    let turn = launch(
        exe,
        cwd,
        id,
        opts.model_override.as_deref(),
        opts.effort_override.as_deref(),
        Some((dir, cwd.to_owned(), format!("local_{listing}"))),
    )
    .await?;
    Ok((key, turn))
}

async fn launch(
    exe: PathBuf,
    cwd: &Path,
    id: String,
    model: Option<&str>,
    effort: Option<&str>,
    new_listing: Option<(PathBuf, PathBuf, String)>,
) -> Result<Turn> {
    let mut args = vec![
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-prompt-tool",
        "stdio",
        "--setting-sources",
        "user",
        if new_listing.is_some() {
            "--session-id"
        } else {
            "--resume"
        },
        &id,
    ];
    if let Some(model) = model.filter(|s| {
        !s.is_empty()
            && !s.starts_with('-')
            && s.len() < 180
            && crate::acp::choices::valid_model(s)
    }) {
        args.extend(["--model", model]);
    }
    if let Some(level) = effort { args.extend(["--effort", level]); }
    let mut pipe = Pipe::spawn(&exe, cwd, &args)?;
    let rid = uuid::Uuid::new_v4().to_string();
    pipe.write(json!({"type":"control_request","request_id":rid,"request":{"subtype":"initialize","hooks":{}}})).await?;
    loop {
        let r = pipe.read().await?;
        if r["type"] == "control_response" && r["response"]["request_id"] == rid {
            if r["response"]["subtype"] != "success" {
                return Err(Fault::conflict(
                    "Claude Code 未能恢复会话，请检查桌面应用的登录状态和历史。",
                ));
            }
            break;
        }
        if r["type"] == "result" || r["type"] == "control_request" {
            return Err(Fault::conflict("请先在 Claude Code 中确认此会话可用。"));
        }
    }
    Ok(Turn {
        pipe,
        id,
        new_listing,
    })
}

impl Turn {
    pub async fn send(mut self, text: &str) -> Result<String> {
        if let Some((dir, cwd, listing)) = self.new_listing.take() {
            use tokio::io::AsyncWriteExt;
            let entry = json!({"sessionId":listing,"cliSessionId":self.id,"cwd":cwd,
                "lastActivityAt":crate::types::now(),"title": compact_title(text)});
            let mut file = tokio::fs::File::create_new(dir.join(format!("{listing}.json")))
                .await
                .map_err(|_| not_sent("无法创建本机 Claude Code 会话索引。"))?;
            file.write_all(entry.to_string().as_bytes())
                .await
                .map_err(|_| not_sent("无法写入本机 Claude Code 会话索引。"))?;
        }
        self.pipe
            .write(
                json!({"type":"user","session_id":self.id,"parent_tool_use_id":null,
            "message":{"role":"user","content":text}}),
            )
            .await?;
        loop {
            let r = self.pipe.read().await?;
            match r["type"].as_str() {
                Some("control_request") => {
                    self.pipe.write(json!({"type":"control_response","response":{"subtype":"error",
                        "request_id":r["request_id"],"error":"Interactive approval requires the original desktop."}})).await?;
                }
                Some("result") => {
                    if r["is_error"] == true || r["subtype"] != "success" {
                        let error = r["result"].as_str().unwrap_or_default().to_lowercase();
                        if error.contains("not logged in")
                            || error.contains("authentication")
                            || error.contains("invalid api key")
                        {
                            return Err(Fault::conflict(
                                "Claude Code 尚未登录或网关凭据不可用。请先检查 Code 引擎的认证配置。",
                            ));
                        }
                        return Err(Fault::conflict(
                            "Claude Code 未完成本轮。请核对原会话、模型和授权状态。",
                        ));
                    }
                    if r["session_id"] != self.id {
                        return Err(uncertain());
                    }
                    return r["result"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .map(str::to_owned)
                        .ok_or_else(uncertain);
                }
                _ => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_user_visible_blocks_from_this_session_are_shown() {
        let mut entry = json!({"sessionId":"a","type":"assistant","message":{"role":"assistant","content":[
            {"type":"thinking","thinking":"private"},{"type":"text","text":"visible"},
            {"type":"tool_use","input":"private"}]}});
        assert_eq!(public_message(&entry, "a").unwrap()["text"], "visible");
        assert!(public_message(&entry, "b").is_none());
        entry["isSidechain"] = json!(true);
        assert!(public_message(&entry, "a").is_none());
    }
    #[test]
    fn desktop_replacement_requires_reselection_and_versions_sort_numerically() {
        let dir = tempfile::tempdir().unwrap();
        let p = Profile {
            desktop: dir.path().to_owned(),
            config: dir.path().to_owned(),
        };
        let id = uuid::Uuid::new_v4().to_string();
        let sid = uuid::Uuid::new_v4().to_string();
        let org = dir.path().join("claude-code-sessions/account/org");
        fs::create_dir_all(&org).unwrap();
        let path = org.join(format!("local_{id}.json"));
        let save = |which: &str| {
            fs::write(
                &path,
                json!({"sessionId":format!("local_{id}"),"cliSessionId":which,
            "cwd":dir.path(),"title":"Example"})
                .to_string(),
            )
            .unwrap()
        };
        save(&sid);
        let key = format!("{id}:{sid}");
        assert!(p.lookup(&key).is_ok());
        save(&uuid::Uuid::new_v4().to_string());
        assert!(p.lookup(&key).is_err());
        for sub in ["2.1.9", "2.1.310/0123456789ab", "invalid"] {
            let base = dir.path().join("claude-code").join(sub);
            fs::create_dir_all(&base).unwrap();
            fs::write(base.join("claude.exe"), []).unwrap();
        }
        assert!(
            p.engine()
                .unwrap()
                .ends_with("2.1.310/0123456789ab/claude.exe")
        );
    }
}
