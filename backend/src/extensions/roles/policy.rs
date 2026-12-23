use super::Role;
use crate::error::Result;
use crate::types::ChatSettings;
use sqlx::SqliteConnection;

#[derive(serde::Serialize)]
pub struct RoleScope {
    pub roles: Vec<Role>,
    pub(crate) full_access: bool,
    pub(crate) read_only: bool,
    pub(crate) review_shell: bool,
}

impl RoleScope {
    pub(crate) fn full_access() -> Self {
        Self {
            roles: Vec::new(),
            read_only: false,
            review_shell: false,
            full_access: true,
        }
    }

    pub(crate) fn allows_tier(&self, tier: crate::agents::Tier, tool: &str) -> bool {
        self.full_access || tier.allows(tool)
    }

    /// Resolve Codex aliases and the role's tier before either listing or
    /// authorizing a tool. Delegation has a stricter root-thread requirement.
    pub(crate) fn codex_role_tool<'a>(
        &self,
        chat: &crate::types::Chat,
        name: &'a str,
    ) -> Option<&'a str> {
        use crate::agents::Tier;
        let tier = Tier::of(chat);
        let role_tool = match name {
            "request_user_input" => "ask_user",
            "wait_agent" => "wait_for_task",
            "send_input" | "resume_agent" | "close_agent" => "follow_up_task",
            _ => name,
        };
        let allowed = match name {
            "spawn_agent" | "wait_agent" | "send_input" | "resume_agent" | "close_agent" => {
                chat.kind == "project" || (tier == Tier::Quick && chat.parent_id.is_none())
            }
            _ => self.allows_tier(tier, role_tool),
        };
        allowed.then_some(role_tool)
    }

    pub(crate) async fn from_settings(
        db: &mut SqliteConnection,
        settings: &[ChatSettings],
        read_only: bool,
        review_shell: bool,
    ) -> Result<Self> {
        let mut ids = std::collections::BTreeSet::new();
        let mut roles = vec![];
        for ChatSettings { role_id, .. } in settings {
            if let Some(id) = role_id
                && ids.insert(id)
            {
                roles.push(super::get(db, id).await?);
            }
        }
        Ok(Self {
            roles,
            read_only,
            review_shell,
            full_access: false,
        })
    }

    pub fn allows(&self, name: &str, label: Option<&str>, server_id: Option<&str>) -> bool {
        let effective_name = match name {
            "exec_command" | "write_stdin" | "kill_process" => "run_command",
            other => other,
        };
        if self.read_only && !(self.review_shell && effective_name == "run_command") && !matches!(name,
            "list_models" | "set_model" | "search_projects" | "search_chats" | "read_chat"
            | "read_project_instructions" | "list_files" | "read_file" | "grep_files"
            | "find_files" | "view_image" | "web_fetch" | "update_plan" | "read_attachment" | "read_history"
            | "current_time" | "sleep" | "update_up_next" | "read_task_artifact" | "read_skill" | "list_tasks" | "task_status" | "cli_progress"
            | "wait_for_task" | "ask_user" | "report_to_parent" | "delegate_task" | "spawn_agent"
            | "follow_up_task" | "review_task"
        ) {
            return false;
        }
        self.roles.iter().all(|role| {
            let valid = |pattern: &String| {
                matches_pattern(pattern, name)
                    || matches_pattern(pattern, effective_name)
                    || label.is_some_and(|label| matches_pattern(pattern, label))
            };
            let allow = role
                .tools
                .as_ref()
                .is_none_or(|list| list.iter().any(valid));
            let deny = role.disallowed_tools.iter().any(valid);
            let server = server_id.is_none_or(|id| {
                role.mcp_servers
                    .as_ref()
                    .is_none_or(|allowed| allowed.iter().any(|value| value == id))
            });
            allow && !deny && server
        })
    }

    pub fn allows_server(&self, server_id: &str) -> bool {
        !self.read_only && self.roles.iter().all(|role| {
            role.mcp_servers
                .as_ref()
                .is_none_or(|allowed| allowed.iter().any(|value| value == server_id))
                && role.tools.as_ref().is_none_or(|tools| {
                    tools
                        .iter()
                        .any(|tool| tool.starts_with("mcp_") || tool.contains('*'))
                })
                && !role
                    .disallowed_tools
                    .iter()
                    .any(|pattern| pattern == "*" || pattern == "mcp_*")
        })
    }
}

fn matches_pattern(pattern: &str, name: &str) -> bool {
    let Some((prefix, after_first)) = pattern.split_once('*') else {
        return name == pattern;
    };
    let (middle, suffix) = after_first.rsplit_once('*').unwrap_or(("", after_first));
    let Some(mut rest) = name
        .strip_prefix(prefix)
        .and_then(|value| value.strip_suffix(suffix))
    else {
        return false;
    };
    for fragment in middle.split('*').filter(|part| !part.is_empty()) {
        let Some((_, tail)) = rest.split_once(fragment) else {
            return false;
        };
        rest = tail;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_shell_covers_interactive_operations_and_leaves_file_writes_disabled() {
        let mut scope = RoleScope { read_only:true, review_shell:true, full_access:false, roles:vec![] };
        for name in ["run_command", "exec_command", "write_stdin", "kill_process"] {
            assert!(scope.allows(name, None, None), "{name}");
        }
        assert!(!scope.allows("apply_patch", None, None));
        scope.review_shell = false;
        assert!(!scope.allows("exec_command", None, None));
        assert!(!scope.allows("write_stdin", None, None));
    }
}

pub(super) fn normalize(values: Vec<String>, deny: bool, report: &mut Vec<String>) -> Vec<String> {
    let mut result = Vec::new();
    for value in values {
        let base = value.trim();
        let qualified = base.contains('(');
        if qualified {
            report.push(format!(
                "argument-qualified tool restriction {base} requires an adapter"
            ));
            if !deny {
                continue;
            }
        }
        let base = base.split('(').next().unwrap_or(base).trim();
        let mapped: &[&str] = match base.to_ascii_lowercase().as_str() {
            "bash" | "shell" | "exec_command" | "shell_command" => &["run_command"],
            "read" => &[
                "read_file",
                "list_files",
                "grep_files",
                "find_files",
                "read_attachment",
                "read_history",
                "read_skill",
                "read_project_instructions",
            ],
            "grep" | "rg" | "search" => &["grep_files"],
            "glob" | "find" => &["find_files"],
            "write" | "edit" | "multiedit" | "apply_patch" => &["write_file", "apply_patch"],
            "skill" | "run_skill" => &["read_skill"],
            "task" | "agent" => &["delegate_task", "spawn_agent"],
            "askuserquestion" => &["ask_user"],
            _ => &[],
        };
        if mapped.is_empty() {
            if !base.is_empty() {
                result.push(base.into());
            }
        } else {
            result.extend(mapped.iter().map(|name| name.to_string()));
        }
    }
    result.sort();
    result.dedup();
    result
}
