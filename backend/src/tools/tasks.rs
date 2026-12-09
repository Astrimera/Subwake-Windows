use crate::error::{Fault, Result};
use crate::store::{Store, Submission, Task};
use crate::types::{Chat, Input, Run};
use serde_json::{Value, json};

pub async fn allowed_task(store: &Store, chat: &Chat, id: &str) -> Result<Task> {
    let task = store.task(id).await?;
    if chat.kind != "top" && chat.id != task.source_chat_id && chat.id != task.target_chat_id
        && !store.global_permissions().await?.full_access {
        return Err(Fault::missing("task in this chat"));
    }
    Ok(task)
}

// Model-generated delegation may copy an advisory effort from a reference.
async fn use_default_effort(
    store: &Store,
    model_id: Option<&str>,
    effort: Option<&str>,
) -> Result<bool> {
    let (Some(model_id), Some(_)) = (model_id, effort) else {
        return Ok(false);
    };
    Ok(store
        .models()
        .await?
        .iter()
        .any(|model| model.id == model_id && model.spec.efforts.is_empty()))
}

pub async fn delegate(
    store: &Store,
    run: &Run,
    call_id: &str,
    tool: &str,
    mut args: Value,
) -> Result<Value> {
    let object = args
        .as_object_mut()
        .ok_or_else(|| Fault::invalid("expected task arguments"))?;
    object.insert("request_id".into(), json!(format!("tool:{call_id}")));
    if matches!(tool, "spawn_agent" | "start_manager") {
        object.remove("target_chat_id");
        object.remove("target_tier");
    }
    if tool == "start_manager" {
        object.insert("target_tier".into(), json!("manager"));
    } else if tool == "spawn_agent" {
        object.insert("target_tier".into(), json!("worker"));
    }
    let mut spec: crate::store::TaskSpec = serde_json::from_value(args)
        .map_err(|e| Fault::invalid(format!("invalid task arguments: {e}")))?;
    let adjusted =
        use_default_effort(store, spec.model_id.as_deref(), spec.effort.as_deref()).await?;
    if adjusted {
        spec.effort = None;
    }
    let requested_model = spec.model_id.clone();
    let requested_effort = spec.effort.clone();
    let task = match store.delegate(&run.chat_id, Some(run), spec).await {
        Ok(task) => task,
        Err(error) if error.code == "model_route_cooling" => {
            return Ok(json!({"ok":false,"code":error.code,"reason":error.message,
                "dispatched":false,"next":"Inspect list_models before retrying. If the cause requires user action, report it and stop the affected assignment."}));
        }
        Err(error) => return Err(error),
    };
    let mut output = json!({"ok":true,"task":task});
    if adjusted {
        output["effort_note"] =
            json!("This model route uses its default effort; the requested effort was omitted.");
    }
    if requested_model.is_some() && requested_model != task.run_model_id
        || requested_effort.is_some() && requested_effort != task.run_effort
    {
        output["routing_note"] = json!("The dispatch uses the reported model and effort because the requested route or level did not meet the task's availability or capabilities.");
    }
    Ok(output)
}

pub async fn list(store: &Store, chat: &Chat, args: &Value) -> Result<Value> {
    let scope = if chat.kind == "top" || store.global_permissions().await?.full_access {
        args["chat_id"].as_str()
    } else {
        Some(chat.id.as_str())
    };
    let page = store
        .tasks(scope, args["state"].as_str(), args["cursor"].as_str(), 32)
        .await?;
    Ok(json!({"ok":true,"tasks":page.rows,"next_cursor":page.next_cursor}))
}

pub async fn follow_up(store: &Store, actor: &Run, call_id: &str, args: &Value) -> Result<Value> {
    let mut request = Submission {
        request_id: format!("agent-followup:{call_id}"),
        input: Input {
            text: super::required(args, "text")?.into(),
            files: vec![],
        },
        model_id: args["model_id"].as_str().map(str::to_owned),
        effort: args["effort"].as_str().map(str::to_owned),
        max_steps: None,
        step_budget: None,
    };
    let adjusted = use_default_effort(
        store,
        request.model_id.as_deref(),
        request.effort.as_deref(),
    )
    .await?;
    if adjusted {
        request.effort = None;
    }
    let allow_extra_review_round = args["allow_extra_review_round"].as_bool().unwrap_or(false);
    let run = store
        .follow_up_task_with_options(
            Some(actor),
            super::required(args, "task_id")?,
            request,
            allow_extra_review_round,
        )
        .await?;
    let mut output = json!({"ok":true,"run":run});
    if adjusted {
        output["effort_note"] =
            json!("This model route uses its default effort; the requested effort was omitted.");
    }
    Ok(output)
}

pub async fn follow_up_chat(
    store: &Store,
    actor: &Run,
    call_id: &str,
    args: Value,
) -> Result<Value> {
    let mut request: crate::store::ChatFollowUp = serde_json::from_value(args)
        .map_err(|e| Fault::invalid(format!("invalid follow_up_chat arguments: {e}")))?;
    let adjusted =
        use_default_effort(store, request.model_id.as_deref(), request.effort.as_deref()).await?;
    if adjusted {
        request.effort = None;
    }
    let mut output = store.follow_up_chat(actor, call_id, request).await?;
    if adjusted {
        output["effort_note"] =
            json!("This model route uses its default effort; the requested effort was omitted.");
    }
    Ok(output)
}
