import type {
  AccountsState,
  AddApiAccountInput,
  AutomationItem,
  AutomationRunRecord,
  AutomationSchedule,
  CodexLegacySidebarState,
  CodexRawConfigFile,
  CodeyAgentRoleEntry,
  CodeyDesktopBridge,
  DesktopNotificationClickPayload,
  DesktopNotificationPayload,
  DesktopPreferences,
  GitActionResult,
  GitBranchInfo,
  GitDiffResponse,
  GitStatusResponse,
  ManagedAccount,
  NativeBackendStatus,
  NativeEventPayload,
} from "../types/protocol";

function getBridge(): CodeyDesktopBridge {
  if (!window.codey) {
    throw new Error("CodeY Electron bridge unavailable");
  }
  return window.codey;
}

export function hasDesktopBridge(): boolean {
  return typeof window !== "undefined" && Boolean(window.codey);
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

export async function nativeRpc<T = unknown>(
  method: string,
  params?: unknown,
  options?: { timeout?: number }
): Promise<T> {
  return getBridge().nativeRpc<T>(method, params, options);
}

export async function nativeRespond(
  requestId: string | number,
  result: unknown,
  error?: { code: number; message: string }
): Promise<{ ok: boolean }> {
  return getBridge().nativeRespond(requestId, result, error);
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

export const desktopBridge = {
  pickFolder: () => getBridge().pickFolder(),
  pickFiles: () => getBridge().pickFiles(),
  listProjects: () => getBridge().listProjects(),
  saveProjects: (projects: Parameters<CodeyDesktopBridge["saveProjects"]>[0]) =>
    getBridge().saveProjects(projects),
  openPathSafe: (targetPath: string, revealOnly = false) =>
    getBridge().openPathSafe(targetPath, revealOnly),
  openExternal: (url: string) => getBridge().openExternal(url),
  windowAction: (action: "minimize" | "maximize" | "close" | "getState") =>
    getBridge().windowAction(action),
  onWindowState: (listener: Parameters<CodeyDesktopBridge["onWindowState"]>[0]) =>
    getBridge().onWindowState(listener),
  onMenuCommand: (listener: Parameters<CodeyDesktopBridge["onMenuCommand"]>[0]) =>
    getBridge().onMenuCommand(listener),
  ensureBackend: () => getBridge().ensureBackend(),
  nativeRpc: <T = unknown>(method: string, params?: unknown, options?: { timeout?: number }) =>
    getBridge().nativeRpc<T>(method, params, options),
  nativeRespond: (
    requestId: string | number,
    result: unknown,
    error?: { code: number; message: string }
  ) => getBridge().nativeRespond(requestId, result, error),
  getNativeStatus: (): Promise<NativeBackendStatus> => getBridge().getNativeStatus(),
  restartNative: (): Promise<NativeBackendStatus> => getBridge().restartNative(),
  onNativeEvent: (listener: (event: NativeEventPayload) => void) =>
    getBridge().onNativeEvent(listener),
  listAgentRoles: (projectCwd?: string | null): Promise<CodeyAgentRoleEntry[]> =>
    getBridge().listAgentRoles(projectCwd),
  saveAgentRole: (input: {
    scope: "user" | "project";
    fileName: string;
    content: string;
    projectCwd?: string | null;
  }): Promise<CodeyAgentRoleEntry> => getBridge().saveAgentRole(input),
  deleteAgentRole: (targetPath: string): Promise<{ ok: boolean }> =>
    getBridge().deleteAgentRole(targetPath),
  setTraySettings: (opts: { closeToTray?: boolean }) =>
    getBridge().setTraySettings
      ? getBridge().setTraySettings!(opts)
      : Promise.resolve({ ok: false, closeToTray: true }),
  getTraySettings: () =>
    getBridge().getTraySettings
      ? getBridge().getTraySettings!()
      : Promise.resolve({ closeToTray: true }),
  getDesktopPreferences: (): Promise<DesktopPreferences> =>
    getBridge().getDesktopPreferences
      ? getBridge().getDesktopPreferences!()
      : Promise.resolve({ closeToTray: true, notificationsEnabled: true }),
  setDesktopPreferences: (patch: Partial<DesktopPreferences>): Promise<DesktopPreferences> =>
    getBridge().setDesktopPreferences
      ? getBridge().setDesktopPreferences!(patch)
      : Promise.resolve({
          closeToTray: patch.closeToTray !== false,
          notificationsEnabled: patch.notificationsEnabled !== false,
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
  gitCommit: (cwd: string, message: string): Promise<GitActionResult> =>
    getBridge().gitCommit
      ? getBridge().gitCommit!(cwd, message)
      : Promise.resolve({ ok: false, error: "Unavailable" }),
  readCodexConfig: (): Promise<CodexRawConfigFile> =>
    getBridge().readCodexConfig
      ? getBridge().readCodexConfig!()
      : Promise.resolve({ path: "", exists: false, content: "" }),
  saveCodexConfig: (content: string): Promise<{ ok: boolean; path: string }> =>
    getBridge().saveCodexConfig
      ? getBridge().saveCodexConfig!(content)
      : Promise.reject(new Error("Config editor unavailable")),
  readCodexSidebarState: (): Promise<CodexLegacySidebarState> =>
    getBridge().readCodexSidebarState
      ? getBridge().readCodexSidebarState!()
      : Promise.resolve({
          pinnedThreadIds: [],
          projectlessThreadIds: [],
          projectlessOutputDirs: {},
          localProjects: [],
          projectOrder: [],
          threadProjectAssignments: {},
        }),
  setTrayStatus: (info: { running?: number; unread?: number; approvals?: number }): Promise<{ ok: boolean }> =>
    getBridge().setTrayStatus
      ? getBridge().setTrayStatus!(info)
      : Promise.resolve({ ok: false }),
  openInApp: (
    cwd: string,
    target: "terminal" | "vscode" | "cursor" | "explorer"
  ): Promise<{ ok: boolean; error?: string }> =>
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
  addChatgptAccount: (label?: string): Promise<{ ok: boolean; state?: AccountsState }> =>
    getBridge().addChatgptAccount
      ? getBridge().addChatgptAccount!(label)
      : Promise.reject(new Error("Account manager unavailable")),
  cancelChatgptAccountAdd: (): Promise<{ ok: boolean; state?: AccountsState }> =>
    getBridge().cancelChatgptAccountAdd
      ? getBridge().cancelChatgptAccountAdd!()
      : Promise.resolve({ ok: false }),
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
};
