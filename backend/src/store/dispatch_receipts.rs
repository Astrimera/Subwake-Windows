use super::{PendingCall, Store};
use crate::error::{Fault, Result};
use crate::types::{Call, Run};
use serde_json::Value;

impl Store {
    /// A provider can replay a delegation after a child report interrupts the
    /// model turn. Keep both transcript entries, but execute the effect once.
    pub(crate) async fn prior_dispatch_output(
        &self,
        run: &Run,
        pending: &PendingCall,
        arguments: &Value,
    ) -> Result<Option<Value>> {
        let prior: Option<(String, Option<String>)> = sqlx::query_as(
            "SELECT call,output FROM calls
             WHERE run_id=? AND json_extract(call,'$.id')=?
               AND seq < (SELECT seq FROM calls WHERE id=?)
             ORDER BY seq LIMIT 1",
        )
        .bind(&run.id)
        .bind(&pending.call.id)
        .bind(&pending.id)
        .fetch_optional(&self.pool)
        .await?;
        let Some((original, output)) = prior else {
            return Ok(None);
        };
        let original: Call = serde_json::from_str(&original)?;
        if original.name != pending.call.name
            || serde_json::from_str::<Value>(&original.arguments)
                .ok()
                .as_ref()
                != Some(arguments)
        {
            return Err(Fault::conflict(
                "provider reused a tool call ID with a different tool or arguments",
            ));
        }
        let output = output.ok_or_else(|| {
            Fault::conflict("the original dispatch with this provider call ID is still unresolved")
        })?;
        Ok(Some(serde_json::from_str(&output)?))
    }
}
