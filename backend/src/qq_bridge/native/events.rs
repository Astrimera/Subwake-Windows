use crate::engine::Service;
use crate::error::Result;
use crate::qq_bridge::config::{self, QqBridgeConfig};
use crate::store::Store;
use crate::types::{id, now};
use serde_json::{Value, json};

pub(super) async fn ingest(service: &Service, frame: Value) -> Result<()> {
    let cfg = config::load_config(&service.store).await?;
    let self_uin = frame["self_uin"].as_str().unwrap_or("");
    let event = if frame["record"]["chatType"] == 2 {
        group_message(self_uin, frame["self_uid"].as_str(), &frame["record"])
    } else {
        normalize(&service.store, &cfg, self_uin, &frame["record"]).await?
    };
    if let Some(event) = event {
        super::super::runtime::ingest_onebot_event(service, &cfg, event).await?;
    }
    Ok(())
}

fn group_message(self_uin: &str, self_uid: Option<&str>, record: &Value) -> Option<Value> {
    let group = string_id(&record["peerUin"]);
    let peer = string_id(&record["peerUid"]);
    if group != peer && config::validate_qq_id(&peer, "group").is_ok() {
        return None;
    }
    let mut segments = Vec::new();
    for element in record["elements"].as_array()?.iter().take(128) {
        let text = &element["textElement"];
        let at = string_id(&text["atType"]);
        if at == "2" && (string_id(&text["atUid"]) == self_uin
            || self_uid.is_some_and(|uid| !uid.is_empty() && (text["atNtUid"] == uid || text["atUid"] == uid)))
        {
            segments.push(json!({"type":"at","data":{"qq":self_uin}}));
        } else if let Some(content) = text["content"].as_str() {
            segments.push(json!({"type":"text","data":{"text":content}}));
        }
    }
    Some(json!({"post_type":"message","message_type":"group","self_id":self_uin,
        "group_id":group,"user_id":string_id(&record["senderUin"]),"message_id":string_id(&record["msgId"]),
        "message":segments,"sender":{"nickname":record["sendNickName"],"card":record["sendMemberName"]}}))
}

pub(super) async fn normalize(
    store: &Store,
    cfg: &QqBridgeConfig,
    self_uin: &str,
    record: &Value,
) -> Result<Option<Value>> {
    if !cfg.enabled
        || record["chatType"].as_i64() != Some(1)
        || (!cfg.qq_account.is_empty() && cfg.qq_account != self_uin)
    {
        return Ok(None);
    }
    let sender = string_id(&record["senderUin"]);
    if sender.is_empty()
        || sender == self_uin
        || !config::is_authorized_qq_user(store, cfg, &sender).await?
    {
        return Ok(None);
    }
    let msg_id = string_id(&record["msgId"]);
    if msg_id.is_empty() {
        return Ok(None);
    }
    let mut segments = Vec::new();
    if let Some(elements) = record["elements"].as_array() {
        for element in elements.iter().take(128) {
            if element["replyElement"].is_object() {
                let reply = string_id(&element["replyElement"]["replayMsgId"]);
                if !reply.is_empty() && reply != "0" {
                    segments.push(json!({"type":"reply","data":{"id":reply}}));
                }
            }
            if let Some(content) = element["textElement"]["content"].as_str() {
                segments.push(json!({"type":"text","data":{"text":content}}));
            } else {
                let (kind, file) = if element["fileElement"].is_object() {
                    ("file", &element["fileElement"])
                } else if element["picElement"].is_object() {
                    ("image", &element["picElement"])
                } else {
                    continue;
                };
                if element["elementType"].as_i64() == Some(30) {
                    continue;
                }
                let element_id = string_id(&element["elementId"]);
                let peer_uid = record["peerUid"].as_str().unwrap_or("");
                if element_id.is_empty() || !peer_uid.starts_with("u_") {
                    continue;
                }
                let key = format!("native:{}", id());
                let name = file["fileName"].as_str().unwrap_or(if kind == "image" {
                    "qq-image.png"
                } else {
                    "qq-file.bin"
                });
                let bytes = string_id(&file["fileSize"]).parse::<u64>().unwrap_or(0);
                let reference = json!({"user_id":sender,"self_uin":self_uin,"msg_id":msg_id,"element_id":element_id,"peer_uid":peer_uid,"name":name,"bytes":bytes,"online":element["elementType"].as_i64() == Some(23)});
                config::state_set(
                    store,
                    &format!("native_media:{key}"),
                    &reference.to_string(),
                )
                .await?;
                segments.push(json!({"type":kind,"data":{"file":key,"file_id":key,"name":name,"file_name":name,"size":bytes}}));
            }
        }
    }
    if segments.is_empty() {
        return Ok(None);
    }
    Ok(Some(json!({
        "post_type":"message","message_type":"private","sub_type":"friend","self_id":self_uin,
        "user_id":sender,"message_id":msg_id,"time":string_id(&record["msgTime"]).parse::<i64>().unwrap_or_else(|_| now() / 1000),
        "message":segments,"sender":{"user_id":sender,"nickname":record["sendNickName"]},
    })))
}
fn string_id(value: &Value) -> String {
    value
        .as_str()
        .map(str::to_owned)
        .or_else(|| value.as_u64().map(|v| v.to_string()))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_group_mentions_require_a_matching_target_and_group_peer() {
        let mut record = json!({
            "peerUin": "600000001", "peerUid": "600000001", "senderUin": "200000002",
            "msgId": "1234567890123456790", "elements": [
                {"textElement":{"content":"@bot","atType":2,"atNtUid":"u_me"}},
                {"textElement":{"content":"Hi"}},
                {"fileElement":{"fileName":"ignored"}}
            ]
        });
        let convert = |record: &Value| group_message("100000001", Some("u_me"), record);
        let event = convert(&record).unwrap();
        assert_eq!(event["message_type"], "group");
        assert_eq!(event["message"][0]["data"]["qq"], "100000001");
        assert_eq!(event["message"].as_array().unwrap().len(), 2);
        record["elements"][0]["textElement"] = json!({"atType":2,"atUid":100000001});
        assert_eq!(convert(&record).unwrap()["message"][0]["type"], "at");
        record["elements"][0]["textElement"] = json!({"atType":1,"content":"@all","atNtUid":"u_me"});
        assert_eq!(convert(&record).unwrap()["message"][0]["type"], "text");
        record["peerUid"] = json!("600000002");
        assert!(convert(&record).is_none());
    }

    #[tokio::test]
    async fn whitelist_and_account_checks_precede_attachment_registration() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(directory.path().to_owned()).await.unwrap();
        let config = QqBridgeConfig {
            enabled: true,
            qq_account: "123456789".into(),
            allowed_users: vec!["987654321".into()],
            ..Default::default()
        };
        let mut record = json!({"chatType":1,"senderUin":"111112222","msgId":"1234567890123456789",
            "peerUid":"u_test_peer","elements":[{"elementId":"42","fileElement":{"fileName":"../test.txt","fileSize":"65536"}}]});
        assert!(
            normalize(&store, &config, "123456789", &record)
                .await
                .unwrap()
                .is_none()
        );
        record["senderUin"] = "987654321".into();
        assert!(
            normalize(&store, &config, "123456788", &record)
                .await
                .unwrap()
                .is_none()
        );
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM qq_bridge_state WHERE key LIKE 'native_media:%'",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert_eq!(count, 0);
        let event = normalize(&store, &config, "123456789", &record)
            .await
            .unwrap()
            .unwrap();
        let file_id = event["message"][0]["data"]["file_id"].as_str().unwrap();
        assert!(file_id.starts_with("native:"));
        assert!(!file_id.contains("test.txt"));
        let reference = config::state_get(&store, &format!("native_media:{file_id}"))
            .await
            .unwrap()
            .unwrap();
        let reference: Value = serde_json::from_str(&reference).unwrap();
        assert_eq!(reference["bytes"], 65536);
        assert_eq!(reference["user_id"], "987654321");
        record["elements"] = json!([
            {"replyElement":{"replayMsgId":"1234567890123456777"}},
            {"textElement":{"content":"批准"}}
        ]);
        let reply = normalize(&store, &config, "123456789", &record)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply["message"][0]["data"]["id"], "1234567890123456777");
        assert_eq!(reply["message"][1]["data"]["text"], "批准");

        // Bound project-chat guest QQ (outside top allowed_users) must also pass native normalize,
        // while an unbound stranger stays rejected.
        let pm_chat = store
            .create_chat(crate::store::NewChat {
                title: Some("Native PM".into()),
                ..Default::default()
            })
            .await
            .unwrap();
        config::upsert_chat_binding(
            &store,
            config::ChatBindingUpsert {
                qq_user: "3640403372".into(),
                chat_id: pm_chat.id.clone(),
                expected_chat_id: None,
                label: Some("zxq".into()),
                forward_approvals: None,
                sync_all_replies: None,
            },
        )
        .await
        .unwrap();
        let guest_record = json!({
            "chatType": 1,
            "senderUin": "3640403372",
            "msgId": "9988776655",
            "peerUid": "u_guest_peer",
            "elements": [{"textElement": {"content": "你好项目经理"}}]
        });
        let guest_event = normalize(&store, &config, "123456789", &guest_record)
            .await
            .unwrap()
            .expect("bound project-chat QQ must be accepted by native SDK normalize");
        assert_eq!(guest_event["user_id"], "3640403372");
        assert_eq!(guest_event["message"][0]["data"]["text"], "你好项目经理");
        assert!(config::is_authorized_qq_user(&store, &config, "3640403372").await.unwrap());
        assert!(!config::is_authorized_qq_user(&store, &config, "111112222").await.unwrap());
    }
}
