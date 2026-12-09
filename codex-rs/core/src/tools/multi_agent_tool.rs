//! Applies captured Multi-Agent V2 catalog overrides and namespaces to tool specifications.
//! Parameter schemas retain harness-owned encryption annotations; execution is unchanged.

use crate::session::session::Session;
use crate::tools::context::ToolInvocation;
use crate::tools::registry::CoreToolRuntime;
use codex_tools::JsonSchema;
use codex_tools::ResponsesApiNamespace;
use codex_tools::ResponsesApiNamespaceTool;
use codex_tools::ToolExecutor;
use codex_tools::ToolExposure;
use codex_tools::ToolName;
use codex_tools::ToolSearchInfo;
use codex_tools::ToolSpec;
use futures::future::BoxFuture;
use serde_json::Value;
use std::sync::Arc;

/// Shared namespace description for native tools and host extensions.
pub const MULTI_AGENT_V2_NAMESPACE_DESCRIPTION: &str =
    "Tools for spawning and managing sub-agents.";
pub(super) const CODEY_TOOL_NAMES: [&str; 8] = [
    "agent_tasks",
    "run_skill",
    "set_agent_model",
    "list_models",
    "agent_memory",
    "search_threads",
    "read_thread",
    "send_to_thread",
];
pub(super) const CODEY_AGENT_TOOL_NAMES: [&str; 14] = [
    "spawn_agent",
    "send_message",
    "followup_task",
    "wait_agent",
    "interrupt_agent",
    "list_agents",
    "agent_tasks",
    "run_skill",
    "set_agent_model",
    "list_models",
    "agent_memory",
    "search_threads",
    "read_thread",
    "send_to_thread",
];

pub(super) fn legacy_collaboration_alias(
    handler: Arc<dyn CoreToolRuntime>,
) -> Arc<dyn CoreToolRuntime> {
    Arc::new(MultiAgentV2ToolOverrides {
        handler,
        namespace: Some("collaboration".to_string()),
        description_override: None,
        parameters_override: None,
    })
}

pub(crate) fn remove_legacy_codey_tool_declarations(tools: &mut Arc<[Value]>) {
    let is_extension = |tool: &Value| {
        tool.get("name")
            .and_then(Value::as_str)
            .is_some_and(|name| CODEY_AGENT_TOOL_NAMES.contains(&name))
    };
    let needs_projection = tools.iter().any(|namespace| {
        namespace["type"] == "namespace"
            && namespace["name"] == "collaboration"
            && namespace["tools"]
                .as_array()
                .is_some_and(|definitions| definitions.iter().any(is_extension))
    });
    if !needs_projection {
        return;
    }
    *tools = tools
        .iter()
        .filter_map(|namespace| {
            let mut namespace = namespace.clone();
            if namespace["type"] == "namespace" && namespace["name"] == "collaboration" {
                let definitions = namespace["tools"].as_array_mut()?;
                definitions.retain(|tool| !is_extension(tool));
                if definitions.is_empty() {
                    return None;
                }
            }
            Some(namespace)
        })
        .collect::<Vec<_>>()
        .into();
}

pub(super) fn multi_agent_v2_handler(
    handler: impl CoreToolRuntime + 'static,
    namespace: Option<&str>,
    description_override: Option<&str>,
    parameters_override: Option<&str>,
) -> Arc<dyn CoreToolRuntime> {
    let parameters_override = parameters_override.map(|parameters| -> Result<JsonSchema, &str> {
        let mut parameters = codex_tools::parse_catalog_tool_parameters(parameters)?;
        if let ToolSpec::Function(tool) = handler.spec()
            && let Some(properties) = tool.parameters.properties
        {
            // Argument transport requires these markers even without server encryption config.
            for (name, schema) in *properties {
                if matches!(
                    name.as_str(),
                    "context_summary" | "isolation" | "fork_turns" | "agent_type"
                ) {
                    parameters
                        .properties
                        .get_or_insert_default()
                        .insert(name, schema);
                    continue;
                }
                if schema.encrypted == Some(true) {
                    let property = parameters
                        .properties
                        .as_mut()
                        .and_then(|properties| properties.get_mut(&name))
                        .ok_or("schema omits an encrypted parameter")?;
                    property.encrypted = Some(true);
                }
            }
        }
        Ok(parameters)
    });
    if let Some(Err(reason)) = &parameters_override {
        tracing::warn!(tool = %handler.tool_name(), reason, "Invalid catalog tool parameters; using bundled parameters");
    }
    let parameters_override = parameters_override.and_then(Result::ok);
    if namespace.is_none() && description_override.is_none() && parameters_override.is_none() {
        return Arc::new(handler);
    }
    Arc::new(MultiAgentV2ToolOverrides {
        handler: Arc::new(handler),
        namespace: namespace.map(str::to_owned),
        description_override: description_override.map(str::to_owned),
        parameters_override,
    })
}

struct MultiAgentV2ToolOverrides {
    handler: Arc<dyn CoreToolRuntime>,
    namespace: Option<String>,
    description_override: Option<String>,
    parameters_override: Option<JsonSchema>,
}

impl ToolExecutor<ToolInvocation> for MultiAgentV2ToolOverrides {
    fn tool_name(&self) -> ToolName {
        let tool_name = self.handler.tool_name();
        match &self.namespace {
            Some(namespace) => ToolName::namespaced(namespace.clone(), tool_name.name),
            None => tool_name,
        }
    }

    fn spec(&self) -> ToolSpec {
        let mut spec = self.handler.spec();
        if let ToolSpec::Function(tool) = &mut spec {
            if let Some(description) = &self.description_override {
                tool.description.clone_from(description);
            }
            if let Some(parameters) = &self.parameters_override {
                tool.parameters.clone_from(parameters);
            }
        }
        match (&self.namespace, spec) {
            (Some(namespace), ToolSpec::Function(tool)) => {
                ToolSpec::Namespace(ResponsesApiNamespace {
                    name: namespace.clone(),
                    description: MULTI_AGENT_V2_NAMESPACE_DESCRIPTION.to_string(),
                    tools: vec![ResponsesApiNamespaceTool::Function(tool)],
                })
            }
            (Some(namespace), ToolSpec::Namespace(mut tool_namespace)) => {
                tool_namespace.name.clone_from(namespace);
                ToolSpec::Namespace(tool_namespace)
            }
            (_, spec) => spec,
        }
    }

    fn exposure(&self) -> ToolExposure {
        self.handler.exposure()
    }

    fn supports_parallel_tool_calls(&self) -> bool {
        self.handler.supports_parallel_tool_calls()
    }

    fn search_info(&self) -> Option<ToolSearchInfo> {
        self.handler.search_info()
    }

    fn handle<'a>(&'a self, invocation: ToolInvocation) -> codex_tools::ToolExecutorFuture<'a>
    where
        ToolInvocation: 'a,
    {
        self.handler.handle(invocation)
    }
}

impl CoreToolRuntime for MultiAgentV2ToolOverrides {
    fn wait_until_ready<'a>(&'a self, session: &'a Arc<Session>) -> Option<BoxFuture<'a, ()>> {
        self.handler.wait_until_ready(session)
    }

    fn matches_kind(&self, payload: &crate::tools::context::ToolPayload) -> bool {
        self.handler.matches_kind(payload)
    }

    fn create_diff_consumer(
        &self,
    ) -> Option<Box<dyn crate::tools::registry::ToolArgumentDiffConsumer>> {
        self.handler.create_diff_consumer()
    }
}

#[cfg(test)]
mod tests {
    use super::remove_legacy_codey_tool_declarations;
    use serde_json::Value;
    use serde_json::json;
    use std::sync::Arc;

    #[test]
    fn legacy_declarations_are_projected_without_changing_shared_history() {
        let history: Arc<[Value]> = vec![
            json!({"type":"namespace", "name":"collaboration", "tools":[
                {"name":"spawn_agent"}, {"name":"agent_memory"}, {"name":"future_agent_tool"}]}),
            json!({"type":"namespace", "name":"collaboration", "tools":[
                {"name":"agent_tasks"}, {"name":"run_skill"}, {"name":"set_agent_model"}]}),
            json!({"type":"namespace", "name":"custom", "tools":[{"name":"agent_memory"}]}),
        ]
        .into();
        let mut projected = Arc::clone(&history);
        remove_legacy_codey_tool_declarations(&mut projected);
        assert_eq!(history[0]["tools"].as_array().unwrap().len(), 3);
        assert_eq!(history.len(), 3);
        assert_eq!(
            projected.as_ref(),
            &[
                json!({"type":"namespace", "name":"collaboration", "tools":[{"name":"future_agent_tool"}]}),
                history[2].clone(),
            ]
        );
        let unchanged = Arc::clone(&projected);
        remove_legacy_codey_tool_declarations(&mut projected);
        assert!(Arc::ptr_eq(&unchanged, &projected));
    }
}
