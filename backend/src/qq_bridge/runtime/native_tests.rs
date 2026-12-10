use super::*;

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
