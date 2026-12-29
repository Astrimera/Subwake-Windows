use super::NativeClient;
use crate::error::{Fault, Result};
use crate::qq_bridge::{config, media::safe_filename, onebot::HistoryPage, runtime::json_id};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

fn verified_download(mut response: Value, target: &Path, name: String) -> Result<Value> {
    // Node's path.resolve normalizes Windows separators. Compare components,
    // then use only our own destination for the subsequent scoped open.
    if response["file"].as_str().map(Path::new) != Some(target) {
        return Err(Fault::upstream("QQ 下载目标不匹配"));
    }
    response["file"] = json!(target);
    response["file_name"] = name.into();
    Ok(response)
}

impl NativeClient {
    pub(in crate::qq_bridge) async fn send_group_text(
        &self,
        account: &str,
        group: &str,
        seq: i64,
        text: &str,
    ) -> Result<Value> {
        let store = self.inner.state.lock().await.store.clone()
            .ok_or_else(|| Fault::conflict("原生 QQ 未连接"))?;
        let snapshot = self.snapshot().await;
        let allowed: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM qq_group_turns t
             JOIN qq_group_agents a ON a.id=t.agent_id
             JOIN qq_bridge_config c ON c.id=1 AND c.qq_account=a.account
             WHERE t.seq=? AND t.state='sending' AND t.reply=? AND a.account=?
                AND a.group_id=? AND c.enabled=1 AND a.enabled=1)"
        ).bind(seq).bind(text).bind(account).bind(group).fetch_one(&store.pool).await?;
        if !allowed || snapshot["phase"] != "logged_in" || snapshot["uin"] != account
            || !store.prompt_injection_settings().await?.developer_mode
        {
            return Err(Fault::conflict("QQ 群分身已停用或账号已切换"));
        }
        self.call("send_group_text", json!({"account":account,"group_id":group,"text":text})).await
    }

    pub(crate) async fn action(&self, action: &str, params: Value) -> Result<Value> {
        let store = self
            .inner
            .state
            .lock()
            .await
            .store
            .clone()
            .ok_or_else(|| Fault::conflict("原生 QQ 连接器尚未配置"))?;
        let cfg = config::load_config(&store).await?;
        let snapshot = self.snapshot().await;
        match action {
            "get_status" => Ok(
                json!({"online":snapshot["phase"] == "logged_in","good":snapshot["phase"] == "logged_in"}),
            ),
            "get_login_info" => {
                let uin = snapshot["uin"]
                    .as_str()
                    .ok_or_else(|| Fault::conflict("QQ 尚未登录"))?;
                Ok(json!({"user_id":uin,"nickname":""}))
            }
            "send_private_msg" | "upload_private_file" => {
                let uin = params["user_id"]
                    .as_str()
                    .map(str::to_owned)
                    .or_else(|| params["user_id"].as_u64().map(|value| value.to_string()))
                    .ok_or_else(|| Fault::invalid("缺少 QQ 收件人"))?;
                if !cfg.enabled || !config::is_authorized_qq_user(&store, &cfg, &uin).await? {
                    return Err(Fault::conflict("QQ 发送未启用或收件人不在白名单/项目链接列表"));
                }
                if !cfg.qq_account.is_empty()
                    && snapshot["uin"].as_str() != Some(cfg.qq_account.as_str())
                {
                    return Err(Fault::conflict("当前 QQ 账号与桥接配置不一致"));
                }
                if action == "upload_private_file" {
                    let path = params["file"]
                        .as_str()
                        .ok_or_else(|| Fault::invalid("缺少文件路径"))?;
                    return self
                        .send_media(&store, &uin, path, params["name"].as_str(), false)
                        .await;
                }
                let segments = params["message"]
                    .as_array()
                    .ok_or_else(|| Fault::invalid("缺少 QQ 消息内容"))?;
                if segments.len() != 1 {
                    return Err(Fault::invalid("原生 QQ 每次发送一个文本或附件"));
                }
                let segment = &segments[0];
                match segment["type"].as_str() {
                    Some("text") => {
                        self.call(
                            "send_text",
                            json!({"uin":uin,"text":segment["data"]["text"]}),
                        )
                        .await
                    }
                    Some("image") => {
                        let file = segment["data"]["file"]
                            .as_str()
                            .ok_or_else(|| Fault::invalid("缺少图片路径"))?;
                        let path = reqwest::Url::parse(file)
                            .ok()
                            .and_then(|url| url.to_file_path().ok())
                            .ok_or_else(|| Fault::invalid("原生 QQ 图片必须为本地文件"))?;
                        self.send_media(&store, &uin, &path.to_string_lossy(), None, true)
                            .await
                    }
                    _ => Err(Fault::invalid("不支持的原生 QQ 消息类型")),
                }
            }
            "get_file" | "get_image" => {
                let id = params["file_id"]
                    .as_str()
                    .or_else(|| params["file"].as_str())
                    .unwrap_or("");
                if !id.starts_with("native:") || uuid::Uuid::parse_str(&id[7..]).is_err() {
                    return Err(Fault::invalid("原生 QQ 附件标识无效"));
                }
                let raw = config::state_get(&store, &format!("native_media:{id}"))
                    .await?
                    .ok_or_else(|| Fault::invalid("原生 QQ 附件记录不存在"))?;
                let reference: Value = serde_json::from_str(&raw)?;
                let user = reference["user_id"].as_str().unwrap_or("");
                if !cfg.enabled
                    || !config::is_authorized_qq_user(&store, &cfg, user).await?
                    || reference["self_uin"] != snapshot["uin"]
                {
                    return Err(Fault::conflict("QQ 附件所属账号或收件权限已变化"));
                }
                let name = safe_filename(
                    reference["name"].as_str().unwrap_or("attachment.bin"),
                    "attachment.bin",
                );
                let path = super::downloads_dir(&store.root)
                    .join(format!("{}_{}", &id[7..], name));
                let response = self.call("download", json!({
                    "msg_id":reference["msg_id"],"element_id":reference["element_id"],"peer_uid":reference["peer_uid"],
                    "path":path,"expected_bytes":reference["bytes"],"online":reference["online"],
                })).await?;
                verified_download(response, &path, name)
            }
            _ => Err(Fault::invalid("原生 QQ 不支持该接口")),
        }
    }

    pub(in crate::qq_bridge) async fn history(
        &self,
        uin: &str,
        count: i64,
        cursor: Option<&str>,
    ) -> Result<HistoryPage> {
        let store = self.inner.state.lock().await.store.clone()
            .ok_or_else(|| Fault::conflict("原生 QQ 连接器尚未配置"))?;
        let cfg = config::load_config(&store).await?;
        let snapshot = self.snapshot().await;
        let account = snapshot["uin"].as_str().unwrap_or("");
        if snapshot["phase"] != "logged_in" || account.is_empty()
            || (!cfg.qq_account.is_empty() && cfg.qq_account != account)
            || !cfg.enabled || !config::is_authorized_qq_user(&store, &cfg, uin).await?
        {
            return Err(Fault::conflict("QQ 历史查询账号或授权已变化"));
        }
        let response = self.call("history", json!({"uin":uin,"count":count,"cursor":cursor})).await?;
        let mut page = HistoryPage::parse(response, true)?;
        for record in std::mem::take(&mut page.messages) {
            if json_id(record.get("senderUin")).as_deref() == Some(uin)
                && let Some(event) = super::events::normalize(&store, &cfg, account, &record).await?
            {
                page.messages.push(event);
            }
        }
        Ok(page)
    }

    async fn send_media(
        &self,
        store: &crate::store::Store,
        uin: &str,
        raw: &str,
        name: Option<&str>,
        image: bool,
    ) -> Result<Value> {
        let path = dunce::canonicalize(PathBuf::from(raw)).map_err(Fault::internal)?;
        let spool = dunce::canonicalize(super::super::runtime::QqBridge::spool_dir(store))
            .map_err(Fault::internal)?;
        if !path.starts_with(spool) || !path.is_file() {
            return Err(Fault::invalid("QQ 附件必须先进入已批准的发送缓存"));
        }
        let bytes = path.metadata().map_err(Fault::internal)?.len();
        self.call(if image {"send_image"} else {"send_file"}, json!({
            "uin":uin,"path":path,"name":name,"expected_bytes":bytes,
        })).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn node_resolved_download_matches_windows_target_with_mixed_separators() {
        let root = Path::new(r"C:\Subwake Data");
        let old_dir = root.join("qq-bridge/native/account/downloads");
        let dir = super::super::downloads_dir(root);
        for name in ["测试 文档.docx", "图片.png"] {
            let leaf = format!("abc_{name}");
            let target = old_dir.join(&leaf);
            let reported = dir.join(&leaf);
            assert_ne!(target.as_os_str(), reported.as_os_str());
            let result = verified_download(json!({"file":reported}), &target, name.into()).unwrap();
            assert_eq!(result["file"], json!(target));
            assert_eq!(result["file_name"], name);
        }
    }

    #[test]
    fn download_requires_the_exact_assigned_file() {
        let dir = std::env::temp_dir().join("downloads");
        let target = dir.join("abc_report.docx");
        for other in [
            json!(dir.join("def_report.docx")),
            json!(dir.join("../elsewhere/abc_report.docx")),
            json!(dir.join("sub/../abc_report.docx")),
            json!("abc_report.docx"),
            Value::Null,
        ] {
            assert!(verified_download(json!({"file":other}), &target, "report.docx".into()).is_err());
        }
    }
}
