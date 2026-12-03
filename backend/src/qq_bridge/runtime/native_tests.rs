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
