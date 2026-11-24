import { desktopBridge, makeRequestId } from "./ipc";
import type {
  V1Approval,
  V1Capabilities,
  V1Chat,
  V1ChatListRow,
  V1ChatSettings,
  V1ExtensionsCatalog,
  V1File,
  V1FileContentResult,
  V1Health,
  V1HttpMethod,
  V1Input,
  V1InputReceipt,
  V1LegacyImportResponse,
  V1McpEntry,
  V1McpImportResponse,
  V1McpOAuthStatus,
  V1McpProbeResult,
  V1McpTransport,
  V1Message,
  V1Model,
  V1ModelCapabilities,
  V1ModelInput,
  V1ModelService,
  V1Plugin,
  V1PluginPreviewResponse,
  V1Project,
  V1ProjectContext,
  V1PromptSummaryView,
  V1Role,
  V1Run,
  V1ServiceDiscoverResponse,
  V1ServiceInput,
  V1Skill,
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
    if (requestId && window.codey?.abort) {
      void window.codey.abort(requestId).catch(() => {});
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

  /* Projects */
  listProjects: () => v1Call<{ projects: V1Project[] }>("GET", "/projects"),
  createProject: (title: string, root: string) =>
    v1Call<V1Project>("POST", "/projects", { title, root }),
  projectContext: (projectId: string, directory?: string) =>
    v1Call<V1ProjectContext>(
      "GET",
      `/projects/${enc(projectId)}/context${qs({ directory })}`
    ),

  /* Chats, Messages, Inputs & Summaries */
  listChats: (params?: {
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
  }) =>
    v1Call<V1Chat>("POST", "/chats", {
      ...(body.title ? { title: body.title } : {}),
      ...(body.project_id ? { project_id: body.project_id } : {}),
      ...(body.settings ? { settings: body.settings } : {}),
    }),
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
    params?: { before?: number; limit?: number },
    signal?: AbortSignal
  ) =>
    v1Call<{ messages: V1Message[] }>(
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
        max_steps: body.max_steps ?? 32,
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
      max_steps: body.max_steps ?? 32,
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
      max_steps: body.max_steps ?? 32,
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
  getSummarySettings: () =>
    v1Call<V1SummarySettings>("GET", "/summary-settings"),
  setSummarySettings: (settings: V1SummarySettings) =>
    v1Call<V1SummarySettings>("PUT", "/summary-settings", settings),

  /* Extensions, MCP OAuth, Roles & Legacy Imports */
  getExtensions: () => v1Call<V1ExtensionsCatalog>("GET", "/extensions"),
  addSkill: (directory: string) =>
    v1Call<V1Skill>("POST", "/extensions/skills", { directory }),
  addMcpServer: (name: string, transport: V1McpTransport) =>
    v1Call<V1McpEntry>("POST", "/extensions/mcp_servers", { name, transport }),
  importMcpServers: (file: string, preview = false) =>
    v1Call<V1McpImportResponse>("POST", "/extensions/mcp_servers/import", {
      file,
      preview,
    }),
  addPlugin: <T extends boolean>(directory: string, preview: T) =>
    v1Call<T extends true ? V1PluginPreviewResponse : V1Plugin>(
      "POST",
      "/extensions/plugins",
      { directory, preview }
    ),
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
    format?: "codey_toml" | "claude";
    model_aliases?: Record<string, string>;
    preview?: boolean;
  }) => v1Call<V1Role>("POST", "/roles/import", body),
  deleteRole: (roleId: string) =>
    v1Call<{ ok: boolean }>("DELETE", `/roles/${enc(roleId)}`),
  importLegacy: (body: {
    file: string;
    kind: "projects" | "models";
    preview?: boolean;
    include_credentials?: boolean;
  }) => v1Call<V1LegacyImportResponse>("POST", "/imports/legacy", body),

  /* Files & SVG */
  listChatFiles: (chatId: string, params?: { cursor?: string; limit?: number }) =>
    v1Call<{ files: V1File[]; next_cursor: string | null }>(
      "GET",
      `/chats/${enc(chatId)}/files${qs(params || {})}`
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

export function hasV1Feature(
  caps: V1Capabilities | null | undefined,
  feature: string
): boolean {
  return Boolean(caps?.features?.includes(feature));
}
