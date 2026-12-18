import type { V1ApprovalDetail } from "../types/protocol";

type ApprovalDecision = { decision: "approve"; remember_prefix?: boolean } | { decision: "deny" } | { decision: "answer"; answer: string };

/** Present exactly the argument selected for execution. Keep other arguments
 * visible by default when they affect how the command will run. */
export function approvalShell(detail: V1ApprovalDetail) {
  const field = detail.shell_argument;
  const args = detail.arguments;
  if ((detail.tool !== "exec_command" && detail.tool !== "run_command") ||
    (field !== "cmd" && field !== "command") || !args || typeof args !== "object" || Array.isArray(args)) return null;
  const values = args as Record<string, unknown>;
  const command = values[field];
  if (typeof command !== "string" || !command.trim()) return null;
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const directory = text(values.workdir) || text(values.cwd);
  const escalated = values.sandbox_permissions === "require_escalated" || values.require_escalated === true;
  const simple = new Set([field, "workdir", "cwd", "justification", "timeout_ms", "yield_time_ms", "max_output_tokens", "timeout_seconds"]);
  const extra = Object.keys(values).some(key => !simple.has(key)) || Boolean(values.workdir && values.cwd);
  const prefix = detail.remember_prefix;
  return {
    command, directory, escalated, extra,
    reason: text(detail.justification) || text(values.justification),
    prefix: !detail.supervision && !escalated && Array.isArray(prefix) && prefix.length > 0 &&
      prefix.every(token => typeof token === "string" && /^[a-zA-Z0-9_-]+$/.test(token)) ? prefix.join(" ") : "",
  };
}

/** Both chat surfaces accept the current cards and the legacy accept/decline format.
 * An incomplete or contradictory reply must never become authorization. */
export function approvalReply(
  body: Record<string, unknown>,
  requestId?: string,
): { id: string; payload: ApprovalDecision } | null {
  const ids = [requestId, body.approval_id, body.request_id, body.id].filter((v) => v != null);
  const id = ids[0];
  if (typeof id !== "string" || !id.trim() || ids.some((v) => v !== id)) return null;

  const decision = body.decision;
  if (decision === "deny" || decision === "decline") return { id, payload: { decision: "deny" } };
  if (decision === "approve" || decision === "accept") {
    if (body.answer != null || body.answers != null) return null;
    if (decision === "approve" && body.remember_prefix === true) {
      return { id, payload: { decision: "approve", remember_prefix: true } };
    }
    return { id, payload: { decision: "approve" } };
  }
  if (decision != null && decision !== "answer") return null;
  if (typeof body.answer === "string" && body.answer.trim() && body.answers == null) {
    return { id, payload: { decision: "answer", answer: body.answer } };
  }
  if (body.answer != null || !body.answers || typeof body.answers !== "object" || Array.isArray(body.answers)) return null;
  const entries = Object.entries(body.answers);
  if (!entries.length || entries.some(([key, value]) => !key.trim() || typeof value !== "string" || !value.trim())) return null;
  return { id, payload: { decision: "answer", answer: JSON.stringify(Object.fromEntries(entries)) } };
}
