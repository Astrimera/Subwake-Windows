use super::{Delivery, Stream, context};
use crate::{
    provider::{Definition, Reply},
    qq_bridge::{QqBridgeConfigPatch, config},
    store::Store,
    types::{Call, now},
};
use anyhow::Result;
use serde_json::{Value, json};

fn tools() -> Vec<Definition> {
    vec![Definition {
        name: "follow_up_chat".into(),
        description: "Forward".into(),
        parameters: json!({"type":"object","properties":{"project_id":{"type":"string"}},"required":["project_id"],"additionalProperties":false}),
    }]
}

#[test]
fn schema_keeps_other_options_and_tool_decisions_never_reach_execution() {
    let tools = tools();
    let d = Delivery::with_tools(true, Some("[]".into()), &tools);
    let mut body = json!({"text":{"verbosity":"low"},"input":[{"role":"user","content":"Hi"}],
        "tools":[{"type":"function","name":"follow_up_chat","parameters":tools[0].parameters},
                 {"type":"web_search"}]});
    d.apply(&mut body);
    assert_eq!(body["text"]["verbosity"], "low");
    let schema = &body["text"]["format"];
    assert_eq!(schema["strict"], true);
    assert_eq!(schema["schema"]["required"], json!(["qq_notice", "text"]));
    assert_eq!(
        schema["schema"]["properties"]["qq_notice"]["enum"],
        json!(["send", "skip", "question"])
    );
    assert_eq!(
        body["tools"][0]["parameters"]["required"],
        json!(["project_id", "subwake_qq"])
    );
    assert_eq!(body["tools"][1], json!({"type":"web_search"}));
    assert!(
        tools[0].parameters["properties"]
            .get("subwake_qq")
            .is_none()
    );
    let call = |decision: &str| Call {
        id: "c".into(),
        name: "follow_up_chat".into(),
        arguments: json!({"project_id":"p","subwake_qq":decision}).to_string(),
    };
    let mut r = Reply {
        text: "第一句。".into(),
        calls: vec![call("send")],
        ..Default::default()
    };
    assert_eq!(d.finish(&mut r), Some("send"));
    assert_eq!(r.calls[0].arguments, r#"{"project_id":"p"}"#);
    r.calls = vec![call("send"), call("skip")];
    assert_eq!(d.finish(&mut r), None);
    assert!(r.calls.iter().all(|c| !c.arguments.contains("subwake_qq")));
    r.calls = vec![call("send")];
    r.text.clear();
    assert_eq!(d.finish(&mut r), None);
}

#[test]
fn streaming_and_saved_text_agree_for_json_escapes_unicode_and_plain_commentary() {
    let d = Delivery::with_tools(true, None, &[]);
    for (raw, visible, label) in [
        (
            r#"{"qq_notice":"send","text":"设计\n\"A\"\\B\uD83C\uDF86"}"#,
            "设计\n\"A\"\\B🎆",
            Some("send"),
        ),
        (
            r#" { "qq_notice" : "skip", "text" : "进度" }"#,
            "进度",
            Some("skip"),
        ),
        (
            r#"{"qq_notice":"question","text":"请选一项"}"#,
            "请选一项",
            Some("question"),
        ),
        (r#"{"qq_notice":"wrong","text":"结果"}"#, "结果", None),
        (r#"{"qq_notice":"send","text":"未完成"#, "未完成", None),
        ("[[qq:send]]在检查。", "在检查。", Some("send")),
        ("没有标记。", "没有标记。", None),
    ] {
        for size in [1, 3, 7, 1000] {
            let mut s = Stream::new(true);
            let chunks: String = raw
                .chars()
                .collect::<Vec<_>>()
                .chunks(size)
                .filter_map(|v| s.push(v.iter().collect()))
                .collect();
            assert_eq!(chunks, visible, "chunk size {size}");
        }
        let mut r = Reply {
            text: raw.into(),
            ..Default::default()
        };
        assert_eq!(d.finish(&mut r), label);
        assert_eq!(r.text, visible);
    }
}

#[tokio::test]
async fn scoped_history_distinguishes_delivery_queue_and_uncollected_messages() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path().into()).await?;
    config::apply_patch(
        &store,
        QqBridgeConfigPatch {
            allowed_users: Some(vec!["100001".into(), "100002".into()]),
            enabled: Some(true),
            ..Default::default()
        },
    )
    .await?;
    config::state_set(&store, "run_target:r", "100001").await?;
    config::state_set(&store, "top_watermark_seq", "0").await?;
    sqlx::query("INSERT INTO runs(id,chat_id,request_key,request_hash,state,model_id,max_steps,created_at,updated_at)
        VALUES('r','top','qq:first','hash','running','m',0,1,1)").execute(&store.pool).await?;
    for (n, peer, key, status, chat, body) in [
        (1, "100001", "top_msg:1", "sent", "top", "已发方案"),
        (2, "100001", "top_msg:2", "queued", "top", "正在排队"),
        (3, "100002", "top_msg:3", "sent", "top", "其他收件人"),
        (4, "100001", "top_msg:4", "failed", "top", "投递失败"),
        (5, "100001", "top_msg:5", "sent", "project", "项目内容"),
        (6, "100001", "approval_card:6", "sent", "top", "审批卡片"),
    ] {
        sqlx::query("INSERT INTO qq_bridge_outgoing(id,dedup_key,qq_user,kind,text_content,status,attempts,
                created_at,updated_at,target_chat_id,enqueue_seq) VALUES(?,?,?,'text',?,?,0,?,?,?,?)")
            .bind(format!("row{n}")).bind(key).bind(peer).bind(body).bind(status).bind(now()-1000+n)
            .bind(now()-1000+n).bind(chat).bind(n).execute(&store.pool).await?;
    }
    for label in ["skip", "send"] {
        sqlx::query("INSERT INTO messages(chat_id,run_id,item,created_at) VALUES('top','r',?,?)")
            .bind(json!({"type":"assistant","text":format!("recent-{label}"),"qq_notice":label,"calls":[]}).to_string())
            .bind(now()).execute(&store.pool).await?;
    }
    let history = context::recent(&store, "r").await?.unwrap();
    let rows: Value = serde_json::from_str(&history)?;
    assert_eq!(rows.as_array().unwrap().len(), 3, "{history}");
    assert_eq!(rows[0]["text"], "已发方案");
    assert_eq!(rows[0]["state"], "sent");
    assert_eq!(rows[1]["text"], "正在排队");
    assert_eq!(rows[1]["state"], "pending");
    assert_eq!(rows[2]["text"], "recent-send");
    assert_eq!(rows[2]["state"], "pending");
    let d = Delivery::with_tools(true, Some(history), &[]);
    let mut req = json!({"input":[{"role":"user","content":"最新问题"}]});
    d.apply(&mut req);
    assert_eq!(req["input"][0]["role"], "user");
    assert_eq!(req["input"][1]["role"], "developer");
    assert_eq!(req["input"][2]["content"], "最新问题");
    assert!(!req.to_string().contains("100001"));
    config::state_set(&store, "delivery_context_since", &(now() + 1).to_string()).await?;
    assert_eq!(context::recent(&store, "r").await?.as_deref(), Some("[]"));
    sqlx::query("UPDATE runs SET request_key='desktop:1'")
        .execute(&store.pool)
        .await?;
    assert!(context::recent(&store, "r").await?.is_none());
    Ok(())
}
