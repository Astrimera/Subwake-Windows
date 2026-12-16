import { desktopBridge, makeRequestId } from "./ipc";
import type {
  V1AgentArchitectureSettings,
  V1Approval,
  V1Capabilities,
  V1Chat,
  V1ChatgptAuthStatus,
  V1ChatgptImportResponse,
  V1ChatgptQuota,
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
  V1Project,
  V1ProjectHooks,
  V1ProjectContext,
  V1PromptSummaryView,
  V1Role,
  V1Run,
  V1ServiceDiscoverResponse,
  V1ServiceInput,
  V1Skill,
  V1SkillImportResponse,
  V1Snapshot,
  V1SummarySettings,
  V1SvgReadResponse,
  V1SvgSaveResponse,
  V1Task,
  V1TaskDetail,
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
  } finally {
    options?.signal?.removeEventListener("abort", onAbort);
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

  /* Projects */
  listProjects: () => v1Call<{ projects: V1Project[] }>("GET", "/projects"),
  removeProject: (id: string, previous_root: string) =>
    v1Call<{ ok: boolean }>("DELETE", `/projects/${enc(id)}`, { previous_root }),
  projectHooks: (id: string, signal?: AbortSignal) =>
    v1Call<V1ProjectHooks>("GET", `/projects/${enc(id)}/hooks`, undefined, { signal }),
  approveProjectHooks: (id: string, revision: string) =>
    v1Call<{ ok: boolean }>("PUT", `/projects/${enc(id)}/hooks`, { revision }),
  revokeProjectHooks: (id: string) =>
    v1Call<{ ok: boolean }>("DELETE", `/projects/${enc(id)}/hooks`),
  createProject: (title: string, root: string) =>
    v1Call<V1Project>("POST", "/projects", { title, root }),
  projectContext: (projectId: string, directory?: string) =>
    v1Call<V1ProjectContext>(
      "GET",
      `/projects/${enc(projectId)}/context${qs({ directory })}`
    ),

  /* Chats, Messages, Inputs & Summaries */
  listChats: (params?: {
    mode?: V1ChatMode;
    project?: string;
    search?: string;
    archived?: boolean;
    cursor?: string;
    limit?: number;
  }) =>
    v1Call<{ chats: V1ChatListRow[]; next_cursor: string | null }>(
      "GET",
      `/chats${qs(params || {})}`
    ),
  createChat: (body: {
    title?: string;
    project_id?: string | null;
    settings?: V1ChatSettings;
    mode?: V1ChatMode;
  }) =>
    v1Call<V1Chat>("POST", "/chats", {
      ...(body.title ? { title: body.title } : {}),
      ...(body.project_id ? { project_id: body.project_id } : {}),
      ...(body.settings ? { settings: body.settings } : {}),
      ...(body.mode === "quick" ? { mode: body.mode } : {}),
    }),
  chatContext: (chatId: string) =>
    v1Call<{ context_usage?: import("../types/protocol").ContextUsage | null }>(
      "GET", '/chats/' + enc(chatId) + '?include_context=true'
    ),
  getChat: (chatId: string) => v1Call<V1Chat>("GET", `/chats/${enc(chatId)}`),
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
    params?: { before?: number; limit?: number; include_detail?: boolean },
    signal?: AbortSignal
  ) =>
    v1Call<{ messages: V1Message[]; run_state?: V1ChatListRow["run_state"]; files?: V1File[] }>(
      "GET",
      `/chats/${enc(chatId)}/messages${qs(params || {})}`,
      undefined,
      { signal }
    ),
  getChatInputs: (
    chatId: string,
    params?: { before?: number; limit?: number },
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
  steerRun: (runId: string, request_id: string, input: V1Input) =>
    v1Call<V1Run>("POST", `/runs/${enc(runId)}/steer`, { request_id, input }),
  setRunModel: (runId: string, model_id: string, effort?: string | null) =>
    v1Call<V1Run>("PATCH", `/runs/${enc(runId)}/model`, {
      model_id,
      effort: effort ?? null,
    }),
  cancelRun: (runId: string) =>
    v1Call<V1Run>("POST", `/runs/${enc(runId)}/cancel`),
  getRunRecovery: (runId: string) =>
    v1Call<{ calls: V1UncertainCall[] }>("GET", `/runs/${enc(runId)}/recovery`),
  resolveRunRecovery: (runId: string, call_id: string, action: "skip" | "retry") =>
    v1Call<V1Run>("POST", `/runs/${enc(runId)}/recovery`, { call_id, action }),

  /* Tasks & Approvals */
  listTasks: (params?: {
    chat_id?: string;
    state?: string;
    cursor?: string;
    limit?: number;
  }) =>
    v1Call<{ tasks: V1Task[]; next_cursor: string | null }>(
      "GET",
      `/tasks${qs(params || {})}`
    ),
  createTask: (chatId: string, spec: V1TaskSpec) =>
    v1Call<V1Task>("POST", `/chats/${enc(chatId)}/tasks`, spec),
  getTaskDetail: (taskId: string, params?: { before?: number; limit?: number }) =>
    v1Call<V1TaskDetail>("GET", `/tasks/${enc(taskId)}${qs(params || {})}`),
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
    v1Call<V1Run>("POST", `/tasks/${enc(taskId)}/continue`, {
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
    body: { decision: "approve" } | { decision: "deny" } | { decision: "answer"; answer: string }
  ) => v1Call<V1Run>("POST", `/approvals/${enc(approvalId)}/resolve`, body),

  /* Models, Services, Capabilities & Summary Settings */
  listModels: () => v1Call<{ models: V1Model[] }>("GET", "/models"),
  createModel: (input: V1ModelInput) => v1Call<V1Model>("POST", "/models", input),
  updateModel: (modelId: string, input: V1ModelInput) =>
    v1Call<V1Model>("PUT", `/models/${enc(modelId)}`, input),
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
  discoverServiceModels: (serviceId: string) =>
    v1Call<V1ServiceDiscoverResponse>(
      "GET",
      `/model-services/${enc(serviceId)}/discover`,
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
  importSkills: (path: string, preview = false) =>
    v1Call<V1SkillImportResponse>(
      "POST",
      "/extensions/skills/import",
      { path, preview },
      { timeout: 60000 }
    ),
  addMcpServer: (name: string, transport: V1McpTransport) =>
    v1Call<V1McpEntry>("POST", "/extensions/mcp_servers", { name, transport }),
  importMcpServers: (
    file: string,
    preview = false,
    format?: V1McpImportFormat | "" | null
  ) =>
    v1Call<V1McpImportResponse>("POST", "/extensions/mcp_servers/import", {
      file,
      preview,
      ...(format ? { format } : {}),
    }),
  importChats: (body: {
    files: string[];
    format?: V1ChatImportFormat | "" | null;
    project_id?: string | null;
    preview?: boolean;
  }) =>
    v1Call<V1ChatImportResponse>(
      "POST",
      "/imports/chats",
      {
        files: body.files,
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
  removeExtension: (kind: "skills" | "mcp_servers" | "plugins", id: string) =>
    v1Call<{ ok: boolean }>("DELETE", `/extensions/${enc(kind)}/${enc(id)}`),
  probeMcpServer: (serverId: string) =>
    v1Call<V1McpProbeResult>(
      "POST",
      `/extensions/mcp_servers/${enc(serverId)}/probe`,
      undefined,
      { timeout: 30000 }
    ),
  getMcpOAuthStatus: (serverId: string) =>
    v1Call<V1McpOAuthStatus>("GET", `/extensions/mcp_servers/${enc(serverId)}/oauth`),
  startMcpOAuth: (serverId: string) => desktopBridge.v1StartMcpOAuth(serverId),
  disconnectMcpOAuth: (serverId: string) =>
    v1Call<V1McpOAuthStatus>(
      "DELETE",
      `/extensions/mcp_servers/${enc(serverId)}/oauth`
    ),
  listRoles: () => v1Call<{ roles: V1Role[] }>("GET", "/roles"),
  importRole: (body: {
    file: string;
    format?: "subwake_toml" | "codey_toml" | "claude";
    model_aliases?: Record<string, string>;
    preview?: boolean;
  }) => v1Call<V1Role>("POST", "/roles/import", body),
  deleteRole: (roleId: string) =>
    v1Call<{ ok: boolean }>("DELETE", `/roles/${enc(roleId)}`),
  importLegacy: (body: {
    file: string;
    kind: "projects" | "models";
    preview?: boolean;
  }) => v1Call<V1LegacyImportResponse>("POST", "/imports/legacy", body),

  /* Native ChatGPT Subscription Auth, Codex Import & Quota */
  getChatgptAuth: () =>
    v1Call<V1ChatgptAuthStatus>("GET", "/auth/chatgpt"),
  startChatgptLogin: () => desktopBridge.v1StartChatgptLogin(),
  cancelChatgptLogin: () =>
    v1Call<{ ok: boolean }>("POST", "/auth/chatgpt/login/cancel", {}),
  importCodexAuth: (body?: { path?: string; sync_models?: boolean }) =>
    v1Call<V1ChatgptImportResponse>(
      "POST",
      "/auth/chatgpt/import-codex",
      body || {},
      { timeout: 30000 }
    ),
  syncChatgptModels: () =>
    v1Call<V1ChatgptSyncModelsResponse>(
      "POST",
      "/auth/chatgpt/models/sync",
      {},
      { timeout: 30000 }
    ),
  refreshChatgptQuota: () =>
    v1Call<{ quota: V1ChatgptQuota }>(
      "POST",
      "/auth/chatgpt/quota",
      {},
      { timeout: 25000 }
    ),
  activateChatgptAccount: (accountRowId: string) =>
    v1Call<{
      ok: boolean;
      active_account_id: string;
      models_synced?: number;
      quota?: V1ChatgptQuota | null;
    }>(
      "POST",
      `/auth/chatgpt/accounts/${enc(accountRowId)}/activate`,
      {},
      { timeout: 30000 }
    ),
  refreshChatgptAccountQuota: (accountRowId: string) =>
    v1Call<{ quota: V1ChatgptQuota }>(
      "POST",
      `/auth/chatgpt/accounts/${enc(accountRowId)}/quota`,
      {},
      { timeout: 25000 }
    ),
  removeChatgptAccount: (accountRowId: string) =>
    v1Call<{ ok: boolean; connected: boolean; active_account_id: string | null }>(
      "DELETE",
      `/auth/chatgpt/accounts/${enc(accountRowId)}`
    ),
  disconnectChatgpt: () =>
    v1Call<{ ok: boolean }>("DELETE", "/auth/chatgpt"),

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
  readFileContent: (fileId: string): Promise<V1FileContentResult> =>
    desktopBridge.v1FileContent(fileId),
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
