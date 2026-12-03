use super::{
    capabilities::fingerprint,
    registry::{Model, select_model, select_models},
};
use crate::{
    error::{Fault, Result},
    store::{Store, emit},
    types::{id, now},
};
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;

#[derive(Serialize)]
pub(crate) struct ModelWithProbe {
    #[serde(flatten)]
    model: Model,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_probe: Option<ProbeStatus>,
}

#[derive(Serialize)]
struct ProbeStatus {
    ok: bool,
    checked_at: i64,
}

pub(crate) struct ProbeTicket {
    model_id: String,
    binding: String,
    token: String,
}

impl ProbeTicket {
    pub(crate) fn check_model(&self, model: &Model) -> Result<()> {
        if fingerprint(model)? != self.binding {
            return Err(Fault::conflict("model connection changed during testing"));
        }
        Ok(())
    }
}

impl Store {
    pub(crate) async fn models_with_probes(&self) -> Result<Vec<ModelWithProbe>> {
        let mut tx = self.pool.begin().await?;
        let models = select_models(&mut tx).await?;
        let rows: Vec<(String, String, bool, i64)> = sqlx::query_as(
            "SELECT model_id,binding,ok,checked_at FROM model_connection_probes WHERE checked_at IS NOT NULL",
        )
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        let mut statuses: HashMap<_, _> = rows
            .into_iter()
            .map(|(id, binding, ok, checked_at)| (id, (binding, ProbeStatus { ok, checked_at })))
            .collect();
        models
            .into_iter()
            .map(|model| {
                let binding = fingerprint(&model)?;
                let last_probe = statuses
                    .remove(&model.id)
                    .filter(|(saved, _)| saved == &binding)
                    .map(|(_, status)| status);
                Ok(ModelWithProbe { model, last_probe })
            })
            .collect()
    }

    pub(crate) async fn begin_connection_probe(&self, model_id: &str) -> Result<ProbeTicket> {
        let mut tx = self.write().await?;
        let model = select_model(&mut tx, Some(model_id), None).await?;
        let ticket = ProbeTicket {
            model_id: model.id.clone(),
            binding: fingerprint(&model)?,
            token: id(),
        };
        // Keep the last completed result visible while a newer check is in flight.
        sqlx::query(
            "INSERT INTO model_connection_probes(model_id,active_probe) VALUES(?,?)
             ON CONFLICT(model_id) DO UPDATE SET active_probe=excluded.active_probe",
        )
        .bind(model_id)
        .bind(&ticket.token)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(ticket)
    }

    pub(crate) async fn finish_connection_probe(
        &self,
        ticket: ProbeTicket,
        ok: bool,
    ) -> Result<()> {
        let mut tx = self.write().await?;
        let model = select_model(&mut tx, Some(&ticket.model_id), None).await?;
        ticket.check_model(&model)?;
        let checked_at = now();
        let updated = sqlx::query(
            "UPDATE model_connection_probes SET active_probe=NULL,binding=?,ok=?,checked_at=?
             WHERE model_id=? AND active_probe=?",
        )
        .bind(&ticket.binding)
        .bind(ok)
        .bind(checked_at)
        .bind(&ticket.model_id)
        .bind(&ticket.token)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() == 0 {
            return Err(Fault::conflict("a newer model connection test was started"));
        }
        emit(
            &mut tx,
            "model.probed",
            json!({ "model_id": ticket.model_id, "ok": ok, "checked_at": checked_at }),
        )
        .await?;
        self.commit(tx).await
    }
}
