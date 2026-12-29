use super::*;

#[tokio::test]
async fn rebind_revokes_private_receipts_at_edit_drain_and_submit() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path().into()).await?;
    let service = Arc::new(Service::new(
        store.clone(), 1, CancellationToken::new(), "http://127.0.0.1:0",
    )?);
    let cfg = apply_patch(&store, QqBridgeConfigPatch {
        enabled: Some(true),
        ..Default::default()
    }).await?;
    let a = store.create_chat(crate::store::NewChat {
        title: Some("A".into()), ..Default::default()
    }).await?.id;
    let b = store.create_chat(crate::store::NewChat {
        title: Some("B".into()), ..Default::default()
    }).await?.id;
    let user = "100001";
    let bind = |chat: &str, prev: Option<String>| ChatBindingUpsert {
        qq_user: user.into(), chat_id:chat.into(), expected_chat_id:prev,
        label:None, forward_approvals:None, sync_all_replies:None,
    };
    upsert_chat_binding(&store, bind(&a, None)).await?;
    for mid in 1..=3 {
        ingest_onebot_event(&service, &cfg, json!({
            "post_type":"message","message_type":"private","user_id":user,
            "message_id":mid,"message":if mid == 1 { "/help" } else { "test" }
        })).await?;
    }
    // Simulate stale receipts from a release that did not revoke on rebind.
    sqlx::query("UPDATE qq_bridge_chat_bindings SET chat_id=? WHERE qq_user=?")
        .bind(&b).bind(user).execute(&store.pool).await?;
    crate::qq_bridge::inbox::submit(
        &store, "msg:100001:3", user, &b, "",
        Input { text:"test".into(),files:vec![],injected_prefix:None },
    ).await?;
    assert!(drain_inbox(&service).await?);
    upsert_chat_binding(&store, bind(&a, Some(b.clone()))).await?;
    ingest_onebot_event(&service, &cfg, json!({
        "post_type":"message","message_type":"private","user_id":user,
        "message_id":4,"message":"test"
    })).await?;
    upsert_chat_binding(&store, bind(&b, Some(a.clone()))).await?;
    upsert_chat_binding(&store, bind(&a, Some(b.clone()))).await?;
    assert!(!drain_inbox(&service).await?);
    let receipts = recent_incoming(&store, 10).await?;
    assert_eq!(receipts.len(), 4);
    assert!(receipts.iter().all(|r| r.status=="revoked" && r.target_chat_id.as_ref()==Some(&a)));
    assert!(recent_outgoing(&store, 10).await?.is_empty());
    let runs: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM runs")
        .fetch_one(&store.pool).await?;
    assert_eq!(runs, 0);
    Ok(())
}

#[tokio::test]
async fn large_attachments_survive_spooling_and_receipt_without_inlining() -> anyhow::Result<()> {
    use std::io::{Read, Seek, SeekFrom, Write};

    let tmp = tempfile::tempdir()?;
    let store = Store::open(tmp.path().to_owned()).await?;
    let downloads = store.root.join("qq-bridge/onebot/downloads");
    let inbox = store.root.join("inbox");
    let spool = store.root.join("spool");
    std::fs::create_dir_all(&downloads)?;
    let source = downloads.join("large.bin");
    let mut file = std::fs::File::create(&source)?;
    const SIZE: u64 = 201 * 1024 * 1024;
    file.seek(SeekFrom::Start(SIZE - 3))?;
    file.write_all(b"END")?;
    drop(file);
    let check_copy = |path: &Path| -> anyhow::Result<()> {
        let mut file = std::fs::File::open(path)?;
        assert_eq!(file.metadata()?.len(), SIZE);
        file.seek(SeekFrom::End(-3))?;
        let mut tail = [0; 3];
        file.read_exact(&mut tail)?;
        assert_eq!(&tail, b"END");
        Ok(())
    };
    assert!(freeze_outbound_file(&source, "file", &[], &spool).is_err());
    let frozen = freeze_outbound_file(&source, "file", std::slice::from_ref(&downloads), &spool)?;
    check_copy(&frozen.spool_path)?;

    let response = json!({"status":"ok","retcode":0,"data":{"file":source,"file_name":"large.bin"}});
    let app = Router::new().route("/get_file", post(move || {
        let response = response.clone();
        async move { Json(response) }
    }));
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let patch = serde_json::from_value(json!({
        "onebot_url":format!("http://{}", listener.local_addr()?),
        "max_attachment_mb":1
    }))?;
    apply_patch(&store, patch).await?;
    let cfg = load_config(&store).await?;
    assert_eq!(cfg.view().max_attachment_mb, 0);
    let mock = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = OneBotClient::new()?;
    client.native.use_legacy().await;
    let item = crate::qq_bridge::media::IncomingSegmentMedia {
        kind: "file".into(), file: "fixture".into(), url: None, name: None,
    };
    let saved = receive_attachment(
        &store, &client, &cfg, &item, &inbox, "test_0", ATTACH_STORE_BUDGET,
    ).await?;
    assert!(saved.inline.is_none());
    check_copy(&saved.disk_path)?;
    std::fs::remove_file(&source)?;
    let failure = receive_attachment(
        &store, &client, &cfg, &item, &inbox, "test_1", ATTACH_STORE_BUDGET,
    ).await.err().expect("missing file must not be accepted");
    assert!(failure.message.contains("本地附件无法读取"));
    mock.abort();
    assert_eq!(std::fs::read_dir(&inbox)?.count(), 1);
    Ok(())
}

#[tokio::test]
async fn attachment_lookup_does_not_expose_raw_provider_errors() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let store = Store::open(tmp.path().into()).await?;
    let inbox = store.root.join("inbox");
    let client = OneBotClient::new()?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let cfg = QqBridgeConfig {
        onebot_url: format!("http://{}", listener.local_addr()?),
        ..Default::default()
    };
    let app = Router::new().route("/get_image", post(|| async {
        Json(json!({"status":"failed","retcode":1,"message":"private-test-url"}))
    }));
    let mock = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let item = crate::qq_bridge::media::IncomingSegmentMedia {
        kind: "image".into(), file: "fixture".into(), name: None, url: None,
    };
    for source in ["OneBot", "原生 QQ"] {
        if source == "原生 QQ" {
            client.native.select();
        }
        let error = receive_attachment(
            &store, &client, &cfg, &item, &inbox, "test", ATTACH_STORE_BUDGET,
        ).await.err().expect("failed lookup must not be accepted");
        assert!(error.message.starts_with(source));
        assert!(!error.message.contains("private-test-url"));
    }
    mock.abort();
    assert_eq!(std::fs::read_dir(&inbox)?.count(), 0);
    Ok(())
}

#[tokio::test]
async fn auto_port_survives_settings_updates_and_recovers_when_taken() -> anyhow::Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path().to_owned()).await?;
    let service = Arc::new(Service::new(
        store.clone(), 1, CancellationToken::new(), "http://127.0.0.1:0",
    )?);
    let bridge = &service.qq_bridge;
    bridge.inner.client.native.use_legacy().await;
    apply_patch(&store, QqBridgeConfigPatch {
        enabled: Some(true),
        listen_port: Some(0),
        allowed_users: Some(vec!["100000011".to_string()]),
        ..Default::default()
    }).await?;
    bridge.start_listener(service.clone()).await?;
    let port = bridge.inner.state.lock().await.bound_port.unwrap();
    let mut resolved = load_config(&store).await?;
    bridge.resolve_event_port(&mut resolved).await;
    assert_eq!(resolved.listen_port, port);
    assert_ne!(port, 0);
    bridge.start_listener(service.clone()).await?;
    assert_eq!(bridge.inner.state.lock().await.bound_port, Some(port));
    bridge.stop_listener(&store).await?;
    bridge.start_listener(service.clone()).await?;
    assert_eq!(bridge.inner.state.lock().await.bound_port, Some(port));
    bridge.stop_listener(&store).await?;
    let occupied = TcpListener::bind(("127.0.0.1", port)).await?;
    bridge.start_listener(service.clone()).await?;
    assert_ne!(bridge.inner.state.lock().await.bound_port.unwrap(), port);
    assert_eq!(load_config(&store).await?.listen_port, 0);
    bridge.stop_listener(&store).await?;
    drop(occupied);
    Ok(())
}

#[tokio::test]
async fn napcat_write_requires_the_reviewed_target_and_a_successful_backup() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let path = root.path().join("local");
    std::fs::create_dir(&path)?;
    let store = Store::open(root.path().to_owned()).await?;
    let service = Arc::new(Service::new(
        store.clone(), 1, CancellationToken::new(), "http://127.0.0.1:0",
    )?);
    let cfg = apply_patch(&store, QqBridgeConfigPatch {
        napcat_dir: Some(path.to_string_lossy().to_string()),
        qq_account: Some("100000001".into()),
        ..Default::default()
    }).await?;
    let bridge = &service.qq_bridge;
    let expected = json!({
        "qq_account": cfg.qq_account, "napcat_dir": cfg.napcat_dir, "updated_at": cfg.updated_at
    });
    let target = path.join("napcat/config/onebot11_100000001.json");
    std::fs::create_dir_all(target.parent().unwrap())?;
    std::fs::write(&target, b"preserve")?;
    let backup = target.with_extension("json.bak");
    std::fs::create_dir(&backup)?;
    assert!(write_napcat_onebot_config(&cfg, true).is_err());
    assert_eq!(std::fs::read(&target)?, b"preserve");
    std::fs::remove_dir(&backup)?;
    for (field, value) in [
        ("napcat_dir", json!("old-folder")),
        ("qq_account", json!("100000002")),
        ("updated_at", json!(cfg.updated_at - 1)),
    ] {
        let mut stale = expected.clone();
        stale[field] = value;
        let command = serde_json::from_value(json!({
            "action": "generate_napcat_config", "overwrite": true,
            "expected_napcat_target": stale
        }))?;
        assert!(bridge.control(service.clone(), command).await.is_err());
        assert_eq!(std::fs::read(&target)?, b"preserve");
        assert!(!backup.exists());
    }
    let command = serde_json::from_value(json!({
        "action": "generate_napcat_config", "overwrite": true, "expected_napcat_target": expected
    }))?;
    bridge.control(service.clone(), command).await?;
    assert_eq!(std::fs::read(&backup)?, b"preserve");
    let generated: Value = serde_json::from_slice(&std::fs::read(&target)?)?;
    assert_eq!(generated["network"]["httpClients"][0]["url"],
        format!("http://127.0.0.1:{}/events", cfg.listen_port));
    Ok(())
}

#[tokio::test]
async fn local_commitments_never_enter_notice_approval_or_qq_queues() -> anyhow::Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path().into()).await?;
    let bridge = QqBridge::new()?;
    let owner = "100001";
    let guest = "200002";
    let project = store
        .create_chat(crate::store::NewChat {
            title: Some("Bound project".into()),
            ..Default::default()
        })
        .await?;
    apply_patch(
        &store,
        QqBridgeConfigPatch {
            enabled: Some(true),
            sync_all_replies: Some(true),
            forward_approvals: Some(true),
            allowed_users: Some(vec![owner.into()]),
            ..Default::default()
        },
    )
    .await?;
    state_set(&store, "top_watermark_seq", "0").await?;
    upsert_chat_binding(
        &store,
        ChatBindingUpsert {
            qq_user: guest.into(),
            chat_id: project.id.clone(),
            expected_chat_id: None,
            label: None,
            forward_approvals: Some(true),
            sync_all_replies: Some(true),
        },
    )
    .await?;
    let cfg = load_config(&store).await?;

    // Both routes mirror all replies. The collector must advance past local
    // messages even while a scheduled run is waiting for desktop approval.
    for (id, chat, wakeup) in [
        (
            "local",
            "top",
            json!({"trigger_rule":"followup","local_cid":"fixture"}),
        ),
        (
            "child",
            project.id.as_str(),
            json!({"parent_run_id":"local"}),
        ),
        ("work", project.id.as_str(), json!({})),
        ("ordinary", "top", json!({})),
    ] {
        sqlx::query("INSERT INTO runs(id,chat_id,request_key,request_hash,state,model_id,max_steps,created_at,updated_at,wakeup_cause)
                     VALUES(?1,?2,?1,'hash','waiting_approval','model',0,1,1,?3)")
            .bind(id).bind(chat).bind(wakeup.to_string()).execute(&store.pool).await?;
        let item = Item::Assistant {
            text: id.into(),
            calls: vec![],
            provider_items: vec![],
        };
        sqlx::query("INSERT INTO messages(chat_id,run_id,item,created_at) VALUES(?,?,?,1)")
            .bind(chat)
            .bind(id)
            .bind(serde_json::to_string(&item)?)
            .execute(&store.pool)
            .await?;
    }
    // An obsolete dispatch remains local even after its owner has closed.
    sqlx::query("INSERT INTO commitments(id,kind,origin_input_seq,origin_message_seq,part_key,title,state,created_at,updated_at)
                 VALUES('task','work',1,1,'part','Delivery','closed',1,1)")
        .execute(&store.pool).await?;
    sqlx::query("INSERT INTO commitment_links(cid,bound_rev,change_seq,role,request_id,target_run_id,current,created_at)
                 VALUES('task',1,1,'dispatch','delivery','work',0,1)")
        .execute(&store.pool).await?;
    sqlx::query("INSERT INTO calls(id,run_id,call,state) VALUES('call','child','{}','approval')")
        .execute(&store.pool)
        .await?;
    sqlx::query(
        "INSERT INTO approvals(id,call_id,run_id,detail,state,created_at)
                 VALUES('pending','call','child',?,'pending',1)",
    )
    .bind(json!({"kind":"question","question":"Local only"}).to_string())
    .execute(&store.pool)
    .await?;
    let notice = |run: &str| crate::im_channels::NewNotice {
        dedupe_key: Some("same".into()),
        kind: "notice".into(),
        title: "Test".into(),
        text: run.into(),
        about: None,
        chat_id: None,
        run_id: Some(run.into()),
        responsibility_id: None,
    };
    let (initial, _) = store.upsert_notice(notice("ordinary")).await?.unwrap();
    store.acknowledge_notice(&initial.id, None).await?;
    for id in ["local", "child", "work"] {
        assert!(store.upsert_notice(notice(id)).await?.is_none());
    }
    assert!(store.notices(true, 10).await?.is_empty());
    assert_eq!(store.notices(false, 10).await?[0].text, "ordinary");
    // Even an existing notice from an older writer must not be forwarded.
    sqlx::query("UPDATE agent_notices SET run_id='local',acknowledged=0 WHERE id=?")
        .bind(initial.id)
        .execute(&store.pool)
        .await?;
    for _ in 0..2 {
        bridge.collect_top_replies(&store, &cfg).await?;
        bridge.collect_bound_chat_replies(&store, &cfg).await?;
        bridge.collect_pending_approvals(&store, &cfg).await?;
        bridge.collect_agent_notices(&store, &cfg).await?;
    }
    let queued = recent_outgoing(&store, 10).await?;
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].text_content.as_deref(), Some("ordinary"));
    Ok(())
}

#[tokio::test]
async fn cancelled_connection_cannot_apply_a_delayed_login_result() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path().to_owned()).await.unwrap();
    let service = Arc::new(
        Service::new(
            store.clone(),
            1,
            CancellationToken::new(),
            "http://127.0.0.1:0",
        )
        .unwrap(),
    );
    apply_patch(
        &store,
        QqBridgeConfigPatch {
            enabled: Some(false),
            allowed_users: Some(vec!["987654321".into()]),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    service.qq_bridge.inner.client.native.select();
    service.qq_bridge.inner.login_session.lock().await.active = true;
    service.qq_bridge.inner.state.lock().await.login_cancel = Some(CancellationToken::new());

    // Hold the configuration gate while a completed SDK login is waiting to
    // activate the bridge, then invalidate that connection before releasing it.
    let gate = service.qq_bridge.inner.login_apply_lock.lock().await;
    let pending_service = service.clone();
    let pending = tokio::spawn(async move {
        native_state_changed(
            &pending_service,
            &json!({"phase":"logged_in","uin":"123456789"}),
            0,
        )
        .await;
    });
    tokio::task::yield_now().await;
    assert!(!pending.is_finished());
    service.qq_bridge.cancel_active_login().await;
    service.qq_bridge.inner.client.native.stop().await;
    drop(gate);
    tokio::time::timeout(Duration::from_secs(2), pending)
        .await
        .unwrap()
        .unwrap();
    let config = load_config(&store).await.unwrap();
    assert!(!config.enabled);
    assert!(config.qq_account.is_empty());
}

#[tokio::test]
async fn disconnected_native_runtime_leaves_file_delivery_pending() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path().to_owned()).await.unwrap();
    let bridge = QqBridge::new().unwrap();
    bridge.inner.client.native.select();
    apply_patch(
        &store,
        QqBridgeConfigPatch {
            enabled: Some(true),
            allowed_users: Some(vec!["987654321".into()]),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    enqueue_outgoing(
        &store,
        vec![OutgoingDraft {
            dedup_key: "native-offline-file".into(),
            qq_user: "987654321".into(),
            kind: "file".into(),
            text_content: None,
            file_path: Some(
                directory
                    .path()
                    .join("frozen-file.bin")
                    .to_string_lossy()
                    .into_owned(),
            ),
            display_name: Some("frozen-file.bin".into()),
            source_seq: None,
            target_chat_id: None,
        }],
    )
    .await
    .unwrap();
    let summary = bridge.drain_outgoing_queue(&store).await.unwrap();
    assert_eq!(summary.sent, 0);
    assert_eq!(summary.uncertain, 0);
    let status: String = sqlx::query_scalar(
        "SELECT status FROM qq_bridge_outgoing WHERE dedup_key='native-offline-file'",
    )
    .fetch_one(&store.pool)
    .await
    .unwrap();
    assert_eq!(status, "queued");
}

#[tokio::test]
async fn manual_stop_wins_over_a_due_native_reconnect() -> anyhow::Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path().to_owned()).await?;
    let service = Arc::new(Service::new(
        store.clone(), 1, CancellationToken::new(), "http://127.0.0.1:0",
    )?);
    let bridge = &service.qq_bridge;
    apply_patch(&store, QqBridgeConfigPatch {
        enabled: Some(true),
        qq_account: Some("123456789".into()),
        allowed_users: Some(vec!["987654321".into()]),
        ..Default::default()
    }).await?;
    bridge.inner.client.native.select();
    {
        let mut state = bridge.inner.state.lock().await;
        state.running = true;
        state.login_cancel = Some(CancellationToken::new());
        state.reconnect.arm();
        state.reconnect.observe("offline", None, Instant::now() - Duration::from_secs(15));
        assert!(state.reconnect.due(Instant::now()));
    }
    let stop = serde_json::from_value(json!({"action":"stop"}))?;
    bridge.control(service.clone(), stop).await?;
    bridge.reconnect_if_due(service.clone()).await?;
    let state = bridge.inner.state.lock().await;
    assert!(!state.running);
    assert!(!state.reconnect.due(Instant::now()));
    assert!(state.login_cancel.is_none());
    assert!(!load_config(&store).await?.enabled);
    Ok(())
}

#[tokio::test]
async fn collect_top_replies_forwards_scheduled_followup_in_waiting_workers_without_blocking() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path().to_owned()).await.unwrap();
    let bridge = QqBridge::new().unwrap();
    apply_patch(
        &store,
        QqBridgeConfigPatch {
            enabled: Some(true),
            sync_all_replies: Some(true),
            allowed_users: Some(vec!["749515429".into()]),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    state_set(&store, "top_watermark_seq", "0").await.unwrap();
    let cfg = load_config(&store).await.unwrap();

    // Insert a scheduled follow-up run on `top` that initially starts `running`, then yields to `waiting_workers`
    let run_id = "followup-run-1";
    let wakeup = json!({
        "trigger_rule": "followup",
        "cause": "later",
        "followup_id": "f-1",
        "responsibility_id": Value::Null,
        "hop_count": 1
    })
    .to_string();
    let ts = now();
    sqlx::query(
        "INSERT INTO runs(id,chat_id,request_key,request_hash,state,model_id,steps,max_steps,answer_ready,cancel_requested,created_at,updated_at,wakeup_cause,silent)
         VALUES(?,'top','followup:f-1','hash','running','m1',1,0,0,0,?,?,?,0)",
    )
    .bind(run_id)
    .bind(ts)
    .bind(ts)
    .bind(&wakeup)
    .execute(&store.pool)
    .await
    .unwrap();
    let msg_item = serde_json::to_string(&Item::Assistant {
        text: "诊断补强的相关回归已通过，正在进行独立审查。".into(),
        calls: Vec::new(),
        provider_items: Vec::new(),
    })
    .unwrap();
    sqlx::query("INSERT INTO messages(chat_id,run_id,item,created_at) VALUES('top',?,?,?)")
        .bind(run_id)
        .bind(&msg_item)
        .bind(ts)
        .execute(&store.pool)
        .await
        .unwrap();

    // While `running`, scheduled run still pauses so silent heartbeats cannot leak intermediate text
    bridge.collect_top_replies(&store, &cfg).await.unwrap();
    assert_eq!(recent_outgoing(&store, 10).await.unwrap().len(), 0);

    // Once the scheduled follow-up yields into `waiting_workers`, replies MUST flush to QQ immediately
    sqlx::query("UPDATE runs SET state='waiting_workers' WHERE id=?")
        .bind(run_id)
        .execute(&store.pool)
        .await
        .unwrap();
    bridge.collect_top_replies(&store, &cfg).await.unwrap();
    let outgoing = recent_outgoing(&store, 10).await.unwrap();
    assert_eq!(outgoing.len(), 1);
    assert!(
        outgoing[0]
            .text_content
            .as_deref()
            .unwrap_or("")
            .contains("诊断补强的相关回归已通过")
    );
}
