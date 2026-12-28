import type {
  AccountsState,
  AddApiAccountInput,
  AutomationItem,
  AutomationRunRecord,
  AutomationSchedule,
  BuiltinBrowserRevealPayload,
  BuiltinBrowserStatus,
  BuiltinBrowserViewportRect,
  CodexRawConfigFile,
  DesktopPluginComponent,
  SubwakeAgentRoleEntry,
  SubwakeDesktopBridge,
  TrayStatusInfo,
  DesktopNotificationClickPayload,
  DesktopNotificationPayload,
  DesktopPreferences,
  DesktopUpdatePreferences,
  DesktopUpdateStatus,
  GitActionResult,
  GitBranchInfo,
  GitDiffResponse,
  GitStatusResponse,
  ManagedAccount,
  V1Capabilities,
  V1Event,
  V1File,
  V1FileContentResult,
  V1HttpMethod,
  V1StreamStatusPayload,
  WorkspaceLaunchResult,
  SaveAttachmentResult,
} from "../types/protocol";

function getBridge(): SubwakeDesktopBridge {
  if (!window.subwake) {
    throw new Error("Subwake Electron bridge unavailable");
  }
  return window.subwake;
}

export function hasDesktopBridge(): boolean {
  return typeof window !== "undefined" && Boolean(window.subwake);
}

export function makeRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "req-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

export async function apiRequest<T = unknown>(
  path: string,
  body?: unknown,
  options?: { signal?: AbortSignal; timeout?: number; target?: "coordinator" | "runtime" }
): Promise<T> {
  const bridge = getBridge();
  const requestId = options?.signal ? makeRequestId() : undefined;
  const onAbort = () => {
    if (requestId) {
      void bridge.abort(requestId).catch(() => {});
    }
  };
  if (options?.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  options?.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await bridge.request<T>(path, body, {
      requestId,
      timeout: options?.timeout,
      target: options?.target,
    });
  } finally {
    options?.signal?.removeEventListener("abort", onAbort);
  }
}

export function decodeBase64Utf8(base64: string): string {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return "";
  }
}

// A kept-alive workspace has multiple independently mounted event consumers.
// Cross Electron's context bridge once per event and detach on last unmount.
function sharedSubscription<T>(attach: (emit: (event: T) => void) => (() => void) | undefined) {
  const subscribers = new Set<(event: T) => void>();
  let detach: (() => void) | undefined;
  return (listener: (event: T) => void) => {
    // Two components may subscribe the same callback with separate lifetimes.
    const subscriber = (event: T) => listener(event);
    if (!detach) {
      detach = attach(event => {
        for (const notify of Array.from(subscribers)) {
          if (!subscribers.has(notify)) continue;
          try {
            notify(event);
          } catch (error) {
            // One faulty panel must not interrupt delivery to other panels.
            console.error("Subwake event subscriber failed", error);
          }
        }
      });
      if (!detach) return () => {};
    }
    subscribers.add(subscriber);
    return () => {
      if (!subscribers.delete(subscriber) || subscribers.size) return;
      const stop = detach;
      detach = undefined;
      stop?.();
    };
  };
}

export const desktopBridge = {
  pickFolder: () => getBridge().pickFolder(),
  pickFiles: (options?: {
    multiple?: boolean;
    title?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) => getBridge().pickFiles(options),
  listProjects: () => getBridge().listProjects(),
  saveProjects: (projects: Parameters<SubwakeDesktopBridge["saveProjects"]>[0]) =>
    getBridge().saveProjects(projects),
  openPathSafe: (targetPath: string, revealOnly = false) =>
    getBridge().openPathSafe(targetPath, revealOnly),
  inspectLocalPaths: (
    paths: string[],
    options?: {
      includeThumbnails?: boolean;
      includeChildren?: boolean;
      maxChildren?: number;
    }
  ) =>
    getBridge().inspectLocalPaths
      ? getBridge().inspectLocalPaths!(paths, options)
      : Promise.resolve([]),
  previewLocalFile: (targetPath: string) =>
    getBridge().previewLocalFile
      ? getBridge().previewLocalFile!(targetPath)
      : Promise.reject(new Error("Local file preview is unavailable")),
  startFileDrag: (targetPath: string) => {
    getBridge().startFileDrag?.(targetPath);
  },
  getPathForFile: (file: File): string => {
    if (!hasDesktopBridge()) return "";
    try {
      return getBridge().getPathForFile?.(file) || "";
    } catch {
      return "";
    }
  },
  openExternal: (url: string) => getBridge().openExternal(url),
  openChatgptUsage: () => getBridge().openExternal("https://chatgpt.com/settings/usage"),
  windowAction: (action: "minimize" | "maximize" | "close" | "getState") =>
    getBridge().windowAction(action),
  onWindowState: (listener: Parameters<SubwakeDesktopBridge["onWindowState"]>[0]) =>
    getBridge().onWindowState(listener),
  onMenuCommand: (listener: Parameters<SubwakeDesktopBridge["onMenuCommand"]>[0]) =>
    getBridge().onMenuCommand(listener),
  ensureBackend: () => getBridge().ensureBackend(),
  listAgentRoles: (projectCwd?: string | null): Promise<SubwakeAgentRoleEntry[]> =>
    getBridge().listAgentRoles(projectCwd),
  saveAgentRole: (input: {
    scope: "user" | "project";
    fileName: string;
    content: string;
    expectedRevision?: string;
    projectCwd?: string | null;
  }): Promise<SubwakeAgentRoleEntry> => getBridge().saveAgentRole(input),
  deleteAgentRole: (targetPath: string, expectedRevision: string): Promise<{ ok: boolean }> =>
    getBridge().deleteAgentRole(targetPath, expectedRevision),
  setTraySettings: (opts: { closeToTray?: boolean }) =>
    getBridge().setTraySettings
      ? getBridge().setTraySettings!(opts)
      : Promise.resolve({ ok: false, closeToTray: true }),
  getTraySettings: () =>
    getBridge().getTraySettings
      ? getBridge().getTraySettings!()
      : Promise.resolve({ closeToTray: true }),
  getUpdateStatus: () => getBridge().getUpdateStatus?.() ?? Promise.resolve(null),
  checkForUpdate: () => getBridge().checkForUpdate?.() ?? Promise.reject(new Error("Update check unavailable")),
  setUpdatePreferences: (patch: Partial<DesktopUpdatePreferences>) =>
    getBridge().setUpdatePreferences?.(patch),
  installUpdate: () => getBridge().installUpdate?.(),
  onUpdateStatus: (listener: (status: DesktopUpdateStatus) => void) =>
    getBridge().onUpdateStatus?.(listener) ?? (() => {}),
  getDesktopPreferences: (): Promise<DesktopPreferences> =>
    getBridge().getDesktopPreferences
      ? getBridge().getDesktopPreferences!()
      : Promise.resolve({ closeToTray: true, notificationsEnabled: true, notificationPreviews: true }),
  setDesktopPreferences: (patch: Partial<DesktopPreferences>): Promise<DesktopPreferences> =>
    getBridge().setDesktopPreferences
      ? getBridge().setDesktopPreferences!(patch)
      : Promise.resolve({
          closeToTray: patch.closeToTray !== false,
          notificationsEnabled: patch.notificationsEnabled !== false,
          notificationPreviews: patch.notificationPreviews !== false,
        }),
  sendNotification: (payload: DesktopNotificationPayload): Promise<{ ok: boolean }> =>
    getBridge().sendNotification
      ? getBridge().sendNotification!(payload)
      : Promise.resolve({ ok: false }),
  onNotificationClick: (listener: (payload: DesktopNotificationClickPayload) => void) =>
    getBridge().onNotificationClick
      ? getBridge().onNotificationClick!(listener)
      : () => {},
  gitStatus: (cwd: string): Promise<GitStatusResponse> =>
    getBridge().gitStatus
      ? getBridge().gitStatus!(cwd)
      : Promise.resolve({
          isRepo: false,
          cwd,
          branch: null,
          upstream: null,
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          untracked: [],
          totalCount: 0,
        }),
  gitDiff: (
    cwd: string,
    filePath?: string | null,
    staged = false
  ): Promise<GitDiffResponse> =>
    getBridge().gitDiff
      ? getBridge().gitDiff!(cwd, filePath, staged)
      : Promise.resolve({ diff: "", truncated: false }),
  gitStage: (cwd: string, paths?: string[], all = false): Promise<GitActionResult> =>
    getBridge().gitStage
      ? getBridge().gitStage!(cwd, paths, all)
      : Promise.resolve({ ok: false, error: "Unavailable" }),
  gitUnstage: (cwd: string, paths?: string[], all = false): Promise<GitActionResult> =>
    getBridge().gitUnstage
      ? getBridge().gitUnstage!(cwd, paths, all)
      : Promise.resolve({ ok: false, error: "Unavailable" }),
  gitDiscard: (cwd: string, filePath: string, untracked = false): Promise<GitActionResult> =>
    getBridge().gitDiscard
      ? getBridge().gitDiscard!(cwd, filePath, untracked)
      : Promise.resolve({ ok: false, error: "Unavailable" }),
  gitBranches: (cwd: string): Promise<{ branches: GitBranchInfo[] }> =>
    getBridge().gitBranches
      ? getBridge().gitBranches!(cwd)
      : Promise.resolve({ branches: [] }),
  gitSwitchBranch: (cwd: string, branch: string, create = false): Promise<GitActionResult> =>
    getBridge().gitSwitchBranch
      ? getBridge().gitSwitchBranch!(cwd, branch, create)
      : Promise.resolve({ ok: false, error: "Unavailable" }),
  gitCommit: (cwd: string, message: string, expectedStaged: GitStatusResponse["staged"], confirmedTree?: string): Promise<GitActionResult> =>
    getBridge().gitCommit
      ? getBridge().gitCommit!(cwd, message, expectedStaged, confirmedTree)
      : Promise.resolve({ ok: false, error: "Unavailable" }),
  readCodexConfig: (): Promise<CodexRawConfigFile> =>
    getBridge().readCodexConfig
      ? getBridge().readCodexConfig!()
      : Promise.resolve({ path: "", exists: false, content: "", revision: "missing" }),
  saveCodexConfig: (content: string, revision: string): Promise<{ ok: boolean; path: string; revision: string }> =>
    getBridge().saveCodexConfig
      ? getBridge().saveCodexConfig!(content, revision)
      : Promise.reject(new Error("Config editor unavailable")),
  setTrayStatus: (info: TrayStatusInfo): Promise<{ ok: boolean }> =>
    getBridge().setTrayStatus
      ? getBridge().setTrayStatus!(info)
      : Promise.resolve({ ok: false }),
  openInApp: (
    cwd: string,
    target: "terminal" | "vscode" | "cursor" | "explorer"
  ): Promise<WorkspaceLaunchResult> =>
    getBridge().openInApp
      ? getBridge().openInApp!(cwd, target)
      : Promise.resolve({ ok: false, error: "Unavailable" }),
  saveMarkdownFile: (
    defaultName: string,
    content: string
  ): Promise<{ canceled: boolean; path?: string }> =>
    getBridge().saveMarkdownFile
      ? getBridge().saveMarkdownFile!(defaultName, content)
      : Promise.resolve({ canceled: true }),
  saveSvgCopy: (name: string, content: string) => {
    const save = getBridge().saveSvgCopy;
    if (!save) return Promise.reject(new Error("Saving an SVG copy is unavailable"));
    return save(name, content);
  },
  saveFollowupsFile: (defaultName: string, content: string): Promise<{ canceled: boolean; path?: string }> =>
    getBridge().saveFollowupsFile
      ? getBridge().saveFollowupsFile!(defaultName, content)
      : Promise.reject(new Error("Follow-up export unavailable")),
  listAutomations: (): Promise<AutomationItem[]> =>
    getBridge().listAutomations ? getBridge().listAutomations!() : Promise.resolve([]),
  saveAutomation: (
    item: Partial<AutomationItem> & {
      name: string;
      cwd: string;
      prompt: string;
      schedule: AutomationSchedule;
    }
  ): Promise<AutomationItem> => {
    if (!getBridge().saveAutomation) {
      return Promise.reject(new Error("Automations API unavailable"));
    }
    return getBridge().saveAutomation!(item);
  },
  setAutomationEnabled: (id: string, enabled: boolean): Promise<AutomationItem> =>
    getBridge().setAutomationEnabled
      ? getBridge().setAutomationEnabled!(id, enabled)
      : Promise.reject(new Error("Automations API unavailable")),
  deleteAutomation: (id: string): Promise<{ ok: boolean }> =>
    getBridge().deleteAutomation
      ? getBridge().deleteAutomation!(id)
      : Promise.resolve({ ok: false }),
  runAutomationNow: (
    id: string
  ): Promise<{ ok: boolean; run?: AutomationRunRecord; error?: string }> =>
    getBridge().runAutomationNow
      ? getBridge().runAutomationNow!(id)
      : Promise.resolve({ ok: false, error: "Automations API unavailable" }),
  onAutomationsUpdated: (listener: (items: AutomationItem[]) => void) =>
    getBridge().onAutomationsUpdated
      ? getBridge().onAutomationsUpdated!(listener)
      : () => {},
  listAccounts: (): Promise<AccountsState> =>
    getBridge().listAccounts
      ? getBridge().listAccounts!()
      : Promise.resolve({
          autoManage: true,
          failoverThresholdPct: 98,
          activeChatgptAccountId: null,
          pendingChatgptAdd: false,
          lastAutoSwitch: null,
          accounts: [],
        }),
  addApiAccount: (
    input: AddApiAccountInput
  ): Promise<{ ok: boolean; account?: ManagedAccount; state: AccountsState }> =>
    getBridge().addApiAccount
      ? getBridge().addApiAccount!(input)
      : Promise.reject(new Error("Account manager unavailable")),
  updateAccount: (
    id: string,
    patch: { label?: string; enabled?: boolean }
  ): Promise<AccountsState> =>
    getBridge().updateAccount
      ? getBridge().updateAccount!(id, patch)
      : Promise.reject(new Error("Account manager unavailable")),
  removeAccount: (id: string, deleteModels = false): Promise<AccountsState> =>
    getBridge().removeAccount
      ? getBridge().removeAccount!(id, deleteModels)
      : Promise.reject(new Error("Account manager unavailable")),
  reorderAccounts: (orderedIds: string[]): Promise<AccountsState> =>
    getBridge().reorderAccounts
      ? getBridge().reorderAccounts!(orderedIds)
      : Promise.reject(new Error("Account manager unavailable")),
  activateAccount: (id: string): Promise<AccountsState> =>
    getBridge().activateAccount
      ? getBridge().activateAccount!(id)
      : Promise.reject(new Error("Account manager unavailable")),
  setAccountsAutoManage: (opts: {
    autoManage?: boolean;
    failoverThresholdPct?: number;
  }): Promise<AccountsState> =>
    getBridge().setAccountsAutoManage
      ? getBridge().setAccountsAutoManage!(opts)
      : Promise.reject(new Error("Account manager unavailable")),
  syncAccounts: (opts?: { checkFailover?: boolean }): Promise<AccountsState> =>
    getBridge().syncAccounts
      ? getBridge().syncAccounts!(opts)
      : Promise.reject(new Error("Account manager unavailable")),
  onAccountsUpdated: (listener: (state: AccountsState) => void) =>
    getBridge().onAccountsUpdated
      ? getBridge().onAccountsUpdated!(listener)
      : () => {},
  // Subwake Rust Backend v1 IPC
  v1Request: <T = unknown>(
    method: V1HttpMethod,
    path: string,
    body?: unknown,
    options?: { requestId?: string; timeout?: number }
  ): Promise<T> => {
    const fn = getBridge().v1Request;
    if (!fn) {
      return Promise.reject(new Error("Subwake v1 backend bridge unavailable"));
    }
    return fn<T>(method, path, body, options);
  },
  v1Capabilities: (): Promise<V1Capabilities> =>
    getBridge().v1Capabilities
      ? getBridge().v1Capabilities!()
      : Promise.resolve({ api_version: 1, features: [], mcp_versions: [] }),
  v1FileContent: (fileId: string, previewOnly = false): Promise<V1FileContentResult> => {
    const fn = getBridge().v1FileContent;
    if (!fn) return Promise.reject(new Error("Subwake v1 file bridge unavailable"));
    return fn(fileId, previewOnly);
  },
  v1SaveFile: (fileId: string): Promise<SaveAttachmentResult> => {
    const fn = getBridge().v1SaveFile;
    if (!fn) return Promise.reject(new Error("Attachment saving unavailable"));
    return fn(fileId);
  },
  v1OpenFile: (opts: {
    fileId: string;
    reveal?: boolean;
    workspaceRoot?: string | null;
  }): Promise<{ ok: boolean; revealed?: boolean; opened?: boolean; path?: string }> => {
    const fn = getBridge().v1OpenFile;
    if (!fn) return Promise.reject(new Error("Subwake v1 file open bridge unavailable"));
    return fn(opts);
  },
  v1UploadLocalFile: (chatId: string, filePath: string): Promise<V1File> => {
    const fn = getBridge().v1UploadLocalFile;
    if (!fn) return Promise.reject(new Error("Subwake v1 upload bridge unavailable"));
    return fn(chatId, filePath);
  },
  listDesktopPlugins: (): Promise<DesktopPluginComponent[]> =>
    getBridge().listDesktopPlugins ? getBridge().listDesktopPlugins!() : Promise.resolve([]),
  setDesktopPluginEnabled: (id: string, enabled: boolean, snapshot: string): Promise<DesktopPluginComponent> => {
    const fn = getBridge().setDesktopPluginEnabled;
    if (!fn) return Promise.reject(new Error("Desktop plugins are unavailable"));
    return fn(id, enabled, snapshot);
  },
  runDesktopPluginAction: (id: string, action: string): Promise<DesktopPluginComponent> => {
    const fn = getBridge().runDesktopPluginAction;
    if (!fn) return Promise.reject(new Error("Desktop plugins are unavailable"));
    return fn(id, action);
  },
  onDesktopPluginsChanged: (listener: () => void): (() => void) =>
    getBridge().onDesktopPluginsChanged ? getBridge().onDesktopPluginsChanged!(listener) : () => {},
  v1StreamStart: (afterSeq?: number): Promise<{ ok: boolean; cursor: number }> =>
    getBridge().v1StreamStart
      ? getBridge().v1StreamStart!(afterSeq)
      : Promise.resolve({ ok: false, cursor: afterSeq || 0 }),
  v1StreamStop: (): Promise<{ ok: boolean }> =>
    getBridge().v1StreamStop ? getBridge().v1StreamStop!() : Promise.resolve({ ok: true }),
  onV1Event: sharedSubscription<V1Event>(emit => getBridge().onV1Event?.(emit)),
  onV1StreamStatus: sharedSubscription<V1StreamStatusPayload>(emit => getBridge().onV1StreamStatus?.(emit)),
  v1StartMcpOAuth: (serverId: string): Promise<{ ok: boolean; expires_at?: number }> => {
    const fn = getBridge().v1StartMcpOAuth;
    if (!fn) return Promise.reject(new Error("MCP OAuth bridge unavailable"));
    return fn(serverId);
  },
  v1StartChatgptLogin: (options?: { account_id?: string; consent?: boolean }): Promise<{ ok: boolean; expires_at?: number; callback_port?: number }> => {
    const fn = getBridge().v1StartChatgptLogin;
    if (!fn) return Promise.reject(new Error("ChatGPT login bridge unavailable"));
    return fn(options);
  },
  pickSingleFile: (options?: {
    title?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }): Promise<{ canceled: boolean; path?: string; name?: string }> =>
    getBridge().pickSingleFile
      ? getBridge().pickSingleFile!(options)
      : Promise.resolve({ canceled: true }),
  openBuiltinBrowser: (url?: string): Promise<BuiltinBrowserStatus | null> =>
    getBridge().openBuiltinBrowser
      ? getBridge().openBuiltinBrowser!(url)
      : Promise.resolve(null),
  getBuiltinBrowserStatus: (): Promise<BuiltinBrowserStatus | null> =>
    getBridge().getBuiltinBrowserStatus
      ? getBridge().getBuiltinBrowserStatus!()
      : Promise.resolve(null),
  previewBuiltinBrowserTab: (id: string, url: string): Promise<string | null> =>
    getBridge().previewBuiltinBrowserTab?.(id, url) ?? Promise.resolve(null),
  runBuiltinBrowserAction: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
    getBridge().runBuiltinBrowserAction
      ? getBridge().runBuiltinBrowserAction!(payload)
      : Promise.reject(new Error("Built-in browser bridge unavailable")),
  setBuiltinBrowserViewport: (rect: BuiltinBrowserViewportRect): Promise<BuiltinBrowserStatus | null> =>
    getBridge().setBuiltinBrowserViewport
      ? getBridge().setBuiltinBrowserViewport!(rect)
      : Promise.resolve(null),
  onBuiltinBrowserStatus: (listener: (status: BuiltinBrowserStatus) => void) =>
    getBridge().onBuiltinBrowserStatus
      ? getBridge().onBuiltinBrowserStatus!(listener)
      : () => {},
  onBuiltinBrowserReveal: (listener: (req: BuiltinBrowserRevealPayload) => void) =>
    getBridge().onBuiltinBrowserReveal
      ? getBridge().onBuiltinBrowserReveal!(listener)
      : () => {},
};
