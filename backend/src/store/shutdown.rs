use super::{Store, recovery::cancel_records, supervision};
use crate::error::{Fault, Result};
use crate::types::{Run, now};

// The desktop also writes this marker when retiring an older backend.
const QUIT_REQUEST: &str = "cancel-agents-on-quit";

impl Store {
    /// Persist the user's intent before acknowledging quit. A forced process exit
    /// can then finish the same cancellation before startup recovery claims work.
    pub(crate) async fn request_agent_quit(&self) -> Result<()> {
        let file = tokio::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.root.join(QUIT_REQUEST))
            .await
            .map_err(Fault::internal)?;
        file.sync_all().await.map_err(Fault::internal)
    }

    /// Called with exclusive ownership of the profile, before serving or after
    /// both HTTP requests and the scheduler have drained.
    pub(crate) async fn finish_agent_quit(&self) -> Result<()> {
        let marker = self.root.join(QUIT_REQUEST);
        if !tokio::fs::try_exists(&marker)
            .await
            .map_err(Fault::internal)?
        {
            return Ok(());
        }
        let mut tx = self.write().await?;
        // Mark every supervisor first so cancelling its children cannot wake it.
        let runs: Vec<Run> = sqlx::query_as(
            "UPDATE runs SET cancel_requested=1,updated_at=?
             WHERE state NOT IN ('succeeded','failed','cancelled') RETURNING *",
        )
        .bind(now())
        .fetch_all(&mut *tx)
        .await?;
        for run in &runs {
            cancel_records(&mut tx, run).await?;
        }
        supervision::deliver_without_waking(&mut tx).await?;
        tx.commit().await?;
        tokio::fs::remove_file(marker)
            .await
            .map_err(Fault::internal)
    }
}
