use crate::error::{Fault, Result};
use crate::types::digest;
use serde::Deserialize;
use serde_json::Value;
use sqlx::SqliteConnection;

/// The delivery envelope is part of the authenticated body. Unsigned headers
/// cannot change the identity or freshness of a signed delivery.
#[derive(Deserialize)]
struct Envelope {
    id: String,
    timestamp: i64,
}

pub(super) struct Delivery {
    pub key: String,
    payload_hash: String,
}

impl Delivery {
    pub fn from_body(body: &[u8], now_ms: i64) -> Result<Self> {
        if let Ok(Value::Object(mut object)) = serde_json::from_slice::<Value>(body)
            && let Some(metadata) = object.remove("subwake_delivery")
        {
            let envelope: Envelope = serde_json::from_value(metadata).map_err(|_| {
                Fault::invalid("subwake_delivery requires an id and Unix timestamp in seconds")
            })?;
            if envelope.id.is_empty()
                || envelope.id.len() > 128
                || !envelope.id.bytes().all(|b| b.is_ascii_graphic())
            {
                return Err(Fault::invalid("invalid webhook delivery id"));
            }
            if envelope.timestamp.abs_diff(now_ms.div_euclid(1000)) > 300 {
                return Err(Fault::invalid(
                    "webhook delivery timestamp is outside the five-minute window",
                ));
            }
            return Ok(Self {
                key: format!("id:{}", envelope.id),
                payload_hash: digest(&serde_json::to_vec(&object)?),
            });
        }
        // Legacy senders sign opaque bodies, without a timestamp or event ID.
        // Retain the content receipt for the lifetime of the responsibility.
        let payload_hash = digest(body);
        Ok(Self {
            key: format!("body:{payload_hash}"),
            payload_hash,
        })
    }

    pub async fn previous(&self, db: &mut SqliteConnection, work: &str) -> Result<Option<Value>> {
        let record: Option<(String, String)> = sqlx::query_as(
            "SELECT payload_hash,response FROM responsibility_webhook_receipts
             WHERE responsibility_id=? AND delivery_key=?",
        )
        .bind(work)
        .bind(&self.key)
        .fetch_optional(db)
        .await?;
        match record {
            Some((hash, _)) if hash != self.payload_hash => Err(Fault::conflict(
                "webhook delivery id was already used for different content",
            )),
            Some((_, response)) => Ok(Some(serde_json::from_str(&response)?)),
            None => Ok(None),
        }
    }

    pub async fn save(
        &self,
        db: &mut SqliteConnection,
        work: &str,
        response: &Value,
    ) -> Result<()> {
        sqlx::query("INSERT INTO responsibility_webhook_receipts(responsibility_id,delivery_key,payload_hash,response) VALUES(?,?,?,?)")
            .bind(work)
            .bind(&self.key)
            .bind(&self.payload_hash)
            .bind(serde_json::to_string(response)?)
            .execute(db)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use crate::im_channels::hmac_sha256;
    use crate::store::Store;
    use crate::store::responsibilities::UpdateResponsibility;
    use serde_json::json;

    fn signed(secret: &str, id: &str, time: i64, value: u8) -> (Vec<u8>, String) {
        let body = serde_json::to_vec(&json!({
            "subwake_delivery": {"id":id, "timestamp":time},
            "reading": value,
        }))
        .unwrap();
        let hash: String = hmac_sha256(secret.as_bytes(), &body)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        (body, format!("sha256={hash}"))
    }

    #[tokio::test]
    async fn signed_deliveries_are_durable_scoped_and_fresh() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let store = Store::open(temp.path().to_path_buf()).await?;
        assert!(!store.background_service_needed().await?);
        let work = store.create_responsibility(serde_json::from_value(json!({
            "request_id":"delivery-test",
            "plan":{"title":"Readings","objective":"Monitor reports","deliverable":"Summary","trigger":{"kind":"webhook"}}
        }))?).await?;
        assert!(store.background_service_needed().await?);
        let secret = store.rotate_responsibility_webhook_secret(&work.id).await?;
        store
            .update_responsibility(
                &work.id,
                UpdateResponsibility {
                    local_delivery: None,
                    revision: work.revision,
                    plan: None,
                    paused: Some(true),
                },
            )
            .await?;
        assert!(!store.background_service_needed().await?);
        let time = 1_700_000_000i64;
        let (first, sig) = signed(&secret, "reading-1", time, 8);
        let (a, b) = tokio::join!(
            store.trigger_responsibility_webhook(&work.id, None, Some(&sig), &first, time * 1000),
            store.trigger_responsibility_webhook(&work.id, None, Some(&sig), &first, time * 1000),
        );
        let receipt = a?;
        assert_eq!(receipt, b?);
        assert_eq!(receipt["status"], "ignored_paused");
        store.pool.close().await;
        let store = Store::open(temp.path().to_path_buf()).await?;
        let (retry, sig) = signed(&secret, "reading-1", time + 60, 8);
        assert_eq!(
            store
                .trigger_responsibility_webhook(
                    &work.id,
                    None,
                    Some(&sig),
                    &retry,
                    (time + 60) * 1000
                )
                .await?,
            receipt
        );
        let (changed, sig) = signed(&secret, "reading-1", time, 9);
        assert_eq!(
            store
                .trigger_responsibility_webhook(&work.id, None, Some(&sig), &changed, time * 1000)
                .await
                .unwrap_err()
                .code,
            "conflict"
        );
        let (next, sig) = signed(&secret, "reading-2", time, 8);
        assert!(
            store
                .trigger_responsibility_webhook(
                    &work.id,
                    None,
                    Some(&sig),
                    &next,
                    (time + 301) * 1000
                )
                .await
                .is_err()
        );
        assert!(
            store
                .trigger_responsibility_webhook(&work.id, None, Some(&sig), &first, time * 1000)
                .await
                .is_err()
        );
        store
            .trigger_responsibility_webhook(&work.id, None, Some(&sig), &next, time * 1000)
            .await?;
        let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM responsibility_webhook_receipts")
            .fetch_one(&store.pool)
            .await?;
        assert_eq!(rows, 2);
        Ok(())
    }
}
