use super::{
    Store,
    effects::{PendingCall, assert_active, record_output},
    events::run_event,
};
use crate::error::{Fault, Result};
use crate::types::{Call, Run, nonempty};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::SqliteConnection;
use std::io::Read;
use std::path::Path;
use std::time::Duration;

#[cfg(test)]
mod tests;

#[derive(Serialize, Deserialize)]
struct RestartCheckpoint {
    continuation: String,
    expected_backend_sha256: Option<String>,
}

impl Store {
    /// The tool remains running while the old process exits. Only startup
    /// recovery consumes this checkpoint; the scheduler cannot claim the run.
    pub(crate) async fn prepare_app_restart(
        &self,
        run: &Run,
        call: &PendingCall,
        continuation: &str,
        expected_sha256: Option<&str>,
    ) -> Result<()> {
        nonempty(continuation, 8192, "restart continuation")?;
        if expected_sha256
            .is_some_and(|s| s.len() != 64 || !s.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err(Fault::invalid(
                "expected backend SHA-256 must contain 64 hexadecimal digits",
            ));
        }
        let mut tx = self.write().await?;
        assert_active(&mut tx, run).await?;
        let pending: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM runs r JOIN calls c ON c.run_id=r.id
             WHERE r.state='running' AND c.state='running' AND c.output IS NOT NULL
             AND json_extract(c.call,'$.name')='restart_subwake')",
        )
        .fetch_one(&mut *tx)
        .await?;
        if pending {
            return Err(Fault::conflict("Subwake already has a pending restart"));
        }
        let checkpoint = RestartCheckpoint {
            continuation: continuation.trim().into(),
            expected_backend_sha256: expected_sha256.map(str::to_ascii_lowercase),
        };
        let count = sqlx::query(
            "UPDATE calls SET output=? WHERE run_id=? AND id=? AND state='running'
             AND output IS NULL AND json_extract(call,'$.name')='restart_subwake'",
        )
        .bind(serde_json::to_string(&checkpoint)?)
        .bind(&run.id)
        .bind(&call.id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if count != 1 {
            return Err(Fault::conflict("restart tool call is no longer active"));
        }
        run_event(
            &mut tx,
            run,
            "app.restart_requested",
            json!({"request_id":call.id}),
        )
        .await?;
        self.commit(tx).await
    }

    pub(super) async fn complete_app_restart(
        &self,
        db: &mut SqliteConnection,
        run: &Run,
    ) -> Result<()> {
        let pending: Option<(String, String, String)> = sqlx::query_as(
            "SELECT id,call,output FROM calls WHERE run_id=? AND state='running'
             AND json_extract(call,'$.name')='restart_subwake' AND output IS NOT NULL",
        )
        .bind(&run.id)
        .fetch_optional(&mut *db)
        .await?;
        let Some((id, raw_call, raw_checkpoint)) = pending else {
            return Ok(());
        };
        let call: Call = serde_json::from_str(&raw_call)?;
        let checkpoint: RestartCheckpoint = serde_json::from_str(&raw_checkpoint)?;
        let receipt = helper_receipt(&self.root, &id).await;
        let helper = receipt
            .as_ref()
            .map_or("unconfirmed", |r| r.result.as_str());
        let actual = if checkpoint.expected_backend_sha256.is_some() {
            tokio::task::spawn_blocking(running_backend_hash)
                .await
                .ok()
                .and_then(std::result::Result::ok)
        } else {
            None
        };
        let matched = checkpoint
            .expected_backend_sha256
            .as_ref()
            .map(|expected| actual.as_ref() == Some(expected));
        let output = json!({
            "ok":helper == "restarted" && receipt.as_ref().and_then(|r| r.desktop_ready) == Some(true) && matched != Some(false),
            "backend_restarted":true,
            "request_id":id,
            "helper_result":helper,
            "desktop_ready":receipt.as_ref().and_then(|r| r.desktop_ready),
            "forced_backend_exit":receipt.as_ref().and_then(|r| r.forced_backend_exit),
            "expected_backend_sha256":checkpoint.expected_backend_sha256,
            "running_backend_sha256":actual,
            "backend_sha256_matches":matched,
            "continuation":checkpoint.continuation,
            "message":"Subwake 后端已重启，当前运行已恢复。请查看重启结果并继续处理续办事项。"
        });
        record_output(db, run, &id, &call, &output).await?;
        run_event(
            db,
            run,
            "app.restart_resumed",
            json!({"request_id":id,"helper_result":helper}),
        )
        .await?;
        Ok(())
    }

    pub(crate) async fn resume_after_restart(&self, run_id: &str, request_id: &str) -> Result<()> {
        // /health is already being served. A launcher that died before
        // writing its final receipt must not strand the chat indefinitely.
        let _ = tokio::time::timeout(Duration::from_secs(60), async {
            while helper_receipt(&self.root, request_id).await.is_none() {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        })
        .await;
        let mut tx = self.write().await?;
        let run = super::runs::require_run(&mut tx, run_id).await?;
        let pending: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM calls WHERE id=? AND run_id=? AND state='running'
             AND json_extract(call,'$.name')='restart_subwake' AND output IS NOT NULL)",
        )
        .bind(request_id)
        .bind(run_id)
        .fetch_one(&mut *tx)
        .await?;
        if run.state != "running" || !pending {
            return Ok(());
        }
        if run.cancel_requested {
            super::recovery::cancel_records(&mut tx, &run).await?;
        } else {
            self.recover_run(&mut tx, &run).await?;
        }
        self.commit(tx).await
    }
}

#[derive(Deserialize)]
struct HelperReceipt {
    request_id: String,
    result: String,
    desktop_ready: Option<bool>,
    forced_backend_exit: Option<bool>,
}

async fn helper_receipt(root: &Path, id: &str) -> Option<HelperReceipt> {
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let path = root.join(format!("agent-restart-{id}.json"));
    let file = tokio::fs::File::open(path).await.ok()?;
    use tokio::io::AsyncReadExt;
    let mut bytes = Vec::new();
    if file.take(8193).read_to_end(&mut bytes).await.is_err() || bytes.len() > 8192 {
        return None;
    }
    let receipt: HelperReceipt = serde_json::from_slice(&bytes).ok()?;
    let is_final = matches!(
        receipt.result.as_str(),
        "restarted"
            | "rolled_back"
            | "update_failed"
            | "desktop_start_unconfirmed"
            | "desktop_exit_unconfirmed"
    );
    (receipt.request_id == id && is_final).then_some(receipt)
}

fn running_backend_hash() -> std::io::Result<String> {
    #[cfg(target_os = "linux")]
    let path = Path::new("/proc/self/exe").to_owned();
    #[cfg(not(target_os = "linux"))]
    let path = std::env::current_exe()?;
    let mut file = std::fs::File::open(path)?;
    let mut digest = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let size = file.read(&mut buf)?;
        if size == 0 {
            break;
        }
        digest.update(&buf[..size]);
    }
    Ok(format!("{:x}", digest.finalize()))
}
