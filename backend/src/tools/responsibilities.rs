use crate::error::{Fault, Result};
use crate::store::{Store, responsibilities::WorkPlan};
use crate::types::{Chat, Run, digest, nonempty, now};
use serde::Deserialize;
use serde_json::{Value, json};

// The model sees the same trigger variants that the proposal decoder accepts.
// Keep WorkTrigger strict for persisted schedules and the desktop API.
const TRIGGERS: &[(&str, &[&str])] = &[
    ("manual", &[]),
    ("interval", &["minutes"]),
    ("calendar", &["days", "hour", "minute", "offset_minutes"]),
    ("github", &["owner", "repo", "branch", "minutes"]),
    ("webhook", &["description"]),
    ("http_probe", &["url", "minutes"]),
    ("command_probe", &["command", "minutes"]),
];

pub(super) fn trigger_schema() -> Value {
    let variants: Vec<_> = TRIGGERS.iter().map(|&(kind, fields)| {
        let mut properties = json!({"kind":{"type":"string","enum":[kind]}});
        let mut required = vec!["kind"];
        for &key in fields {
            properties[key] = match key {
                "minutes" => json!({"type":"integer","minimum":if kind == "github" {5} else {1},"maximum":1440}),
                "days" => json!({"type":"array","minItems":1,"maxItems":7,"items":{"type":"integer","minimum":0,"maximum":6}}),
                "hour" => json!({"type":"integer","minimum":0,"maximum":23}),
                "minute" => json!({"type":"integer","minimum":0,"maximum":59}),
                "offset_minutes" => json!({"type":["integer","null"],"minimum":-840,"maximum":840}),
                "description" => json!({"type":["string","null"]}),
                _ => json!({"type":"string"}),
            };
            if !matches!(key, "offset_minutes" | "description") {
                required.push(key);
            }
        }
        json!({"type":"object","additionalProperties":false,"properties":properties,"required":required})
    }).collect();
    json!({"anyOf":variants})
}

fn normalize_trigger(trigger: &mut Value) -> Result<()> {
    let (kind, allowed) = TRIGGERS
        .iter()
        .find(|(kind, _)| trigger["kind"].as_str() == Some(*kind))
        .ok_or_else(|| Fault::invalid("missing or unsupported responsibility trigger kind"))?;
    let fields = trigger
        .as_object_mut()
        .expect("a trigger with a kind is an object");
    // Some providers populate every field of the former flat schema, including
    // zero clock values. Only discard known placeholders outside this variant.
    fields.retain(|key, value| {
        let key = key.as_str();
        if key == "kind" || allowed.contains(&key) {
            return true;
        }
        if !TRIGGERS.iter().any(|(_, names)| names.contains(&key)) {
            return true;
        }
        !(value.is_null()
            || match key {
                "days" => value.as_array().is_some_and(Vec::is_empty),
                "hour" | "minute" | "minutes" | "offset_minutes" => value.as_i64() == Some(0),
                _ => value.as_str().is_some_and(|s| s.trim().is_empty()),
            })
    });
    if let Some(key) = fields
        .keys()
        .find(|k| *k != "kind" && !allowed.contains(&k.as_str()))
    {
        return Err(Fault::invalid(format!(
            "unexpected trigger field {key} for {kind}; send only kind and {allowed:?}"
        )));
    }
    Ok(())
}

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
    #[serde(default)]
    draft_only: bool,
}

pub async fn propose(
    store: &Store,
    chat: &Chat,
    run: &Run,
    call_id: &str,
    args: Value,
) -> Result<Value> {
    let mut draft: Proposal = serde_json::from_value(args)
        .map_err(|error| Fault::invalid(format!("invalid responsibility proposal: {error}")))?;
    normalize_trigger(&mut draft.trigger)?;
    let activate = !draft.draft_only
        && chat.id == "top"
        && run.task_id.is_none()
        && !chat
            .settings
            .collaboration_mode
            .as_deref()
            .is_some_and(|mode| mode.eq_ignore_ascii_case("plan"))
        && !matches!(draft.trigger["kind"].as_str(), Some("manual" | "webhook"));
    let local_time =
        draft.trigger["kind"] == "calendar" && draft.trigger["offset_minutes"].is_null();
    if local_time {
        // A saved schedule must work even when no desktop is connected.
        let offset = super::commitments::local_clock(store, now()).await?.1;
        draft.trigger["offset_minutes"] = json!(offset);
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
    if activate && draft.project.is_some() && project_id.is_none() {
        return Err(Fault::invalid(
            "unknown or ambiguous project; resolve its exact project id before scheduling",
        ));
    }
    plan.validate_with_project(project_id.as_deref())?;
    if activate {
        let work = store
            .schedule_from_coordinator(run, project_id, plan.clone())
            .await?;
        return Ok(json!({
            "ok":true,
            "status":"created",
            "responsibility_id":work.id,
            "chat_id":work.chat_id,
            "next_at":work.next_at,
            "draft":{
                "request_id":work.request_id,
                "project_id":work.project_id,
                "project_hint":draft.project,
                "local_time":false,
                "plan":plan
            }
        }));
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::responsibilities::WorkTrigger;

    #[test]
    fn accepts_legacy_interval_with_empty_sibling_fields() {
        let mut trigger = json!({"kind":"interval","minutes":120,"branch":"","command":"",
            "days":[],"description":null,"hour":0,"minute":0,"offset_minutes":null,
            "owner":"","repo":"","url":""});
        normalize_trigger(&mut trigger).unwrap();
        assert_eq!(trigger, json!({"kind":"interval","minutes":120}));
        assert_eq!(
            serde_json::from_value::<WorkTrigger>(trigger).unwrap(),
            WorkTrigger::Interval { minutes: 120 }
        );
        let schema = trigger_schema();
        let interval = schema["anyOf"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["properties"]["kind"]["enum"][0] == "interval")
            .unwrap();
        assert_eq!(interval["properties"].as_object().unwrap().len(), 2);
        assert_eq!(interval["required"], json!(["kind", "minutes"]));
    }

    #[test]
    fn preserves_each_trigger_and_rejects_conflicts_and_typos() {
        for original in [
            json!({"kind":"manual"}),
            json!({"kind":"calendar","days":[0],"hour":0,"minute":0,"offset_minutes":0}),
            json!({"kind":"github","owner":"org","repo":"work","branch":"main","minutes":10}),
            json!({"kind":"webhook","description":"note"}),
            json!({"kind":"http_probe","url":"https://example.org","minutes":20}),
            json!({"kind":"command_probe","command":"status","minutes":1}),
        ] {
            let mut t = original.clone();
            t["branch"] = original.get("branch").cloned().unwrap_or(json!(""));
            normalize_trigger(&mut t).unwrap();
            assert_eq!(t, original);
            serde_json::from_value::<WorkTrigger>(t).unwrap();
        }
        for mut t in [
            json!({"kind":"interval","minutes":120,"command":"status"}),
            json!({"kind":"interval","minutes":120,"branch":"main"}),
            json!({"kind":"interval","minutes":120,"brancc":null}),
            json!({"kind":"calendar","minutes":120}),
            json!({"kind":"unknown"}),
            Value::Null,
        ] {
            assert!(normalize_trigger(&mut t).is_err());
        }
    }
}
