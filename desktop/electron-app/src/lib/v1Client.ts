import { desktopBridge, makeRequestId } from "./ipc";
import type {
  V1AgentArchitectureSettings,
  V1Approval,
  V1CacheGuardSettings,
  V1Capabilities,
  V1Chat,
  V1ChatgptAuthStatus,
  V1ChatgptSyncModelsResponse,
  V1ChatImportFormat,
  V1ChatImportResponse,
  V1ChatListRow,
  V1ChatMode,
  V1ChatSettings,
  V1CoordinatorProfile,
  V1ExtensionsCatalog,
  V1File,
  V1FileContentResult,
  V1GlobalPermissions,
  CommandReviewEvent,
  HistoryPreview,
  HistoryRange,
  HistoryStatus,
  V1Health,
  V1HttpMethod,
  V1Input,
  V1InputReceipt,
  V1IntensitySettingsResponse,
  V1IntensitySettingsUpdate,
  V1LegacyImportResponse,
  V1McpEntry,
  V1McpImportFormat,
  V1McpImportResponse,
  V1McpOAuthStatus,
  V1McpProbeResult,
  V1McpTransport,
  V1Message,
  V1Model,
  V1ModelCapabilities,
  V1ModelInput,
  V1ModelService,
  V1OrchestrationSettings,
  V1OrchestrationSettingsUpdate,
  V1GlobalPermissionPatch,
  V1Plugin,
  V1PluginPreviewResponse,
  V1CodexAgentsMdImport,
  V1PromptInjectionSettings,
  V1PromptInjectionView,
  V1Project,
  V1ProjectHooks,
  V1ProjectContext,
  V1PromptSummaryView,
  V1Role,
  V1Run,
  V1ServiceDiscoverResponse,
  V1ServiceInput,
  V1Wire,
  V1Skill,
  V1SkillImportResponse,
  V1Snapshot,
  V1SummarySettings,
  V1SvgReadResponse,
  V1SvgSaveResponse,
  V1Task,
  V1TaskDetail,
  V1TaskReport,
  V1TaskSpec,
  V1UncertainCall,
} from "../types/protocol";

function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    sp.set(k, String(v));
  }
  const encoded = sp.toString();
  return encoded ? `?${encoded}` : "";
}

function enc(segment: string): string {
  return encodeURIComponent(segment);
}

export async function v1Call<T>(
  method: V1HttpMethod,
  path: string,
  body?: unknown,
  options?: { signal?: AbortSignal; timeout?: number }
): Promise<T> {
  const requestId = options?.signal ? makeRequestId() : undefined;
  if (options?.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const onAbort = () => {
    if (requestId && window.subwake?.abort) {
      void window.subwake.abort(requestId).catch(() => {});
    }
  };
  options?.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await desktopBridge.v1Request<T>(method, path, body, {
      requestId,
      timeout: options?.timeout,
    });
  } catch (error) {
    if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    // Electron already supplies the backend's message after this IPC prefix.
    if (error instanceof Error && error.message.startsWith("Error invoking remote method 'subwake:v1-request': ")) {
      const message = error.message.replace(/^Error invoking remote method 'subwake:v1-request': (?:Error: )?/, "");
      throw Object.assign(new Error(message, { cause: error }), error, { message });
    }
    throw error;
  } finally {
    options?.signal?.removeEventListener("abort", onAbort);
  }
}

export interface ExtensionReference {
  kind: "chat" | "role" | "plugin";
  id: string;
  name: string;
  archived: boolean;
  project?: string | null;
}

export type ExtensionKind = "skills" | "mcp_servers" | "plugins" | "roles";

// A stale confirmation can request a new preview, never a second write.
// Callers leave the review open when the response is still a preview.
async function submitReviewedConfig<T>(preview: boolean, digest: string | undefined,
  request: (review: boolean, expected?: string) => Promise<T>): Promise<T> {
  try {
    return await request(preview, preview ? undefined : digest);
  } catch (reason) {
    if (!preview && digest && String(reason).includes("import source changed")) return request(true);
    throw reason;
  }
}

export const v1Api = {
  /* Core lifecycle */
  health: () => v1Call<V1Health>("GET", "/health", undefined, { timeout: 5000 }),
  capabilities: () => desktopBridge.v1Capabilities(),
  state: (signal?: AbortSignal) =>
    v1Call<V1Snapshot>("GET", "/state", undefined, { signal, timeout: 15000 }),
  updatePermissions: (patch: V1GlobalPermissionPatch) =>
    v1Call<V1GlobalPermissions>("PATCH", "/permissions", patch),
  commandReviews: () => v1Call<{ reviews: CommandReviewEvent[] }>("GET", "/permissions/reviews"),
  getCoordinatorProfile: () =>
    v1Call<V1CoordinatorProfile>("GET", "/coordinator-profile"),
  updateCoordinatorProfile: (name: string) =>
    v1Call<V1CoordinatorProfile>("PUT", "/coordinator-profile", { name }),
  getIntensitySettings: () =>
    v1Call<V1IntensitySettingsResponse>("GET", "/intensity-settings"),
  updateIntensitySettings: (patch: V1IntensitySettingsUpdate) =>
    v1Call<V1IntensitySettingsResponse>("PUT", "/intensity-settings", patch),
  getOrchestrationSettings: () =>
    v1Call<V1OrchestrationSettings>("GET", "/orchestration-settings"),
  updateOrchestrationSettings: (patch: V1OrchestrationSettingsUpdate) =>
    v1Call<V1OrchestrationSettings>("PUT", "/orchestration-settings", patch),
  getAgentArchitecture: (signal?: AbortSignal) =>
    v1Call<V1AgentArchitectureSettings>("GET", "/agent-architecture", undefined, { signal }),
  setAgentArchitecture: (settings: V1AgentArchitectureSettings) =>
    v1Call<V1AgentArchitectureSettings>("PUT", "/agent-architecture", settings),
  getCacheGuardSettings: (signal?: AbortSignal) =>
    v1Call<V1CacheGuardSettings>("GET", "/cache-guard-settings", undefined, { signal }),
  setCacheGuardSettings: (settings: V1CacheGuardSettings) =>
    v1Call<V1CacheGuardSettings>("PUT", "/cache-guard-settings", settings),
  getPromptInjection: (signal?: AbortSignal) =>
    v1Call<V1PromptInjectionView>("GET", "/prompt-injection", undefined, { signal }),
  updatePromptInjection: (settings: V1PromptInjectionSettings) =>
    v1Call<V1PromptInjectionView>("PUT", "/prompt-injection", settings),
  setDeveloperMode: (enabled: boolean) =>
    v1Call<V1PromptInjectionView>("PUT", "/developer-mode", { enabled }),
  importCodexAgentsMd: () =>
    v1Call<V1CodexAgentsMdImport>("POST", "/prompt-injection/import-codex-agents"),

  /* Projects */
  listProjects: () => v1Call<{ projects: V1Project[] }>("GET", "/projects"),
  projectFileMatches: (projectId: string, q: string, chatId?: string, signal?: AbortSignal) =>
    v1Call<{ files: string[]; truncated: boolean }>(
      "GET", `/projects/${enc(projectId)}/file-matches${qs({ q, chat_id: chatId })}`,
      undefined, { signal, timeout: 5000 }
    ),
  removeProject: (id: string, previous_root: string) =>
    v1Call<{ ok: boolean }>("DELETE", `/projects/${enc(id)}`, { previous_root }),
  projectHooks: (id: string, signal?: AbortSignal) =>
    v1Call<V1ProjectHooks>("GET", `/projects/${enc(id)}/hooks`, undefined, { signal }),
  approveProjectHooks: (id: string, revision: string) =>
    v1Call<{ ok: boolean }>("PUT", `/projects/${enc(id)}/hooks`, { revision }),
  revokeProjectHooks: (id: string) =>
    v1Call<{ ok: boolean }>("DELETE", `/projects/${enc(id)}/hooks`),
  relocateProject: (id: string, previous_root: string, root: string) =>
    v1Call<V1Project>("PUT", `/projects/${enc(id)}/root`, { previous_root, root }),
  createProject: (title: string | undefined, root: string) =>
    v1Call<V1Project>("POST", "/projects", { title, root }),
  restoreProject: (restore_id: string, root: string) =>
    v1Call<V1Project>("POST", "/projects", { restore_id, root }),
  projectContext: (projectId: string, directory?: string) =>
    v1Call<V1ProjectContext>(
      "GET",
      `/projects/${enc(projectId)}/context${qs({ directory })}`
    ),

  /* Chats, Messages, Inputs & Summaries */
  listChats: (params?: {
    chat_id?: string;
    mode?: V1ChatMode;
    project?: string;
    unassigned?: boolean;
    search?: string;
    include_matches?: boolean;
    archived?: boolean;
    cursor?: string;
    limit?: number;
  }) =>
    v1Call<{ chats: V1ChatListRow[]; next_cursor: string | null }>(
      "GET",
      `/chats${qs(params || {})}`
    ),
  createChat: (body: {
    request_id?: string;
    title?: string;
    project_id?: string | null;
    settings?: V1ChatSettings;
    mode?: V1ChatMode;
  }) =>
    v1Call<V1Chat>("POST", "/chats" + (body.request_id ? qs({ request_id: body.request_id }) : ""), {
      ...(body.title ? { title: body.title } : {}),
      ...(body.project_id ? { project_id: body.project_id } : {}),
      ...(body.settings ? { settings: body.settings } : {}),
      ...(body.mode === "quick" ? { mode: body.mode } : {}),
    }),
  chatContext: (chatId: string, modelId?: string) =>
    v1Call<{ context_usage?: import("../types/protocol").ContextUsage | null }>(
      "GET", '/chats/' + enc(chatId) + '?include_context=true' + (modelId ? '&context_model=' + enc(modelId) : '')
    ),
  chatRunUsage: (chatId: string, signal?: AbortSignal) =>
    v1Call<{ run_usage?: import("../types/protocol").RunUsage | null }>(
      "GET", `/chats/${enc(chatId)}?include_usage=true`, undefined, { signal }
    ),
  getChat: (chatId: string) => v1Call<V1Chat>("GET", `/chats/${enc(chatId)}`),
  branchChat: (id: string, at_message_seq: number, title: string, expected_history_revision: number) =>
    v1Call<V1Chat>("POST", `/chats/${enc(id)}/fork`,
      { at_message_seq, title, expected_history_revision, as_quick: true }, { timeout: 90000 }),
  patchChat: (
    chatId: string,
    patch: {
      title?: string;
      pinned?: boolean;
      archived?: boolean;
      read_through?: number;
      settings?: V1ChatSettings;
    }
  ) => v1Call<V1Chat>("PATCH", `/chats/${enc(chatId)}`, patch),
  getChatMessages: (
    chatId: string,
    params?: { before?: number; after?: number; limit?: number; include_detail?: boolean },
    signal?: AbortSignal
  ) =>
    v1Call<{ messages: V1Message[]; run_state?: V1ChatListRow["run_state"]; files?: V1File[] }>(
      "GET",
      `/chats/${enc(chatId)}/messages${qs(params || {})}`,
      undefined,
      { signal }
    ),
  historyStatus: (chatId: string) =>
    v1Call<HistoryStatus>("GET", `/chats/${enc(chatId)}/messages/undo`),
  previewHistoryRange: (chatId: string, range: HistoryRange, history_revision: number) =>
    v1Call<HistoryPreview>("POST", `/chats/${enc(chatId)}/messages/delete`,
      { range, history_revision }, { timeout: 30000 }),
  deleteHistoryRange: (chatId: string, range: HistoryRange, preview: HistoryPreview) =>
    v1Call<HistoryStatus>("POST", `/chats/${enc(chatId)}/messages/delete`,
      { range, history_revision: preview.history_revision, confirmation: preview.confirmation }, { timeout: 60000 }),
  undoHistoryRange: (chatId: string, batch_id: number, history_revision: number) =>
    v1Call<HistoryStatus>("POST", `/chats/${enc(chatId)}/messages/undo`,
      { batch_id, history_revision }, { timeout: 60000 }),
  getChatInputs: (
    chatId: string,
    params?: { before?: number; after?: number; limit?: number },
    signal?: AbortSignal
  ) =>
    v1Call<{ inputs: V1InputReceipt[] }>(
      "GET",
      `/chats/${enc(chatId)}/inputs${qs(params || {})}`,
      undefined,
      { signal }
    ),
  getChatRuns: (chatId: string, params?: { before?: number; limit?: number }) =>
    v1Call<{ runs: V1Run[] }>(
      "GET",
      `/chats/${enc(chatId)}/runs${qs(params || {})}`
    ),
  submitRun: (
    chatId: string,
    body: {
      request_id: string;
      input: V1Input;
      model_id?: string | null;
      effort?: string | null;
      max_steps?: number;
    }
  ) =>
    v1Call<V1Run>(
      "POST",
      `/chats/${enc(chatId)}/runs`,
      {
        request_id: body.request_id,
        input: body.input,
        model_id: body.model_id ?? null,
        effort: body.effort ?? null,
        max_steps: body.max_steps,
      },
      { timeout: 30000 }
    ),
  getChatSummary: (chatId: string) =>
    v1Call<V1PromptSummaryView>("GET", `/chats/${enc(chatId)}/summary`),
  refreshChatSummary: (chatId: string) =>
    v1Call<V1PromptSummaryView>("POST", `/chats/${enc(chatId)}/summary`, undefined, {
      timeout: 45000,
    }),

  /* Runs & Recovery */
  getRun: (runId: string) => v1Call<V1Run>("GET", `/runs/${enc(runId)}`),
  modelRetryTicket: (runId: string, signal?: AbortSignal) =>
    v1Call<{ failure_seq: number | null }>("GET", `/runs/${enc(runId)}/retry`, undefined, { signal }),
  retryModelStep: (runId: string, failure_seq: number, model_id: string, effort: string | null) =>
    v1Call<V1Run>("POST", `/runs/${enc(runId)}/retry`, { failure_seq, model_id, effort }),
  steerRun: (runId: string, request_id: string, input: V1Input) =>
    v1Call<V1Run>("POST", `/runs/${enc(runId)}/steer`, { request_id, input }),
  setRunModel: (runId: string, model_id: string, effort?: string | null) =>
    v1Call<V1Run>("PATCH", `/runs/${enc(runId)}/model`, {
      model_id,
      effort: effort ?? null,
    }),
  wakeRun: (runId: string, rest_until?: number | null) =>
    v1Call<V1Run>("POST", `/runs/${enc(runId)}/wake`, { rest_until }),
  cancelRun: (runId: string) =>
    v1Call<V1Run>("POST", `/runs/${enc(runId)}/cancel`),
  getRunRecovery: (runId: string, signal?: AbortSignal) =>
    v1Call<{ calls: V1UncertainCall[] }>("GET", `/runs/${enc(runId)}/recovery`, undefined, { signal }),
  resolveRunRecovery: (runId: string, call_id: string, action: "skip" | "retry") =>
    v1Call<V1Run>("POST", `/runs/${enc(runId)}/recovery`, { call_id, action }),

  /* Tasks & Approvals */
  listTasks: (params?: {
    chat_id?: string;
    state?: string;
    cursor?: string;
    limit?: number;
    include_active?: boolean;
  }) =>
    v1Call<{ tasks: V1Task[]; next_cursor: string | null }>(
      "GET",
      `/tasks${qs(params || {})}`
    ),
  createTask: (chatId: string, spec: V1TaskSpec) =>
    v1Call<V1Task>("POST", `/chats/${enc(chatId)}/tasks`, spec),
  getTaskDetail: (taskId: string, params?: { before?: number; limit?: number }) =>
    v1Call<V1TaskDetail>("GET", `/tasks/${enc(taskId)}${qs(params || {})}`),
  getTaskReports: (taskId: string, params?: { before?: number; limit?: number }, signal?: AbortSignal) =>
    v1Call<{ reports: V1TaskReport[]; next_before: number | null }>(
      "GET", `/tasks/${enc(taskId)}/reports${qs(params || {})}`, undefined, { signal }
    ),
  continueTask: (
    taskId: string,
    body: {
      request_id: string;
      input: V1Input;
      model_id?: string | null;
      effort?: string | null;
      max_steps?: number;
    }
  ) =>
    v1Call<V1Task>("POST", `/tasks/${enc(taskId)}/continue`, {
      request_id: body.request_id,
      input: body.input,
      model_id: body.model_id ?? null,
      effort: body.effort ?? null,
      max_steps: body.max_steps,
    }),
  followUpTask: (
    taskId: string,
    body: {
      request_id: string;
      input: V1Input;
      model_id?: string | null;
      effort?: string | null;
      max_steps?: number;
    }
  ) =>
    v1Call<V1Run>("POST", `/tasks/${enc(taskId)}/follow-up`, {
      request_id: body.request_id,
      input: body.input,
      model_id: body.model_id ?? null,
      effort: body.effort ?? null,
        max_steps: body.max_steps,
    }),
  reviewTask: (taskId: string, expected_run_id: string, note: string) =>
    v1Call<V1Task>("POST", `/tasks/${enc(taskId)}/review`, {
      expected_run_id,
      note,
    }),
  listApprovals: (pending_only = true) =>
    v1Call<{ approvals: V1Approval[] }>(
      "GET",
      `/approvals${qs({ pending_only })}`
    ),
  resolveApproval: (
    approvalId: string,
    body: { decision: "approve"; remember_prefix?: boolean } | { decision: "deny" } | { decision: "answer"; answer: string }
  ) => v1Call<V1Run>("POST", `/approvals/${enc(approvalId)}/resolve`, body),

  /* Models, Services, Capabilities & Summary Settings */
  listModels: () => v1Call<{ models: V1Model[] }>("GET", "/models"),
  createModel: (input: V1ModelInput) => v1Call<V1Model>("POST", "/models", input),
  updateModel: (modelId: string, input: V1ModelInput) =>
    v1Call<V1Model>("PUT", `/models/${enc(modelId)}`, input),
  setModelPaused: (modelId: string, paused: boolean) =>
    v1Call<V1Model>("PUT", `/models/${enc(modelId)}/paused`, { paused }),
  deleteModel: (modelId: string) =>
    v1Call<{ ok: boolean }>("DELETE", `/models/${enc(modelId)}`),
  probeModel: (modelId: string) =>
    v1Call<{ ok: boolean; model_id: string; usage?: unknown }>(
      "POST",
      `/models/${enc(modelId)}/probe`,
      undefined,
      { timeout: 30000 }
    ),
  listModelServices: () =>
    v1Call<{ services: V1ModelService[] }>("GET", "/model-services"),
  createModelService: (input: V1ServiceInput) =>
    v1Call<V1ModelService>("POST", "/model-services", input),
  updateModelService: (serviceId: string, input: V1ServiceInput) =>
    v1Call<V1ModelService>("PUT", `/model-services/${enc(serviceId)}`, input),
  deleteModelService: (serviceId: string) =>
    v1Call<{ ok: boolean }>("DELETE", `/model-services/${enc(serviceId)}`),
  discoverServiceModels: (serviceId: string, wire?: V1Wire) =>
    v1Call<V1ServiceDiscoverResponse>(
      "GET",
      `/model-services/${enc(serviceId)}/discover${wire ? "?wire=" + enc(wire) : ""}`,
      undefined,
      { timeout: 25000 }
    ),
  registerServiceModel: (serviceId: string, input: V1ModelInput) =>
    v1Call<V1Model>("POST", `/model-services/${enc(serviceId)}/models`, input),
  getModelCapabilities: (modelId: string) =>
    v1Call<V1ModelCapabilities>("GET", `/models/${enc(modelId)}/capabilities`),
  probeModelCapabilities: (modelId: string, checks?: string[]) =>
    v1Call<V1ModelCapabilities>(
      "POST",
      `/models/${enc(modelId)}/capabilities/probe`,
      checks && checks.length > 0 ? { checks } : {},
      { timeout: 90000 }
    ),
  setModelCapabilityOverrides: (modelId: string, overrides: Record<string, boolean>) =>
    v1Call<V1ModelCapabilities>("PUT", `/models/${enc(modelId)}/capabilities`, {
      overrides,
    }),
  setDefaultModel: (model_id: string | null) =>
    v1Call<{ model_id: string | null }>("PUT", "/model-preferences/default", { model_id }),
  setModelPreferences: (preferences: (string | null)[]) =>
    v1Call<{ preferences: (string | null)[] }>("PUT", "/model-preferences", { preferences }),
  getSummarySettings: () =>
    v1Call<V1SummarySettings>("GET", "/summary-settings"),
  setSummarySettings: (settings: V1SummarySettings) =>
    v1Call<V1SummarySettings>("PUT", "/summary-settings", settings),

  /* Extensions, MCP OAuth, Roles & Harness Imports */
  skillDocument: (id: string, project?: string) =>
    v1Call<{ body: string }>("GET", `/extensions/skills/${enc(id)}/document${qs({ project })}`),
  getExtensions: () => v1Call<V1ExtensionsCatalog>("GET", "/extensions"),
  addSkill: (directory: string) =>
    v1Call<V1Skill>("POST", "/extensions/skills", { directory }),
  importSkills: (path: string, preview = false, expectedIds?: string[]) =>
    v1Call<V1SkillImportResponse>(
      "POST",
      "/extensions/skills/import",
      { path, preview, ...(expectedIds ? { expected_ids: expectedIds } : {}) },
      { timeout: 60000 }
    ),
  addMcpServer: (name: string, transport: V1McpTransport) =>
    v1Call<V1McpEntry>("POST", "/extensions/mcp_servers", { name, transport }),
  importMcpServers: (
    file: string,
    preview = false,
    format?: V1McpImportFormat | "" | null,
    expectedDigest?: string,
  ) =>
    submitReviewedConfig(preview, expectedDigest, (review, digest) =>
      v1Call<V1McpImportResponse>("POST", "/extensions/mcp_servers/import", {
        file, preview: review,
        ...(digest ? { expected_digest: digest } : {}),
        ...(format ? { format } : {}),
      })),
  importChats: (body: {
    files: string[];
    expected_digests?: string[];
    format?: V1ChatImportFormat | "" | null;
    project_id?: string | null;
    preview?: boolean;
  }) =>
    v1Call<V1ChatImportResponse>(
      "POST",
      "/imports/chats",
      {
        files: body.files,
        ...(body.expected_digests ? { expected_digests: body.expected_digests } : {}),
        ...(body.format ? { format: body.format } : {}),
        ...(body.project_id ? { project_id: body.project_id } : {}),
        preview: Boolean(body.preview),
      },
      { timeout: 90000 }
    ),
  previewPlugin: (directory: string) =>
    v1Call<V1PluginPreviewResponse>("POST", "/extensions/plugins", { directory, preview: true }),
  installPlugin: (directory: string, expectedDigest: string) =>
    v1Call<V1Plugin>("POST", "/extensions/plugins", {
      directory,
      preview: false,
      expected_digest: expectedDigest,
    }),
  extensionUsage: (kind: ExtensionKind, id: string) =>
    v1Call<{ references: ExtensionReference[] }>("GET", `/extensions/${enc(kind)}/${enc(id)}/usage`),
  removeExtension: (kind: "skills" | "mcp_servers" | "plugins", id: string) =>
    v1Call<{ ok: boolean }>("DELETE", `/extensions/${enc(kind)}/${enc(id)}`),
  probeMcpServer: async (serverId: string): Promise<V1McpProbeResult> => {
    type Tool = V1McpProbeResult["tools"][number];
    const response = await v1Call<Omit<V1McpProbeResult, "tools"> & { tools: (Tool | string)[] }>(
      "POST",
      `/extensions/mcp_servers/${enc(serverId)}/probe?details=true`,
      undefined,
      { timeout: 35000 }
    );
    // Earlier v1 backends return only names, even with details requested.
    return {
      ...response,
      tools: response.tools.map((tool) => typeof tool === "string" ? { name: tool } : tool),
    };
  },
  getMcpOAuthStatus: (serverId: string) =>
    v1Call<V1McpOAuthStatus>("GET", `/extensions/mcp_servers/${enc(serverId)}/oauth`),
  startMcpOAuth: (serverId: string) => desktopBridge.v1StartMcpOAuth(serverId),
  cancelPendingMcpOAuth: (serverId: string, pendingUntil: number) =>
    v1Call<V1McpOAuthStatus>("DELETE",
      `/extensions/mcp_servers/${enc(serverId)}/oauth?pending_until=${pendingUntil}`),
  disconnectMcpOAuth: (serverId: string) =>
    v1Call<V1McpOAuthStatus>(
      "DELETE",
      `/extensions/mcp_servers/${enc(serverId)}/oauth`
    ),
  listRoles: () => v1Call<{ roles: V1Role[] }>("GET", "/roles"),
  validateRole: (content: string) =>
    v1Call<{ ok?: boolean; issue?: "syntax" | "fields" | "size"; line?: number }>(
      "POST", "/roles/validate", { content }
    ),
  importRole: (body: {
    file: string;
    format?: "subwake_toml" | "codey_toml" | "claude";
    model_aliases?: Record<string, string>;
    preview?: boolean;
    expected_digest?: string;
  }) => submitReviewedConfig(!!body.preview, body.expected_digest, (review, digest) =>
    v1Call<V1Role>("POST", review ? "/roles/import?with_revision=true" : "/roles/import",
      { ...body, preview: review, expected_digest: digest })),
  deleteRole: (roleId: string) =>
    v1Call<{ ok: boolean }>("DELETE", `/roles/${enc(roleId)}`),
  importLegacy: (body: {
    file: string;
    kind: "projects" | "models";
    preview?: boolean;
    expected_digest?: string;
  }) => submitReviewedConfig(!!body.preview, body.expected_digest, (review, digest) =>
    v1Call<V1LegacyImportResponse>("POST", "/imports/legacy", {
      file: body.file, kind: body.kind, preview: review, ...(digest ? { expected_digest: digest } : {}),
    })),

  /* Sign in with ChatGPT and plan usage */
  getChatgptAuth: () =>
    v1Call<V1ChatgptAuthStatus>("GET", "/auth/chatgpt"),
  startChatgptLogin: () => desktopBridge.v1StartChatgptLogin(),
  cancelChatgptLogin: () =>
    v1Call<{ ok: boolean }>("POST", "/auth/chatgpt/login/cancel", {}),
  syncChatgptModels: () =>
    v1Call<V1ChatgptSyncModelsResponse>(
      "POST",
      "/auth/chatgpt/models/sync",
      {},
      { timeout: 90000 }
    ),
  activateChatgptAccount: (accountRowId: string) =>
    v1Call<{
      ok: boolean;
      active_account_id: string;
      model_count: number;
    }>(
      "POST",
      `/auth/chatgpt/accounts/${enc(accountRowId)}/activate`,
      {},
      { timeout: 90000 }
    ),
  resumeChatgptAccount: (accountRowId: string) =>
    v1Call<{ ok: boolean }>(
      "POST",
      '/auth/chatgpt/accounts/' + enc(accountRowId) + '/resume',
      {},
      { timeout: 45000 }
    ),
  removeChatgptAccount: (accountRowId: string) =>
    v1Call<{ ok: boolean; revoked: boolean }>(
      "DELETE",
      `/auth/chatgpt/accounts/${enc(accountRowId)}`, undefined, { timeout: 45000 }
    ),
  disconnectChatgpt: () =>
    v1Call<{ ok: boolean; revoked: boolean }>("DELETE", "/auth/chatgpt", undefined, { timeout: 45000 }),

  /* Files & SVG */
  listChatFiles: (chatId: string, params?: { cursor?: string; limit?: number }, signal?: AbortSignal) =>
    v1Call<{ files: V1File[]; next_cursor: string | null }>(
      "GET",
      `/chats/${enc(chatId)}/files${qs(params || {})}`,
      undefined,
      { signal }
    ),
  uploadChatFile: (chatId: string, name: string, data_base64: string) =>
    v1Call<V1File>(
      "POST",
      `/chats/${enc(chatId)}/files`,
      { name, data_base64 },
      { timeout: 45000 }
    ),
  uploadLocalFile: (chatId: string, filePath: string) =>
    desktopBridge.v1UploadLocalFile(chatId, filePath),
  registerWorkspaceFile: (chatId: string, path: string) =>
    v1Call<V1File>("POST", `/chats/${enc(chatId)}/workspace-file`, { path }),
  getFileMeta: (fileId: string) => v1Call<V1File>("GET", `/files/${enc(fileId)}`),
  readFileContent: (fileId: string, previewOnly = false): Promise<V1FileContentResult> =>
    desktopBridge.v1FileContent(fileId, previewOnly),
  openFile: (fileId: string, reveal = false, workspaceRoot?: string | null) =>
    desktopBridge.v1OpenFile({ fileId, reveal, workspaceRoot }),
  readSvg: (fileId: string, revision?: string) =>
    v1Call<V1SvgReadResponse>(
      "GET",
      `/files/${enc(fileId)}/svg${qs({ revision })}`
    ),
  saveSvg: (fileId: string, revision: string, text: string) =>
    v1Call<V1SvgSaveResponse>(
      "PUT",
      `/files/${enc(fileId)}/svg`,
      { revision, text },
      { timeout: 30000 }
    ),
};

async function allPagesBefore<T extends { seq: number }>(
  fetchPage: (before?: number) => Promise<T[]>
): Promise<T[]> {
  const pages: T[][] = [];
  let before: number | undefined;
  while (true) {
    const page = await fetchPage(before);
    if (!page.length) break;
    const oldest = page[0].seq;
    if (before !== undefined && oldest >= before) throw new Error("Invalid history cursor");
    pages.push(page);
    before = oldest;
    if (page.length < 200) break;
  }
  return pages.reverse().flat();
}

export async function loadChatExport(chatId: string, signal?: AbortSignal) {
  async function loadFiles() {
    const files = new Map<string, V1File>();
    let cursor: string | undefined;
    do {
      const page = await v1Api.listChatFiles(chatId, { cursor, limit: 200 }, signal);
      for (const file of page.files) files.set(file.id, file);
      if (page.next_cursor && page.next_cursor === cursor) throw new Error("Invalid file cursor");
      cursor = page.next_cursor || undefined;
    } while (cursor);
    return files;
  }
  const [messages, inputs, filesById] = await Promise.all([
    allPagesBefore(async (before) => (await v1Api.getChatMessages(chatId, { before, limit: 200 }, signal)).messages),
    allPagesBefore(async (before) => (await v1Api.getChatInputs(chatId, { before, limit: 200 }, signal)).inputs),
    loadFiles(),
  ]);
  return { chatId, messages, inputs, filesById };
}

export function hasV1Feature(
  caps: V1Capabilities | null | undefined,
  feature: string
): boolean {
  return Boolean(caps?.features?.includes(feature));
}
