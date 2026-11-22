//! Optional CodeY agent-role settings. Native configuration remains the authority.

use schemars::JsonSchema;
use serde::Deserialize;
use serde::Serialize;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct CodeyAgentConfig {
    /// Qualified tool names or glob patterns. Omission inherits the available tools.
    pub tools: Option<Vec<String>>,
    pub disallowed_tools: Vec<String>,
    /// Names of installed skills to inject when this role starts.
    pub skills: Vec<String>,
    /// Names of inherited MCP servers available to the role.
    pub mcp_servers: Option<Vec<String>>,
    /// user, project, or local. Each role receives its own notes directory.
    pub memory: Option<String>,
    /// all, none, or summary.
    pub context: Option<String>,
    /// shared or worktree.
    pub isolation: Option<String>,
    /// Completion checks run through the native command executor.
    pub completion_checks: Vec<String>,
    /// Claude model aliases mapped to configured native model identifiers.
    pub model_aliases: std::collections::BTreeMap<String, String>,
    pub model_hint: Option<String>,
    #[serde(skip)]
    pub inherited_tool_limits: Vec<Vec<String>>,
}

impl CodeyAgentConfig {
    pub fn inherit_limits(&mut self, parent: &Self) {
        self.inherited_tool_limits
            .clone_from(&parent.inherited_tool_limits);
        if let Some(tools) = &parent.tools {
            self.inherited_tool_limits.push(tools.clone());
        }
        for tool in &parent.disallowed_tools {
            if !self.disallowed_tools.contains(tool) {
                self.disallowed_tools.push(tool.clone());
            }
        }
        if let Some(parent_servers) = &parent.mcp_servers {
            self.mcp_servers = Some(match &self.mcp_servers {
                Some(servers) => servers
                    .iter()
                    .filter(|name| parent_servers.contains(name))
                    .cloned()
                    .collect(),
                None => parent_servers.clone(),
            });
        }
        for (alias, model) in &parent.model_aliases {
            self.model_aliases
                .entry(alias.clone())
                .or_insert_with(|| model.clone());
        }
    }
}
