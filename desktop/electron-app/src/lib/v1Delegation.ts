import type { AgentTask, CoordinatorAgent, V1Chat, V1InputReceipt, V1Message, V1TaskReport } from "../types/protocol";
import type { TaskPlanNode } from "./format";

export type DelegationRole = "coordinator" | "manager" | "worker";
export type DelegationReportKind = "progress" | "result" | "blocked" | "failed" | "cancelled";

export function delegationRole(
  chat: Pick<V1Chat, "id" | "kind" | "mode"> | null | undefined,
  managerId?: string | null
): DelegationRole | null {
  if (chat?.kind === "top") return "coordinator";
  if (chat?.kind === "agent") return "worker";
  if (chat?.mode === "quick") return null;
  if (chat?.kind === "project" && managerId && managerId === chat.id) return "manager";
  if (chat?.kind === "standalone") return "manager";
  return null;
}

export interface DelegationReport {
  id: string;
  kind: DelegationReportKind;
  taskId: string;
  childChatId: string;
  childMessageSeq?: number;
  approvalId?: string;
  text: string;
  createdAt: number;
  pending: boolean;
}

const REPORT_KINDS: Record<string, DelegationReportKind> = {
  "进展": "progress",
  "已回报": "result",
  "需要处理": "blocked",
  "执行失败": "failed",
  "已取消": "cancelled",
};

// The persisted v1 notice pairs a human-readable excerpt with a routing footer.
// Read the footer from the end so an excerpt can contain arbitrary text and line breaks.
const REPORT_ORIGIN = /\n任务 (\S+) · 对话 (\S+) · 执行 (\S+)(?: · 消息 (\d+))?(?: · 待处理审批 (\S+))?$/;
const REPORT_HEADER = /^下属回报 · [\s\S]+? · (进展|已回报|需要处理|执行失败|已取消)(?:\n|$)/;

function decodeNotice(text: string) {
  const origin = REPORT_ORIGIN.exec(text);
  if (!origin) return null;
  const content = text.slice(0, origin.index);
  const header = REPORT_HEADER.exec(content);
  if (!header) return null;
  return {
    kind: REPORT_KINDS[header[1]],
    taskId: origin[1],
    childChatId: origin[2],
    childMessageSeq: origin[4] ? Number(origin[4]) : undefined,
    approvalId: origin[5],
    text: content.slice(header[0].length).trim(),
  };
}

export function isDelegationNotice(text: string): boolean {
  return decodeNotice(text) !== null;
}

export function mapTaskReports(rows: V1TaskReport[], taskId: string): DelegationReport[] {
  const reports: DelegationReport[] = [];
  for (const row of rows) {
    const notice = decodeNotice(row.detail);
    if (notice?.taskId !== taskId) continue;
    reports.push({ ...notice, id: String(row.seq), pending: row.pending, createdAt: row.created_at });
  }
  return reports;
}

export function collectDelegationReports(
  messages: V1Message[],
  receipts: V1InputReceipt[],
  taskId: string,
): DelegationReport[] {
  const receiptByMessage = new Map<number, V1InputReceipt>();
  for (const receipt of receipts) {
    if (receipt.message_seq != null) receiptByMessage.set(receipt.message_seq, receipt);
  }
  const reports = new Map<string, DelegationReport>();
  for (const message of messages) {
    if (message.item.type !== "notice") continue;
    const notice = decodeNotice(message.item.text);
    if (notice?.taskId !== taskId) continue;
    const id = receiptByMessage.get(message.seq)?.request_id ?? String(message.seq);
    reports.set(id, { ...notice, id, pending: false, createdAt: message.created_at });
  }
  for (const receipt of receipts) {
    if (receipt.user_authored || receipt.item.type !== "notice" || reports.has(receipt.request_id)) continue;
    const notice = decodeNotice(receipt.item.text);
    if (notice?.taskId !== taskId) continue;
    reports.set(receipt.request_id, {
      ...notice,
      id: receipt.request_id,
      pending: receipt.state === "pending",
      createdAt: receipt.created_at,
    });
  }
  return [...reports.values()].sort((a, b) => b.createdAt - a.createdAt);
}

export interface DelegationBranch extends TaskPlanNode {
  children: DelegationBranch[];
}

export function buildDelegationTree(
  tasks: AgentTask[],
  agents: CoordinatorAgent[],
  rootChatId?: string | null,
): DelegationBranch[] {
  const titles = new Map(tasks.map((task) => [task.id, task.title]));
  const byRun = new Map(agents.map((agent) => [agent.run_id, agent]));
  const sorted = [...tasks].sort((a, b) => b.created_at - a.created_at);
  const nodes = new Map<string, DelegationBranch>();
  for (const task of sorted) {
    nodes.set(task.id, {
      task,
      step: 0,
      subagent: task.target_chat_id !== rootChatId && task.active_run_id
        ? byRun.get(task.active_run_id) ?? null
        : null,
      dependencyTitles: task.depends_on.map((id) => titles.get(id) || id.slice(0, 8)),
      children: [],
    });
  }
  const roots: DelegationBranch[] = [];
  for (const node of nodes.values()) {
    const parent = nodes.get(node.task.parent_task_id ?? "");
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}
