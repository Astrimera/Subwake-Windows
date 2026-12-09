// Only built-in file writes are confined to the registered project. Shell and
// local MCP processes run with the desktop user's OS permissions.
export function policyPermissions(sandbox, approval) {
  if (sandbox === "read-only") {
    return { write: "deny", shell: "deny", mcp: approval === "never" ? "deny" : "ask" };
  }
  if (approval !== "never") return { write: "ask", shell: "ask", mcp: "ask" };
  if (sandbox === "danger-full-access") return { write: "allow", shell: "allow", mcp: "allow" };
  return { write: sandbox === "workspace-write" ? "allow" : "deny", shell: "deny", mcp: "deny" };
}
