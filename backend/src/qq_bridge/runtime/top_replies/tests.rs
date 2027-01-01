use super::super::*;
use crate::types::Call;
use anyhow::Result;

async fn setup() -> Result<(tempfile::TempDir, Store, QqBridgeConfig)> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path().into()).await?;
    let cfg = apply_patch(
        &store,
        QqBridgeConfigPatch {
            allowed_users: Some(vec!["100001".into(), "100002".into()]),
            enabled: Some(true),
            ..Default::default()
        },
    )
    .await?;
    state_set(&store, "top_watermark_seq", "0").await?;
    sqlx::query(
        "INSERT INTO runs(id,chat_id,request_key,request_hash,state,model_id,max_steps,created_at,updated_at)
         VALUES('run','top','qq:test','hash','running','m',0,1,1)"
    ).execute(&store.pool).await?;
    state_set(&store, "run_target:run", "100002").await?;
    Ok((dir, store, cfg))
}

async fn append(store: &Store, item: Item) -> Result<i64> {
    Ok(
        sqlx::query("INSERT INTO messages(chat_id,run_id,item,created_at) VALUES('top','run',?,1)")
            .bind(serde_json::to_string(&item)?)
            .execute(&store.pool)
            .await?
            .last_insert_rowid(),
    )
}

fn assistant(text: &str) -> Item {
    Item::Assistant {
        text: text.into(),
        calls: vec![],
        provider_items: vec![],
    }
}

fn plan() -> Item {
    Item::Tool {
        call_id: "plan".into(),
        name: "update_plan".into(),
        output: json!({"ok":true, "plan":{"chat_id":"top","run_id":"run",
            "explanation":"internal details",
            "items":[{"step":"查原因","status":"in_progress"},{"step":"验证","status":"pending"}]}}),
    }
}

async fn queued(store: &Store) -> Result<Vec<String>> {
    Ok(
        sqlx::query_scalar("SELECT text_content FROM qq_bridge_outgoing ORDER BY enqueue_seq")
            .fetch_all(&store.pool)
            .await?,
    )
}

async fn labeled(store: &Store, reply: &str) -> Result<i64> {
    let mut text = reply.to_owned();
    let kind = crate::qq_bridge::notice::extract(&mut text);
    let run = store.run("run").await?;
    let seq = store
        .record_classified_reply(&run, &assistant(&text), &[], Value::Null, true, kind)
        .await?
        .unwrap();
    let public = serde_json::to_string(&store.message("top", seq).await?)?;
    assert!(!public.contains("[[qq:") && !public.contains("qq_notice"));
    Ok(seq)
}

#[tokio::test]
async fn only_qq_enabled_coordinator_receives_classification_instructions() -> Result<()> {
    let (_dir, store, _) = setup().await?;
    let hint = crate::qq_bridge::prompt_hint_for_chat;
    let project = store
        .create_chat(crate::store::NewChat {
            title: Some("Bound chat".into()),
            ..Default::default()
        })
        .await?;
    upsert_chat_binding(
        &store,
        ChatBindingUpsert {
            qq_user: "100003".into(),
            chat_id: project.id.clone(),
            expected_chat_id: None,
            label: None,
            forward_approvals: None,
            sync_all_replies: None,
        },
    )
    .await?;
    assert!(hint(&store, "top").await.contains("总控的每条有正文回复"));
    let linked = hint(&store, &project.id).await;
    assert!(linked.contains("Project Chat Bridge") && !linked.contains("总控的每条有正文回复"));
    for id in ["worker", "qq-group-agent", "project-manager"] {
        assert!(!hint(&store, id).await.contains("总控的每条有正文回复"));
    }
    apply_patch(
        &store,
        QqBridgeConfigPatch {
            allowed_users: Some(vec![]),
            ..Default::default()
        },
    )
    .await?;
    assert!(hint(&store, "top").await.is_empty());
    apply_patch(
        &store,
        QqBridgeConfigPatch {
            allowed_users: Some(vec!["100001".into()]),
            enabled: Some(false),
            ..Default::default()
        },
    )
    .await?;
    assert!(hint(&store, "top").await.is_empty());
    Ok(())
}

#[tokio::test]
async fn worker_design_follows_the_model_while_waiting_for_workers() -> Result<()> {
    let (_dir, store, cfg) = setup().await?;
    steering(&store, "qq:first", true).await?;
    labeled(&store, "[[qq:send]]收到。").await?;
    labeled(&store, "[[qq:skip]]已交给项目经理。").await?;
    steering(&store, "delegation-report:1", false).await?;
    let design = "这轮会把阅读模式扩展到整个文档：正文和图注都支持调整字号，双栏阅读时可以单独收起目录。\n\n切换章节会保留滚动位置，并在重新打开时恢复上次阅读进度。目前仍在开发中。";
    labeled(&store, design).await?;
    labeled(&store, &format!("[[qq:skip]]{design}")).await?;
    labeled(&store, &format!("[[qq:send]]{design}")).await?;
    sqlx::query("UPDATE runs SET state='waiting_workers'")
        .execute(&store.pool)
        .await?;
    QqBridge::new()?.collect_top_replies(&store, &cfg).await?;
    assert_eq!(queued(&store).await?, ["收到。", design]);
    Ok(())
}

#[tokio::test]
async fn no_fallback_even_for_opening_questions_or_completed_answers() -> Result<()> {
    for last in ["完成。", "[[qq:skip]]完成。", "[[qq:final]]完成。"] {
        let (_dir, store, cfg) = setup().await?;
        for line in [
            "收到。",
            "[[qq:skip]]我会先检查，再修复。",
            "计划在标题栏加入口。",
            "请确认你想要哪一份？",
            "[[qq:unknown]]请授权。",
            last,
        ] {
            labeled(&store, line).await?;
        }
        sqlx::query("UPDATE runs SET state='succeeded'")
            .execute(&store.pool)
            .await?;
        QqBridge::new()?.collect_top_replies(&store, &cfg).await?;
        assert!(queued(&store).await?.is_empty());
    }
    Ok(())
}

#[tokio::test]
async fn no_content_dedup_or_per_turn_quota_but_replays_are_idempotent() -> Result<()> {
    let (_dir, store, cfg) = setup().await?;
    let lines = [
        "正在核对。",
        "正在核对。",
        "方案甲。",
        "方案乙。",
        "方案丙。",
        "方案丁。",
    ];
    for line in lines {
        labeled(&store, &format!("[[qq:send]]{line}")).await?;
    }
    for _ in 0..2 {
        state_set(&store, "top_watermark_seq", "0").await?;
        QqBridge::new()?.collect_top_replies(&store, &cfg).await?;
    }
    assert_eq!(queued(&store).await?, lines);
    Ok(())
}

async fn steering(store: &Store, key: &str, authored: bool) -> Result<()> {
    let seq = append(
        store,
        Item::User {
            text: "follow up".into(),
            files: vec![],
            injected_prefix: None,
        },
    )
    .await?;
    sqlx::query(
        "INSERT INTO inputs(run_id,request_key,item,user_authored,message_seq,created_at)
                 SELECT 'run',?,item,?,seq,1 FROM messages WHERE seq=?",
    )
    .bind(key)
    .bind(authored)
    .bind(seq)
    .execute(&store.pool)
    .await?;
    Ok(())
}

#[tokio::test]
async fn desktop_stays_local_even_after_qq_approval_or_system_progress() -> Result<()> {
    let (_dir, store, mut cfg) = setup().await?;
    cfg.sync_all_replies = true; // legacy config
    sqlx::query("UPDATE runs SET request_key='desktop:1'")
        .execute(&store.pool)
        .await?;
    steering(&store, "desktop:1", true).await?;
    labeled(&store, "[[qq:send]]收到桌面请求。").await?;
    labeled(&store, "[[qq:send]]桌面的具体方案。").await?;
    append(&store, plan()).await?;
    labeled(&store, "[[qq:question]]请选一份原稿").await?;
    steering(&store, "delegation-report:1", false).await?;
    labeled(&store, "[[qq:send]]桌面结果。").await?;
    sqlx::query("UPDATE runs SET state='succeeded'")
        .execute(&store.pool)
        .await?;
    let bridge = QqBridge::new()?;
    bridge.collect_top_replies(&store, &cfg).await?;
    assert_eq!(queued(&store).await?, ["请选一份原稿"]);
    Ok(())
}

#[tokio::test]
async fn desktop_steer_on_qq_run_and_qq_followup_restore_the_correct_channel() -> Result<()> {
    let (_dir, store, cfg) = setup().await?;
    steering(&store, "qq:first", true).await?;
    labeled(&store, "[[qq:send]]QQ 收到。").await?;
    steering(&store, "desktop:steer", true).await?;
    labeled(&store, "[[qq:send]]桌面收到。").await?;
    labeled(&store, "[[qq:question]]需要你提供原文件。").await?;
    steering(&store, "qq:second", true).await?;
    labeled(&store, "[[qq:send]]回到 QQ。").await?;
    sqlx::query("UPDATE runs SET state='succeeded'")
        .execute(&store.pool)
        .await?;
    QqBridge::new()?.collect_top_replies(&store, &cfg).await?;
    assert_eq!(
        queued(&store).await?,
        ["QQ 收到。", "需要你提供原文件。", "回到 QQ。"]
    );
    Ok(())
}

#[tokio::test]
async fn progress_across_pages_restarts_and_worker_yields_is_quiet() -> Result<()> {
    let (_dir, store, mut cfg) = setup().await?;
    cfg.sync_all_replies = false;
    let bridge = QqBridge::new()?;
    labeled(&store, "[[qq:send]]收到。").await?;
    labeled(&store, "[[qq:send]]我先定位原因，再修复并验证。").await?;
    append(&store, plan()).await?;
    for i in 0..60 {
        append(&store, assistant(&format!("进度 {i}，继续检查。"))).await?;
    }
    bridge.collect_top_replies(&store, &cfg).await?;
    sqlx::query("UPDATE runs SET state='waiting_workers'")
        .execute(&store.pool)
        .await?;
    let bridge = QqBridge::new()?;
    bridge.collect_top_replies(&store, &cfg).await?;
    assert_eq!(
        queued(&store).await?,
        ["收到。", "我先定位原因，再修复并验证。"]
    );

    sqlx::query("UPDATE runs SET state='running',answer_ready=1")
        .execute(&store.pool)
        .await?;
    append(&store, assistant("子任务汇报完毕，等待复核。")).await?;
    bridge.collect_top_replies(&store, &cfg).await?;
    sqlx::query("UPDATE runs SET state='waiting_workers',answer_ready=0")
        .execute(&store.pool)
        .await?;
    bridge.collect_top_replies(&store, &cfg).await?;
    sqlx::query("UPDATE runs SET state='running',answer_ready=1")
        .execute(&store.pool)
        .await?;
    bridge.collect_top_replies(&store, &cfg).await?;
    assert_eq!(queued(&store).await?.len(), 2);
    labeled(&store, "[[qq:send]]已修复，全部测试通过。").await?;
    sqlx::query("UPDATE runs SET state='succeeded'")
        .execute(&store.pool)
        .await?;
    bridge.collect_top_replies(&store, &cfg).await?;
    // Replay a page after the queue committed but before the cursor advanced.
    state_set(&store, "top_watermark_seq", "0").await?;
    for _ in 0..2 {
        bridge.collect_top_replies(&store, &cfg).await?;
    }
    assert_eq!(
        queued(&store).await?,
        [
            "收到。",
            "我先定位原因，再修复并验证。",
            "已修复，全部测试通过。"
        ]
    );
    assert!(
        recent_outgoing(&store, 20)
            .await?
            .iter()
            .all(|m| m.qq_user == "100002")
    );
    Ok(())
}

#[tokio::test]
async fn combined_opening_questions_and_actionable_cards_are_distinct() -> Result<()> {
    let (_dir, store, cfg) = setup().await?;
    let bridge = QqBridge::new()?;
    let opening = "收到，我先核对数据，再给你结论。";
    labeled(&store, &format!("[[qq:send]]{opening}")).await?;
    append(&store, plan()).await?;
    append(&store, assistant("计划已更新，正在运行。")).await?;
    labeled(&store, "[[qq:question]]你想用旧版还是新版？").await?;
    labeled(&store, "[[qq:question]]请补充截止时间。").await?;
    let card_seq = append(
        &store,
        Item::Assistant {
            text: "要用哪份表？".into(),
            calls: vec![Call {
                id: "q".into(),
                name: "ask_user".into(),
                arguments: "{}".into(),
            }],
            provider_items: vec![],
        },
    )
    .await?;
    sqlx::query("UPDATE messages SET item=json_set(item,'$.qq_notice','question') WHERE seq=?")
        .bind(card_seq)
        .execute(&store.pool)
        .await?;
    sqlx::query("UPDATE runs SET state='waiting_approval'")
        .execute(&store.pool)
        .await?;
    for (id, detail) in [
        (
            "q",
            json!({"kind":"question","text":"要用哪份表？","options":["A","B"]}),
        ),
        (
            "p",
            json!({"kind":"permission","tool_name":"write","summary":"保存表格"}),
        ),
    ] {
        sqlx::query("INSERT INTO calls(id,run_id,call,state) VALUES(?,'run','{}','approval')")
            .bind(id)
            .execute(&store.pool)
            .await?;
        sqlx::query(
            "INSERT INTO approvals(id,call_id,run_id,detail,state,created_at)
                     VALUES(?1,?1,'run',?2,'pending',1)",
        )
        .bind(id)
        .bind(detail.to_string())
        .execute(&store.pool)
        .await?;
    }
    for _ in 0..2 {
        bridge.collect_top_replies(&store, &cfg).await?;
        bridge.collect_pending_approvals(&store, &cfg).await?;
    }
    let messages = queued(&store).await?;
    assert_eq!(
        &messages[..3],
        [opening, "你想用旧版还是新版？", "请补充截止时间。"]
    );
    assert_eq!(messages.len(), 5);
    assert!(
        messages
            .iter()
            .any(|s| s.contains("要用哪份表？") && s.contains("/answer q"))
    );
    assert!(
        messages
            .iter()
            .any(|s| s.contains("保存表格") && s.contains("/approve p"))
    );
    Ok(())
}

#[tokio::test]
async fn checklists_stay_local_and_sent_plans_keep_their_full_text() -> Result<()> {
    let (_dir, store, cfg) = setup().await?;
    append(&store, plan()).await?;
    steering(&store, "qq:steer", true).await?;
    append(&store, plan()).await?;
    let long = "详细方案".repeat(500);
    labeled(&store, &format!("[[qq:send]]{long}")).await?;
    labeled(&store, "[[qq:skip]]完成。").await?;
    sqlx::query("UPDATE runs SET state='succeeded'")
        .execute(&store.pool)
        .await?;
    QqBridge::new()?.collect_top_replies(&store, &cfg).await?;
    assert_eq!(queued(&store).await?.concat(), long);
    Ok(())
}

#[tokio::test]
async fn direct_answer_is_sent_once_and_silent_reports_are_skipped() -> Result<()> {
    let (_dir, store, cfg) = setup().await?;
    let bridge = QqBridge::new()?;
    labeled(&store, "[[qq:send]]HEARTBEAT_OK").await?;
    labeled(&store, "[[qq:send]][SILENT] 例行检查").await?;
    labeled(&store, "[[qq:send]]今天是周五。").await?;
    sqlx::query("UPDATE runs SET state='succeeded'")
        .execute(&store.pool)
        .await?;
    bridge.collect_top_replies(&store, &cfg).await?;
    bridge.collect_top_replies(&store, &cfg).await?;
    assert_eq!(queued(&store).await?, ["今天是周五。"]);
    Ok(())
}

#[tokio::test]
async fn standalone_worker_reports_follow_model_choice_regardless_of_kind() -> Result<()> {
    let (_dir, store, cfg) = setup().await?;
    let bridge = QqBridge::new()?;
    sqlx::raw_sql(
        "UPDATE runs SET request_key='delegation-report:1:a',state='running';
         INSERT INTO tasks(id,source_chat_id,target_chat_id,request_key,request_hash,spec,state,created_at,updated_at)
         VALUES('job','top','top','key','hash','{}','open',1,1);
         INSERT INTO delegation_reports(task_id,child_run_id,report_key,kind,detail,wake_run_id,created_at)
         VALUES('job','run','auto-progress:1','progress','progress','run',1);",
    ).execute(&store.pool).await?;
    append(&store, assistant("检查到一半，继续等。")).await?;
    bridge.collect_top_replies(&store, &cfg).await?;
    assert!(queued(&store).await?.is_empty());
    labeled(&store, "[[qq:send]]检查结束，文件正常。").await?;
    sqlx::query("UPDATE runs SET state='succeeded'")
        .execute(&store.pool)
        .await?;
    bridge.collect_top_replies(&store, &cfg).await?;
    assert_eq!(queued(&store).await?, ["检查结束，文件正常。"]);
    Ok(())
}
