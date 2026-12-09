use super::{CredentialRow, normalize_key};
use crate::agents::Tier;
use crate::error::{Fault, Result};
use crate::store::responsibilities::WorkPlan;
use crate::types::{Chat, Run};
use sqlx::SqliteConnection;

pub(crate) async fn bind_plan(
    db: &mut SqliteConnection,
    project: Option<&str>,
    plan: &mut WorkPlan,
) -> Result<()> {
    if plan.credential_keys.is_empty() && plan.credential_ids.is_empty() {
        return Ok(());
    }
    if plan.credential_ids.len() > 16 {
        return Err(Fault::invalid("at most 16 bound credentials"));
    }
    let candidates: Vec<(String, String)> = sqlx::query_as(
        "SELECT id,cred_key FROM agent_credentials WHERE scope_chat_id IS NULL
         AND (project_id IS NULL OR project_id=?) AND
         (id IN (SELECT value FROM json_each(?)) OR cred_key IN (SELECT value FROM json_each(?)))",
    )
    .bind(project)
    .bind(serde_json::to_string(&plan.credential_ids)?)
    .bind(serde_json::to_string(&plan.credential_keys)?)
    .fetch_all(db)
    .await?;
    let mut selected = Vec::new();
    for id in &plan.credential_ids {
        let candidate = candidates.iter().find(|c| &c.0 == id).ok_or_else(|| {
            Fault::invalid("selected credential is unavailable in this project's scope")
        })?;
        if !selected.contains(&candidate) {
            selected.push(candidate);
        }
    }
    for key in &plan.credential_keys {
        if selected.iter().any(|c| &c.1 == key) {
            continue;
        }
        let mut matches = candidates.iter().filter(|c| &c.1 == key);
        let candidate = matches
            .next()
            .filter(|_| matches.next().is_none())
            .ok_or_else(|| Fault::invalid("select a unique eligible credential by ID"))?;
        selected.push(candidate);
    }
    if selected.len() > 16 {
        return Err(Fault::invalid("at most 16 bound credentials"));
    }
    plan.credential_ids = selected.iter().map(|c| c.0.clone()).collect();
    plan.credential_keys = selected.iter().map(|c| c.1.clone()).collect();
    Ok(())
}

#[derive(Default)]
pub(super) struct Bindings {
    scheduled: bool,
    pub(super) ids: Vec<String>,
    pub(super) keys: Vec<String>,
}

pub(super) async fn active_bindings(db: &mut SqliteConnection, run: &Run) -> Result<Bindings> {
    let context: Option<(Option<String>,String,bool)> = sqlx::query_as(
        "SELECT r.project_id,r.plan,(r.project_id IS NULL OR caller.id=r.chat_id OR caller.project_id IS r.project_id)\n         FROM responsibility_run_context ctx JOIN runs exec ON exec.id=ctx.run_id JOIN chats caller ON caller.id=exec.chat_id
         JOIN responsibilities r ON r.id=ctx.responsibility_id WHERE ctx.run_id=?"
    ).bind(&run.id).fetch_optional(&mut *db).await?;
    let Some((project, plan, same_project)) = context else {
        return Ok(Bindings::default());
    };
    if !same_project {
        return Ok(Bindings {
            scheduled: true,
            ..Default::default()
        });
    }
    let selected: Vec<(String,String)> = sqlx::query_as(
        "SELECT c.id,c.cred_key FROM agent_credentials c JOIN json_each(?,'$.credential_ids') j ON c.id=j.value
         WHERE c.scope_chat_id IS NULL AND (c.project_id IS NULL OR c.project_id=?) ORDER BY j.key"
    ).bind(plan).bind(project).fetch_all(db).await?;
    let (ids, keys) = selected.into_iter().unzip();
    Ok(Bindings {
        scheduled: true,
        ids,
        keys,
    })
}

pub(super) async fn accessible_credentials(
    db: &mut SqliteConnection,
    chat: &Chat,
    tier: Tier,
    bindings: &Bindings,
    full_access: bool,
) -> Result<Vec<CredentialRow>> {
    if bindings.scheduled && !full_access {
        return Ok(sqlx::query_as(
            "SELECT c.* FROM agent_credentials c
            JOIN json_each(?) j ON j.value=c.id ORDER BY j.key",
        )
        .bind(serde_json::to_string(&bindings.ids)?)
        .fetch_all(db)
        .await?);
    }
    Ok(sqlx::query_as(
        "SELECT * FROM agent_credentials WHERE ?
        OR scope_chat_id=? OR (scope_chat_id IS NULL AND (project_id IS NULL OR project_id=?))
        ORDER BY (scope_chat_id=?) DESC,(project_id IS NOT NULL) DESC,updated_at DESC, id",
    )
    .bind(full_access || tier == Tier::Coordinator)
    .bind(&chat.id)
    .bind(&chat.project_id)
    .bind(&chat.id)
    .fetch_all(db)
    .await?)
}

pub(super) async fn resolve_for_run(
    db: &mut SqliteConnection,
    run: &Run,
    chat: &Chat,
    id: Option<&str>,
    key: Option<&str>,
) -> Result<CredentialRow> {
    let id = id.map(str::trim).filter(|s| !s.is_empty());
    let key = key.map(normalize_key).transpose()?;
    if id.is_none() && key.is_none() {
        return Err(Fault::invalid("provide a credential ID or key"));
    }
    let bindings = active_bindings(db, run).await?;
    // A scheduled task looking up a bound key always selects that exact account.
    let full_access = (id.is_some() || !bindings.scheduled) && super::super::permissions::full_access(db).await?;
    let mut matches = accessible_credentials(db, chat, Tier::of(chat), &bindings, full_access)
        .await?
        .into_iter()
        .filter(|r| id.is_none_or(|v| r.id == v) && key.as_ref().is_none_or(|v| &r.cred_key == v));
    let first = matches
        .next()
        .ok_or_else(|| Fault::missing("credential in current scope"))?;
    if matches.next().is_some() {
        return Err(Fault::invalid(
            "multiple credentials match this key; select a credential ID",
        ));
    }
    Ok(first)
}
