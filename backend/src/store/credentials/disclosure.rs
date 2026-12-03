use super::{CredentialRow, TOOL_NAME, resolve_for_run};
use crate::error::Result;
use crate::provider::{
    registry::{Model, select_model},
    secret,
};
use crate::store::{Store, require_chat};
use crate::types::{Chat, Item, Run, digest, now};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

fn binding(row: &CredentialRow, model: &Model, run: &Run) -> Result<Value> {
    Ok(json!({
        "step": run.steps,
        "credential_id": row.id,
        "credential_key": row.cred_key,
        "credential_revision": row.secret_blob.as_deref().map(digest),
        "model_id": model.id,
        "model": model.spec.model,
        "provider_endpoint": model.spec.endpoint()?.as_str(),
        "provider_revision": model.key_epoch,
        "provider_auth": model.spec.auth,
    }))
}

pub(in crate::store) async fn request(
    db: &mut SqliteConnection,
    run: &Run,
    chat: &Chat,
    arguments: &Value,
) -> Result<Value> {
    let row = resolve_for_run(
        db,
        run,
        chat,
        arguments["id"].as_str(),
        arguments["key"].as_str(),
    )
    .await?;
    let model = select_model(db, Some(&run.model_id), None).await?;
    let grant = binding(&row, &model, run)?;
    Ok(json!({
        "kind": "permission", "tool": TOOL_NAME, "project_id": chat.project_id,
        "text": "允许将此凭据明文发送给以下模型服务，供下一步使用？",
        "arguments": {
            "action": "send_plaintext_credential_to_model",
            "credential_id": row.id, "credential_key": row.cred_key, "label": row.label,
            "model": model.spec.model, "provider_endpoint": grant["provider_endpoint"]
        },
        "credential_disclosure": grant
    }))
}

impl Store {
    /// Only the resolved model request gets plaintext. History, summaries and tool
    /// events use the durable metadata-only result. A model step can be retried
    /// with the same recipient, but the consent does not carry into later steps.
    pub(crate) async fn release_approved_credentials(
        &self,
        run: &Run,
        model: &Model,
        history: &mut [Item],
    ) -> Result<()> {
        let mut candidates = Vec::new();
        for item in history {
            if let Item::Tool {
                name,
                call_id,
                output,
            } = item
                && name == TOOL_NAME
                && let Some(internal) = output
                    .as_object_mut()
                    .and_then(|o| o.remove("disclosure_call_id"))
                && let Some(internal) = internal.as_str()
            {
                candidates.push((internal.to_owned(), call_id.as_str(), output));
            }
        }
        if candidates.is_empty() {
            return Ok(());
        }
        let mut tx = self.write().await?;
        let chat = require_chat(&mut tx, &run.chat_id).await?;
        let full_access = super::super::permissions::full_access(&mut tx).await?;
        for (internal, provider_call, output) in candidates {
            let detail: Option<String> = sqlx::query_scalar(
                "SELECT a.detail FROM approvals a JOIN calls c ON c.id=a.call_id AND c.run_id=a.run_id
                 JOIN runs r ON r.id=c.run_id
                 WHERE a.state='approved' AND ((COALESCE(json_extract(a.detail,'$.source'),'user')='user' AND c.approved=1) OR
                   (json_extract(a.detail,'$.source')='full_access' AND c.approved=0 AND ?)) AND c.state='done' AND c.id=? AND c.run_id=?
                   AND json_extract(c.call,'$.name')=? AND json_extract(c.call,'$.id')=?
                   AND json_extract(a.detail,'$.credential_disclosure.step')=?
                   AND r.state='running' AND r.cancel_requested=0 AND r.steps=? AND r.model_id=?
                 ORDER BY a.rowid DESC LIMIT 1"
            ).bind(full_access).bind(internal).bind(&run.id).bind(TOOL_NAME).bind(provider_call)
                .bind(run.steps).bind(run.steps).bind(&model.id).fetch_optional(&mut *tx).await?;
            let Some(detail) = detail else { continue };
            let grant = &serde_json::from_str::<Value>(&detail)?["credential_disclosure"];
            let Some(id) = grant["credential_id"].as_str() else {
                continue;
            };
            if output["credential"]["id"] != id {
                continue;
            }
            let row = match resolve_for_run(&mut tx, run, &chat, Some(id), None).await {
                Ok(row) => row,
                Err(error) if matches!(error.code, "invalid_request" | "not_found") => continue,
                Err(error) => return Err(error),
            };
            if binding(&row, model, run)? != *grant {
                continue;
            }
            if let Some(blob) = row.secret_blob.as_deref() {
                output["credential"]["secret"] = Value::String(secret::unprotect(blob)?);
                sqlx::query("UPDATE agent_credentials SET last_used_at=? WHERE id=?")
                    .bind(now())
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        self.commit(tx).await
    }
}

pub(in crate::store) async fn record_full_access(
    db: &mut SqliteConnection,
    run: &Run,
    call_id: &str,
    mut detail: Value,
) -> Result<()> {
    let ts = now();
    detail["source"] = "full_access".into();
    sqlx::query(
        "INSERT INTO approvals(id,call_id,run_id,detail,state,created_at,resolved_at)
                 VALUES(?,?,?,?,'approved',?,?)",
    )
    .bind(crate::types::id())
    .bind(call_id)
    .bind(&run.id)
    .bind(detail.to_string())
    .bind(ts)
    .bind(ts)
    .execute(db)
    .await?;
    Ok(())
}
