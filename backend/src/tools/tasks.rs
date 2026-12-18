use crate::error::{Fault, Result};
use crate::store::{Store, Submission, Task, commitments::dispatch::Binding};
use crate::types::{Chat, Input, Run};
use serde_json::{Value, json};

fn dispatch_binding(actor: &Run, value: &Value) -> Result<Option<Binding>> {
    if value.is_null() {
        return Ok(None);
    }
    if actor.chat_id != "top" || actor.task_id.is_some() {
        return Err(Fault::invalid("only the top coordinator can bind a work dispatch"));
    }
    serde_json::from_value(value.clone())
        .map(Some)
        .map_err(|e| Fault::invalid(format!("invalid work dispatch binding: {e}")))
}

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
    let binding = dispatch_binding(run, &args["commitment"])?;
    let object = args
        .as_object_mut()
        .ok_or_else(|| Fault::invalid("expected task arguments"))?;
    object.remove("commitment");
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
    let task = store.delegate_bound(&run.chat_id, Some(run), spec, binding.as_ref()).await?;
    let mut output = json!({"ok":true,"task":task});
    if let Some(binding) = binding {
        output["commitment"] = binding.receipt(store, call_id).await?;
    }
    if adjusted {
        output["effort_note"] =
            json!("This model route uses its default effort; the requested effort was omitted.");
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
    let binding = dispatch_binding(actor, &args["commitment"])?;
    let mut request = Submission {
        request_id: format!("agent-followup:{call_id}"),
        input: Input {
            text: super::required(args, "text")?.into(),
            files: vec![],
            injected_prefix: None,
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
        .follow_up_task_bound(
            Some(actor),
            super::required(args, "task_id")?,
            request,
            allow_extra_review_round,
            binding.as_ref(),
        )
        .await?;
    let mut output = json!({"ok":true,"run":run});
    if let Some(binding) = binding {
        output["commitment"] = binding.receipt(store, call_id).await?;
    }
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
    mut args: Value,
) -> Result<Value> {
    let binding = dispatch_binding(actor, &args["commitment"])?;
    if let Some(object) = args.as_object_mut() {
        object.remove("commitment");
    }
    let mut request: crate::store::ChatFollowUp = serde_json::from_value(args)
        .map_err(|e| Fault::invalid(format!("invalid follow_up_chat arguments: {e}")))?;
    let adjusted =
        use_default_effort(store, request.model_id.as_deref(), request.effort.as_deref()).await?;
    if adjusted {
        request.effort = None;
    }
    let mut output = match &binding {
        Some(link) => store.follow_up_chat_bound(actor, call_id, request, Some(link)).await?,
        None => store.follow_up_chat(actor, call_id, request).await?,
    };
    if let Some(binding) = binding {
        output["commitment"] = binding.receipt(store, call_id).await?;
    }
    if adjusted {
        output["effort_note"] =
            json!("This model route uses its default effort; the requested effort was omitted.");
    }
    Ok(output)
}
