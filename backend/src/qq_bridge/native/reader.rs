use super::{NativeClient, events, protocol};
use crate::engine::Service;
use serde_json::{Value, json};
use std::sync::{
    Arc, Weak,
    atomic::{AtomicUsize, Ordering},
};
use tokio::{
    io::{AsyncBufRead, AsyncRead, BufReader},
    sync::mpsc,
};

const MAX_EVENT_BYTES: usize = 8 * 1024 * 1024;
struct Event {
    value: Value,
    bytes: usize,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use std::time::Duration;
    use tokio::{io::AsyncWriteExt, sync::oneshot};
    use tokio_util::sync::CancellationToken;

    #[tokio::test]
    async fn database_write_wait_does_not_block_sdk_response_delivery() {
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
        let mut transaction = store.write().await.unwrap();
        sqlx::query("UPDATE qq_bridge_config SET enabled=0")
            .execute(&mut *transaction)
            .await
            .unwrap();
        let client = NativeClient::default();
        let (reply, result) = oneshot::channel();
        client.inner.pending.lock().unwrap().insert(9, reply);
        let (mut output, input) = tokio::io::duplex(8192);
        let owner = client.clone();
        let weak = Arc::downgrade(&service);
        let reading = tokio::spawn(async move {
            owner.read_output(BufReader::new(input), weak, 0).await;
        });
        output
            .write_all(b"{\"type\":\"state\",\"phase\":\"connecting\"}\n")
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let status = service.qq_bridge.status(&store).await.unwrap();
                if status["login_session"]["phase"] == "connecting" {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        output
            .write_all(b"{\"type\":\"response\",\"id\":9,\"ok\":true,\"result\":\"delivered\"}\n")
            .await
            .unwrap();
        let delivered = tokio::time::timeout(Duration::from_millis(500), result).await;
        transaction.rollback().await.unwrap();
        assert_eq!(delivered.unwrap().unwrap().unwrap(), "delivered");
        output.shutdown().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), reading)
            .await
            .unwrap()
            .unwrap();
    }
}

impl NativeClient {
    pub(super) fn spawn_reader<R: AsyncRead + Unpin + Send + 'static>(
        &self,
        output: R,
        service: Weak<Service>,
        generation: u64,
    ) {
        let client = self.clone();
        tokio::spawn(async move {
            client
                .read_output(BufReader::new(output), service, generation)
                .await;
        });
    }

    async fn read_output<R: AsyncBufRead + Unpin>(
        &self,
        mut reader: R,
        service: Weak<Service>,
        generation: u64,
    ) {
        let (sender, mut receiver) = mpsc::channel::<Event>(512);
        let buffered = Arc::new(AtomicUsize::new(0));
        let event_bytes = buffered.clone();
        let event_client = self.clone();
        let event_service = service.clone();
        // SQL and configuration work is ordered separately from response reading.
        // A sender holding the delivery lock must still receive its SDK reply.
        tokio::spawn(async move {
            while let Some(event) = receiver.recv().await {
                if event_client.matches_generation(generation) {
                    if let Some(service) = event_service.upgrade() {
                        if event.value["type"] == "state" {
                            super::super::runtime::native_state_changed(
                                &service,
                                &event.value,
                                generation,
                            )
                            .await;
                        } else if let Err(error) = events::ingest(&service, event.value).await {
                            tracing::warn!(%error, "native QQ intake failed");
                        }
                    }
                }
                event_bytes.fetch_sub(event.bytes, Ordering::SeqCst);
            }
        });
        let mut failure = "native_process_exited";
        loop {
            let line = match protocol::read_frame(&mut reader).await {
                Ok(Some(line)) => line,
                Ok(None) => break,
                Err(_) => {
                    failure = "native_protocol_error";
                    break;
                }
            };
            if !self.matches_generation(generation) {
                return;
            }
            let Ok(value) = serde_json::from_slice::<Value>(&line) else {
                failure = "native_protocol_error";
                break;
            };
            match value["type"].as_str() {
                Some("response") => {
                    if let Some(id) = value["id"].as_u64() {
                        let pending = self.inner.pending.lock().unwrap().remove(&id);
                        if let Some(pending) = pending {
                            let result = if value["ok"] == true {
                                Ok(value["result"].clone())
                            } else {
                                Err(value["error"]
                                    .as_str()
                                    .unwrap_or("native_sdk_error")
                                    .to_owned())
                            };
                            let _ = pending.send(result);
                        }
                    }
                }
                Some("state" | "message") => {
                    if value["type"] == "state" {
                        let mut state = self.inner.state.lock().await;
                        if !self.matches_generation(generation) {
                            return;
                        }
                        state.snapshot = value.clone();
                    }
                    let bytes = line.len();
                    if buffered.fetch_add(bytes, Ordering::SeqCst) + bytes > MAX_EVENT_BYTES {
                        buffered.fetch_sub(bytes, Ordering::SeqCst);
                        failure = "native_event_backlog";
                        break;
                    }
                    if sender.try_send(Event { value, bytes }).is_err() {
                        buffered.fetch_sub(bytes, Ordering::SeqCst);
                        failure = "native_event_backlog";
                        break;
                    }
                }
                Some("ready") if value["protocol"] == 1 => {}
                _ => {
                    failure = "native_protocol_error";
                    break;
                }
            }
        }
        drop(sender);
        if self
            .inner
            .generation
            .compare_exchange(
                generation,
                generation + 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_ok()
        {
            let failed_generation = generation + 1;
            let mut state = self.inner.state.lock().await;
            if !self.matches_generation(failed_generation) {
                return;
            }
            state.input = None;
            state.snapshot = json!({"phase":"error","online":false,"error":failure});
            if let Some(child) = state.child.as_mut() {
                let _ = child.start_kill();
            }
            self.fail_pending("原生 QQ 连接器已断开");
            drop(state);
            if let Some(service) = service.upgrade() {
                super::super::runtime::native_state_changed(
                    &service,
                    &json!({"phase":"error","error":failure}),
                    failed_generation,
                )
                .await;
            }
        }
    }
}
