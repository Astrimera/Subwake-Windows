use crate::error::{Fault, Result};
use crate::store::{Store, responsibilities::WorkPlan};
use crate::types::{Run, digest, nonempty};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Proposal {
    title: String,
    project: Option<String>,
    objective: String,
    deliverable: String,
    trigger: Value,
    #[serde(default)]
    credential_keys: Vec<String>,
    #[serde(default)]
    silent_when_idle: Option<bool>,
}

pub async fn propose(store: &Store, run: &Run, call_id: &str, args: Value) -> Result<Value> {
    let mut draft: Proposal = serde_json::from_value(args)
        .map_err(|error| Fault::invalid(format!("invalid responsibility proposal: {error}")))?;
    let local_time =
        draft.trigger["kind"] == "calendar" && draft.trigger["offset_minutes"].is_null();
    if local_time {
        // The desktop resolves the local offset when displaying and confirming the draft.
        draft.trigger["offset_minutes"] = json!(0);
    }
    let mut plan = WorkPlan {
        title: draft.title,
        objective: draft.objective,
        deliverable: draft.deliverable,
        trigger: serde_json::from_value(draft.trigger)
            .map_err(|error| Fault::invalid(format!("invalid responsibility trigger: {error}")))?,
        model_id: None,
        effort: None,
        model_intensity: None,
        task_precision: None,
        credential_ids: Vec::new(),
        credential_keys: draft.credential_keys,
        silent_when_idle: draft.silent_when_idle.unwrap_or(true),
    };
    plan.normalize_credential_keys()?;

    let project_id = if let Some(project) = draft.project.as_deref() {
        let project = project.trim();
        nonempty(project, 256, "project")?;
        let projects = store.projects().await?;
        if let Some(entry) = projects.iter().find(|entry| entry.id == project) {
            Some(entry.id.clone())
        } else {
            let mut matching = projects
                .iter()
                .filter(|entry| entry.title.eq_ignore_ascii_case(project));
            let first = matching.next();
            first
                .filter(|_| matching.next().is_none())
                .map(|entry| entry.id.clone())
        }
    } else {
        None
    };
    plan.validate_with_project(project_id.as_deref())?;
    let key = digest(format!("{}:{call_id}", run.id).as_bytes());
    Ok(json!({
        "ok":true,
        "status":"awaiting_user_confirmation",
        "draft":{
            "request_id":format!("chat-plan-{key}"),
            "project_id":project_id,
            "project_hint":draft.project,
            "local_time":local_time,
            "plan":plan
        }
    }))
}
