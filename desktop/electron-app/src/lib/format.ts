import type { I18nContextValue } from "../i18n";
import type {
  AgentTask,
  CoordinatorAgent,
  CoordinatorMessage,
  CoordinatorState,
  HistorySearchEntry,
  LocalProject,
  NativeModel,
  NativeThread,
  SessionSummary,
  StatusTone,
  V1AcpWorker,
} from "../types/protocol";

// Translate only known Subwake messages. Preserve upstream and custom provider details verbatim.
export function formatRunError(t: I18nContextValue["t"], error: string): string {
  const exhausted = /^Model did not produce a final answer after (\d+) continuations\. Partial progress was saved\. Retry to continue\.$/.exec(error);
  if (exhausted) return t("chat.exhaustedContinuations", { count: exhausted[1] });
  const budget = /^Context needs about (\d+) tokens but only (\d+) input tokens fit\. Shorten this message or choose a model with a larger context window\.$/.exec(error);
  if (budget) return t("chat.inputBudgetExceeded", { needed: budget[1], available: budget[2] });
  return error;
}

export function formatCliElapsed(t: I18nContextValue["t"], seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return t("cli.minutesSeconds", { m, s: rem.toString().padStart(2, "0") });
  const h = Math.floor(m / 60);
  return t("cli.hoursMinutes", { h, m: m % 60 });
}

export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export const ACTIVE_AGENT_STATUSES = new Set([
  "model",
  "tool",
  "tool_running",
  "waiting_agents",
  "waiting_user",
  "inProgress",
  "running",
  "pendingInit",
  "starting",
  "queued",
  "recovering",
]);

export function statusTone(value: string | undefined | null): StatusTone {
  switch (value) {
    case "completed":
    case "ready":
      return "done";
    case "failed":
    case "recovery_failed":
    case "tool_failed":
    case "external_writer":
      return "error";
    case "waiting_user":
    case "interrupted":
    case "pending":
    case "paused":
      return "warn";
    case "cancelled":
    case "idle":
      return "idle";
    default:
      return value && ACTIVE_AGENT_STATUSES.has(value) ? "active" : "idle";
  }
}

export function normalizePath(value: string | undefined | null): string {
  return String(value || "")
    .replace(/^\\\\\?\\/, "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function basename(filePath: string | undefined | null): string {
  const parts = String(filePath || "")
    .replace(/[/\\]+$/, "")
    .split(/[/\\]/);
  return parts[parts.length - 1] || String(filePath || "");
}

export function isSvgPath(filePath: string | undefined | null): boolean {
  return /\.svg$/i.test(String(filePath || "").trim());
}

export function modelEfforts(model: NativeModel | undefined | null): string[] {
  const list =
    model?.supportedReasoningEfforts || model?.supported_reasoning_efforts || [];
  return list
    .map((item) =>
      typeof item === "string"
        ? item
        : item.reasoningEffort || item.effort || ""
    )
    .filter(Boolean);
}

// A registered ID can also be another provider's slug. Only older, unambiguous
// references may fall back to the upstream model code. Never use a display name.
export function resolveModelReference<T extends { id: string; model?: string; spec?: { model: string } }>(
  models: readonly T[],
  reference: string | null | undefined
): T | undefined {
  if (!reference) return undefined;
  const exact = models.find((model) => model.id === reference);
  if (exact) return exact;
  const matches = models.filter((model) => (model.spec?.model ?? model.model) === reference);
  return matches.length === 1 ? matches[0] : undefined;
}

export function resolveModelDisplayName(
  models: NativeModel[],
  id: string | undefined | null
): string {
  if (!id) return "";
  const match = resolveModelReference(models, id);
  return [match?.displayName || match?.model || id, match?.providerName].filter(Boolean).join(" · ");
}

export function parseSessionOptions(raw: string | undefined | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export interface ProjectGroup {
  id: string;
  projectId?: string;
  label: string;
  cwd: string;
  key: string;
  registered: boolean;
  sessions: SessionSummary[];
}

export interface SidebarGroups {
  global: SessionSummary | null;
  pinned: SessionSummary[];
  cli: SessionSummary[];
  projects: ProjectGroup[];
  loose: SessionSummary[];
}

export function groupSessions(
  sessions: SessionSummary[],
  registeredProjects: LocalProject[],
  looseRoots: string[],
  query: string,
  cliWorkers?: ReadonlyMap<string, V1AcpWorker>,
  projectActivityById?: Record<string, { managerSessionId?: string | null }>
): SidebarGroups {
  const q = query.trim().toLowerCase();
  const looseKeys = new Set(looseRoots.map(normalizePath).filter(Boolean));
  let globalSession: SessionSummary | null = null;
  const regular = new Map<string, SessionSummary>();

  for (const s of sessions) {
    if (s.scope === "global") {
      globalSession = s;
    } else if (!regular.get(s.id)?.pinned) {
      regular.set(s.id, s);
    }
  }

  const pinned: SessionSummary[] = [];
  const cli: SessionSummary[] = [];
  const loose: SessionSummary[] = [];
  const nonPinnedProjectChats: SessionSummary[] = [];

  const sorted = [...regular.values()].sort((a, b) => (b.updated || b.created) - (a.updated || a.created));
  for (const s of sorted) {
    if (q) {
      const worker = s.acp_worker_id ? cliWorkers?.get(s.acp_worker_id) : undefined;
      if (![s.title, s.cwd, worker?.name, worker?.kind].join(" ").toLowerCase().includes(q)) continue;
    }
    if (s.pinned) {
      pinned.push(s);
    } else if (s.acp_worker_id && !(s.project_id && projectActivityById?.[s.project_id]?.managerSessionId === s.id)) {
      cli.push(s);
    } else if ((!s.project_id && (s.chat_kind === "standalone" || !s.cwd?.trim())) ||
      looseKeys.has(normalizePath(s.cwd))) {
      // V1 standalone chats have no project root. A shared empty "dir:" group
      // would show only its first chat in the single-manager sidebar.
      loose.push(s);
    } else {
      nonPinnedProjectChats.push(s);
    }
  }

  const dedupedRegistered: LocalProject[] = [];
  const seenRegisteredKeys = new Set<string>();
  for (const p of registeredProjects) {
    const key = normalizePath(p.cwd);
    if (!key || seenRegisteredKeys.has(key)) continue;
    seenRegisteredKeys.add(key);
    dedupedRegistered.push(p);
  }

  const projectMap = new Map<string, ProjectGroup>();
  const regSorted = [...dedupedRegistered].sort(
    (a, b) => normalizePath(b.cwd).length - normalizePath(a.cwd).length
  );

  for (const p of dedupedRegistered) {
    const key = normalizePath(p.cwd);
    projectMap.set("project:" + p.id, {
      id: "project:" + p.id,
      projectId: p.id,
      label: p.label || basename(p.cwd),
      cwd: p.cwd,
      key,
      registered: true,
      sessions: [],
    });
  }

  for (const s of nonPinnedProjectChats) {
    const key = normalizePath(s.cwd);
    const matchedReg = regSorted.find((p) => {
      const root = normalizePath(p.cwd);
      return root && (key === root || key.startsWith(root + "/"));
    });
    if (matchedReg) {
      const group = projectMap.get("project:" + matchedReg.id);
      if (group) {
        group.sessions.push(s);
        continue;
      }
    }
    const dirId = "dir:" + key;
    let group = projectMap.get(dirId);
    if (!group) {
      group = {
        id: dirId,
        label: basename(s.cwd) || s.cwd,
        cwd: s.cwd,
        key,
        registered: false,
        sessions: [],
      };
      projectMap.set(dirId, group);
    }
    group.sessions.push(s);
  }

  let projects = [...projectMap.values()];
  if (q) {
    projects = projects.filter(
      (g) => g.sessions.length > 0 || (g.label + " " + g.cwd).toLowerCase().includes(q)
    );
  }

  // Sort projects: those with most recent activity first, then registered alphabetically
  projects.sort((a, b) => {
    const aTime = a.sessions[0] ? a.sessions[0].updated || a.sessions[0].created : 0;
    const bTime = b.sessions[0] ? b.sessions[0].updated || b.sessions[0].created : 0;
    if (aTime !== bTime) return bTime - aTime;
    return a.label.localeCompare(b.label);
  });

  return { global: globalSession, pinned, cli, projects, loose };
}

export function mergeCoordinatorState(
  previous: CoordinatorState | null,
  incoming: CoordinatorState
): CoordinatorState {
  if (
    !previous ||
    incoming.full !== false ||
    previous.selected !== incoming.selected
  ) {
    return incoming;
  }
  const map = new Map<string, CoordinatorMessage>();
  for (const m of previous.messages) map.set(m.id, m);
  for (const m of incoming.messages) map.set(m.id, m);
  const merged = [...map.values()]
    .sort((a, b) => a.created - b.created)
    .slice(-500);
  return { ...incoming, messages: merged };
}

export type ConversationBlock =
  | { kind: "message"; message: CoordinatorMessage }
  | { kind: "process"; id: string; summary: string | null; messages: CoordinatorMessage[] };

export function groupConversationMessages(
  messages: CoordinatorMessage[]
): ConversationBlock[] {
  const visible = messages.filter(
    (m) =>
      m.role !== "worker" &&
      !(m.role === "assistant" && !m.text.trim() && (!m.attachments || m.attachments.length === 0))
  );
  const blocks: ConversationBlock[] = [];
  for (const m of visible) {
    const isProcess =
      m.role === "progress" || (m.role === "assistant" && m.phase === "commentary");
    if (isProcess) {
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === "process") {
        prev.messages.push(m);
        if (m.role === "progress" && m.text.trim()) {
          prev.summary = m.text.trim();
        }
      } else {
        blocks.push({
          kind: "process",
          id: "proc:" + m.id,
          summary: m.role === "progress" && m.text.trim() ? m.text.trim() : null,
          messages: [m],
        });
      }
    } else {
      blocks.push({ kind: "message", message: m });
    }
  }
  return blocks;
}

const DIRECTIVE_RE = /^\s*\[\[(?:qq|subwake)-(?:image|file):.+?\]\]\s*$/gm;
const LOCAL_LINK_RE = /(!?)\[([^\]\n]*)\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/g;
const IS_LOCAL_TARGET = /^(?:[a-zA-Z]:[\\/]|\/|\\\\|file:)/i;

export function messageDisplayText(text: string): string {
  const withoutDirectives = text.replace(DIRECTIVE_RE, "");
  return withoutDirectives
    .replace(LOCAL_LINK_RE, (full, bang: string, label: string, rawTarget: string) => {
      const cleaned = rawTarget.trim().replace(/^<|>$/g, "");
      if (!IS_LOCAL_TARGET.test(cleaned)) return full;
      return bang === "!" ? "" : label;
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface TaskPlanNode {
  task: AgentTask;
  step: number;
  subagent: CoordinatorAgent | null;
  dependencyTitles: string[];
}

export interface TaskPlan {
  id: string;
  done: number;
  total: number;
  steps: Array<{ step: number; nodes: TaskPlanNode[] }>;
}

export function buildTaskPlans(
  tasks: AgentTask[],
  agents: CoordinatorAgent[],
  rootThreadId: string | null | undefined
): TaskPlan[] {
  if (!tasks.length) return [];
  const byRequest = new Map<string, AgentTask[]>();
  const sorted = [...tasks].sort((a, b) => a.created_at - b.created_at);
  for (const task of sorted) {
    const key = task.request_id || "plan";
    const list = byRequest.get(key) || [];
    list.push(task);
    byRequest.set(key, list);
  }
  const agentMap = new Map<string, CoordinatorAgent>();
  for (const a of agents) {
    if (a.thread_id && a.thread_id !== rootThreadId) {
      agentMap.set(a.thread_id, a);
    }
  }
  const allById = new Map<string, AgentTask>(tasks.map((t) => [t.id, t]));

  const plans: TaskPlan[] = [];
  for (const [planId, group] of byRequest.entries()) {
    const inPlan = new Map<string, AgentTask>(group.map((t) => [t.id, t]));
    const memo = new Map<string, number>();

    const stepOf = (id: string, trail: Set<string>): number => {
      if (memo.has(id)) return memo.get(id)!;
      if (trail.has(id)) return 0;
      const item = inPlan.get(id);
      if (!item) return 0;
      trail.add(id);
      let depth = 0;
      for (const dep of item.depends_on || []) {
        if (inPlan.has(dep)) {
          depth = Math.max(depth, 1 + stepOf(dep, trail));
        }
      }
      trail.delete(id);
      memo.set(id, depth);
      return depth;
    };

    const byStep = new Map<number, TaskPlanNode[]>();
    let done = 0;
    for (const task of group) {
      if (task.state === "completed") done += 1;
      const step = stepOf(task.id, new Set());
      const subagent =
        task.owner && task.owner !== rootThreadId ? agentMap.get(task.owner) || null : null;
      const dependencyTitles = (task.depends_on || [])
        .map((id) => allById.get(id)?.title || id.slice(0, 8))
        .filter(Boolean);
      const list = byStep.get(step) || [];
      list.push({ task, step, subagent, dependencyTitles });
      byStep.set(step, list);
    }

    const steps = [...byStep.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([step, nodes]) => ({ step, nodes }));

    plans.push({ id: planId, done, total: group.length, steps });
  }
  return plans;
}

export function sessionActivityKey(session: SessionSummary): string {
  if (session.paused) {
    return session.running ? "status.pausedWithAgents" : "status.paused";
  }
  if (session.status === "waiting_user") return "status.waiting_user";
  if (session.status === "waiting_reports") return "delegation.waiting";
  if (session.running || ACTIVE_AGENT_STATUSES.has(session.status)) {
    return "status.running";
  }
  if (session.error) return "status.error";
  if (session.pending_count > 0) return "status.queued";
  return `status.${session.status || "idle"}`;
}

export function modelProgressText(
  activity: CoordinatorState["activity"] | undefined,
  t: (key: string, params?: Record<string, string | number | undefined>) => string
): string | null {
  if (activity?.context_stage === "restoring") return t("activity.restoring");
  if (activity?.context_stage === "compacting") {
    return t("activity.compacting", { count: activity.retries || 1 });
  }
  if (!activity?.retrying) return null;
  const count = activity.retries || 0;
  const max = activity.retry_max_attempts || 0;
  const reason = activity.retry_error || "";
  if (count > 0 && max > 0) {
    if (/timed out waiting for (HTTP response headers|the first response)/i.test(reason)) {
      return t("activity.headersTimeout", { count, max });
    }
    if (/stream (ended|closed|interrupted|disconnected)|streaming response (ended|closed)|stream idle timeout/i.test(reason)) {
      return t("activity.streamInterrupted", { count, max });
    }
    return t("activity.retryingCountOf", { count, max });
  }
  return count > 0 ? t("activity.retryingCount", { count }) : t("activity.retrying");
}

export function computeReplyActivity(
  state: CoordinatorState | null,
  session: SessionSummary | null,
  nowMs: number,
  t: (key: string, params?: Record<string, string | number | undefined>) => string
): string | null {
  if (
    !state ||
    !session ||
    session.paused ||
    session.error ||
    session.status === "waiting_user" ||
    state.runtime !== "running" ||
    (state.requests && state.requests.length > 0)
  ) {
    return null;
  }
  if (state.inbox.some((item) => item.status === "uncertain")) {
    return t("activity.checkingDelivery");
  }
  const progress = modelProgressText(state.activity, t);
  if (progress) return progress;
  if (state.activity?.stalled) {
    const baseSilent = state.activity.silent_seconds || 60;
    return t("activity.stalled", { seconds: baseSilent });
  }
  if (state.inbox.some((item) => item.status === "queued")) {
    return t("activity.waitingReply");
  }
  if (session.status === "model" && state.awaitingReplySince) {
    const seconds = Math.max(0, Math.floor(nowMs / 1000 - state.awaitingReplySince));
    return seconds >= 15
      ? t("activity.thinkingElapsed", { seconds })
      : t("activity.thinkingReceived");
  }
  switch (session.status) {
    case "model":
      return t("activity.thinking");
    case "tool":
    case "tool_running":
      return t("activity.executing");
    case "running":
    case "inProgress":
      return t("activity.processing");
    case "waiting_agents":
      return t("activity.waitingAgents");
    default:
      return null;
  }
}

export function mergeHistoryResults(
  existing: HistorySearchEntry[],
  incoming: HistorySearchEntry[]
): HistorySearchEntry[] {
  const map = new Map<string, HistorySearchEntry>();
  for (const item of existing) map.set(item.thread.id, item);
  for (const item of incoming) {
    const prev = map.get(item.thread.id);
    if (!prev || (!prev.snippet && item.snippet)) {
      map.set(item.thread.id, item);
    }
  }
  return [...map.values()].sort((a, b) => {
    const ta = a.thread.updatedAt || 0;
    const tb = b.thread.updatedAt || 0;
    if (ta !== tb) return tb - ta;
    return b.thread.id.localeCompare(a.thread.id);
  });
}

export const TIME_DIVIDER_GAP_SECONDS = 600; // 10 minutes

export function shouldShowTimeDivider(
  previousCreated: number | null | undefined,
  currentCreated: number | null | undefined
): boolean {
  if (!currentCreated || !Number.isFinite(currentCreated)) return false;
  if (!previousCreated || !Number.isFinite(previousCreated)) return true;
  return Math.abs(currentCreated - previousCreated) >= TIME_DIVIDER_GAP_SECONDS;
}

export function formatTimeDivider(unixSeconds: number, locale: string, nowMs = Date.now()): string {
  if (!unixSeconds || !Number.isFinite(unixSeconds)) return "";
  try {
    const date = new Date(unixSeconds * 1000);
    const now = new Date(nowMs);
    const sameDay =
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
    if (sameDay) {
      return date.toLocaleTimeString(locale, {
        hour: "2-digit",
        minute: "2-digit",
      });
    }
    const sameYear = date.getFullYear() === now.getFullYear();
    return date.toLocaleString(locale, {
      ...(sameYear ? {} : { year: "numeric" }),
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function formatTimeShort(unixSeconds: number, locale: string): string {
  if (!unixSeconds) return "";
  try {
    return new Date(unixSeconds * 1000).toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/* -------------------------------------------------------------------------- */
/* Native Codex Sidebar Grouping (Pinned / Recent / Projectless / Projects)   */
/* -------------------------------------------------------------------------- */

export interface CodexSidebarProject {
  id: string;
  label: string;
  cwd: string;
  roots?: string[];
  registered: boolean;
  position?: number;
}

export interface CodexThreadProjectGroup {
  id: string;
  projectId?: string;
  label: string;
  cwd: string;
  key: string;
  registered: boolean;
  position: number;
  threads: NativeThread[];
}

export interface CodexThreadClassification {
  isProjectless: boolean;
  isPinned: boolean;
  projectGroupId: string | null;
  projectLabel: string | null;
}

export interface CodexSidebarGroups {
  pinned: NativeThread[];
  recent: NativeThread[];
  projects: CodexThreadProjectGroup[];
  projectless: NativeThread[];
  metaByThreadId: Record<string, CodexThreadClassification>;
}

const SCRATCH_PATH_SEGMENT_RE =
  /(?:^|\/)(?:loose-workspace|global-workspace|codexchats)(?:\/|$)/i;

function isPathInsideRoot(pathKey: string, rootKey: string): boolean {
  if (!pathKey || !rootKey) return false;
  return pathKey === rootKey || pathKey.startsWith(rootKey + "/");
}

function threadRecencySeconds(thread: NativeThread): number {
  return thread.recencyAt || thread.updatedAt || thread.createdAt || 0;
}

export function groupCodexThreads(
  threads: NativeThread[],
  options: {
    registeredProjects?: CodexSidebarProject[];
    pinnedThreadIds?: Iterable<string>;
    unpinnedThreadIds?: Iterable<string>;
    projectlessThreadIds?: Iterable<string>;
    projectlessRoots?: string[];
    threadProjectAssignments?: Record<string, { projectKind?: string; projectId?: string }>;
    query?: string;
  } = {}
): CodexSidebarGroups {
  const {
    registeredProjects = [],
    pinnedThreadIds = [],
    unpinnedThreadIds = [],
    projectlessThreadIds = [],
    projectlessRoots = [],
    threadProjectAssignments = {},
    query = "",
  } = options;

  const q = query.trim().toLowerCase();
  const pinnedSet = new Set(pinnedThreadIds);
  const unpinnedSet = new Set(unpinnedThreadIds);
  const projectlessIdSet = new Set(projectlessThreadIds);
  const projectlessRootKeys = [...new Set(projectlessRoots.map(normalizePath).filter(Boolean))];

  // Build registered project index & root matcher (longest prefix wins)
  const groupMap = new Map<string, CodexThreadProjectGroup>();
  const projectIdToGroupId = new Map<string, string>();
  const rootMatchers: Array<{ rootKey: string; groupId: string }> = [];

  for (let i = 0; i < registeredProjects.length; i += 1) {
    const p = registeredProjects[i];
    const allRoots = [p.cwd, ...(p.roots || [])].filter(Boolean);
    const primaryKey = normalizePath(allRoots[0] || p.cwd);
    if (!primaryKey) continue;
    // Skip any accidentally registered projectless scratch root
    if (projectlessRootKeys.some((r) => isPathInsideRoot(primaryKey, r))) {
      continue;
    }

    // Deduplicate by primary normalized root path
    let existingGroupId: string | null = null;
    for (const [gid, g] of groupMap.entries()) {
      if (g.key === primaryKey) {
        existingGroupId = gid;
        break;
      }
    }

    if (existingGroupId) {
      projectIdToGroupId.set(p.id, existingGroupId);
      for (const root of allRoots) {
        const rk = normalizePath(root);
        if (rk) rootMatchers.push({ rootKey: rk, groupId: existingGroupId });
      }
      continue;
    }

    const gid = `project:${p.id}`;
    groupMap.set(gid, {
      id: gid,
      projectId: p.id,
      label: p.label?.trim() || basename(allRoots[0] || p.cwd),
      cwd: allRoots[0] || p.cwd,
      key: primaryKey,
      registered: p.registered,
      position: typeof p.position === "number" ? p.position : i,
      threads: [],
    });
    projectIdToGroupId.set(p.id, gid);
    for (const root of allRoots) {
      const rk = normalizePath(root);
      if (rk) rootMatchers.push({ rootKey: rk, groupId: gid });
    }
  }

  rootMatchers.sort((a, b) => b.rootKey.length - a.rootKey.length);

  const sortedThreads = [...threads].sort(
    (a, b) => threadRecencySeconds(b) - threadRecencySeconds(a)
  );

  const filteredThreads = q
    ? sortedThreads.filter((th) => {
        const hay = `${th.name || ""} ${th.preview || ""} ${th.cwd || ""} ${th.gitInfo?.branch || ""}`.toLowerCase();
        return hay.includes(q);
      })
    : sortedThreads;

  const pinned: NativeThread[] = [];
  const recent: NativeThread[] = [];
  const projectless: NativeThread[] = [];
  const metaByThreadId: Record<string, CodexThreadClassification> = {};

  for (const th of filteredThreads) {
    const cwdKey = normalizePath(th.cwd);
    const isNativePinned = th.section?.name?.trim().toLowerCase() === "pinned";
    const isPinned = !unpinnedSet.has(th.id) && (pinnedSet.has(th.id) || isNativePinned);

    const isUnderProjectlessRoot =
      !cwdKey ||
      projectlessRootKeys.some((rootKey) => isPathInsideRoot(cwdKey, rootKey)) ||
      SCRATCH_PATH_SEGMENT_RE.test(cwdKey);

    const isExplicitProjectless = projectlessIdSet.has(th.id);

    let matchedGroupId: string | null = null;
    if (!isExplicitProjectless && !isUnderProjectlessRoot) {
      // 1. Direct native thread.projectId
      if (th.projectId && projectIdToGroupId.has(th.projectId)) {
        matchedGroupId = projectIdToGroupId.get(th.projectId) || null;
      }
      // 2. Explicit legacy desktop assignment
      if (!matchedGroupId) {
        const assigned = threadProjectAssignments[th.id];
        if (assigned?.projectId && projectIdToGroupId.has(assigned.projectId)) {
          matchedGroupId = projectIdToGroupId.get(assigned.projectId) || null;
        }
      }
      // 3. Longest normalized root prefix match against registered projects
      if (!matchedGroupId && cwdKey) {
        const hit = rootMatchers.find((m) => isPathInsideRoot(cwdKey, m.rootKey));
        if (hit) matchedGroupId = hit.groupId;
      }
      // 4. Unregistered real directory outside all projectless roots
      if (!matchedGroupId && cwdKey) {
        const dirId = `dir:${cwdKey}`;
        if (!groupMap.has(dirId)) {
          groupMap.set(dirId, {
            id: dirId,
            label: basename(th.cwd) || th.cwd,
            cwd: th.cwd,
            key: cwdKey,
            registered: false,
            position: 100_000 + groupMap.size,
            threads: [],
          });
        }
        matchedGroupId = dirId;
      }
    }

    const isProjectless = isExplicitProjectless || isUnderProjectlessRoot || !matchedGroupId;
    const matchedGroup = matchedGroupId ? groupMap.get(matchedGroupId) : undefined;

    metaByThreadId[th.id] = {
      isProjectless,
      isPinned,
      projectGroupId: isProjectless ? null : matchedGroupId,
      projectLabel: isProjectless ? null : matchedGroup?.label || basename(th.cwd) || null,
    };

    if (isPinned) {
      pinned.push(th);
    } else {
      recent.push(th);
      if (isProjectless) {
        projectless.push(th);
      } else if (matchedGroup) {
        matchedGroup.threads.push(th);
      }
    }
  }

  pinned.sort((a, b) => {
    const ta = a.sectionEnteredAt || threadRecencySeconds(a);
    const tb = b.sectionEnteredAt || threadRecencySeconds(b);
    return tb - ta;
  });

  let projects = [...groupMap.values()];
  if (q) {
    projects = projects.filter(
      (g) => g.threads.length > 0 || `${g.label} ${g.cwd}`.toLowerCase().includes(q)
    );
  }

  projects.sort((a, b) => {
    const aHas = a.threads.length > 0;
    const bHas = b.threads.length > 0;
    if (aHas !== bHas) return aHas ? -1 : 1;
    const aTime = a.threads[0] ? threadRecencySeconds(a.threads[0]) : 0;
    const bTime = b.threads[0] ? threadRecencySeconds(b.threads[0]) : 0;
    if (aTime !== bTime) return bTime - aTime;
    if (a.position !== b.position) return a.position - b.position;
    return a.label.localeCompare(b.label);
  });

  return {
    pinned,
    recent,
    projects,
    projectless,
    metaByThreadId,
  };
}
