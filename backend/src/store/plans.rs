//! Structured session plan / checklist storage (`update_plan` tool and Plan Mode).

use super::{Store, events::run_event};
use crate::error::{Fault, Result};
use crate::types::{Run, nonempty, now};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

#[cfg(test)]
mod tests;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PlanItem {
    pub step: String,
    pub status: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ChatPlan {
    pub chat_id: String,
    pub run_id: Option<String>,
    pub explanation: Option<String>,
    pub items: Vec<PlanItem>,
    pub updated_at: i64,
}

/// Only inspect the run's (potentially large) transcript if it has issued a
/// plan update. The call table alone cannot prove that the output survived a
/// rewind, so use the last successful tool message as the source of truth.
async fn recorded_plan(
    db: &mut SqliteConnection,
    chat_id: &str,
    run_id: &str,
) -> Result<Option<ChatPlan>> {
    let raw: Option<String> = sqlx::query_scalar(
        "SELECT json_extract(item,'$.output.plan') FROM messages
         WHERE run_id=?1 AND chat_id=?2
           AND EXISTS (SELECT 1 FROM calls WHERE run_id=?1 AND state='done'
                       AND json_extract(call,'$.name')='update_plan')
           AND json_extract(item,'$.type')='tool' AND json_extract(item,'$.name')='update_plan'
           AND json_extract(item,'$.output.ok')=1 AND json_type(item,'$.output.plan')='object'
         ORDER BY seq DESC LIMIT 1",
    )
    .bind(run_id)
    .bind(chat_id)
    .fetch_optional(db)
    .await?;
    Ok(raw
        .and_then(|s| serde_json::from_str::<ChatPlan>(&s).ok())
        .filter(|plan| plan.chat_id == chat_id && plan.run_id.as_deref() == Some(run_id)))
}

/// Never use timestamps alone as identity: sibling updates can share a tick.
pub(super) async fn invalidate_rewound_plan(
    db: &mut SqliteConnection,
    chat_id: &str,
) -> Result<()> {
    let Some(plan) = Store::chat_plan_in(db, chat_id).await? else {
        return Ok(());
    };
    if let Some(run_id) = plan.run_id.as_deref()
        && recorded_plan(db, chat_id, run_id).await?.as_ref() == Some(&plan)
    {
        return Ok(());
    }
    sqlx::query("DELETE FROM chat_plans WHERE chat_id=?")
        .bind(chat_id)
        .execute(db)
        .await?;
    Ok(())
}

pub(crate) fn validate_items(items: &[PlanItem]) -> Result<()> {
    if items.is_empty() || items.len() > 30 {
        return Err(Fault::invalid("plan must contain between 1 and 30 items"));
    }
    let mut in_progress = 0usize;
    for item in items {
        nonempty(&item.step, 400, "plan step")?;
        if !matches!(
            item.status.as_str(),
            "pending" | "in_progress" | "completed"
        ) {
            return Err(Fault::invalid(
                "plan item status must be pending, in_progress, or completed",
            ));
        }
        if item.status == "in_progress" {
            in_progress += 1;
        }
    }
    if in_progress > 1 {
        return Err(Fault::invalid(
            "at most one plan item may be in_progress at a time",
        ));
    }
    Ok(())
}

impl Store {
    pub async fn save_plan(
        &self,
        run: &Run,
        explanation: Option<String>,
        items: Vec<PlanItem>,
    ) -> Result<ChatPlan> {
        validate_items(&items)?;
        let explanation = explanation
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(1000).collect::<String>());
        let ts = now();
        let encoded = serde_json::to_string(&items)?;
        let mut tx = self.write().await?;
        sqlx::query(
            "INSERT INTO chat_plans(chat_id,run_id,explanation,items,updated_at)
             VALUES(?,?,?,?,?)
             ON CONFLICT(chat_id) DO UPDATE SET
               run_id=excluded.run_id,
               explanation=excluded.explanation,
               items=excluded.items,
               updated_at=excluded.updated_at",
        )
        .bind(&run.chat_id)
        .bind(&run.id)
        .bind(&explanation)
        .bind(&encoded)
        .bind(ts)
        .execute(&mut *tx)
        .await?;
        let plan = ChatPlan {
            chat_id: run.chat_id.clone(),
            run_id: Some(run.id.clone()),
            explanation,
            items,
            updated_at: ts,
        };
        run_event(&mut tx, run, "plan.updated", json!(plan)).await?;
        self.commit(tx).await?;
        Ok(plan)
    }

    pub async fn chat_plan(&self, chat_id: &str) -> Result<Option<ChatPlan>> {
        let mut db = self.pool.acquire().await?;
        Self::chat_plan_in(&mut db, chat_id).await
    }

    async fn chat_plan_in(db: &mut SqliteConnection, chat_id: &str) -> Result<Option<ChatPlan>> {
        let row: Option<(String, Option<String>, Option<String>, String, i64)> = sqlx::query_as(
            "SELECT chat_id,run_id,explanation,items,updated_at FROM chat_plans WHERE chat_id=?",
        )
        .bind(chat_id)
        .fetch_optional(db)
        .await?;
        let Some((chat_id, run_id, explanation, raw_items, updated_at)) = row else {
            return Ok(None);
        };
        let items: Vec<PlanItem> = serde_json::from_str(&raw_items).unwrap_or_default();
        Ok(Some(ChatPlan {
            chat_id,
            run_id,
            explanation,
            items,
            updated_at,
        }))
    }

    pub async fn active_plan_prompt(&self, chat_id: &str) -> Result<String> {
        let Some(plan) = self.chat_plan(chat_id).await? else {
            return Ok(String::new());
        };
        if plan.items.is_empty() {
            return Ok(String::new());
        }
        let mut out = String::from("Current session plan:\n");
        if let Some(exp) = &plan.explanation {
            out.push_str(&format!("Note: {exp}\n"));
        }
        for (i, item) in plan.items.iter().enumerate() {
            out.push_str(&format!("{}. [{}] {}\n", i + 1, item.status, item.step));
        }
        Ok(out)
    }

    /// The coordinator can resume A after B has replaced the UI's single
    /// chat_plans row. Recover A's last successful native update from its
    /// surviving transcript, never from a different run or a prunable event.
    pub(crate) async fn active_run_plan_prompt(&self, run: &Run) -> Result<String> {
        let mut db = self.pool.acquire().await?;
        let plan = match Self::chat_plan_in(&mut db, &run.chat_id).await? {
            Some(plan) if plan.run_id.as_deref() == Some(run.id.as_str()) => plan,
            _ => {
                let Some(plan) = recorded_plan(&mut db, &run.chat_id, &run.id).await? else {
                    return Ok(String::new());
                };
                plan
            }
        };
        let open: Vec<_> = plan
            .items
            .iter()
            .filter(|item| matches!(item.status.as_str(), "pending" | "in_progress"))
            .collect();
        let body = if open.is_empty() {
            // Supersede any earlier plan delta still visible inside the run.
            "[active_plan cleared]".to_owned()
        } else {
            let mut view = json!({"explanation": plan.explanation, "items": open});
            super::secret_history::redact_output("update_plan", &mut view);
            let text = view
                .to_string()
                .replace('<', "\\u003c")
                .replace('>', "\\u003e");
            format!("[active_plan]\n{text}")
        };
        Ok(format!(
            "<reference_context_update authority=\"advisory_only\">\n{body}\n</reference_context_update>"
        ))
    }

    pub async fn execute_update_plan(&self, run: &Run, args: &Value) -> Result<Value> {
        let explanation = args["explanation"].as_str().map(str::to_owned);
        let raw_items = args["plan"]
            .as_array()
            .ok_or_else(|| Fault::invalid("plan must be an array of {step, status}"))?;
        let mut items = Vec::with_capacity(raw_items.len());
        for entry in raw_items {
            let step = entry["step"]
                .as_str()
                .ok_or_else(|| Fault::invalid("each plan entry needs a string step"))?
                .to_owned();
            let status = entry["status"]
                .as_str()
                .ok_or_else(|| Fault::invalid("each plan entry needs a string status"))?
                .to_owned();
            items.push(PlanItem { step, status });
        }
        let plan = self.save_plan(run, explanation, items).await?;
        Ok(json!({"ok": true, "plan": plan}))
    }
}
