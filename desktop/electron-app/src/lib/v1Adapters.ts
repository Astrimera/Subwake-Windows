import { defaultAudio, effectivePrices, isAstra63 } from "./modelDefaults";
import {
  DEFAULT_MODEL_INTENSITY,
  DEFAULT_TASK_PRECISION,
  normalizeModelIntensity,
  normalizeTaskPrecision,
  pairToLegacyIntensity,
  resolveChatIntensityPair,
} from "./intensity";
import { readWorkProposal } from "./responsibilities";
import { resolveModelReference } from "./format";
import { apiProviderName } from "./modelSelection";
import type { Commitment } from "./commitments";
import { readPresentedChatFiles } from "./chatFiles";
import { isDelegationNotice } from "./v1Delegation";
import { policyPermissions } from "../../electron/permissions.mjs";
import type {
  AgentTask,
  AttachmentMeta,
  CoordinatorAgent,
  CoordinatorMessage,
  CustomModelPublic,
  LocalProject,
  ModelConnections,
  ModelIntensity,
  NativeModel,
  PendingRequest,
  PermissionSelection,
  SessionSummary,
  TaskIntensity,
  TaskPrecision,
  V1Approval,
  V1ChatgptAuthStatus,
  V1ChatListRow,
  V1ChatSettings,
  V1CommitmentRef,
  V1Decision,
  V1File,
  V1GlobalIntensitySettings,
  V1InputReceipt,
  V1Message,
  V1Model,
  V1ModelCapabilities,
  V1Permissions,
  V1Project,
  V1Run,
  V1RunState,
  V1SummarySettings,
  V1Task,
  V1TaskCheck,
} from "../types/protocol";

export const V1_ACTIVE_RUN_STATES = new Set<V1RunState>([
  "queued",
  "running",
  "waiting_approval",
  "waiting_workers",
  "needs_recovery",
]);

export const V1_TERMINAL_RUN_STATES = new Set<V1RunState>([
  "succeeded",
  "failed",
  "cancelled",
]);

export function isV1RunActive(state: string | null | undefined): boolean {
  return Boolean(state && V1_ACTIVE_RUN_STATES.has(state as V1RunState));
}

/** A mutation response can arrive after newer SSE updates, even after the
 * run completed. An optimistic terminal event keeps the previous timestamp. */
export function mergeV1RunUpdates(previous: V1Run[], updates: V1Run[]): V1Run[] {
  const rows = new Map(previous.map((r) => [r.id, r]));
  let changed = false;
  for (const next of updates) {
    const current = rows.get(next.id);
    if (current && (
      current.updated_at > next.updated_at ||
      current.steps > next.steps ||
      (V1_TERMINAL_RUN_STATES.has(current.state) && isV1RunActive(next.state))
    )) continue;
    rows.set(next.id, next);
    changed = true;
  }
  return changed ? [...rows.values()].sort((a, b) => b.updated_at - a.updated_at) : previous;
}

export function canSteerV1Run(run: V1Run | null | undefined): run is V1Run {
  return Boolean(run && isV1RunActive(run.state) && !run.awaiting_reports && !run.cancel_requested);
}

function runRank(run: V1Run): number {
  if (!isV1RunActive(run.state)) return 0;
  if (!canSteerV1Run(run)) return 1;
  return run.started_at != null ? 3 : 2;
}

function preferRun(candidate: V1Run, current: V1Run): boolean {
  const rank = runRank(candidate) - runRank(current);
  return rank > 0 || (rank === 0 && candidate.seq > current.seq);
}

export function selectV1ChatRun(runs: V1Run[]): V1Run | null {
  return runs.reduce<V1Run | null>((current, candidate) =>
    current == null || preferRun(candidate, current) ? candidate : current, null);
}

export const SUBWAKE_DEFAULT_POLICY_STORAGE_KEY = "subwake-default-policy";
const SUBWAKE_CHAT_EXTRAS_STORAGE_KEY = "subwake-chat-extras";

export interface DefaultPolicyPrefs {
  approval_policy?: string | null;
  sandbox_mode?: string | null;
  model_reasoning_effort?: string | null;
  service_tier?: string | null;
}

export interface LocalChatExtras {
  task_intensity?: TaskIntensity | null;
  model_intensity?: ModelIntensity | null;
  task_precision?: TaskPrecision | null;
  service_tier?: string | null;
}

const VALID_V1_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const VALID_TASK_INTENSITIES = new Set<TaskIntensity>([
  "light",
  "basic",
  "standard",
  "deep",
  "very_high",
  "extreme",
]);

export function normalizeChatgptServiceTier(raw?: string | null): string | null {
  if (!raw) return null;
  const norm = raw.trim().toLowerCase();
  if (!norm || norm === "default" || norm === "standard") return null;
  if (norm === "fast" || norm === "priority") return "priority";
  if (norm === "ultrafast") return "ultrafast";
  if (norm === "flex") return "flex";
  return norm;
}

export function normalizeTaskIntensity(raw?: string | null): TaskIntensity {
  if (raw && VALID_TASK_INTENSITIES.has(raw as TaskIntensity)) {
    return raw as TaskIntensity;
  }
  return "standard";
}

export function intensityToMaxSteps(intensity?: TaskIntensity | null): number {
  switch (intensity) {
    case "light":
      return 8;
    case "basic":
      return 16;
    case "standard":
      return 32;
    case "deep":
      return 48;
    case "very_high":
      return 64;
    case "extreme":
      return 96;
    default:
      return 32;
  }
}

export function loadLocalChatExtras(chatId: string): LocalChatExtras | null {
  if (typeof localStorage === "undefined" || !chatId) return null;
  try {
    const raw = localStorage.getItem(SUBWAKE_CHAT_EXTRAS_STORAGE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw);
    if (!map || typeof map !== "object") return null;
    const entry = (map as Record<string, unknown>)[chatId];
    return entry && typeof entry === "object" ? (entry as LocalChatExtras) : null;
  } catch {
    return null;
  }
}

export function saveLocalChatExtras(chatId: string, patch: LocalChatExtras): void {
  if (typeof localStorage === "undefined" || !chatId) return;
  try {
    let map: Record<string, LocalChatExtras> = {};
    const raw = localStorage.getItem(SUBWAKE_CHAT_EXTRAS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        map = parsed as Record<string, LocalChatExtras>;
      }
    }
    const prev = map[chatId] || {};
    map[chatId] = {
      ...prev,
      ...patch,
    };
    const keys = Object.keys(map);
    if (keys.length > 200) {
      for (const oldKey of keys.slice(0, keys.length - 200)) {
        delete map[oldKey];
      }
    }
    localStorage.setItem(SUBWAKE_CHAT_EXTRAS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore restricted storage
  }
}

export function saveDefaultPolicyPrefs(cfg: Record<string, unknown> | null | undefined): void {
  if (typeof localStorage === "undefined" || !cfg) return;
  try {
    const payload: DefaultPolicyPrefs = {
      approval_policy: typeof cfg.approval_policy === "string" ? cfg.approval_policy : null,
      sandbox_mode: typeof cfg.sandbox_mode === "string" ? cfg.sandbox_mode : null,
      model_reasoning_effort:
        typeof cfg.model_reasoning_effort === "string" ? cfg.model_reasoning_effort : null,
      service_tier:
        typeof cfg.service_tier === "string"
          ? normalizeChatgptServiceTier(cfg.service_tier)
          : null,
    };
    localStorage.setItem(SUBWAKE_DEFAULT_POLICY_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore restricted storage
  }
}

export function loadDefaultPolicyPrefs(): DefaultPolicyPrefs | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(SUBWAKE_DEFAULT_POLICY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as DefaultPolicyPrefs) : null;
  } catch {
    return null;
  }
}

export { parseTopLevelTomlStrings, upsertTopLevelTomlString } from "./codexSettings";

export function defaultV1ChatSettings(
  globalIntensity?: V1GlobalIntensitySettings | null
): V1ChatSettings {
  const prefs = loadDefaultPolicyPrefs();
  const permissions = policyPermissions(prefs?.sandbox_mode, prefs?.approval_policy);
  const rawEffort = prefs?.model_reasoning_effort?.trim().toLowerCase() || "";
  const effort = rawEffort && VALID_V1_EFFORTS.has(rawEffort) ? rawEffort : null;
  const serviceTier = normalizeChatgptServiceTier(prefs?.service_tier ?? null);
  const modelIntensity = globalIntensity
    ? normalizeModelIntensity(globalIntensity.default_model_intensity, DEFAULT_MODEL_INTENSITY)
    : null;
  const taskPrecision = globalIntensity
    ? normalizeTaskPrecision(globalIntensity.default_task_precision, DEFAULT_TASK_PRECISION)
    : null;

  return {
    role_id: null,
    model_id: null,
    effort,
    service_tier: serviceTier,
    task_intensity:
      modelIntensity && taskPrecision
        ? pairToLegacyIntensity(modelIntensity, taskPrecision)
        : null,
    model_intensity: modelIntensity,
    task_precision: taskPrecision,
    permissions,
    skills: [],
    mcp_servers: [],
    plugins: [],
  };
}

export function v1PermissionsToLegacy(perms?: V1Permissions | null): PermissionSelection {
  const p = perms || { write: "ask", shell: "ask", mcp: "ask" };
  let sandboxMode: PermissionSelection["sandboxMode"] = "workspaceWrite";
  if (p.write === "deny" && p.shell === "deny") {
    sandboxMode = "readOnly";
  } else if (p.write === "allow" && p.shell === "allow" && p.mcp === "allow") {
    sandboxMode = "dangerFullAccess";
  }
  let approvalPolicy: PermissionSelection["approvalPolicy"] = "on-request";
  if (p.write === "allow" && p.shell === "allow") {
    approvalPolicy = "never";
  } else if (p.write === "deny" || p.shell === "deny") {
    approvalPolicy = "untrusted";
  }
  return {
    sandboxMode,
    approvalPolicy,
    serviceTier: null,
  };
}

export function legacyPermissionsToV1(perm: PermissionSelection): V1Permissions {
  const sandbox = { readOnly: "read-only", workspaceWrite: "workspace-write", dangerFullAccess: "danger-full-access" }[perm.sandboxMode];
  return policyPermissions(sandbox, perm.approvalPolicy);
}

export function classifyFileKind(file?: Partial<V1File> | null): "svg" | "image" | "file" {
  const name = (file?.name || "").toLowerCase();
  const mime = (file?.media_type || "").toLowerCase();
  if (name.endsWith(".svg") || mime.includes("svg")) return "svg";
  if (
    mime.startsWith("image/") ||
    /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(name)
  ) {
    return "image";
  }
  return "file";
}

export function mapV1ProjectToLocal(project: V1Project): LocalProject {
  return {
    id: project.id,
    cwd: project.root,
    label: project.title,
    createdAt: 0,
  };
}

export function mapV1RunStateToSessionStatus(state: V1RunState | null | undefined): string {
  switch (state) {
    case "queued":
      return "queued";
    case "running":
      return "model";
    case "waiting_approval":
      return "waiting_user";
    case "waiting_workers":
      return "waiting_agents";
    case "needs_recovery":
      return "recovering";
    case "succeeded":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "interrupted";
    default:
      return "idle";
  }
}

export function mapV1ChatToSessionSummary(
  chat: V1ChatListRow,
  projectsById: Map<string, V1Project>,
  runsByChatId?: Map<string, V1Run[]>,
  tasks?: V1Task[],
  globalIntensity?: V1GlobalIntensitySettings | null,
  selection?: { defaultModelId?: string; switchingModel?: boolean }
): SessionSummary {
  const project = chat.project_id ? projectsById.get(chat.project_id) : undefined;
  const chatRuns = runsByChatId?.get(chat.id) || [];
  const latestRun = selectV1ChatRun(chatRuns);
  const activeRun = !selection?.switchingModel && canSteerV1Run(latestRun) ? latestRun : null;
  const followsDefault = !chat.settings?.model_id && activeRun?.model_id === selection?.defaultModelId;
  const effectiveRunState = latestRun?.state || chat.run_state || null;
  const waitingForReports = Boolean(latestRun?.awaiting_reports);
  const running = !waitingForReports && isV1RunActive(effectiveRunState);

  const activeChildTasks = tasks
    ? tasks.filter(
        (t) =>
          t.source_chat_id === chat.id &&
          (t.state === "open" || isV1RunActive(t.run_state))
      ).length
    : 0;

  const localExtras = loadLocalChatExtras(chat.id);
  const resolvedPair = resolveChatIntensityPair(
    {
      model_intensity: chat.settings?.model_intensity ?? localExtras?.model_intensity ?? null,
      task_precision: chat.settings?.task_precision ?? localExtras?.task_precision ?? null,
      task_intensity: chat.settings?.task_intensity ?? localExtras?.task_intensity ?? null,
    },
    globalIntensity
  );
  const resolvedIntensity = normalizeTaskIntensity(
    chat.settings?.task_intensity ??
      localExtras?.task_intensity ??
      pairToLegacyIntensity(resolvedPair.modelIntensity, resolvedPair.taskPrecision)
  );
  const resolvedServiceTier = normalizeChatgptServiceTier(
    chat.settings?.service_tier !== undefined
      ? chat.settings.service_tier
      : localExtras?.service_tier ?? null
  );

  return {
    id: chat.id,
    title: chat.title,
    cwd: project?.root || "",
    model: followsDefault ? null : activeRun?.model_id || chat.settings?.model_id || null,
    effort: activeRun ? activeRun.effort : chat.settings?.effort ?? null,
    scope: chat.kind === "top" ? "global" : "project",
    task_intensity: resolvedIntensity,
    model_intensity: resolvedPair.modelIntensity,
    task_precision: resolvedPair.taskPrecision,
    thread_id: chat.id,
    turn_id: latestRun?.id ?? null,
    status: waitingForReports ? "waiting_reports" : mapV1RunStateToSessionStatus(effectiveRunState),
    error: latestRun?.error || null,
    pinned: chat.pinned ? 1 : 0,
    paused: 0,
    running,
    pending_count: running && effectiveRunState === "queued" ? 1 : 0,
    active_agent_count: (running ? 1 : 0) + activeChildTasks,
    options: JSON.stringify({
      v1Settings: {
        ...chat.settings,
        service_tier: resolvedServiceTier,
        task_intensity: resolvedIntensity,
        model_intensity: resolvedPair.modelIntensity,
        task_precision: resolvedPair.taskPrecision,
      },
      ...v1PermissionsToLegacy(chat.settings?.permissions),
      serviceTier: resolvedServiceTier,
    }),
    created: chat.created_at / 1000,
    updated: chat.updated_at / 1000,
    message_sequence: chat.read_seq + (chat.unread || 0),
    last_read_sequence: chat.read_seq,
    unread_count: chat.unread || 0,
    prompt_summary: null,
    mode: chat.mode === "quick" ? "quick" : "workspace",
    chat_kind: chat.kind,
    is_responsibility: Boolean(chat.is_responsibility),
    project_id: chat.project_id ?? null,
    archived: Boolean(chat.archived),
    acp_worker_id: chat.settings?.acp_worker_id ?? null,
  };
}

export function resolveV1ModelReference(
  models: readonly V1Model[],
  reference: string | null | undefined
): V1Model | undefined {
  return resolveModelReference(models, reference);
}

export function filterModelEffortsByCapabilities(
  model: V1Model,
  caps?: V1ModelCapabilities | null
): string[] {
  const base = Array.isArray(model.spec.efforts) ? model.spec.efforts : [];
  if (!caps) return base;
  return base.filter((level) => {
    const key = `effort:${level}`;
    return caps.overrides?.[key] ?? !caps.checks?.[key]?.rejected;
  });
}

export function mapV1ModelsToConnections(
  models: V1Model[],
  summarySettings: V1SummarySettings | null,
  capabilitiesByModel?: Record<string, V1ModelCapabilities>,
  chatgptAuth?: V1ChatgptAuthStatus | null,
  preferences: (string | null)[] = []
): ModelConnections {
  const apiModels = models.filter((m) => m.spec.auth !== "chatgpt");
  const probeCounts = countModelProbes(models);

  const publicModels: CustomModelPublic[] = apiModels.map((m) => ({
    id: m.id,
    name: m.spec.name,
    model: m.spec.model,
    url: m.spec.url,
    protocol: m.spec.wire,
    context_window: m.spec.context_tokens,
    input_price: effectivePrices(m.spec).input_price ?? null,
    output_price: effectivePrices(m.spec).output_price ?? null,
    efforts: filterModelEffortsByCapabilities(m, capabilitiesByModel?.[m.id]),
    vision: Boolean(m.spec.image_input),
  }));

  return {
    chatgpt: chatgptAuth?.connected === true,
    chatgptPlanLimited: chatgptAuth?.account?.limited === true,
    openai: false,
    ready: probeCounts.verified > 0,
    probeCounts,
    loginPending: !!chatgptAuth?.pending_login,
    models: publicModels,
    preferenceModels: models.map((m) => ({
      id: m.id,
      name: m.spec.name,
      model: m.spec.model,
      source: m.spec.auth === "chatgpt" ? ("openai" as const) : ("api" as const),
      providerName: m.providerName,
      auth: m.spec.auth ?? "api",
      efforts: filterModelEffortsByCapabilities(m, capabilitiesByModel?.[m.id]),
      serviceTiers: m.spec.service_tiers || [],
    })),
    modelPreferences: Array.from({ length: 5 }, (_, index) => preferences[index] ?? null),
    promptSummaryModel: summarySettings?.model_id ?? null,
    workspace: "",
    looseWorkspace: "",
  };
}

export function countModelProbes(models: readonly V1Model[]) {
  const activeModels = models.filter((m) => !m.spec.paused);
  let verified = 0;
  let failed = 0;
  for (const model of activeModels) {
    if (model.last_probe?.ok === true) verified++;
    if (model.last_probe?.ok === false) failed++;
  }
  return { configured: activeModels.length, verified, failed, untested: activeModels.length - verified - failed };
}

export function mapV1ModelsToNativeList(
  models: V1Model[],
  capabilitiesByModel?: Record<string, V1ModelCapabilities>
): NativeModel[] {
  return models
    .filter((m) => !m.spec.paused)
    .map((m) => {
    const efforts = filterModelEffortsByCapabilities(m, capabilitiesByModel?.[m.id]);
    return {
      id: m.id,
      model: m.spec.model,
      displayName: m.spec.name,
      providerName: m.spec.auth === "chatgpt" ? undefined : m.providerName || apiProviderName(m.spec.url),
      contextTokens: m.spec.context_tokens,
      audioInput: m.spec.audio_input ?? defaultAudio(m.spec.model),
      videoInput: m.spec.video_input ?? isAstra63(m.spec.model),
      imageInput: capabilitiesByModel?.[m.id]?.overrides?.vision ??
        (m.spec.image_input || capabilitiesByModel?.[m.id]?.checks?.vision?.status === "verified"),
      auth: m.spec.auth ?? "api",
      serviceTiers: m.spec.service_tiers || [],
      supportedReasoningEfforts: efforts.map((e) => ({ reasoningEffort: e })),
      // A list of supported levels doesn't define the provider's default.
      defaultReasoningEffort: m.spec.default_reasoning_level && efforts.includes(m.spec.default_reasoning_level)
        ? m.spec.default_reasoning_level : null,
    };
  });
}

export function buildAttachmentsFromFileIds(
  fileIds: string[],
  filesById: Map<string, V1File>
): AttachmentMeta[] {
  return fileIds.map((fid, idx) => {
    const meta = filesById.get(fid);
    return {
      index: idx,
      name: meta?.name || fid,
      kind: classifyFileKind(meta),
      file_id: fid,
      media_type: meta?.media_type,
      bytes: meta?.bytes,
      workspace_path: meta?.workspace_path ?? null,
    };
  });
}

// Only use fields supplied by the resolved MCP route. Values nested in
// result/content come from an external server and are never display identities.
function mcpOrigin(name: string, output: unknown): string | undefined {
  if (!name.startsWith("mcp_") || !output || typeof output !== "object") return;
  const { server, tool } = output as Record<string, unknown>;
  if (typeof server !== "string" || typeof tool !== "string") return;
  const clean = (s: string) => s.replace(/[\s\u202a-\u202e\u2066-\u2069]+/g, " ").trim().slice(0, 96);
  const label = clean(server);
  const action = clean(tool);
  if (label && action) return `MCP · ${label} / ${action}`;
}

function formatToolOutputBrief(name: string, output: unknown): string {
  if (name === "agent_credentials" && output && typeof output === "object") {
    const rec = output as Record<string, unknown>;
    if (typeof rec.error === "string" && rec.error) {
      return `${name} · ${rec.error.slice(0, 220)}`;
    }
    const action = typeof rec.action === "string" ? rec.action : "";
    const cred = rec.credential && typeof rec.credential === "object"
      ? (rec.credential as Record<string, unknown>)
      : null;
    const key = typeof cred?.cred_key === "string"
      ? cred.cred_key
      : typeof rec.deleted_key === "string"
        ? rec.deleted_key
        : "";
    if (action && key) return `${name} · ${action} (${key})`;
    if (action) return `${name} · ${action}`;
    return `${name} · ok`;
  }
  if (typeof output === "string") return `${name}: ${output.slice(0, 260)}`;
  if (output && typeof output === "object") {
    const rec = output as Record<string, unknown>;
    const origin = mcpOrigin(name, rec);
    if (typeof rec.error === "string" && rec.error) {
      return `${origin ?? name} · ${rec.error.slice(0, 220)}`;
    }
    if (origin) return rec.ok === false ? `${origin} · ×` : rec.ok === true ? `${origin} · ok` : origin;
    if (name === "apply_patch" && Array.isArray(rec.files) && rec.files.length > 0) {
      const summary = rec.files
        .slice(0, 3)
        .map((f) => {
          const entry = f as Record<string, unknown>;
          return `${entry.action || "patched"} ${entry.path || ""}`.trim();
        })
        .join(", ");
      const extra = rec.files.length > 3 ? ` (+${rec.files.length - 3})` : "";
      return `apply_patch · ${summary}${extra}`;
    }
    if (name === "grep_files" && Array.isArray(rec.matches)) {
      return `grep_files · ${rec.matches.length} matches`;
    }
    if (name === "find_files" && Array.isArray(rec.files)) {
      return `find_files · ${rec.files.length} files`;
    }
    if (name === "mcp_search_tools" && Array.isArray(rec.tools)) {
      return `mcp_search_tools · ${rec.tools.length} tools`;
    }
    if (name === "tool_search") {
      const q = typeof rec.query === "string" ? rec.query : "";
      const ns = typeof rec.matched_namespaces === "number" ? rec.matched_namespaces : 0;
      return `tool_search "${q}" · ${ns} namespaces`;
    }
    if (name === "list_mcp_resources" || name === "list_mcp_resource_templates" || name === "read_mcp_resource") {
      return `${name} · ok`;
    }
    if (name === "request_user_input") {
      return typeof rec.answer === "string" ? `request_user_input · answered` : `request_user_input`;
    }
    if (name === "spawn_agent" || name === "send_input" || name === "resume_agent" || name === "wait_agent" || name === "close_agent") {
      return `${name} · ok`;
    }
    if (name === "exec_command" || name === "write_stdin") {
      const status = typeof rec.status === "string" ? rec.status : "done";
      const sid = typeof rec.session_id === "string" ? ` [${rec.session_id}]` : "";
      if (typeof rec.exit_code === "number") {
        return `${name}${sid} (exit ${rec.exit_code})`;
      }
      if (typeof rec.output === "string") {
        const exitMatch = rec.output.match(/Process exited with code (-?\d+)/);
        if (exitMatch) return `${name} (exit ${exitMatch[1]})`;
        const runMatch = rec.output.match(/Process running with session ID (\d+)/);
        if (runMatch) return `${name} [session ${runMatch[1]}]`;
      }
      return `${name}${sid} · ${status}`;
    }
    if (name === "kill_process" && typeof rec.session_id === "string") {
      return `kill_process · ${rec.session_id}`;
    }
    if (name === "view_image" && typeof rec.path === "string") {
      return `view_image · ${rec.path}`;
    }
    if (name === "present_files" && Array.isArray(rec.items)) {
      const title = typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : "";
      return title ? `${title} (${rec.items.length} 项)` : `已展示 ${rec.items.length} 个文件`;
    }
    if (name === "web_fetch" && typeof rec.url === "string") {
      const status = typeof rec.status === "number" ? ` (${rec.status})` : "";
      return `web_fetch${status} · ${rec.url.slice(0, 120)}`;
    }
    if (name === "update_plan") {
      const plan = rec.plan as Record<string, unknown> | undefined;
      if (!Array.isArray(plan?.items)) return "update_plan";
      const count = plan.items.length;
      return `update_plan · ${count} ${count === 1 ? "step" : "steps"}`;
    }
    if (typeof rec.exit_code === "number") {
      return `${name} (exit ${rec.exit_code})`;
    }
    if (typeof rec.summary === "string") {
      return `${name}: ${rec.summary.slice(0, 220)}`;
    }
    if (rec.ok === true) {
      return `${name} · ok`;
    }
  }
  return name;
}

export interface StreamingDeltaState {
  runId: string;
  chatId: string;
  step: number;
  text: string;
  reasoning?: string | null;
  updatedAt: number;
  settledMessageSeq?: number | null;
  settledAt?: number | null;
}

export type StreamingDeltaMap = Record<string, StreamingDeltaState>;

export function streamingDeltaKey(runId: string, step: number): string {
  return `${runId}:${step}`;
}

export function streamingMessageStableKey(runId: string, step: number): string {
  return `stream:${runId}:${step}`;
}

export function appendStreamingReasoning(
  prev: StreamingDeltaMap,
  params: { runId: string; chatId: string; step: number; text: string; updatedAt: number }
): StreamingDeltaMap {
  const { runId, chatId, step, text, updatedAt } = params;
  if (!runId || !chatId || !text) return prev;
  const key = streamingDeltaKey(runId, step);
  const existing = prev[key];
  if (existing && typeof existing.settledMessageSeq === "number") {
    return prev;
  }
  return {
    ...prev,
    [key]: {
      runId,
      chatId,
      step,
      text: existing ? existing.text : "",
      reasoning: existing ? (existing.reasoning || "") + text : text,
      updatedAt,
      settledMessageSeq: null,
      settledAt: null,
    },
  };
}

export function appendStreamingText(
  prev: StreamingDeltaMap,
  params: { runId: string; chatId: string; step: number; text: string; updatedAt: number }
): StreamingDeltaMap {
  const { runId, chatId, step, text, updatedAt } = params;
  if (!runId || !chatId || !text) return prev;
  const key = streamingDeltaKey(runId, step);
  const existing = prev[key];
  if (existing && typeof existing.settledMessageSeq === "number") {
    return prev;
  }
  return {
    ...prev,
    [key]: {
      runId,
      chatId,
      step,
      text: existing ? existing.text + text : text,
      reasoning: existing ? existing.reasoning ?? null : null,
      updatedAt,
      settledMessageSeq: null,
      settledAt: null,
    },
  };
}

/**
 * Clears ONLY unsettled streaming buffers for a run, keeping any settled-but-not-yet-
 * materialized bubbles visible until `syncChatTimeline` delivers their persisted `msg:seq`.
 */
export function clearUnsettledStreamingDeltasForRun(
  prev: StreamingDeltaMap,
  runId: string
): StreamingDeltaMap {
  let changed = false;
  const next: StreamingDeltaMap = {};
  for (const [key, delta] of Object.entries(prev)) {
    if (delta.runId === runId && typeof delta.settledMessageSeq !== "number") {
      changed = true;
      continue;
    }
    next[key] = delta;
  }
  return changed ? next : prev;
}

export function clearAllStreamingDeltasForRun(
  prev: StreamingDeltaMap,
  runId: string
): StreamingDeltaMap {
  let changed = false;
  const next: StreamingDeltaMap = {};
  for (const [key, delta] of Object.entries(prev)) {
    if (delta.runId === runId) {
      changed = true;
      continue;
    }
    next[key] = delta;
  }
  return changed ? next : prev;
}

export function settleStreamingDeltaForRun(
  prev: StreamingDeltaMap,
  params: {
    runId: string;
    step: number | null;
    messageSeq: number | null;
    isSilent: boolean;
    nowMs: number;
  }
): {
  next: StreamingDeltaMap;
  settled: { chatId: string; messageSeq: number; stableKey: string } | null;
} {
  const { runId, step, messageSeq, isSilent, nowMs } = params;
  let targetKey: string | null = null;
  if (step != null) {
    const exactKey = streamingDeltaKey(runId, step);
    if (prev[exactKey]) {
      targetKey = exactKey;
    }
  } else {
    let bestStep = -Infinity;
    for (const [key, delta] of Object.entries(prev)) {
      if (delta.runId === runId && typeof delta.settledMessageSeq !== "number" && delta.step >= bestStep) {
        bestStep = delta.step;
        targetKey = key;
      }
    }
  }

  if (!targetKey) {
    return { next: prev, settled: null };
  }
  const existing = prev[targetKey];
  if (isSilent || messageSeq == null) {
    const next = { ...prev };
    delete next[targetKey];
    return { next, settled: null };
  }
  const next: StreamingDeltaMap = {
    ...prev,
    [targetKey]: {
      ...existing,
      settledMessageSeq: messageSeq,
      settledAt: nowMs,
    },
  };
  const settled =
    existing.text.trim().length > 0
      ? {
          chatId: existing.chatId,
          messageSeq,
          stableKey: streamingMessageStableKey(existing.runId, existing.step),
        }
      : null;
  return { next, settled };
}

export function pruneMaterializedStreamingDeltas(
  prev: StreamingDeltaMap,
  chatId: string,
  incomingMessages: V1Message[],
  nowMs: number
): StreamingDeltaMap {
  const seqs = new Set(incomingMessages.map((m) => m.seq));
  const maxSeq = incomingMessages.reduce((max, m) => Math.max(max, m.seq), -Infinity);
  let changed = false;
  const next: StreamingDeltaMap = { ...prev };
  for (const [key, delta] of Object.entries(prev)) {
    if (delta.chatId !== chatId) continue;
    const settled = typeof delta.settledMessageSeq === "number";
    const materialized =
      settled && (seqs.has(delta.settledMessageSeq!) || maxSeq >= delta.settledMessageSeq!);
    const expired = delta.settledAt != null && nowMs - delta.settledAt > 60_000;
    if (materialized || expired) {
      delete next[key];
      changed = true;
    }
  }
  return changed ? next : prev;
}

export function selectActiveStreamingDeltas(
  deltasByKey: StreamingDeltaMap,
  activeRun: V1Run | null | undefined,
  chatId: string | null
): StreamingDeltaState[] {
  if (!activeRun || !chatId) return [];
  const list: StreamingDeltaState[] = [];
  for (const delta of Object.values(deltasByKey)) {
    if (delta.runId !== activeRun.id || delta.chatId !== chatId) continue;
    if (activeRun.state === "running" || typeof delta.settledMessageSeq === "number") {
      list.push(delta);
    }
  }
  if (list.length > 1) {
    list.sort((a, b) => (a.step !== b.step ? a.step - b.step : a.updatedAt - b.updatedAt));
  }
  return list;
}

export interface OptimisticUserMessage {
  request_id: string;
  chat_id: string;
  text: string;
  injected_prefix?: string | null;
  commitment_ref?: V1CommitmentRef | null;
  attachments?: AttachmentMeta[];
  created_at: number;
}

/**
 * Monotonically merges a newly fetched message window with existing cached messages for a chat,
 * preventing an older out-of-order HTTP response from wiping out newly sent or appended messages.
 */
export function mergeV1MessagesMonotonic(
  existing: V1Message[] | undefined,
  incoming: V1Message[]
): V1Message[] {
  if (!existing || existing.length === 0) return incoming;
  if (incoming.length === 0) return existing;

  // A refresh can be an incremental tail. Keep the earlier pages the user loaded.
  if (incoming[0].seq > existing[existing.length - 1].seq) return existing.concat(incoming);
  const bySeq = new Map(existing.map(m => [m.seq, m]));
  for (const message of incoming) bySeq.set(message.seq, message);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * Monotonically merges a newly fetched input receipt window with existing cached receipts for a chat,
 * ensuring newer inputs and applied `message_seq` transitions are never regressed by stale fetches.
 */
export function mergeV1InputsMonotonic(
  existing: V1InputReceipt[] | undefined,
  incoming: V1InputReceipt[]
): V1InputReceipt[] {
  if (!existing || existing.length === 0) return incoming;
  if (incoming.length === 0) return existing;

  const existingBySeq = new Map<number, V1InputReceipt>(existing.map((i) => [i.seq, i]));
  const merged = new Map<number, V1InputReceipt>();

  for (const inp of incoming) {
    const prev = existingBySeq.get(inp.seq);
    if (prev && ((typeof prev.message_seq === "number" && typeof inp.message_seq !== "number") ||
        (prev.state === "closed" && inp.state === "pending"))) {
      // A late page cannot reopen a settled receipt.
      merged.set(inp.seq, prev);
    } else {
      merged.set(inp.seq, inp);
    }
  }

  for (const prev of existing) {
    if (!merged.has(prev.seq)) {
      merged.set(prev.seq, prev);
    }
  }

  return [...merged.values()].sort((a, b) => a.seq - b.seq);
}

function isInternalSystemNotice(text: string | null | undefined): boolean {
  const trimmed = (text || "").trimStart();
  return (
    trimmed.startsWith("<system_context_update>") ||
    trimmed.startsWith("<reference_context_update") ||
    trimmed.startsWith("<codex_compaction_summary>") ||
    trimmed.startsWith("<turn_aborted>")
  );
}

// Successful edits render as cards. Never elevate lookup results or failed calls.
export function readCommitmentCard(output: unknown): Commitment | null {
  const result = output as { ok?: boolean; action?: string; commitment?: Commitment } | null;
  if (result?.ok !== true) return null;
  const card = result.commitment;
  if (card?.kind === "reminder") {
    if (!["create", "reschedule", "snooze", "stop", "mute", "unmute"].includes(result.action ?? "") ||
        !["waiting", "posted", "closed"].includes(card.state)) return null;
  } else if (card?.kind === "work" || card?.kind === "recurring") {
    if (!["create", "revise", "stop", "stop_execution", "mute", "unmute"].includes(result.action ?? "") ||
        !["waiting", "active", "needs_user", "done", "closed", "expired", "paused"].includes(card.state)) return null;
  } else return null;
  if (
    typeof card.id !== "string" || !card.id.trim() ||
    typeof card.title !== "string" || !card.title.trim() ||
    !Number.isSafeInteger(card.due_at) || !Number.isFinite(new Date(card.due_at).getTime()) ||
    typeof card.muted !== "boolean" ||
    !Number.isSafeInteger(card.rev) || card.rev < 1 ||
    !Number.isSafeInteger(card.change_seq) || card.change_seq < 1
  ) return null;
  return card;
}

/**
 * Merges persisted v1 messages, accepted input receipts (deduplicating ONLY when the
 * corresponding message seq is actually present in `messages`), local optimistic user
 * messages, and live model.delta streaming output into an ordered timeline.
 */
export function buildV1ConversationMessages(params: {
  chatId: string;
  messages: V1Message[];
  inputs: V1InputReceipt[];
  filesById: Map<string, V1File>;
  optimisticMessages?: OptimisticUserMessage[];
  streamingDelta?: StreamingDeltaState | null;
  streamingDeltas?: StreamingDeltaState[] | null;
  settledStreamKeysBySeq?: Record<number, string> | Map<number, string> | null;
  activeRun?: V1Run | null;
  supervisor?: boolean;
}): CoordinatorMessage[] {
  const {
    chatId,
    messages,
    inputs,
    filesById,
    optimisticMessages,
    streamingDelta,
    streamingDeltas,
    settledStreamKeysBySeq,
    activeRun,
    supervisor,
  } = params;
  const out: CoordinatorMessage[] = [];
  const materializedMessageSeqs = new Set<number>();
  const seenRequestIds = new Set<string>();
  const seenSchedules = new Set<string>();
  const mcpCalls = new Map<string, string>();
  if (!supervisor) {
    for (const { item, run_id } of messages) {
      if (item.type !== "tool") continue;
      const origin = mcpOrigin(item.name, item.output);
      if (origin) mcpCalls.set(JSON.stringify([run_id, item.name, item.call_id]), origin);
    }
  }

  const activeDeltaList: StreamingDeltaState[] = [];
  if (Array.isArray(streamingDeltas) && streamingDeltas.length > 0) {
    activeDeltaList.push(...streamingDeltas);
  } else if (streamingDelta) {
    activeDeltaList.push(streamingDelta);
  }
  if (activeDeltaList.length > 1) {
    activeDeltaList.sort((a, b) =>
      a.step !== b.step ? a.step - b.step : a.updatedAt - b.updatedAt
    );
  }

  // Preserve visual identity across stream:runId:step -> persisted msg:seq so React
  // updates the existing bubble in place instead of unmounting and replaying fly-in.
  const resolvedStableKeyBySeq = new Map<number, string>();
  if (settledStreamKeysBySeq instanceof Map) {
    for (const [seq, key] of settledStreamKeysBySeq.entries()) {
      if (key) resolvedStableKeyBySeq.set(seq, key);
    }
  } else if (settledStreamKeysBySeq) {
    for (const [seqStr, key] of Object.entries(settledStreamKeysBySeq)) {
      const seqNum = Number(seqStr);
      if (Number.isFinite(seqNum) && key) {
        resolvedStableKeyBySeq.set(seqNum, key);
      }
    }
  }
  for (const delta of activeDeltaList) {
    if (
      delta.chatId === chatId &&
      typeof delta.settledMessageSeq === "number" &&
      delta.text.trim().length > 0
    ) {
      resolvedStableKeyBySeq.set(
        delta.settledMessageSeq,
        streamingMessageStableKey(delta.runId, delta.step)
      );
    }
  }

  // Map message_seq -> receipt so applied user messages show their delivery status cleanly
  const receiptByMsgSeq = new Map<number, V1InputReceipt>();
  for (const inp of inputs) {
    if (typeof inp.message_seq === "number") {
      receiptByMsgSeq.set(inp.message_seq, inp);
    }
  }

  const orderedMessages = [...messages].sort((a, b) => a.seq - b.seq);
  let minMaterializedSeq = Infinity;
  let maxMaterializedSeq = -Infinity;

  for (const msg of orderedMessages) {
    materializedMessageSeqs.add(msg.seq);
    if (msg.seq < minMaterializedSeq) minMaterializedSeq = msg.seq;
    if (msg.seq > maxMaterializedSeq) maxMaterializedSeq = msg.seq;
    const item = msg.item;
    if (item.type === "user") {
      const receipt = receiptByMsgSeq.get(msg.seq);
      if (receipt?.request_id) {
        seenRequestIds.add(receipt.request_id);
      }
      if (supervisor && receipt?.user_authored === false) {
        continue;
      }
      const attachments =
        Array.isArray(item.files) && item.files.length > 0
          ? buildAttachmentsFromFileIds(item.files, filesById)
          : undefined;
      out.push({
        id: `msg:${msg.seq}`,
        session_id: chatId,
        thread_id: chatId,
        role: "user",
        text: item.text || "",
        status: "delivered",
        created: msg.created_at / 1000,
        phase: null,
        updated_revision: msg.seq,
        notification_sequence: msg.seq,
        seq: msg.seq,
        run_id: msg.run_id,
        request_id: receipt?.request_id ?? null,
        input_state: "applied",
        branchable: true,
        injected_prefix: item.injected_prefix ?? null,
        ...(item.commitment_ref && { commitment_ref: item.commitment_ref }),
        attachments,
      });
    } else if (item.type === "assistant") {
      const trimmedText = (item.text || "").trim();
      const calls = Array.isArray(item.calls)
        ? item.calls.filter(
            (call) => call.name !== "propose_responsibility" && call.name !== "present_files"
          )
        : [];
      const hasCalls = calls.length > 0;
      // Render every non-empty assistant prose reply as a top-level visible message in both
      // supervisor chats (matching QQ bridge 1:1) and hands-on Codex/Quick chats.
      if (trimmedText.length > 0) {
        const stableKey = resolvedStableKeyBySeq.get(msg.seq);
        out.push({
          id: `msg:${msg.seq}`,
          session_id: chatId,
          thread_id: chatId,
          role: "assistant",
          text: item.text,
          status: "delivered",
          created: msg.created_at / 1000,
          phase: "final_answer",
          updated_revision: msg.seq,
          notification_sequence: msg.seq,
          seq: msg.seq,
          run_id: msg.run_id,
          branchable: !item.calls?.length,
          ...(stableKey ? { stable_key: stableKey } : {}),
        });
      }
      if (!supervisor && hasCalls) {
        const callSummary = calls.map((c) => {
          const label = mcpCalls.size ? mcpCalls.get(JSON.stringify([msg.run_id, c.name, c.id])) : undefined;
          return `${label ?? c.name}()`;
        }).join(" · ");
        out.push({
          id: trimmedText.length > 0 ? `msg:${msg.seq}:calls` : `msg:${msg.seq}`,
          session_id: chatId,
          thread_id: chatId,
          role: "progress",
          text: callSummary,
          status: "delivered",
          created: msg.created_at / 1000,
          phase: "commentary",
          updated_revision: msg.seq,
          notification_sequence: msg.seq,
          seq: msg.seq,
          run_id: msg.run_id,
        });
      }
    } else if (item.type === "tool") {
      const proposal = item.name === "propose_responsibility" ? readWorkProposal(item.output) : null;
      if (proposal?.receipt) {
        // A retried call has its own tool result but the same persisted plan.
        if (seenSchedules.has(proposal.receipt.id)) continue;
        seenSchedules.add(proposal.receipt.id);
      }
      const presentedFiles =
        item.name === "present_files" ? readPresentedChatFiles(item.output) : null;
      const commitment =
        supervisor && chatId === "top" && item.name === "manage_commitment"
          ? readCommitmentCard(item.output)
          : null;
      const promoteToAssistant = Boolean(proposal || presentedFiles || commitment);
      if (supervisor && !promoteToAssistant) continue;
      out.push({
        id: `msg:${msg.seq}`,
        session_id: chatId,
        thread_id: chatId,
        role: promoteToAssistant ? "assistant" : "progress",
        text:
          proposal?.plan.title ||
          commitment?.title ||
          (presentedFiles
            ? presentedFiles.title ||
              presentedFiles.items.map((f) => f.label || f.name).join(" · ")
            : formatToolOutputBrief(item.name, item.output)),
        status: "delivered",
        created: msg.created_at / 1000,
        phase: promoteToAssistant ? "final_answer" : "commentary",
        updated_revision: msg.seq,
        notification_sequence: msg.seq,
        seq: msg.seq,
        run_id: msg.run_id,
        tool_name: item.name,
        tool_call_id: item.call_id,
        tool_output: item.output,
      });
    } else if (item.type === "notice") {
      if (isInternalSystemNotice(item.text)) continue;
      if (supervisor && isDelegationNotice(item.text)) {
        continue;
      }
      out.push({
        id: `msg:${msg.seq}`,
        session_id: chatId,
        thread_id: chatId,
        role: "progress",
        text: item.text || "",
        status: "delivered",
        created: msg.created_at / 1000,
        phase: "commentary",
        updated_revision: msg.seq,
        notification_sequence: msg.seq,
        seq: msg.seq,
        run_id: msg.run_id,
      });
    }
  }

  // Append any accepted input receipts whose message_seq is NOT YET present in `messages`,
  // while skipping older already-materialized receipts before our loaded `messages` window so
  // truncated history never renders a wall of unanswered user bubbles without assistant replies.
  const seenReceiptKeys = new Set<string>();
  for (const inp of inputs) {
    if (inp.request_id) {
      seenRequestIds.add(inp.request_id);
    }
    if (
      typeof inp.message_seq === "number" &&
      (materializedMessageSeqs.has(inp.message_seq) ||
        (minMaterializedSeq !== Infinity && inp.message_seq < minMaterializedSeq))
    ) {
      continue;
    }
    const dedupKey = `${inp.run_id}:${inp.request_id}`;
    if (seenReceiptKeys.has(dedupKey)) continue;
    seenReceiptKeys.add(dedupKey);
    if (inp.item.type !== "user" || (supervisor && !inp.user_authored)) continue;
    const attachments =
      Array.isArray(inp.item.files) && inp.item.files.length > 0
        ? buildAttachmentsFromFileIds(inp.item.files, filesById)
        : undefined;
    out.push({
      id: typeof inp.message_seq === "number" ? `msg:${inp.message_seq}` : `input:${inp.seq}`,
      session_id: chatId,
      thread_id: chatId,
      role: "user",
      text: inp.item.text || "",
      status: inp.state === "applied" ? "delivered" : inp.state === "closed" ? "failed" : "pending",
      created: inp.created_at / 1000,
      phase: null,
      updated_revision: typeof inp.message_seq === "number" ? inp.message_seq : inp.seq,
      notification_sequence: typeof inp.message_seq === "number" ? inp.message_seq : inp.seq,
      seq: typeof inp.message_seq === "number" ? inp.message_seq : undefined,
      run_id: inp.run_id,
      request_id: inp.request_id,
      input_state: inp.state,
      input_seq: inp.seq,
      accepted_after: inp.accepted_after,
      injected_prefix: inp.item.injected_prefix ?? null,
      ...(inp.item.commitment_ref && { commitment_ref: inp.item.commitment_ref }),
      attachments,
    });
  }

  // Append any local optimistic user messages not yet reflected in persisted messages or receipts
  if (optimisticMessages && optimisticMessages.length > 0) {
    for (const opt of optimisticMessages) {
      if (opt.chat_id !== chatId) continue;
      if (seenRequestIds.has(opt.request_id)) continue;
      // Fallback match if backend persisted the user message without an accompanying receipt row
      const optCreatedSec = opt.created_at / 1000;
      const alreadyMaterialized = out.some(
        (m) =>
          m.role === "user" &&
          !m.request_id &&
          m.text === opt.text &&
          Math.abs((m.created || 0) - optCreatedSec) <= 15
      );
      if (alreadyMaterialized) continue;
      seenRequestIds.add(opt.request_id);
      out.push({
        id: `opt:${opt.request_id}`,
        session_id: chatId,
        thread_id: chatId,
        role: "user",
        text: opt.text,
        status: "queued",
        created: optCreatedSec,
        phase: null,
        updated_revision: Number.MAX_SAFE_INTEGER - 1,
        notification_sequence: 0,
        request_id: opt.request_id,
        input_state: "pending",
        injected_prefix: opt.injected_prefix ?? null,
        ...(opt.commitment_ref && { commitment_ref: opt.commitment_ref }),
        attachments: opt.attachments,
      });
    }
  }

  // A cancelled or queued input can sit between two persisted messages.
  // Match the server's interval order, even after undo or a clock adjustment.
  out.sort((a, b) => {
    const x = a.seq ?? a.accepted_after;
    const y = b.seq ?? b.accepted_after;
    if (x != null && y != null) {
      return x - y || (a.seq == null ? a.input_seq || 0 : 0) - (b.seq == null ? b.input_seq || 0 : 0);
    }
    if (a.created !== b.created) return a.created - b.created;
    return (a.seq ?? a.updated_revision) - (b.seq ?? b.updated_revision);
  });

  // Append active (and recently settled, not-yet-materialized) streaming delta buffers
  for (const delta of activeDeltaList) {
    if (delta.chatId !== chatId) continue;
    const deltaSettled = typeof delta.settledMessageSeq === "number";
    const deltaMaterialized =
      deltaSettled &&
      (materializedMessageSeqs.has(delta.settledMessageSeq!) ||
        maxMaterializedSeq >= delta.settledMessageSeq!);
    const deltaActive =
      !activeRun ||
      (delta.runId === activeRun.id &&
        (activeRun.state === "running" || deltaSettled));

    // Append live reasoning summary as an isolated streaming process block while thinking
    const liveReasoning = delta.reasoning?.trim() || "";
    if (
      !deltaSettled &&
      liveReasoning.length > 0 &&
      (!activeRun || (delta.runId === activeRun.id && activeRun.state === "running"))
    ) {
      out.push({
        id: `reasoning:${delta.runId}:${delta.step}`,
        session_id: chatId,
        thread_id: chatId,
        role: "progress",
        text: liveReasoning,
        status: "streaming",
        created: (delta.updatedAt - 1) / 1000,
        phase: "commentary",
        updated_revision: Number.MAX_SAFE_INTEGER - 2,
        notification_sequence: 0,
        run_id: delta.runId,
        streaming: true,
      });
    }

    if (!deltaMaterialized && delta.text.trim().length > 0 && deltaActive) {
      const stableKey = streamingMessageStableKey(delta.runId, delta.step);
      out.push({
        id: stableKey,
        stable_key: stableKey,
        session_id: chatId,
        thread_id: chatId,
        role: "assistant",
        text: delta.text,
        status: deltaSettled ? "delivered" : "streaming",
        created: delta.updatedAt / 1000,
        phase: "final_answer",
        updated_revision: Number.MAX_SAFE_INTEGER,
        notification_sequence: 0,
        run_id: delta.runId,
        streaming: !deltaSettled,
      });
    }
  }

  return out;
}

export function formatV1TaskCheck(entry: string | V1TaskCheck): string {
  if (typeof entry === "string") return entry;
  const label = entry.label?.trim();
  const idPrefix = entry.id?.trim() ? `[${entry.id.trim()}] ` : "";
  return label ? `${idPrefix}${label}: ${entry.command}` : `${idPrefix}${entry.command}`;
}

export function mapV1TaskToAgentTask(
  task: V1Task,
  projectsById: Map<string, V1Project>,
  chatsById: Map<string, V1ChatListRow>
): AgentTask {
  const targetChat = chatsById.get(task.target_chat_id);
  const project = task.spec.project_id
    ? projectsById.get(task.spec.project_id)
    : targetChat?.project_id
      ? projectsById.get(targetChat.project_id)
      : undefined;

  let uiState: AgentTask["state"] = task.state;
  if (task.state === "open") {
    if (task.blocked_dependencies > 0) {
      uiState = "pending";
    } else if (isV1RunActive(task.run_state)) {
      uiState = "running";
    } else {
      uiState = "ready";
    }
  }

  return {
    id: task.id,
    request_id: task.spec.request_id,
    title: task.spec.title,
    instructions: task.spec.brief,
    depends_on: task.spec.depends_on || [],
    state: uiState,
    owner: task.target_chat_id,
    lease: null,
    run_id: task.active_run_id,
    criteria: task.spec.criteria || [],
    checks: (task.spec.checks || []).map(formatV1TaskCheck),
    outputs: [],
    result: task.result_excerpt || null,
    created_at: task.created_at / 1000,
    updated_at: task.updated_at / 1000,
    cwd: project?.root || "",
    root_thread_id: task.source_chat_id,
    source_chat_id: task.source_chat_id,
    target_chat_id: task.target_chat_id,
    target_kind: targetChat?.kind ?? (task.spec.target_tier === "worker" ? "agent"
      : task.spec.target_tier === "manager" ? "standalone" : undefined),
    parent_task_id: task.parent_task_id,
    supervisor_run_id: task.supervisor_run_id,
    active_run_id: task.active_run_id,
    run_state: task.run_state,
    run_model_id: task.run_model_id,
    run_effort: task.run_effort,
    result_message_seq: task.result_message_seq,
    result_excerpt: task.result_excerpt,
    blocked_dependencies: task.blocked_dependencies,
    role_id: task.spec.role_id ?? null,
    lightweight: task.spec.lightweight,
    task_kind: task.spec.task_kind ?? null,
    read_only: Boolean(task.spec.read_only),
    review_round: task.spec.review_round ?? null,
    high_risk_paths: task.spec.high_risk_paths || [],
    required_capabilities: task.spec.required_capabilities || [],
    expected_artifacts: task.spec.artifacts || [],
  };
}

export function mapV1RunsToAgents(
  runs: V1Run[],
  chatsById: Map<string, V1ChatListRow>,
  projectsById: Map<string, V1Project>,
  tasksById: Map<string, V1Task>
): CoordinatorAgent[] {
  // Keep one row per chat, preferring a live assignment over a newer finished turn.
  const latestByChat = new Map<string, V1Run>();
  for (const r of runs) {
    const existing = latestByChat.get(r.chat_id);
    if (!existing || preferRun(r, existing)) {
      latestByChat.set(r.chat_id, r);
    }
  }

  const out: CoordinatorAgent[] = [];
  for (const run of latestByChat.values()) {
    const chat = chatsById.get(run.chat_id);
    const project = chat?.project_id ? projectsById.get(chat.project_id) : undefined;
    const task = run.task_id ? tasksById.get(run.task_id) : undefined;
    out.push({
      thread_id: run.chat_id,
      chat_id: run.chat_id,
      run_id: run.id,
      task_id: run.task_id,
      name: task?.spec.title || chat?.title || run.chat_id,
      cwd: project?.root || "",
      model: run.model_id,
      effort: run.effort,
      reasoningEffort: run.effort,
      parentThreadId: chat?.parent_id ?? undefined,
      agentRole: chat?.settings?.role_id ?? task?.spec.role_id ?? undefined,
      status: run.state,
      turn_id: run.id,
      activity: isV1RunActive(run.state) ? run.state : null,
      error: run.error,
      started_at: (run.started_at ?? run.created_at) / 1000,
      updated_at: run.updated_at / 1000,
      task_summary: task?.spec.brief || undefined,
      latest_reply: task?.result_excerpt || undefined,
      steps: run.steps,
      max_steps: run.max_steps,
    });
  }

  out.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  return out;
}

export function mapV1ApprovalToPendingRequest(approval: V1Approval): PendingRequest {
  const detail = approval.detail || { kind: "permission" };
  const isQuestion = detail.kind === "question";
  const mcp = detail.mcp;
  const reasonParts: string[] = [];
  if (mcp) {
    reasonParts.push(`MCP · ${mcp.server_name} → ${mcp.tool_name}`);
  }
  if (typeof detail.summary === "string" && detail.summary) {
    reasonParts.push(detail.summary);
  } else if (typeof detail.action === "string" && detail.action) {
    reasonParts.push(detail.action);
  }
  if (typeof detail.path === "string" && detail.path) {
    reasonParts.push(detail.path);
  }

  return {
    id: approval.id,
    approval_id: approval.id,
    run_id: approval.run_id,
    call_id: approval.call_id,
    chat_id: approval.chat_id,
    task_id: approval.task_id,
    thread_id: approval.chat_id,
    method: isQuestion ? "item/tool/requestUserInput" : "item/commandExecution/requestApproval",
    detail,
    params: {
      command:
        typeof detail.command === "string"
          ? detail.command
          : typeof detail.tool === "string"
            ? detail.tool
            : mcp
              ? `${mcp.server_name}/${mcp.tool_name}`
              : undefined,
      reason: reasonParts.join(" · ") || undefined,
      questions: isQuestion
        ? [
            {
              id: approval.id,
              header: typeof detail.tool === "string" ? detail.tool : undefined,
              question:
                typeof detail.question === "string"
                  ? detail.question
                  : typeof detail.prompt === "string"
                    ? detail.prompt
                    : typeof detail.summary === "string"
                      ? detail.summary
                      : "",
              options: Array.isArray(detail.options)
                ? detail.options.map((opt) => ({ label: String(opt) }))
                : undefined,
            },
          ]
        : undefined,
    },
  };
}
