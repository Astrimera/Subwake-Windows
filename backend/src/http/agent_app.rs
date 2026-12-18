mod actions;

use crate::agents::Tier;
use crate::engine::Service;
use crate::error::{Fault, Result};
use crate::provider::Definition;
use crate::store::ToolAccess;
use crate::types::Chat;
use axum::body::{Body, to_bytes};
use axum::http::{Request, header};
use reqwest::Url;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::sync::Arc;
use tower::ServiceExt;

const RESPONSE_LIMIT: usize = 96 * 1024;

// This is a server-side request extension. HTTP clients cannot supply it.
#[derive(Clone, Copy)]
pub(super) struct AgentRequest {
    pub approved: bool,
}

fn validate_model_credentials(action: &str, body: &Value) -> Result<()> {
    if matches!(
        action,
        "model.create"
            | "model.update"
            | "model.link"
            | "model.add_service"
            | "model.update_service"
    ) && (!body["api_key"].is_null()
        || !body["api_key_env"].is_null()
        || !body["spec"]["api_key_env"].is_null()
        || body["clear_secret"] == true
        || body["rebind_credential"] == true)
    {
        return Err(Fault::invalid(
            "Configure credentials in Models and Connections, then list model.services and use the saved service id with model.link.",
        ));
    }
    Ok(())
}

pub(crate) fn definition() -> Definition {
    Definition {
        name: "subwake_app".into(),
        description: "Full control plane for the local Subwake application. Use action='describe' (optionally with group='cli'|'extensions'|'chats'|'work'|'memory'|'system'|'models'|'files'|'all') to discover all operations and arguments. Covers external coding CLI / ACP workers (cli.list/create/update/remove/probe/sync_detected/run), Skills/Plugins/MCP/Roles/QQ Bridge/Computer Use Ultra (extensions), projects/chats/checkpoints/rewind/fork/plans (chats), permissions/intensity/orchestration/runs/steer/diffs/tasks/worktrees/findings/responsibilities (work), work & episodic memories & sleep-time dreaming (memory), agent architecture/execpolicy/hooks/IM channels/notices/wakeups/terminals (system), models/services/ChatGPT multi-accounts/summary settings (models), and files/SVGs (files). Use regular delegation tools (follow_up_chat/delegate_task/spawn_agent) for routine project work.".into(),
        parameters: json!({"type":"object","additionalProperties":false,"required":["action"],
            "properties":{"action":{"type":"string"},"group":{"type":"string"},"id":{"type":"string"},
             "seq":{"type":"integer"},
             "query":{"type":"object"},"body":{"type":"object"},
             "fields":{"type":"array","items":{"type":"string"}}}}),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AppRequest {
    action: String,
    group: Option<String>,
    id: Option<String>,
    seq: Option<i64>,
    query: Option<Map<String, Value>>,
    body: Option<Map<String, Value>>,
    fields: Option<Vec<String>>,
}

pub(crate) fn access(args: &Value) -> ToolAccess {
    match args["action"].as_str().and_then(actions::get) {
        Some(action)
            if matches!(action.name, "responsibility.create" | "responsibility.update")
                && args
                    .pointer("/body/plan/trigger/kind")
                    .is_some_and(|v| v == "command_probe") =>
        {
            ToolAccess::ScheduledShell
        }
        Some(action) if action.name == "cli.run" => ToolAccess::Shell,
        Some(action)
            if matches!(
                action.name,
                "permissions.update"
                    | "run.resolve_recovery"
                    | "system.execpolicy_update"
                    | "system.hooks_update"
                    | "system.project_hooks_grant"
            ) =>
        {
            ToolAccess::Confirm
        }
        Some(action) if action.mcp => ToolAccess::Mcp(json!({
            "tool_name":action.name, "server_id":"subwake-app", "server_name":"Subwake",
        })),
        Some(action) if action.method != "GET" => ToolAccess::Write,
        _ => ToolAccess::Ordinary,
    }
}

pub(crate) async fn execute(service: Arc<Service>, chat: &Chat, args: Value, approved: bool) -> Result<Value> {
    if !matches!(Tier::of(chat), Tier::Coordinator | Tier::Responsibility)
        && !service.store.global_permissions().await?.full_access
    {
        return Err(Fault::invalid(
            "application control requires the Global Coordinator or a responsibility runner",
        ));
    }
    let args: AppRequest = serde_json::from_value(args)
        .map_err(|error| Fault::invalid(format!("invalid Subwake app request: {error}")))?;
    if args.action == "describe" {
        return Ok(actions::describe(args.group.as_deref()));
    }
    let action = actions::get(&args.action)
        .ok_or_else(|| Fault::invalid("unknown application action; use describe"))?;
    let mut url = Url::parse("http://subwake.local/").expect("static internal URL");
    {
        let mut path = url.path_segments_mut().expect("static internal URL");
        for part in action.path.split('/') {
            if part == "{id}" {
                let id = args
                    .id
                    .as_deref()
                    .filter(|id| {
                        !id.is_empty()
                            && id.len() <= 256
                            && !matches!(*id, "." | "..")
                            && !id.contains(['/', '\\', '\0'])
                    })
                    .ok_or_else(|| Fault::invalid("supply a Subwake entity id"))?;
                path.push(id);
            } else if part == "{seq}" {
                let seq = args
                    .seq
                    .filter(|seq| *seq > 0)
                    .ok_or_else(|| Fault::invalid("supply a positive integer seq"))?;
                path.push(&seq.to_string());
            } else {
                path.push(part);
            }
        }
    }
    if let Some(query) = args.query {
        let mut pairs = url.query_pairs_mut();
        for (key, value) in &query {
            let value = match value {
                Value::String(value) => value.clone(),
                Value::Number(_) | Value::Bool(_) => value.to_string(),
                _ => {
                    return Err(Fault::invalid(
                        "query values must be strings, numbers or booleans",
                    ));
                }
            };
            pairs.append_pair(key, &value);
        }
    }
    let body = args.body.map_or(Value::Object(Map::new()), Value::Object);
    if matches!(action.name, "cli.create" | "cli.update" | "cli.remove") {
        let requested = body["kind"].as_str()
            .and_then(crate::acp::adapters::normalize_kind)
            .is_some_and(crate::acp::desktop::is_kind);
        let existing = action.name != "cli.create"
            && service.store.acp_worker(args.id.as_deref().unwrap_or_default()).await?.protocol == "desktop";
        if requested || existing {
            return Err(Fault::invalid("请由用户在桌面接入面板选择、修改或解除会话通道绑定。"));
        }
    }
    validate_model_credentials(action.name, &body)?;
    if action.name == "responsibility.update" && body["paused"] == false && body["plan"].is_null() {
        let key = args.id.as_deref().unwrap_or_default();
        let scheduled: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM responsibilities
            WHERE id=? AND json_extract(plan,'$.trigger.kind')='command_probe')",
        )
        .bind(key)
        .fetch_one(&service.store.pool)
        .await?;
        if scheduled {
            return Err(Fault::invalid(
                "include the full command probe plan when resuming it",
            ));
        }
    }
    if action.name == "extension.install_plugin"
        && body["preview"] != true
        && body["expected_digest"].as_str().is_none_or(str::is_empty)
    {
        return Err(Fault::invalid(
            "preview the plugin, then install with its preview_digest as expected_digest",
        ));
    }
    if matches!(args.action.as_str(), "run.cancel" | "run.steer") {
        let target = service
            .store
            .run(args.id.as_deref().unwrap_or_default())
            .await?;
        if target.chat_id == chat.id {
            return Err(Fault::invalid(
                "cannot cancel or steer the active coordinator run from inside itself",
            ));
        }
    }
    if matches!(args.action.as_str(), "chat.rewind" | "chat.submit")
        && args.id.as_deref() == Some(chat.id.as_str())
    {
        return Err(Fault::invalid(
            "cannot rewind or submit a new run into the currently active coordinator chat",
        ));
    }
    let uri = url
        .as_str()
        .strip_prefix("http://subwake.local")
        .expect("static internal origin");
    let request = Request::builder()
        .extension(AgentRequest { approved })
        .method(action.method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(serde_json::to_vec(&body)?))
        .map_err(Fault::internal)?;
    let response = super::api_routes()
        .with_state(service)
        .oneshot(request)
        .await
        .map_err(Fault::internal)?;
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024)
        .await
        .map_err(|_| Fault::invalid("response is large; narrow the query"))?;
    let mut data: Value = serde_json::from_slice(&bytes)
        .map_err(|_| Fault::invalid("the application response is not JSON"))?;
    if !status.is_success() {
        return Ok(json!({"ok":false,"status":status.as_u16(),"error":data["error"]}));
    }
    redact(&mut data);
    if let (Some(fields), Some(object)) = (args.fields, data.as_object_mut()) {
        object.retain(|key, _| fields.contains(key));
    }
    if serde_json::to_vec(&data)?.len() > RESPONSE_LIMIT {
        return Err(Fault::invalid(
            "response is large; use a smaller query limit or select fields",
        ));
    }
    Ok(json!({"ok":true,"data":data}))
}

fn redact(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            if fields.get("protocol").and_then(Value::as_str) == Some("desktop") {
                fields.remove("command");
                fields.remove("args_json");
            }
            fields.retain(|key, _| {
                !matches!(
                    key.to_ascii_lowercase().as_str(),
                    "headers"
                        | "desktop_channels"
                        | "desktop_config"
                        | "env"
                        | "env_json"
                        | "api_key"
                        | "access_token"
                        | "refresh_token"
                        | "client_secret"
                        | "authorization"
                        | "secret"
                        | "webhook_secret"
                        | "onebot_token"
                        | "event_secret"
                )
            });
            for value in fields.values_mut() {
                redact(value);
            }
        }
        Value::Array(values) => values.iter_mut().for_each(redact),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn installing_a_scheduled_command_requires_both_write_and_shell() {
        for action in ["responsibility.create", "responsibility.update"] {
            let command = json!({"action":action,"body":{"plan":{"trigger":{"kind":"command_probe"}}}});
            let manual =
                json!({"action":action,"body":{"plan":{"trigger":{"kind":"manual"}}}});
            assert!(matches!(access(&command), ToolAccess::ScheduledShell));
            assert!(matches!(access(&manual), ToolAccess::Write));
        }
    }

    #[test]
    fn action_catalog_has_unique_names_and_enforces_security_boundaries() {
        let mut seen = HashSet::new();
        for (group, _, actions) in actions::GROUPS {
            assert!(!actions.is_empty(), "group {group} must not be empty");
            for action in *actions {
                assert!(
                    seen.insert(action.name),
                    "duplicate subwake_app action {}",
                    action.name
                );
                assert!(
                    !action.path.contains("approvals/") && !action.path.contains("admin/") && !action.path.contains("probe-decision"),
                    "security-excluded path leaked into subwake_app: {}",
                    action.path
                );
            }
        }
        // Key new actions exist and have strict access classifications.
        assert!(matches!(access(&json!({"action":"cli.list"})), ToolAccess::Ordinary));
        assert!(matches!(access(&json!({"action":"cli.create"})), ToolAccess::Write));
        assert!(matches!(access(&json!({"action":"cli.run"})), ToolAccess::Shell));
        assert!(matches!(
            access(&json!({"action":"system.execpolicy_update"})),
            ToolAccess::Confirm
        ));
        assert!(matches!(
            access(&json!({"action":"system.hooks_update"})),
            ToolAccess::Confirm
        ));
        assert!(matches!(
            access(&json!({"action":"system.project_hooks_grant"})),
            ToolAccess::Confirm
        ));
        assert!(actions::get("approval.resolve").is_none());

        // `describe` payloads stay well below RESPONSE_LIMIT.
        let all = actions::describe(Some("all"));
        assert_eq!(all["ok"], true);
        assert!(serde_json::to_vec(&all).unwrap().len() < RESPONSE_LIMIT);
        let root = actions::describe(None);
        assert!(root["groups"].as_array().unwrap().contains(&json!("cli")));
        assert!(root["groups"].as_array().unwrap().contains(&json!("memory")));
        assert!(root["groups"].as_array().unwrap().contains(&json!("system")));
    }

    #[test]
    fn desktop_window_details_stay_in_the_local_panel() {
        let mut data = json!({"detected":[{"desktop_channels":[{"title":"private"}],"desktop_config":"fixture"}],
            "items":[{"protocol":"desktop", "command":"handle", "args_json":"anchor", "name":"selected"}]});
        redact(&mut data);
        assert_eq!(data, json!({"detected":[{}],"items":[{"protocol":"desktop","name":"selected"}]}));
    }

    #[test]
    fn redacts_cli_env_json_and_bridge_tokens() {
        let mut payload = json!({
            "name": "Antigravity CLI",
            "env_json": "{\"API_KEY\":\"secret\"}",
            "onebot_token": "tok-123",
            "event_secret": "ev-456",
            "webhook_secret": "wh-789",
            "nested": { "env": { "FOO": "BAR" }, "safe": "ok" }
        });
        redact(&mut payload);
        assert!(payload.get("env_json").is_none());
        assert!(payload.get("onebot_token").is_none());
        assert!(payload.get("event_secret").is_none());
        assert!(payload.get("webhook_secret").is_none());
        assert!(payload["nested"].get("env").is_none());
        assert_eq!(payload["nested"]["safe"], "ok");
    }

    #[test]
    fn model_management_requires_saved_credential_references() {
        for action in [
            "model.create",
            "model.update",
            "model.link",
            "model.add_service",
            "model.update_service",
        ] {
            for body in [
                json!({"api_key": "fixture-value"}),
                json!({"api_key_env": "FIXTURE_ENV"}),
                json!({"spec": {"api_key_env": "FIXTURE_ENV"}}),
                json!({"clear_secret": true}),
                json!({"rebind_credential": true}),
            ] {
                let error = validate_model_credentials(action, &body).unwrap_err();
                assert!(!error.message.contains("fixture-value"));
            }
            assert!(validate_model_credentials(action, &json!({"service_id": "saved"})).is_ok());
        }
    }
}
