"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { fileURLToPath } = require("node:url");
const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  net,
  safeStorage,
  screen,
  shell,
} = require("electron");

const {
  MIN_WIDTH,
  MIN_HEIGHT,
  loadWindowState,
  trackWindowState,
} = require("./windowState.cjs");
const {
  desktopRoot,
  requestBackend,
  abortRequest,
  abortAllRequests,
  ensureBackend,
  reserveBackendRestart,
  releaseBackendRestart,
  getV1DataDir,
  shutdownBackend,
  v1Request,
  v1RequestBinary,
  getBackendCapabilities,
  startEventStream,
  stopEventStream,
} = require("./coordinatorClient.cjs");
const { DesktopUpdater } = require("./desktopUpdater.cjs");
const { installationInfo } = require("./updateReleases.cjs");
const { prepareUpdateInstaller } = require("./updateInstall.cjs");
const { listenForAgentRestart } = require("./agentRestart.cjs");
const { parseAgentRoleToml } = require("./nativeAppServerClient.cjs");
const {
  getGitStatus,
  getGitDiff,
  gitStage,
  gitUnstage,
  gitDiscard,
  gitBranches,
  gitSwitchBranch,
  gitCommit,
} = require("./gitWorkspace.cjs");
const {
  WINDOWS_RESERVED_DEVICE_RE, assertSafeLocalPathString, openLocalPath, openResolvedLocalPath,
  cacheAttachment, writeNewCopy,
} = require("./localPathSafety.cjs");
const {
  inspectLocalPaths,
  previewLocalFile,
} = require("./chatFileInspector.cjs");
const { AutomationsManager } = require("./automationsManager.cjs");
const { AccountsManager } = require("./accountsManager.cjs");
const { createBuiltinBrowserManager } = require("./builtinBrowser.cjs");
const { APP_ID, APP_NAME, registerWindowsIdentity, updateTaskbarProgress } = require("./windowsAppIdentity.cjs");

const DEV_ORIGIN = "http://127.0.0.1:5178";
const DIST_DIR = path.resolve(__dirname, "..", "dist");
const DIST_INDEX = path.join(DIST_DIR, "index.html");
const ASSETS_DIRS = [
  path.resolve(__dirname, "..", "assets"),
  path.resolve(__dirname, "..", "..", "assets"),
  path.resolve(path.dirname(process.execPath || __dirname), "..", "assets"),
];

const LOGIN_EXPIRY_MS = 10 * 60 * 1000;
const LOGIN_WATCH_INTERVAL_MS = 2500;
const MAX_PROJECTS = 500;
const MAX_CODEX_CONFIG_BYTES = 1024 * 1024;
const MAX_CODEX_GLOBAL_STATE_BYTES = 16 * 1024 * 1024;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_UI_LOG_BYTES = 2 * 1024 * 1024;
function resolveUiLogPath() {
  try {
    const userData = app.getPath("userData");
    if (userData && typeof userData === "string") {
      return path.join(userData, "logs", "subwake-ui.log");
    }
  } catch {
    // fallback below
  }
  return path.join(desktopRoot, "logs", "subwake-ui.log");
}
const UUID_NAMESPACE_DNS = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

function computeUuidV5(namespaceUuid, name) {
  const nsBytes = Buffer.from(namespaceUuid.replace(/-/g, ""), "hex");
  const hash = crypto
    .createHash("sha1")
    .update(nsBytes)
    .update(name, "utf8")
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

// Stable Windows Tray GUID matching desktop/apply-branding.py:
// uuid.uuid5(uuid.NAMESPACE_DNS, "subwake.desktop.tray.rainbow")
const WINDOWS_TRAY_GUID = computeUuidV5(
  UUID_NAMESPACE_DNS,
  "subwake.desktop.tray.rainbow"
);

const ALLOWED_ROUTES = new Set([
  "/api/health",
  "/api/state",
  "/api/restart",
  "/api/coordinator/state",
  "/api/coordinator/sessions",
  "/api/coordinator/session",
  "/api/coordinator/global",
  "/api/coordinator/message",
  "/api/coordinator/settings",
  "/api/coordinator/read",
  "/api/coordinator/retry",
  "/api/coordinator/reply",
  "/api/coordinator/summary",
  "/api/coordinator/artifact",
  "/api/coordinator/media",
  "/api/coordinator/open",
  "/api/coordinator/svg/read",
  "/api/coordinator/svg/save",
  "/api/prompt-summary-settings",
  "/api/custom-models",
  "/api/custom-models/add",
  "/api/custom-models/connect",
  "/api/custom-models/details",
  "/api/custom-models/update",
  "/api/custom-models/remove",
  "/api/model-preferences",
  "/api/model-connections",
  "/api/model-connections/chatgpt",
  "/api/history/search",
  "/api/history/read",
  "/api/history/send",
  "/api/history/reply",
]);

const ALLOWED_RPC_METHODS = new Set([
  "turn/interrupt",
  "thread/settings/update",
  "turn/settings/update",
]);

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
]);

const { MAX_AGENT_ROLE_BYTES, revision: roleRevision, writeRoleFile, removeRoleFile } = require("./agentRoleFiles.cjs");
const MAX_MARKDOWN_SAVE_BYTES = 32 * 1024 * 1024;
const MAX_FOLLOWUPS_SAVE_BYTES = 16 * 1024 * 1024;
const V1_MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const V1_TEXT_PREVIEW_MAX_BYTES = 256 * 1024;
const V1_TEXT_MEDIA_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/toml",
  "application/yaml",
  "application/x-yaml",
  "image/svg+xml",
]);
const V1_TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".svg",
  ".toml",
  ".yaml",
  ".yml",
  ".xml",
  ".csv",
  ".tsv",
  ".html",
  ".htm",
  ".css",
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".mjs",
  ".cjs",
  ".rs",
  ".py",
  ".go",
  ".java",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cs",
  ".sh",
  ".ps1",
  ".sql",
  ".log",
  ".ini",
  ".cfg",
  ".conf",
  ".jsonc", ".kt", ".swift", ".cc", ".rb", ".php", ".bat", ".cmd",
  ".vue", ".svelte", ".scss", ".less",
  ".env",
  ".lock",
  ".diff",
  ".patch",
]);
const SAFE_AGENT_ROLE_FILENAME_RE = /^[a-zA-Z0-9_-]{1,64}\.toml$/;
const ALLOWED_NOTIFICATION_PAGES = new Set([
  "subwake",
  "quick",
  "codex",
  "skills",
  "plugins",
  "mcp",
  "agents",
  "automations",
  "monitor",
  "browser",
  "settings",
]);
const ALLOWED_OPEN_APP_TARGETS = new Set([
  "terminal",
  "vscode",
  "cursor",
  "explorer",
]);

/** @type {import("electron").BrowserWindow | null} */
let mainWindow = null;
/** @type {import("electron").Tray | null} */
let tray = null;
let ipcRegistered = false;
let nativeEventsWired = false;
let isQuitting = false;
let quitFromTray = false;
let pendingDesktopUpdate = null;
let agentRestartReserved = false;
let desktopUpdater = null;
let backendShutdownDone = false;
let backendShutdownInFlight = false;
let desktopPreferences = {
  closeToTray: true,
  notificationsEnabled: true,
  notificationPreviews: true,
};
/** @type {AutomationsManager | null} */
let automationsManager = null;
/** @type {AccountsManager | null} */
let accountsManager = null;
/** @type {ReturnType<typeof createBuiltinBrowserManager> | null} */
let builtinBrowser = null;

function getBuiltinBrowser() {
  if (!builtinBrowser) {
    builtinBrowser = createBuiltinBrowserManager({
      electron: require("electron"),
      getDataDir: getV1DataDir,
      getHostWindow: () => mainWindow,
      getChatProject: async (id) => (await v1Request("GET", `/chats/${encodeURIComponent(id)}`)).project_id,
      onStatusChanged: (status) => {
        const contents = mainWindow?.webContents;
        if (contents && !contents.isDestroyed()) {
          contents.send("subwake:browser-status", status);
        }
      },
      onRevealRequested: (req) => {
        const contents = mainWindow?.webContents;
        if (contents && !contents.isDestroyed()) {
          contents.send("subwake:browser-reveal", req || {});
        }
      },
    });
  }
  return builtinBrowser;
}
/** @type {Set<import("electron").Notification>} */
const activeNotifications = new Set();

let currentTrayMenuKey = "";
let uiLogWriteQueue = Promise.resolve();

const chatgptLogin = {
  id: null,
  startedAt: 0,
  starting: false,
  expiryTimer: null,
  pollTimer: null,
};

function appendUiLogLine(text) {
  if (typeof text !== "string" || text.length === 0) return;
  const line = `${new Date().toISOString()} ${text}\n`;
  const logPath = resolveUiLogPath();
  uiLogWriteQueue = uiLogWriteQueue
    .then(async () => {
      await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
      try {
        const stat = await fs.promises.stat(logPath);
        if (stat.size >= MAX_UI_LOG_BYTES) {
          const rotatedPath = `${logPath}.1`;
          try {
            await fs.promises.rename(logPath, rotatedPath);
          } catch {
            await fs.promises.truncate(logPath, 0).catch(() => {});
          }
        }
      } catch {
        // file does not exist yet
      }
      await fs.promises.appendFile(logPath, line, "utf8");
    })
    .catch(() => {
      // Never allow diagnostic logging errors to crash the main process
    });
}

function resolveDevUrl() {
  const raw = process.env.SUBWAKE_DEV_URL;
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw);
    if (parsed.origin === DEV_ORIGIN) {
      return parsed.href;
    }
  } catch {
    // ignore invalid SUBWAKE_DEV_URL
  }
  return null;
}

const activeDevUrl = resolveDevUrl();

function normalizeFsPath(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isAllowedAppFileUrl(urlObj) {
  if (urlObj.protocol !== "file:") return false;
  try {
    const senderPath = normalizeFsPath(fileURLToPath(urlObj));
    const distRoot = normalizeFsPath(DIST_DIR);
    const rel = path.relative(distRoot, senderPath);
    return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function assertTrustedSender(event) {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) {
    throw new Error("Subwake IPC requires the main application frame");
  }
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    event.sender !== mainWindow.webContents
  ) {
    throw new Error("Subwake IPC requires the main application window");
  }
  let source;
  try {
    source = new URL(frame.url);
  } catch {
    throw new Error("Invalid IPC sender URL");
  }

  if (activeDevUrl && source.origin === DEV_ORIGIN) {
    return;
  }
  if (isAllowedAppFileUrl(source)) {
    return;
  }
  throw new Error("Untrusted IPC sender origin");
}

function resolveAppIcon() {
  for (const dir of ASSETS_DIRS) {
    for (const fileName of ["subwake.ico", "subwake.png"]) {
      const candidate = path.join(dir, fileName);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // try next icon
      }
    }
  }
  return undefined;
}

function resolveTrayIcon() {
  const preferred = (nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ?? nativeTheme.shouldUseDarkColors)
    ? ["subwake-tray-dark.ico", "subwake-tray-light.ico", "subwake.ico", "subwake.png"]
    : ["subwake-tray-light.ico", "subwake-tray-dark.ico", "subwake.ico", "subwake.png"];
  for (const fileName of preferred) {
    for (const dir of ASSETS_DIRS) {
      const candidate = path.join(dir, fileName);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // try next tray icon
      }
    }
  }
  return undefined;
}

function clearLoginExpiryTimer() {
  if (chatgptLogin.expiryTimer) {
    clearTimeout(chatgptLogin.expiryTimer);
    chatgptLogin.expiryTimer = null;
  }
}

function clearLoginPollTimer() {
  if (chatgptLogin.pollTimer) {
    clearTimeout(chatgptLogin.pollTimer);
    chatgptLogin.pollTimer = null;
  }
}

function clearLoginState() {
  clearLoginExpiryTimer();
  clearLoginPollTimer();
  chatgptLogin.id = null;
  chatgptLogin.startedAt = 0;
}

function scheduleLoginExpiry(expectedLoginId) {
  clearLoginExpiryTimer();
  chatgptLogin.expiryTimer = setTimeout(() => {
    chatgptLogin.expiryTimer = null;
    if (chatgptLogin.id !== expectedLoginId) return;
    clearLoginState();
    void requestBackend(
      "/api/model-connections/chatgpt",
      { action: "cancel", loginId: expectedLoginId },
      { timeout: 4000, target: "coordinator" }
    ).catch(() => {});
  }, LOGIN_EXPIRY_MS);
  if (typeof chatgptLogin.expiryTimer.unref === "function") {
    chatgptLogin.expiryTimer.unref();
  }
}

function isLoginActive() {
  if (!chatgptLogin.id) return false;
  if (Date.now() - chatgptLogin.startedAt >= LOGIN_EXPIRY_MS) {
    clearLoginState();
    return false;
  }
  return true;
}

function safeOpenLocalPath(targetPath, revealOnly = false) {
  return openLocalPath(shell, targetPath, revealOnly);
}

function getProjectsFilePath() {
  return path.join(app.getPath("userData"), "projects.json");
}

function normalizeProjectCwdKey(cwd) {
  const cleaned = cwd.trim().replace(/[\\/]+$/, "");
  if (process.platform === "win32") {
    // Keep drive root like C: normalized as c:\
    const key = /^[A-Za-z]:$/.test(cleaned) ? cleaned + "\\" : cleaned;
    return key.toLowerCase();
  }
  return cleaned || "/";
}

function sanitizeProjects(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const result = [];
  for (const item of rawList) {
    if (result.length >= MAX_PROJECTS) break;
    if (!item || typeof item !== "object") continue;
    const cwd = typeof item.cwd === "string" ? item.cwd.trim() : "";
    if (!cwd || cwd.includes("\0")) continue;
    const key = normalizeProjectCwdKey(cwd);
    if (seen.has(key)) continue;
    seen.add(key);

    const id =
      typeof item.id === "string" && item.id.trim().length > 0
        ? item.id.trim().slice(0, 128)
        : `proj-${Date.now().toString(36)}-${result.length}`;
    const label =
      typeof item.label === "string" && item.label.trim().length > 0
        ? item.label.trim().slice(0, 160)
        : path.basename(cwd) || cwd;
    const createdAt =
      typeof item.createdAt === "number" && Number.isFinite(item.createdAt)
        ? item.createdAt
        : Date.now();

    result.push({ id, cwd, label, createdAt });
  }
  return result;
}

async function listProjects() {
  try {
    const raw = await fs.promises.readFile(getProjectsFilePath(), "utf8");
    return sanitizeProjects(JSON.parse(raw));
  } catch {
    return [];
  }
}

async function saveProjects(projects) {
  const sanitized = sanitizeProjects(projects);
  const filePath = getProjectsFilePath();
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const data = JSON.stringify(sanitized, null, 2);

  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(tmpPath, data, "utf8");
  try {
    await fs.promises.rename(tmpPath, filePath);
  } catch {
    await fs.promises.writeFile(filePath, data, "utf8");
    await fs.promises.unlink(tmpPath).catch(() => {});
  }
  return sanitized;
}

function getPreferencesFilePath() {
  return path.join(app.getPath("userData"), "preferences.json");
}

async function readPreferencesObject(forWrite = false) {
  try {
    const raw = await fs.promises.readFile(getPreferencesFilePath(), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    throw new Error("Invalid preferences");
  } catch (error) {
    if (forWrite && error.code !== "ENOENT") {
      throw new Error("Unable to read preferences.json. Your previous settings were left intact.");
    }
    return {};
  }
}

let preferenceQueue = Promise.resolve();
function withPreferences(action) {
  const pending = preferenceQueue.then(action);
  preferenceQueue = pending.catch(() => {});
  return pending;
}

function loadDesktopPreferences() {
  return withPreferences(async () => {
    const prefs = await readPreferencesObject();
    desktopPreferences = {
      closeToTray: prefs.closeToTray !== false,
      notificationsEnabled: prefs.notificationsEnabled !== false,
      notificationPreviews: prefs.notificationPreviews !== false,
    };
    return { ...desktopPreferences };
  });
}

function saveDesktopPreferences(patch) {
  return withPreferences(async () => {
    const existing = await readPreferencesObject(true);
    const next = {
      closeToTray: patch?.closeToTray === undefined ? existing.closeToTray !== false : Boolean(patch.closeToTray),
      notificationsEnabled: patch?.notificationsEnabled === undefined ? existing.notificationsEnabled !== false : Boolean(patch.notificationsEnabled),
      notificationPreviews: patch?.notificationPreviews === undefined ? existing.notificationPreviews !== false : Boolean(patch.notificationPreviews),
    };
    const file = getPreferencesFilePath();
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    const data = JSON.stringify({ ...existing, ...next }, null, 2);

    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(temp, data, { encoding: "utf8", flag: "wx" });
    try {
      await fs.promises.rename(temp, file);
    } finally {
      await fs.promises.unlink(temp).catch(() => {});
    }
    desktopPreferences = next;
    return { ...next };
  });
}

async function loadTraySettings() {
  const prefs = await loadDesktopPreferences();
  return { closeToTray: prefs.closeToTray };
}

async function saveTraySettings(opts) {
  const nextCloseToTray =
    opts && typeof opts === "object" && opts.closeToTray !== undefined
      ? Boolean(opts.closeToTray)
      : desktopPreferences.closeToTray;
  const saved = await saveDesktopPreferences({ closeToTray: nextCloseToTray });
  return { ok: true, closeToTray: saved.closeToTray };
}

function showDesktopNotification(payload) {
  if (!payload || typeof payload !== "object") {
    return { ok: false };
  }
  if (!desktopPreferences.notificationsEnabled) {
    return { ok: false };
  }

  const title =
    typeof payload.title === "string" && payload.title.trim().length > 0
      ? payload.title.trim().slice(0, 160)
      : "Subwake";
  const body =
    typeof payload.body === "string" ? payload.body.trim().slice(0, 500) : "";

  /** @type {{ sessionId?: string; threadId?: string; page?: string; deliverySeq?: number }} */
  const clickPayload = {};
  if (payload.page === "automations" && Number.isSafeInteger(payload.deliverySeq) && payload.deliverySeq > 0) {
    clickPayload.deliverySeq = payload.deliverySeq;
  }
  if (typeof payload.sessionId === "string" && payload.sessionId.trim().length > 0) {
    clickPayload.sessionId = payload.sessionId.trim().slice(0, 160);
  }
  if (typeof payload.threadId === "string" && payload.threadId.trim().length > 0) {
    clickPayload.threadId = payload.threadId.trim().slice(0, 160);
  }
  if (
    typeof payload.page === "string" &&
    ALLOWED_NOTIFICATION_PAGES.has(payload.page)
  ) {
    clickPayload.page = payload.page;
  }

  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) {
    try {
      mainWindow.flashFrame(true);
    } catch {
      // ignore flashFrame errors on unsupported platforms
    }
  }

  if (typeof Notification?.isSupported !== "function" || !Notification.isSupported()) {
    return { ok: false };
  }

  try {
    const zh = payload.locale === "zh-CN" || (!payload.locale && app.getLocale().startsWith("zh"));
    const privateBody = payload.urgent
      ? (zh ? "有新事项需要处理，点击查看。" : "An item needs your attention. Click to view.")
      : (zh ? "有新消息，点击查看。" : "New message. Click to view.");
    const notif = new Notification({
      title: desktopPreferences.notificationPreviews ? title : "Subwake",
      body: desktopPreferences.notificationPreviews ? body : privateBody,
      icon: resolveAppIcon(),
      urgency: payload.urgent ? "critical" : "normal",
    });

    activeNotifications.add(notif);
    const releaseNotif = () => {
      activeNotifications.delete(notif);
    };

    const gcTimer = setTimeout(releaseNotif, 60_000);
    if (typeof gcTimer.unref === "function") {
      gcTimer.unref();
    }

    notif.on("click", () => {
      clearTimeout(gcTimer);
      releaseNotif();
      showMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("subwake:notification-click", clickPayload);
      }
    });
    notif.on("close", () => {
      clearTimeout(gcTimer);
      releaseNotif();
    });
    notif.on("failed", () => {
      clearTimeout(gcTimer);
      releaseNotif();
    });

    notif.show();
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

function isFileSync(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findExecutableOnPath(names) {
  const pathEnv = process.env.PATH || process.env.Path || "";
  if (!pathEnv) return null;
  const dirs = pathEnv
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);

  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (isFileSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function spawnDetached(command, args, opts = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    try {
      const child = spawn(command, args, {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
        ...opts,
      });
      child.once("error", (err) => {
        finish({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      child.once("spawn", () => {
        try {
          child.unref();
        } catch {
          // ignore unref failure
        }
        finish({ ok: true });
      });
    } catch (err) {
      finish({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

async function resolveExistingLocalDir(cwd) {
  const safeInput = assertSafeLocalPathString(cwd);
  if (/[\r\n]/.test(safeInput)) {
    throw new Error("Directory path contains invalid newline characters");
  }
  const resolved = path.resolve(safeInput);
  if (
    /^[\\/]{2}/.test(resolved) ||
    (process.platform === "win32" && !/^[A-Za-z]:\\/.test(resolved))
  ) {
    throw new Error("Resolved path is not a safe local directory");
  }
  let realPath;
  try {
    realPath = await fs.promises.realpath(resolved);
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
    throw Object.assign(new Error("Workspace directory does not exist"), { code: error.code });
  }
  assertSafeLocalPathString(realPath);
  if (/[\r\n]/.test(realPath)) {
    throw new Error("Resolved directory path contains invalid newline characters");
  }
  const stat = await fs.promises.stat(realPath);
  if (!stat.isDirectory()) {
    throw Object.assign(new Error("Target path must be a directory"), { code: "ENOTDIR" });
  }
  return realPath;
}

async function launchWindowsEditor(target, realPath) {
  const localAppData = process.env.LOCALAPPDATA || "";
  const programFiles = process.env.ProgramFiles || "";
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "";

  const isVsCode = target === "vscode";
  const exeName = isVsCode ? "Code.exe" : "Cursor.exe";
  const cmdName = isVsCode ? "code.cmd" : "cursor.cmd";

  const exeCandidates = isVsCode
    ? [
        localAppData &&
          path.join(localAppData, "Programs", "Microsoft VS Code", "Code.exe"),
        programFiles && path.join(programFiles, "Microsoft VS Code", "Code.exe"),
        programFilesX86 &&
          path.join(programFilesX86, "Microsoft VS Code", "Code.exe"),
      ]
    : [
        localAppData && path.join(localAppData, "Programs", "cursor", "Cursor.exe"),
        localAppData && path.join(localAppData, "cursor", "Cursor.exe"),
        programFiles && path.join(programFiles, "cursor", "Cursor.exe"),
      ];

  for (const candidate of exeCandidates) {
    if (candidate && isFileSync(candidate)) {
      return spawnDetached(candidate, [realPath]);
    }
  }

  const onPathExe = findExecutableOnPath([exeName]);
  if (onPathExe) {
    return spawnDetached(onPathExe, [realPath]);
  }

  const onPathCmd = findExecutableOnPath([cmdName]);
  if (onPathCmd) {
    // Prefer the sibling GUI .exe next to bin/code.cmd or resources/app/bin/cursor.cmd
    const siblingCandidates = [
      path.resolve(path.dirname(onPathCmd), "..", exeName),
      path.resolve(path.dirname(onPathCmd), "..", "..", "..", exeName),
    ];
    for (const siblingExe of siblingCandidates) {
      if (isFileSync(siblingExe)) {
        return spawnDetached(siblingExe, [realPath]);
      }
    }

    // Safely invoke resolved .cmd via cmd.exe using an environment variable so realPath is never parsed by cmd.exe
    if (/[&|<>^%"\r\n]/.test(onPathCmd)) {
      return { ok: false, error: `Refused unsafe launcher path for ${target}` };
    }
    const comspec = process.env.ComSpec || "cmd.exe";
    return spawnDetached(
      comspec,
      ["/d", "/c", `"${onPathCmd}" "%SUBWAKE_OPEN_TARGET%"`],
      {
        windowsHide: true,
        windowsVerbatimArguments: true,
        env: {
          ...process.env,
          SUBWAKE_OPEN_TARGET: realPath,
        },
      }
    );
  }

  return {
    ok: false,
    reason: "not_installed",
    error: isVsCode ? "VS Code not found on this machine" : "Cursor not found on this machine",
  };
}

async function openWorkspaceInApp(cwd, target) {
  if (typeof target !== "string" || !ALLOWED_OPEN_APP_TARGETS.has(target)) {
    return { ok: false, error: "Unsupported external application target" };
  }

  let realPath;
  try {
    realPath = await resolveExistingLocalDir(cwd);
  } catch (error) {
    const reason = error?.code === "ENOENT" || error?.code === "ENOTDIR" ? "missing"
      : error?.code === "EACCES" || error?.code === "EPERM" ? "denied" : undefined;
    return { ok: false, reason, error: error?.message || "Workspace directory unavailable" };
  }

  if (target === "explorer") {
    const openError = await shell.openPath(realPath);
    if (openError) {
      return { ok: false, error: openError };
    }
    return { ok: true };
  }

  if (target === "terminal") {
    if (process.platform === "win32") {
      const wtCandidates = [
        process.env.LOCALAPPDATA
          ? path.join(process.env.LOCALAPPDATA, "Microsoft", "WindowsApps", "wt.exe")
          : null,
        findExecutableOnPath(["wt.exe"]),
      ].filter(Boolean);

      for (const wtExe of wtCandidates) {
        if (isFileSync(wtExe)) {
          const wtRes = await spawnDetached(wtExe, ["-d", realPath], { cwd: realPath });
          if (wtRes.ok) return wtRes;
        }
      }

      const bareWtRes = await spawnDetached("wt.exe", ["-d", realPath], {
        cwd: realPath,
      });
      if (bareWtRes.ok) return bareWtRes;

      const escaped = realPath.replace(/'/g, "''");
      return spawnDetached(
        "powershell.exe",
        ["-NoExit", "-Command", `Set-Location -LiteralPath '${escaped}'`],
        { cwd: realPath }
      );
    }

    if (process.platform === "darwin") {
      return spawnDetached("open", ["-a", "Terminal", realPath]);
    }

    for (const term of ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"]) {
      const found = findExecutableOnPath([term]);
      if (found) {
        const res = await spawnDetached(found, [], { cwd: realPath });
        if (res.ok) return res;
      }
    }
    return { ok: false, error: "No supported terminal emulator found" };
  }

  if (target === "vscode" || target === "cursor") {
    if (process.platform === "win32") {
      return launchWindowsEditor(target, realPath);
    }
    const binName = target === "vscode" ? "code" : "cursor";
    const found = findExecutableOnPath([binName]);
    if (found) {
      return spawnDetached(found, [realPath]);
    }
    if (process.platform === "darwin") {
      const appName = target === "vscode" ? "Visual Studio Code" : "Cursor";
      return spawnDetached("open", ["-a", appName, realPath]);
    }
    return {
      ok: false,
      reason: "not_installed",
      error: target === "vscode" ? "VS Code not found" : "Cursor not found",
    };
  }

  return { ok: false, error: "Unsupported external application target" };
}

function sanitizeSaveFileName(rawName, fallback = "export") {
  const base =
    typeof rawName === "string" ? path.basename(rawName.trim()) : "";
  const cleaned = base
    .replace(/[\0\x01-\x1f\x7f<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^[.\s-]+|[.\s]+$/g, "")
    .slice(0, 120);
  if (!cleaned || WINDOWS_RESERVED_DEVICE_RE.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

async function saveTextFileDialog(payload, format) {
  const followups = format === "followups";
  if (!payload || typeof payload !== "object" || typeof payload.content !== "string") {
    throw new Error(followups ? "Invalid follow-up save payload" : "Invalid markdown save payload");
  }
  if (Buffer.byteLength(payload.content, "utf8") > (followups ? MAX_FOLLOWUPS_SAVE_BYTES : MAX_MARKDOWN_SAVE_BYTES)) {
    throw new Error(followups ? "Follow-up export exceeds 16 MiB" : "Markdown content exceeds maximum allowed size");
  }
  if (followups) {
    let data;
    try {
      data = JSON.parse(payload.content);
    } catch {
      throw new Error("Invalid follow-up JSON");
    }
    if (data?.format !== "subwake.followups.v1" || !["all", "current"].includes(data.scope) ||
        typeof data.exported_at !== "string" || !Number.isFinite(Date.parse(data.exported_at)) ||
        !Array.isArray(data.commitments) || !Array.isArray(data.deliveries)) {
      throw new Error("Invalid follow-up export");
    }
  }

  const extension = followups ? "json" : "md";
  const sanitizedName = sanitizeSaveFileName(payload.defaultName, followups ? "followups" : "export");
  const defaultPath = sanitizedName.toLowerCase().endsWith(`.${extension}`)
    ? sanitizedName
    : `${sanitizedName}.${extension}`;

  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath,
    filters: [{ name: followups ? "JSON" : "Markdown", extensions: [extension] }],
  });
  if (result.canceled || !result.filePath) {
    return { canceled: true };
  }
  // The dialog filter is advisory on some platforms. Never write elsewhere
  // by silently appending an extension after the user chose a destination.
  if (followups && path.extname(result.filePath).toLowerCase() !== ".json") {
    throw new Error("Select a .json file for the follow-up export");
  }

  await fs.promises.writeFile(result.filePath, payload.content, "utf8");
  return { canceled: false, path: result.filePath };
}

function getAutomationsManager() {
  if (!automationsManager) {
    automationsManager = new AutomationsManager({
      storagePath: path.join(app.getPath("userData"), "automations.json"),
      v1Request,
      ensureBackend,
      validateCwd: assertSafeLocalPathString,
      onUpdate: (items) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents.send("subwake:automations-updated", items);
      },
      onNotify: (payload) => {
        showDesktopNotification(payload);
      },
    });
  }
  return automationsManager;
}

function getAccountsManager() {
  if (!accountsManager) {
    accountsManager = new AccountsManager({
      storagePath: path.join(app.getPath("userData"), "accounts.json"),
      authFilePath: path.join(getCodexHomeDir(), "auth.json"),
      safeStorage,
      requestBackend,
      syncConnectionsAndNative: async (state) => {
        if (state && typeof state === "object") {
          return state;
        }
        return null;
      },
      readNativeAccount: async () => null,
      readNativeRateLimits: async () => null,
      openExternal: (u) => shell.openExternal(u),
      onUpdate: (state) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents.send("subwake:accounts-updated", state);
      },
      onNotify: (payload) => {
        showDesktopNotification(payload);
      },
      isQuittingFn: () => isQuitting,
    });
  }
  return accountsManager;
}

function isAllowedNativeReadFileName(filePath) {
  const base = path.basename(filePath).toLowerCase();
  return base === "skill.md" || (base.endsWith(".toml") && base.length > 5);
}

async function assertSafeNativeReadFileParams(params) {
  if (!params || typeof params !== "object" || typeof params.path !== "string") {
    throw new Error("fs/readFile requires a valid local file path");
  }
  const safeInput = assertSafeLocalPathString(params.path);
  const resolved = path.resolve(safeInput);
  if (
    /^[\\/]{2}/.test(resolved) ||
    (process.platform === "win32" && !/^[A-Za-z]:\\/.test(resolved))
  ) {
    throw new Error("Resolved path is not a safe local path");
  }
  if (!isAllowedNativeReadFileName(resolved)) {
    throw new Error("fs/readFile is restricted to SKILL.md and .toml files");
  }
  try {
    const realPath = await fs.promises.realpath(resolved);
    assertSafeLocalPathString(realPath);
    if (!isAllowedNativeReadFileName(realPath)) {
      throw new Error("fs/readFile symlink target must be SKILL.md or .toml");
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw err;
    }
  }
}

function getCodexHomeDir() {
  return typeof process.env.CODEX_HOME === "string" &&
    process.env.CODEX_HOME.trim().length > 0
    ? process.env.CODEX_HOME.trim()
    : path.join(os.homedir(), ".codex");
}

function getCodexConfigPath() {
  const codexHome = path.resolve(getCodexHomeDir());
  assertSafeLocalPathString(codexHome);
  return path.join(codexHome, "config.toml");
}

async function readCodexConfigFile() {
  const configPath = getCodexConfigPath();
  let lstat;
  try {
    lstat = await fs.promises.lstat(configPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { path: configPath, exists: false, content: "", revision: "missing" };
    }
    throw err;
  }

  if (lstat.isSymbolicLink()) {
    const realFile = await fs.promises.realpath(configPath);
    assertSafeLocalPathString(realFile);
    if (path.basename(realFile).toLowerCase() !== "config.toml") {
      throw new Error("Codex config symlink target must be config.toml");
    }
  }

  const stat = await fs.promises.stat(configPath);
  if (!stat.isFile()) {
    throw new Error("Codex config path is not a regular file");
  }
  if (stat.size > MAX_CODEX_CONFIG_BYTES) {
    throw new Error("Codex config file exceeds 1 MiB limit");
  }

  const content = await fs.promises.readFile(configPath, "utf8");
  return { path: configPath, exists: true, content, revision: configRevision(content) };
}

function configRevision(content) {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

let configWriteQueue = Promise.resolve();
function saveCodexConfigFile(content, expectedRevision) {
  const saved = configWriteQueue.then(() => writeCodexConfig(content, expectedRevision));
  configWriteQueue = saved.catch(() => {});
  return saved;
}

async function writeCodexConfig(content, expectedRevision) {
  if (typeof expectedRevision !== "string" || !expectedRevision) {
    throw new Error("Reload the configuration before saving");
  }
  if (typeof content !== "string") {
    throw new Error("Codex config content must be a UTF-8 string");
  }
  if (content.includes("\0")) {
    throw new Error("Codex config content cannot contain NUL bytes");
  }
  if (Buffer.byteLength(content, "utf8") > MAX_CODEX_CONFIG_BYTES) {
    throw new Error("Codex config content exceeds 1 MiB limit");
  }

  const configPath = getCodexConfigPath();
  const configDir = path.dirname(configPath);
  await fs.promises.mkdir(configDir, { recursive: true });

  try {
    const lstat = await fs.promises.lstat(configPath);
    if (lstat.isSymbolicLink()) {
      throw new Error("Refused to overwrite symlinked config.toml");
    }
    if (!lstat.isFile()) {
      throw new Error("Codex config path is not a regular file");
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw err;
    }
  }

  const realDir = await fs.promises.realpath(configDir);
  assertSafeLocalPathString(realDir);
  const targetPath = path.join(realDir, "config.toml");
  const tmpPath = `${targetPath}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(tmpPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    const latest = await readCodexConfigFile();
    if (latest.revision !== expectedRevision) {
      throw new Error("Configuration changed on disk. Reload before saving.");
    }
    if (latest.exists) {
      await fs.promises.rename(tmpPath, targetPath);
    } else {
      await fs.promises.link(tmpPath, targetPath);
    }
  } finally {
    await fs.promises.unlink(tmpPath).catch(() => {});
  }
  return { ok: true, path: configPath, revision: configRevision(content) };
}

function getCodexGlobalStatePath() {
  const codexHome = path.resolve(getCodexHomeDir());
  assertSafeLocalPathString(codexHome);
  return path.join(codexHome, ".codex-global-state.json");
}

function emptyCodexSidebarState() {
  return {
    pinnedThreadIds: [],
    projectlessThreadIds: [],
    projectlessOutputDirs: {},
    localProjects: [],
    projectOrder: [],
    threadProjectAssignments: {},
  };
}

function sanitizeSidebarStringList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.includes("\0") || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sanitizeCodexSidebarState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return emptyCodexSidebarState();
  }

  const pinnedThreadIds = sanitizeSidebarStringList(raw["pinned-thread-ids"]);
  const projectlessThreadIds = sanitizeSidebarStringList(
    raw["projectless-thread-ids"]
  );
  const projectOrder = sanitizeSidebarStringList(raw["project-order"]);

  /** @type {Record<string, string>} */
  const projectlessOutputDirs = {};
  const rawOutputDirs = raw["thread-projectless-output-directories"];
  if (
    rawOutputDirs &&
    typeof rawOutputDirs === "object" &&
    !Array.isArray(rawOutputDirs)
  ) {
    for (const [key, value] of Object.entries(rawOutputDirs)) {
      const k = typeof key === "string" ? key.trim() : "";
      const v = typeof value === "string" ? value.trim() : "";
      if (
        !k ||
        !v ||
        k.includes("\0") ||
        v.includes("\0") ||
        FORBIDDEN_OBJECT_KEYS.has(k)
      ) {
        continue;
      }
      projectlessOutputDirs[k] = v;
    }
  }

  /** @type {Array<{ id: string; name: string; rootPaths: string[]; createdAt?: number }>} */
  const localProjects = [];
  const rawLocalProjects = raw["local-projects"];
  if (rawLocalProjects && typeof rawLocalProjects === "object") {
    const seenIds = new Set();
    for (const entry of Object.values(rawLocalProjects)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        continue;
      }
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      if (!id || id.includes("\0") || seenIds.has(id)) {
        continue;
      }
      if (!Array.isArray(entry.rootPaths)) {
        continue;
      }
      const rootPaths = sanitizeSidebarStringList(entry.rootPaths);
      if (rootPaths.length === 0) {
        continue;
      }
      seenIds.add(id);
      const name =
        typeof entry.name === "string" && entry.name.trim().length > 0
          ? entry.name.trim()
          : path.basename(rootPaths[0]) || rootPaths[0];
      /** @type {{ id: string; name: string; rootPaths: string[]; createdAt?: number }} */
      const project = { id, name, rootPaths };
      if (
        typeof entry.createdAt === "number" &&
        Number.isFinite(entry.createdAt)
      ) {
        project.createdAt = entry.createdAt;
      }
      localProjects.push(project);
    }
  }

  /** @type {Record<string, { projectKind?: string; projectId?: string }>} */
  const threadProjectAssignments = {};
  const rawAssignments = raw["thread-project-assignments"];
  if (
    rawAssignments &&
    typeof rawAssignments === "object" &&
    !Array.isArray(rawAssignments)
  ) {
    for (const [threadId, val] of Object.entries(rawAssignments)) {
      const tid = typeof threadId === "string" ? threadId.trim() : "";
      if (
        !tid ||
        tid.includes("\0") ||
        FORBIDDEN_OBJECT_KEYS.has(tid) ||
        !val ||
        typeof val !== "object" ||
        Array.isArray(val)
      ) {
        continue;
      }
      /** @type {{ projectKind?: string; projectId?: string }} */
      const cleaned = {};
      if (typeof val.projectKind === "string") {
        const pk = val.projectKind.trim();
        if (pk && !pk.includes("\0")) {
          cleaned.projectKind = pk;
        }
      }
      if (typeof val.projectId === "string") {
        const pid = val.projectId.trim();
        if (pid && !pid.includes("\0")) {
          cleaned.projectId = pid;
        }
      }
      if (
        cleaned.projectKind !== undefined ||
        cleaned.projectId !== undefined
      ) {
        threadProjectAssignments[tid] = cleaned;
      }
    }
  }

  return {
    pinnedThreadIds,
    projectlessThreadIds,
    projectlessOutputDirs,
    localProjects,
    projectOrder,
    threadProjectAssignments,
  };
}

async function readCodexSidebarStateFile() {
  let statePath;
  try {
    statePath = getCodexGlobalStatePath();
  } catch {
    return emptyCodexSidebarState();
  }

  let lstat;
  try {
    lstat = await fs.promises.lstat(statePath);
  } catch {
    return emptyCodexSidebarState();
  }

  try {
    if (lstat.isSymbolicLink()) {
      const realFile = await fs.promises.realpath(statePath);
      assertSafeLocalPathString(realFile);
      if (path.basename(realFile).toLowerCase() !== ".codex-global-state.json") {
        return emptyCodexSidebarState();
      }
    }

    const stat = await fs.promises.stat(statePath);
    if (!stat.isFile() || stat.size > MAX_CODEX_GLOBAL_STATE_BYTES) {
      return emptyCodexSidebarState();
    }

    const raw = await fs.promises.readFile(statePath, "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    return sanitizeCodexSidebarState(parsed);
  } catch {
    return emptyCodexSidebarState();
  }
}

function getBuiltinAgentRolesDir() {
  return path.join(desktopRoot, "agents");
}

function getUserAgentRolesDir() {
  return path.join(getCodexHomeDir(), "subwake-agents");
}

function getProjectAgentRolesDir(projectCwd) {
  const safeCwd = assertSafeLocalPathString(projectCwd);
  return path.join(path.resolve(safeCwd), ".codex", "subwake-agents");
}

async function resolveRealpathOrResolved(targetDir) {
  const resolved = path.resolve(targetDir);
  try {
    return await fs.promises.realpath(resolved);
  } catch {
    return resolved;
  }
}

function isPathInsideDir(targetPath, parentDir) {
  const normTarget = normalizeFsPath(targetPath);
  const normParent = normalizeFsPath(parentDir);
  const rel = path.relative(normParent, normTarget);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function readAgentRolesInDir(dirPath, scope, readOnly) {
  let entries;
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const realDir = await resolveRealpathOrResolved(dirPath);
  const results = [];

  for (const dirent of entries) {
    const name = dirent.name;
    if (
      !name.toLowerCase().endsWith(".toml") ||
      name.length <= 5 ||
      name.includes("\0")
    ) {
      continue;
    }
    const fullPath = path.join(dirPath, name);
    try {
      const stat = await fs.promises.lstat(fullPath);
      if (!stat.isFile() || stat.size > MAX_AGENT_ROLE_BYTES) {
        continue;
      }
      const realFile = await fs.promises.realpath(fullPath);
      if (!isPathInsideDir(realFile, realDir)) {
        continue;
      }
      const bytes = await fs.promises.readFile(realFile);
      const entry = parseAgentRoleToml(bytes.toString("utf8"), { scope, path: fullPath, readOnly });
      results.push({ ...entry, revision: roleRevision(realFile, bytes) });
    } catch {
      // skip unreadable or invalid files
    }
  }

  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

async function listAgentRoles(projectCwd) {
  const builtinRoles = await readAgentRolesInDir(
    getBuiltinAgentRolesDir(),
    "builtin",
    true
  );
  const userRoles = await readAgentRolesInDir(
    getUserAgentRolesDir(),
    "user",
    false
  );

  let projectRoles = [];
  if (typeof projectCwd === "string" && projectCwd.trim().length > 0) {
    const projectDir = getProjectAgentRolesDir(projectCwd);
    projectRoles = await readAgentRolesInDir(projectDir, "project", false);
  }

  return [...builtinRoles, ...userRoles, ...projectRoles];
}

async function saveAgentRole(input) {
  if (!input || typeof input !== "object") {
    throw new Error("Invalid agent role payload");
  }
  const { scope, fileName, content, projectCwd } = input;
  if (scope !== "user" && scope !== "project") {
    throw new Error('Agent role scope must be "user" or "project"');
  }
  if (
    typeof fileName !== "string" ||
    !SAFE_AGENT_ROLE_FILENAME_RE.test(fileName) ||
    WINDOWS_RESERVED_DEVICE_RE.test(fileName)
  ) {
    throw new Error(
      "Invalid agent role file name (must match /^[a-zA-Z0-9_-]{1,64}\\.toml$/)"
    );
  }
  if (typeof content !== "string") {
    throw new Error("Agent role content must be a string");
  }
  if (Buffer.byteLength(content, "utf8") > MAX_AGENT_ROLE_BYTES) {
    throw new Error("Agent role content exceeds maximum allowed size");
  }

  let targetDir;
  if (scope === "user") {
    targetDir = path.resolve(getUserAgentRolesDir());
  } else {
    if (typeof projectCwd !== "string" || projectCwd.trim().length === 0) {
      throw new Error("Project scope requires a valid projectCwd");
    }
    const safeProjectCwd = assertSafeLocalPathString(projectCwd);
    let realProjectCwd;
    try {
      realProjectCwd = await fs.promises.realpath(path.resolve(safeProjectCwd));
    } catch {
      throw new Error("Project directory does not exist");
    }
    assertSafeLocalPathString(realProjectCwd);
    const stat = await fs.promises.stat(realProjectCwd);
    if (!stat.isDirectory()) {
      throw new Error("Project path must be a directory");
    }
    targetDir = path.join(realProjectCwd, ".codex", "subwake-agents");
  }

  await fs.promises.mkdir(targetDir, { recursive: true });
  const realTargetDir = await fs.promises.realpath(targetDir);
  assertSafeLocalPathString(realTargetDir);

  const builtinRealDir = await resolveRealpathOrResolved(
    getBuiltinAgentRolesDir()
  );
  if (
    normalizeFsPath(realTargetDir) === normalizeFsPath(builtinRealDir) ||
    isPathInsideDir(realTargetDir, builtinRealDir)
  ) {
    throw new Error("Cannot write to built-in agent roles directory");
  }

  const targetPath = path.join(realTargetDir, fileName);
  if (
    normalizeFsPath(path.dirname(targetPath)) !== normalizeFsPath(realTargetDir)
  ) {
    throw new Error("Agent role path escaped target directory");
  }

  const entry = parseAgentRoleToml(content, {
    scope,
    path: targetPath,
    readOnly: false,
  });
  const revision = await writeRoleFile(targetPath, content, input.expectedRevision);
  return { ...entry, revision };
}

async function deleteAgentRole(targetPath, expectedRevision) {
  const safeInput = assertSafeLocalPathString(targetPath);
  const resolved = path.resolve(safeInput);
  const baseName = path.basename(resolved);
  if (
    !baseName.toLowerCase().endsWith(".toml") ||
    baseName.length <= 5 ||
    WINDOWS_RESERVED_DEVICE_RE.test(baseName)
  ) {
    throw new Error("Only .toml agent role files may be deleted");
  }

  let lstat;
  try {
    lstat = await fs.promises.lstat(resolved);
  } catch {
    throw new Error("Agent role file does not exist");
  }
  if (!lstat.isFile()) {
    throw new Error("Target must be a regular agent role .toml file");
  }

  const realFile = await fs.promises.realpath(resolved);
  assertSafeLocalPathString(realFile);
  if (!path.basename(realFile).toLowerCase().endsWith(".toml")) {
    throw new Error("Resolved target must be a .toml file");
  }

  const builtinResolvedDir = path.resolve(getBuiltinAgentRolesDir());
  const builtinRealDir = await resolveRealpathOrResolved(builtinResolvedDir);
  if (
    isPathInsideDir(realFile, builtinResolvedDir) ||
    isPathInsideDir(realFile, builtinRealDir)
  ) {
    throw new Error("Built-in agent roles cannot be deleted");
  }

  const parentDir = path.dirname(realFile);
  const userRealDir = await resolveRealpathOrResolved(getUserAgentRolesDir());
  const isUserRole =
    normalizeFsPath(parentDir) === normalizeFsPath(userRealDir);

  const isProjectRole =
    path.basename(parentDir).toLowerCase() === "subwake-agents" &&
    path.basename(path.dirname(parentDir)).toLowerCase() === ".codex";

  if (!isUserRole && !isProjectRole) {
    throw new Error(
      "Agent role deletion is restricted to user or project subwake-agents directories"
    );
  }

  await removeRoleFile(realFile, expectedRevision);
  return { ok: true };
}

async function syncNativeClientWithConnections(_state, _options = {}) {
  // Removed in Subwake v0.3.0: Subwake desktop no longer launches or syncs a Codex app-server.
}

function notifyModelConnectionsUpdated(_state) {
  // Removed in Subwake v0.3.0: model updates arrive via Rust v1 SSE events.
}

function watchChatgptLogin(expectedLoginId) {
  clearLoginPollTimer();
  if (!expectedLoginId || chatgptLogin.id !== expectedLoginId || isQuitting) {
    return;
  }

  chatgptLogin.pollTimer = setTimeout(async () => {
    chatgptLogin.pollTimer = null;
    if (chatgptLogin.id !== expectedLoginId || isQuitting) {
      return;
    }
    if (Date.now() - chatgptLogin.startedAt >= LOGIN_EXPIRY_MS) {
      clearLoginState();
      await requestBackend(
        "/api/model-connections/chatgpt",
        { action: "cancel", loginId: expectedLoginId },
        { timeout: 4000, target: "coordinator" }
      ).catch(() => {});
      return;
    }

    let state = null;
    try {
      state = await requestBackend("/api/model-connections", undefined, {
        timeout: 4000,
        target: "coordinator",
      });
    } catch {
      state = null;
    }

    if (chatgptLogin.id !== expectedLoginId || isQuitting) {
      return;
    }

    if (state && state.chatgpt) {
      clearLoginState();
      await syncNativeClientWithConnections(state, {
        forceRestartIfRunning: true,
      }).catch(() => {});
      notifyModelConnectionsUpdated(state);
      if (accountsManager) {
        void accountsManager
          .syncFromRuntime({ checkFailover: false })
          .catch(() => {});
      }
      return;
    }

    watchChatgptLogin(expectedLoginId);
  }, LOGIN_WATCH_INTERVAL_MS);

  if (typeof chatgptLogin.pollTimer.unref === "function") {
    chatgptLogin.pollTimer.unref();
  }
}

async function handleModelConnections(body, requestId, timeout) {
  const state = await requestBackend("/api/model-connections", undefined, {
    requestId,
    timeout: timeout || 5000,
    target: "coordinator",
  });
  if (state && state.chatgpt) {
    clearLoginState();
  }
  const models = Array.isArray(state?.models) ? state.models : [];
  const ready = Boolean(state?.openai || state?.chatgpt || models.length > 0);
  const loginPending = Boolean(!state?.chatgpt && isLoginActive());
  return {
    ...state,
    ready,
    loginPending,
  };
}

async function handleChatgptConnection(body, requestId, timeout) {
  const action = body && typeof body === "object" ? body.action : undefined;

  if (action === "cancel") {
    const activeId = chatgptLogin.id;
    clearLoginState();
    if (activeId) {
      await requestBackend(
        "/api/model-connections/chatgpt",
        { action: "cancel", loginId: activeId },
        { timeout: 4000, target: "coordinator" }
      ).catch(() => {});
    }
    return { ok: true };
  }

  if (action !== "start") {
    throw new Error("Unsupported ChatGPT login action");
  }
  if (chatgptLogin.starting || isLoginActive()) {
    throw new Error("ChatGPT login is already in progress");
  }

  chatgptLogin.starting = true;
  let obtainedLoginId = null;
  try {
    const result = await requestBackend(
      "/api/model-connections/chatgpt",
      { action: "start" },
      { requestId, timeout: timeout || 10000, target: "coordinator" }
    );
    obtainedLoginId =
      result && typeof result.loginId === "string" && result.loginId.length > 0
        ? result.loginId
        : null;
    const rawAuthUrl =
      result && typeof result.authUrl === "string" ? result.authUrl : "";

    let authUrl;
    try {
      authUrl = new URL(rawAuthUrl);
    } catch {
      throw new Error("Invalid ChatGPT authorization URL");
    }

    if (
      authUrl.protocol !== "https:" ||
      authUrl.hostname !== "auth.openai.com" ||
      authUrl.port !== "" ||
      authUrl.username !== "" ||
      authUrl.password !== "" ||
      !obtainedLoginId
    ) {
      throw new Error("Refused to open untrusted ChatGPT authorization URL");
    }

    chatgptLogin.id = obtainedLoginId;
    chatgptLogin.startedAt = Date.now();
    await shell.openExternal(authUrl.href);
    scheduleLoginExpiry(obtainedLoginId);
    watchChatgptLogin(obtainedLoginId);
    return { ok: true };
  } catch (err) {
    clearLoginState();
    if (obtainedLoginId) {
      await requestBackend(
        "/api/model-connections/chatgpt",
        { action: "cancel", loginId: obtainedLoginId },
        { timeout: 4000, target: "coordinator" }
      ).catch(() => {});
    }
    throw err;
  } finally {
    chatgptLogin.starting = false;
  }
}

function getWindowStateInfo() {
  const live = mainWindow && !mainWindow.isDestroyed();
  return {
    maximized: Boolean(live && mainWindow.isMaximized()),
    hidden: !live || mainWindow.isMinimized() ||
      (!mainWindow.isVisible() && !mainWindow.webContents.isOffscreen()),
    platform: process.platform,
  };
}

function broadcastWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("subwake:window-state", getWindowStateInfo());
}

function emitMenuCommand(command) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("subwake:menu-command", command);
}

let desktopReady = false;
let menuReady = false;
let pendingNewChat = process.argv.includes("--new-chat");

function flushNewChat() {
  if (!menuReady || !pendingNewChat) return;
  pendingNewChat = false;
  emitMenuCommand("new-chat");
}

function showMainWindow() {
  if (!desktopReady) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function trayCount(value) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, 9999) : 0;
}

function formatTrayTooltip(info, zh) {
  const running = trayCount(info?.running);
  const approvals = trayCount(info?.approvals);
  const unread = trayCount(info?.unread);
  const scheduled = trayCount(info?.scheduled);
  const parts = [];
  if (running) parts.push(zh ? `${running} 项运行中` : `${running} running`);
  if (approvals) parts.push(zh ? `${approvals} 项待审批` : `${approvals} pending approval${approvals === 1 ? "" : "s"}`);
  if (unread) parts.push(zh ? `${unread} 条未读` : `${unread} unread`);
  if (scheduled) parts.push(zh ? `${scheduled} 项已安排` : `${scheduled} scheduled`);
  return ["Subwake", ...parts].join(" · ");
}

function updateTrayMenu(zh, scheduled) {
  const key = `${zh}:${scheduled}`;
  if (currentTrayMenuKey === key) return;
  const open = (command) => {
    showMainWindow();
    emitMenuCommand(command);
  };
  const schedules = zh ? "定时任务" : "Schedules";
  const menu = Menu.buildFromTemplate([
    { label: zh ? "显示 Subwake" : "Show Subwake", click: showMainWindow },
    {
      label: scheduled ? `${schedules} (${scheduled})` : schedules,
      click: () => open("open-automations"),
    },
    { label: zh ? "监控台" : "Global Agents Monitor", click: () => open("open-monitor") },
    { label: zh ? "设置" : "Settings", click: () => open("open-settings") },
    { type: "separator" },
    {
      label: zh ? "隐藏窗口，保留后台运行" : "Hide window and keep running",
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
      },
    },
    {
      label: zh ? "退出并停止后台任务" : "Quit and stop background tasks",
      click: () => {
        if (agentRestartReserved) return;
        quitFromTray = true;
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  currentTrayMenuKey = key;
}

function updateTrayStatus(info) {
  if (!tray || tray.isDestroyed()) return { ok: false };
  try {
    const zh = info?.locale ? info.locale === "zh-CN" : app.getLocale().startsWith("zh");
    tray.setToolTip(formatTrayTooltip(info, zh));
    updateTrayMenu(zh, trayCount(info?.scheduled));
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

function installSystemTray() {
  if (tray && !tray.isDestroyed()) {
    return;
  }
  const iconPath = resolveTrayIcon();
  if (!iconPath) {
    return;
  }
  try {
    if (process.platform === "win32") {
      try {
        tray = new Tray(iconPath, WINDOWS_TRAY_GUID);
      } catch {
        tray = new Tray(iconPath);
      }
    } else {
      tray = new Tray(iconPath);
    }
    tray.setToolTip("Subwake");
    currentTrayMenuKey = "";
    updateTrayMenu(app.getLocale().startsWith("zh"), 0);
    tray.on("click", () => showMainWindow());
    tray.on("double-click", () => showMainWindow());
    nativeTheme.on("updated", () => {
      if (!tray || tray.isDestroyed()) return;
      const nextIcon = resolveTrayIcon();
      if (nextIcon) {
        try {
          tray.setImage(nextIcon);
        } catch {
          // ignore tray icon update errors
        }
      }
    });
  } catch {
    tray = null;
  }
}

function installApplicationMenu() {
  const isMac = process.platform === "darwin";

  /** @type {import("electron").MenuItemConstructorOptions[]} */
  const template = [
    {
      label: "File",
      submenu: [
        {
          label: "New Chat",
          click: () => emitMenuCommand("new-chat"),
        },
        {
          label: "New Project…",
          click: () => emitMenuCommand("new-project"),
        },
        {
          label: "Historical Conversations",
          click: () => emitMenuCommand("open-history"),
        },
        {
          label: "Models & Connections",
          click: () => emitMenuCommand("open-models"),
        },
        {
          label: "Settings",
          click: () => emitMenuCommand("open-settings"),
        },
        { type: "separator" },
        isMac ? { role: "close" } : { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo", registerAccelerator: isMac },
        { role: "redo", registerAccelerator: isMac },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        {
          label: "Toggle Sidebar",
          click: () => emitMenuCommand("toggle-sidebar"),
        },
        {
          label: "Toggle Workspace",
          click: () => emitMenuCommand("toggle-workspace"),
        },
        {
          label: "Command Palette",
          click: () => emitMenuCommand("command-palette"),
        },
        { type: "separator" },
        {
          label: "Quick Chat",
          click: () => emitMenuCommand("open-quick"),
        },
        {
          label: "Skills",
          click: () => emitMenuCommand("open-skills"),
        },
        {
          label: "Plugins & Apps",
          click: () => emitMenuCommand("open-plugins"),
        },
        {
          label: "MCP & Hooks",
          click: () => emitMenuCommand("open-mcp"),
        },
        {
          label: "Agent Roles",
          click: () => emitMenuCommand("open-agents"),
        },
        {
          label: "Automations",
          click: () => emitMenuCommand("open-automations"),
        },
        {
          label: "Settings",
          click: () => emitMenuCommand("open-settings"),
        },
        { type: "separator" },
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Help",
      submenu: [
        {
          id: "subwake-agents-tasks",
          label: "Subwake Agents & Tasks",
          click: () => emitMenuCommand("open-monitor"),
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpcHandlers() {
  ipcMain.on("subwake:menu-ready", (event) => {
    try { assertTrustedSender(event); } catch { return; }
    menuReady = true;
    flushNewChat();
  });
  if (ipcRegistered) return;
  ipcRegistered = true;

  ipcMain.handle("subwake:request", async (event, req) => {
    assertTrustedSender(event);
    if (!req || typeof req !== "object" || typeof req.path !== "string") {
      throw new Error("Invalid Subwake request");
    }

    const rawPath = req.path;
    const qIdx = rawPath.indexOf("?");
    const rawPathname = qIdx === -1 ? rawPath : rawPath.slice(0, qIdx);
    if (
      !rawPathname.startsWith("/") ||
      rawPathname.startsWith("//") ||
      rawPathname.includes("\\")
    ) {
      throw new Error("Invalid Subwake request path");
    }

    const targetUrl = new URL(rawPath, "http://127.0.0.1");
    if (targetUrl.origin !== "http://127.0.0.1") {
      throw new Error("Invalid Subwake request target");
    }

    const pathname = targetUrl.pathname;
    if (pathname === "/api/rpc") {
      const method =
        req.body && typeof req.body === "object" ? req.body.method : undefined;
      if (typeof method !== "string" || !ALLOWED_RPC_METHODS.has(method)) {
        throw new Error("Unsupported Subwake RPC method");
      }
    } else if (!ALLOWED_ROUTES.has(pathname)) {
      throw new Error("Unsupported Subwake operation");
    }

    const opts = req.options && typeof req.options === "object" ? req.options : {};
    const requestId =
      typeof opts.requestId === "string" && opts.requestId.length > 0
        ? opts.requestId
        : undefined;
    const timeout =
      typeof opts.timeout === "number" &&
      Number.isFinite(opts.timeout) &&
      opts.timeout > 0
        ? opts.timeout
        : undefined;
    const target = opts.target === "runtime" ? "runtime" : "coordinator";

    if (pathname === "/api/model-connections") {
      return handleModelConnections(req.body, requestId, timeout);
    }
    if (pathname === "/api/model-connections/chatgpt") {
      return handleChatgptConnection(req.body, requestId, timeout);
    }

    const revealOnly =
      pathname === "/api/coordinator/open" &&
      Boolean(req.body && typeof req.body === "object" && req.body.reveal === true);

    let effectiveBody =
      pathname === "/api/restart" && req.body === undefined ? {} : req.body;
    if (
      pathname === "/api/coordinator/open" &&
      effectiveBody &&
      typeof effectiveBody === "object" &&
      "reveal" in effectiveBody
    ) {
      const { reveal: _ignoredReveal, ...restBody } = effectiveBody;
      effectiveBody = restBody;
    }

    const result = await requestBackend(
      targetUrl.pathname + targetUrl.search,
      effectiveBody,
      { requestId, timeout, target }
    );

    if (
      pathname === "/api/custom-models/connect" ||
      pathname === "/api/custom-models/update" ||
      pathname === "/api/custom-models/remove"
    ) {
      void requestBackend("/api/model-connections", undefined, {
        timeout: 3000,
        target: "coordinator",
      })
        .then((freshState) =>
          syncNativeClientWithConnections(freshState, {
            forceRestartIfRunning: false,
          })
        )
        .then(() => {
          if (accountsManager) {
            return accountsManager.syncFromRuntime({ checkFailover: false });
          }
          return undefined;
        })
        .catch(() => {});
    }

    if (
      pathname === "/api/coordinator/open" ||
      (pathname === "/api/coordinator/artifact" &&
        result &&
        typeof result === "object" &&
        result.mime &&
        result.text === undefined &&
        !result.image_url)
    ) {
      const openResult = await safeOpenLocalPath(result?.path, revealOnly);
      return {
        ...(result && typeof result === "object" ? result : {}),
        ...openResult,
      };
    }

    return result;
  });

  ipcMain.handle("subwake:abort", async (event, requestId) => {
    assertTrustedSender(event);
    if (typeof requestId === "string" && requestId.length > 0) {
      abortRequest(requestId);
    }
  });

  ipcMain.handle("subwake:pick-folder", async (event) => {
    assertTrustedSender(event);
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return { canceled: true };
    }
    const folderPath = result.filePaths[0];
    return {
      canceled: false,
      path: folderPath,
      label: path.basename(folderPath) || folderPath,
    };
  });

  ipcMain.handle("subwake:pick-files", async (event, options) => {
    assertTrustedSender(event);
    /** @type {import("electron").OpenDialogOptions} */
    const dialogOptions = {
      properties: options?.multiple === false ? ["openFile"] : ["openFile", "multiSelections"],
    };
    if (options && typeof options === "object") {
      if (typeof options.title === "string" && options.title.trim().length > 0) {
        dialogOptions.title = options.title.trim().slice(0, 120);
      }
      if (Array.isArray(options.filters)) {
        const cleanFilters = [];
        for (const item of options.filters.slice(0, 20)) {
          if (!item || typeof item !== "object") continue;
          const name =
            typeof item.name === "string" && item.name.trim().length > 0
              ? item.name.trim().slice(0, 80)
              : "Files";
          const extensions = Array.isArray(item.extensions)
            ? item.extensions
                .filter(
                  (ext) =>
                    typeof ext === "string" && /^[a-zA-Z0-9*]{1,16}$/.test(ext)
                )
                .slice(0, 32)
            : [];
          if (extensions.length > 0) {
            cleanFilters.push({ name, extensions });
          }
        }
        if (cleanFilters.length > 0) {
          dialogOptions.filters = cleanFilters;
        }
      }
    }
    const result = await dialog.showOpenDialog(mainWindow, dialogOptions);
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return { canceled: true, files: [] };
    }
    const files = await Promise.all(
      result.filePaths.map(async (filePath) => {
        let size = 0;
        try {
          const stat = await fs.promises.stat(filePath);
          size = stat.size;
        } catch {
          // fallback to 0 if stat unavailable
        }
        const ext = path.extname(filePath).toLowerCase();
        return {
          path: filePath,
          name: path.basename(filePath),
          size,
          isImage: IMAGE_EXTENSIONS.has(ext),
        };
      })
    );
    return { canceled: false, files };
  });

  ipcMain.handle("subwake:list-projects", async (event) => {
    assertTrustedSender(event);
    return listProjects();
  });

  ipcMain.handle("subwake:save-projects", async (event, projects) => {
    assertTrustedSender(event);
    return saveProjects(projects);
  });

  ipcMain.handle("subwake:open-path-safe", async (event, targetPath, revealOnly) => {
    assertTrustedSender(event);
    return safeOpenLocalPath(targetPath, Boolean(revealOnly));
  });

  ipcMain.handle("subwake:inspect-local-paths", async (event, paths, options) => {
    assertTrustedSender(event);
    return inspectLocalPaths(paths, options && typeof options === "object" ? options : {}, nativeImage);
  });

  ipcMain.handle("subwake:preview-local-file", async (event, targetPath) => {
    assertTrustedSender(event);
    return previewLocalFile(targetPath, nativeImage);
  });

  ipcMain.on("subwake:start-file-drag", async (event, targetPath) => {
    try {
      assertTrustedSender(event);
      const clean = path.resolve(assertSafeLocalPathString(targetPath));
      const realPath = await fs.promises.realpath(clean);
      const stat = await fs.promises.stat(realPath);
      if (!stat.isFile()) return;
      let icon = null;
      try {
        icon = await app.getFileIcon(realPath, { size: "normal" });
      } catch {
        icon = null;
      }
      if (!icon || icon.isEmpty()) {
        // Fallback 16x16 solid slate square PNG so Electron startDrag always gets a valid NativeImage
        icon = nativeImage.createFromDataURL(
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAJElEQVR4nGP8//8/AyWYgYGBgZGR8T8DMmBkZGRgYmIiQwMABa4DAQ8mC0MAAAAASUVORK5CYII="
        );
      }
      if (!event.sender.isDestroyed()) {
        event.sender.startDrag({ file: realPath, icon });
      }
    } catch {
      // Ignore invalid or inaccessible drag targets safely
    }
  });

  ipcMain.handle("subwake:open-external", async (event, rawUrl) => {
    assertTrustedSender(event);
    if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > 4096) {
      throw new Error("Invalid external URL");
    }
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("Invalid external URL");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("Only http and https external links are allowed");
    }
    await shell.openExternal(parsed.href);
    return { ok: true };
  });

  ipcMain.handle("subwake:window-action", async (event, action) => {
    assertTrustedSender(event);
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { maximized: false, platform: process.platform };
    }
    switch (action) {
      case "minimize":
        mainWindow.minimize();
        return getWindowStateInfo();
      case "maximize":
        if (mainWindow.isMaximized()) {
          mainWindow.unmaximize();
        } else {
          mainWindow.maximize();
        }
        return getWindowStateInfo();
      case "close": {
        mainWindow.close();
        return getWindowStateInfo();
      }
      case "getState":
        return getWindowStateInfo();
      default:
        throw new Error("Unsupported window action");
    }
  });

  ipcMain.handle("subwake:ensure-backend", async (event) => {
    assertTrustedSender(event);
    return ensureBackend();
  });

  ipcMain.handle("subwake:list-agent-roles", async (event, projectCwd) => {
    assertTrustedSender(event);
    return listAgentRoles(projectCwd);
  });

  ipcMain.handle("subwake:save-agent-role", async (event, input) => {
    assertTrustedSender(event);
    return saveAgentRole(input);
  });

  ipcMain.handle("subwake:delete-agent-role", async (event, targetPath, expectedRevision) => {
    assertTrustedSender(event);
    return deleteAgentRole(targetPath, expectedRevision);
  });

  ipcMain.handle("subwake:get-tray-settings", async (event) => {
    assertTrustedSender(event);
    return loadTraySettings();
  });

  ipcMain.handle("subwake:set-tray-settings", async (event, opts) => {
    assertTrustedSender(event);
    return saveTraySettings(opts);
  });

  ipcMain.handle("subwake:set-tray-status", async (event, info) => {
    assertTrustedSender(event);
    return updateTrayStatus(info);
  });

  ipcMain.handle("subwake:get-desktop-preferences", async (event) => {
    assertTrustedSender(event);
    return loadDesktopPreferences();
  });

  ipcMain.handle("subwake:set-desktop-preferences", async (event, patch) => {
    assertTrustedSender(event);
    return saveDesktopPreferences(patch);
  });

  ipcMain.handle("subwake:get-update-status", (event) => {
    assertTrustedSender(event);
    return desktopUpdater.status();
  });

  ipcMain.handle("subwake:check-for-update", (event) => {
    assertTrustedSender(event);
    return desktopUpdater.checkNow();
  });

  ipcMain.handle("subwake:set-update-preferences", (event, patch) => {
    assertTrustedSender(event);
    return desktopUpdater.configure(patch);
  });

  ipcMain.handle("subwake:install-update", async (event) => {
    assertTrustedSender(event);
    if (isQuitting) return;
    await desktopUpdater.install(async (file, version, installDir) => {
      const prepared = await prepareUpdateInstaller(file, version, installDir, getV1DataDir());
      if (isQuitting || agentRestartReserved) {
        await prepared.cancel();
        throw new Error("The desktop is already closing");
      }
      pendingDesktopUpdate = prepared;
      app.quit();
    });
  });

  ipcMain.handle("subwake:notify", async (event, payload) => {
    assertTrustedSender(event);
    return showDesktopNotification(payload);
  });

  ipcMain.handle("subwake:git-status", async (event, cwd) => {
    assertTrustedSender(event);
    return getGitStatus(cwd, assertSafeLocalPathString);
  });

  ipcMain.handle("subwake:git-diff", async (event, payload) => {
    assertTrustedSender(event);
    const cwd = payload && typeof payload === "object" ? payload.cwd : undefined;
    const filePath =
      payload && typeof payload === "object" && typeof payload.filePath === "string"
        ? payload.filePath
        : null;
    const staged = Boolean(payload && typeof payload === "object" && payload.staged);
    return getGitDiff(cwd, filePath, staged, assertSafeLocalPathString);
  });

  ipcMain.handle("subwake:git-stage", async (event, payload) => {
    assertTrustedSender(event);
    const cwd = payload && typeof payload === "object" ? payload.cwd : undefined;
    const paths =
      payload && typeof payload === "object" && Array.isArray(payload.paths)
        ? payload.paths
        : [];
    const all = Boolean(payload && typeof payload === "object" && payload.all);
    return gitStage(cwd, paths, all, assertSafeLocalPathString);
  });

  ipcMain.handle("subwake:git-unstage", async (event, payload) => {
    assertTrustedSender(event);
    const cwd = payload && typeof payload === "object" ? payload.cwd : undefined;
    const paths =
      payload && typeof payload === "object" && Array.isArray(payload.paths)
        ? payload.paths
        : [];
    const all = Boolean(payload && typeof payload === "object" && payload.all);
    return gitUnstage(cwd, paths, all, assertSafeLocalPathString);
  });

  ipcMain.handle("subwake:git-discard", async (event, payload) => {
    assertTrustedSender(event);
    const cwd = payload && typeof payload === "object" ? payload.cwd : undefined;
    const filePath =
      payload && typeof payload === "object" && typeof payload.filePath === "string"
        ? payload.filePath
        : "";
    const untracked = Boolean(
      payload && typeof payload === "object" && payload.untracked
    );
    return gitDiscard(cwd, filePath, untracked, assertSafeLocalPathString);
  });

  ipcMain.handle("subwake:git-branches", async (event, cwd) => {
    assertTrustedSender(event);
    return gitBranches(cwd, assertSafeLocalPathString);
  });

  ipcMain.handle("subwake:git-switch-branch", async (event, payload) => {
    assertTrustedSender(event);
    const cwd = payload && typeof payload === "object" ? payload.cwd : undefined;
    const branch =
      payload && typeof payload === "object" && typeof payload.branch === "string"
        ? payload.branch
        : "";
    const create = Boolean(
      payload && typeof payload === "object" && payload.create
    );
    return gitSwitchBranch(cwd, branch, create, assertSafeLocalPathString);
  });

  ipcMain.handle("subwake:git-commit", async (event, payload) => {
    assertTrustedSender(event);
    const cwd = payload && typeof payload === "object" ? payload.cwd : undefined;
    const message =
      payload && typeof payload === "object" && typeof payload.message === "string"
        ? payload.message
        : "";
    return gitCommit(cwd, message, assertSafeLocalPathString, { expectedStaged: payload?.expectedStaged, confirmedTree: payload?.confirmedTree });
  });

  ipcMain.handle("subwake:read-codex-config", async (event) => {
    assertTrustedSender(event);
    return readCodexConfigFile();
  });

  ipcMain.handle("subwake:save-codex-config", async (event, content, revision) => {
    assertTrustedSender(event);
    return saveCodexConfigFile(content, revision);
  });

  ipcMain.handle("subwake:open-in-app", async (event, payload) => {
    assertTrustedSender(event);
    const cwd = payload && typeof payload === "object" ? payload.cwd : undefined;
    const target = payload && typeof payload === "object" ? payload.target : undefined;
    return openWorkspaceInApp(cwd, target);
  });

  ipcMain.handle("subwake:save-markdown", async (event, payload) => {
    assertTrustedSender(event);
    return saveTextFileDialog(payload, "markdown");
  });

  ipcMain.handle("subwake:save-svg-copy", async (event, payload) => {
    assertTrustedSender(event);
    if (typeof payload?.content !== "string" ||
        Buffer.byteLength(payload.content, "utf8") > 16 * 1024 * 1024) {
      throw new Error("Invalid SVG or file too large");
    }
    const name = sanitizeSaveFileName(payload.name, "drawing").replace(/\.svg$/i, "");
    const result = await dialog.showSaveDialog(mainWindow, {
      defaultPath: name + "-copy.svg",
      filters: [{ name: "SVG", extensions: ["svg"] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    if (path.extname(result.filePath).toLowerCase() !== ".svg") return { error: "extension" };
    try {
      // This action must never bypass the editor's revision check by
      // overwriting the original, even if it is selected in the dialog.
      await fs.promises.writeFile(result.filePath, payload.content, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if (error?.code === "EEXIST") return { error: "exists" };
      throw error;
    }
    return { canceled: false, path: result.filePath };
  });

  ipcMain.handle("subwake:save-followups", async (event, payload) => {
    assertTrustedSender(event);
    return saveTextFileDialog(payload, "followups");
  });

  ipcMain.handle("subwake:automations-list", async (event) => {
    assertTrustedSender(event);
    return getAutomationsManager().list();
  });

  ipcMain.handle("subwake:automations-save", async (event, item) => {
    assertTrustedSender(event);
    return getAutomationsManager().save(item);
  });

  ipcMain.handle("subwake:automations-enabled", async (event, id, enabled) => {
    assertTrustedSender(event);
    return getAutomationsManager().setEnabled(id, enabled);
  });

  ipcMain.handle("subwake:automations-delete", async (event, id) => {
    assertTrustedSender(event);
    return getAutomationsManager().remove(id);
  });

  ipcMain.handle("subwake:automations-run", async (event, id) => {
    assertTrustedSender(event);
    return getAutomationsManager().runNow(id);
  });

  ipcMain.handle("subwake:accounts-list", async (event) => {
    assertTrustedSender(event);
    return getAccountsManager().list();
  });

  ipcMain.handle("subwake:accounts-add-chatgpt", async (event, label) => {
    assertTrustedSender(event);
    return getAccountsManager().addChatgptAccount(
      typeof label === "string" ? label : undefined
    );
  });

  ipcMain.handle("subwake:accounts-cancel-chatgpt", async (event) => {
    assertTrustedSender(event);
    return getAccountsManager().cancelChatgptAccountAdd();
  });

  ipcMain.handle("subwake:accounts-add-api", async (event, input) => {
    assertTrustedSender(event);
    return getAccountsManager().addApiAccount(input);
  });

  ipcMain.handle("subwake:accounts-update", async (event, payload) => {
    assertTrustedSender(event);
    const id = payload && typeof payload === "object" ? payload.id : "";
    const patch =
      payload &&
      typeof payload === "object" &&
      payload.patch &&
      typeof payload.patch === "object"
        ? payload.patch
        : {};
    return getAccountsManager().updateAccount(id, patch);
  });

  ipcMain.handle("subwake:accounts-remove", async (event, payload) => {
    assertTrustedSender(event);
    const id = payload && typeof payload === "object" ? payload.id : "";
    const deleteModels = Boolean(
      payload && typeof payload === "object" && payload.deleteModels
    );
    return getAccountsManager().removeAccount(id, deleteModels);
  });

  ipcMain.handle("subwake:accounts-reorder", async (event, orderedIds) => {
    assertTrustedSender(event);
    return getAccountsManager().reorderAccounts(orderedIds);
  });

  ipcMain.handle("subwake:accounts-activate", async (event, id) => {
    assertTrustedSender(event);
    return getAccountsManager().activateAccount(
      typeof id === "string" ? id : ""
    );
  });

  ipcMain.handle("subwake:accounts-set-auto", async (event, opts) => {
    assertTrustedSender(event);
    return getAccountsManager().setAutoManage(
      opts && typeof opts === "object" ? opts : {}
    );
  });

  ipcMain.handle("subwake:accounts-sync", async (event, opts) => {
    assertTrustedSender(event);
    return getAccountsManager().syncFromRuntime(
      opts && typeof opts === "object"
        ? { checkFailover: Boolean(opts.checkFailover) }
        : { checkFailover: false }
    );
  });

  // Subwake Rust v1 Backend IPC Handlers
  ipcMain.handle("subwake:v1-request", async (event, req) => {
    assertTrustedSender(event);
    if (
      !req ||
      typeof req !== "object" ||
      typeof req.method !== "string" ||
      typeof req.path !== "string"
    ) {
      throw new Error("Invalid Subwake v1 request");
    }
    const opts =
      req.options && typeof req.options === "object" ? req.options : {};
    const cleanOptions = {
      requestId:
        typeof opts.requestId === "string" && opts.requestId.length > 0
          ? opts.requestId
          : undefined,
      timeout:
        typeof opts.timeout === "number" &&
        Number.isFinite(opts.timeout) &&
        opts.timeout > 0
          ? opts.timeout
          : undefined,
    };
    return v1Request(req.method, req.path, req.body, cleanOptions);
  });

  ipcMain.handle("subwake:v1-capabilities", async (event) => {
    assertTrustedSender(event);
    return getBackendCapabilities();
  });

  ipcMain.handle("subwake:v1-file-content", async (event, fileId, previewOnly) => {
    assertTrustedSender(event);
    return handleV1FileContent(fileId, previewOnly === true);
  });

  ipcMain.handle("subwake:v1-save-file", async (event, fileId) => {
    assertTrustedSender(event);
    return saveAttachmentAs(fileId);
  });

  ipcMain.handle("subwake:v1-open-file", async (event, opts) => {
    assertTrustedSender(event);
    return handleV1OpenFile(opts);
  });

  ipcMain.handle("subwake:v1-upload-local-file", async (event, payload) => {
    assertTrustedSender(event);
    return handleV1UploadLocalFile(payload);
  });

  ipcMain.handle("subwake:v1-stream-start", async (event, afterSeq) => {
    assertTrustedSender(event);
    const cursor =
      typeof afterSeq === "number" && Number.isFinite(afterSeq) && afterSeq > 0
        ? Math.floor(afterSeq)
        : 0;
    return startEventStream({
      afterSeq: cursor,
      onEvent: (ev) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents.send("subwake:v1-event", ev);
      },
      onStatus: (status) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents.send("subwake:v1-stream-status", status);
      },
    });
  });

  ipcMain.handle("subwake:v1-stream-stop", async (event) => {
    assertTrustedSender(event);
    stopEventStream();
    return { ok: true };
  });

  ipcMain.handle("subwake:v1-mcp-oauth-start", async (event, serverId) => {
    assertTrustedSender(event);
    return handleV1McpOAuthStart(serverId);
  });

  ipcMain.handle("subwake:v1-chatgpt-login-start", async (event) => {
    assertTrustedSender(event);
    return handleV1ChatgptLoginStart();
  });

  ipcMain.handle("subwake:pick-single-file", async (event, options) => {
    assertTrustedSender(event);
    return handlePickSingleFile(options);
  });

  ipcMain.handle("subwake:browser-open", async (event, url) => {
    assertTrustedSender(event);
    return getBuiltinBrowser().openForUser(
      typeof url === "string" && url.trim().length > 0 ? url.trim() : undefined
    );
  });

  ipcMain.handle("subwake:browser-status", async (event) => {
    assertTrustedSender(event);
    return getBuiltinBrowser().getStatus();
  });

  ipcMain.handle("subwake:browser-tab-preview", (event, id, url) => {
    assertTrustedSender(event);
    return getBuiltinBrowser().captureTabPreview(id, url);
  });

  ipcMain.handle("subwake:browser-action", async (event, payload) => {
    assertTrustedSender(event);
    return getBuiltinBrowser().runAction(payload, { fromUser: true });
  });

  ipcMain.handle("subwake:browser-set-viewport", async (event, rect) => {
    assertTrustedSender(event);
    return getBuiltinBrowser().setViewport(rect);
  });
}

function assertValidV1OpaqueId(raw, label) {
  if (typeof raw !== "string") {
    throw new Error(`Invalid ${label}`);
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 256 ||
    trimmed.includes("\0") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed === "." ||
    trimmed === ".."
  ) {
    throw new Error(`Invalid ${label}`);
  }
  return trimmed;
}

function isV1TextPreviewable(baseMime, fileName) {
  if (baseMime.startsWith("text/") || V1_TEXT_MEDIA_TYPES.has(baseMime)) {
    return true;
  }
  const ext =
    typeof fileName === "string" ? path.extname(fileName).toLowerCase() : "";
  return ext.length > 0 && V1_TEXT_EXTENSIONS.has(ext);
}

function sanitizeV1CacheSegment(raw, fallback) {
  const cleaned =
    typeof raw === "string"
      ? raw.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 128)
      : "";
  if (
    !cleaned ||
    cleaned === "." ||
    cleaned === ".." ||
    WINDOWS_RESERVED_DEVICE_RE.test(cleaned)
  ) {
    return fallback;
  }
  return cleaned;
}

async function handleV1FileContent(fileId, previewOnly = false) {
  const safeId = assertValidV1OpaqueId(fileId, "fileId");
  const encodedId = encodeURIComponent(safeId);
  const file = await v1Request("GET", `/files/${encodedId}`);
  const { buffer, contentType } = await v1RequestBinary(
    `/files/${encodedId}/content`
  );
  const rawMime =
    (file && typeof file.media_type === "string" && file.media_type) ||
    contentType ||
    "application/octet-stream";
  const baseMime = rawMime.split(";")[0].trim().toLowerCase();

  // Preview consumers only need the bounded text or image URL. Avoid sending
  // an extra base64 copy of the entire attachment across IPC for each card.
  /** @type {{ file: unknown; base64?: string; dataUrl?: string; text?: string; truncated?: boolean }} */
  const result = { file };
  if (!previewOnly) result.base64 = buffer.toString("base64");
  if (baseMime.startsWith("image/") && /^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/i.test(baseMime)) {
    result.dataUrl = `data:${baseMime};base64,${result.base64 ?? buffer.toString("base64")}`;
  }
  if (isV1TextPreviewable(baseMime, file?.name || "")) {
    if (buffer.length <= V1_TEXT_PREVIEW_MAX_BYTES) {
      result.text = buffer.toString("utf8");
      result.truncated = false;
    } else {
      result.text = new TextDecoder().decode(buffer.subarray(0, V1_TEXT_PREVIEW_MAX_BYTES), { stream: true });
      result.truncated = true;
    }
  }
  return result;
}

function attachmentFileName(file) {
  const name = typeof file?.name === "string" ? path.basename(file.name) : "attachment";
  const { name: stem, ext } = path.parse(name);
  // Preserve the actual extension even when truncating a long suggested name.
  return /^[.][a-zA-Z0-9_-]{1,16}$/.test(ext)
    ? sanitizeSaveFileName(stem, "attachment") + ext
    : sanitizeSaveFileName(name, "attachment");
}

async function saveAttachmentAs(fileId) {
  const encoded = encodeURIComponent(assertValidV1OpaqueId(fileId, "fileId"));
  const file = await v1Request("GET", `/files/${encoded}`);
  const chosen = await dialog.showSaveDialog(mainWindow, {
    defaultPath: attachmentFileName(file),
    properties: ["showOverwriteConfirmation", "createDirectory"],
  });
  if (chosen.canceled || !chosen.filePath) return { canceled: true };
  const target = assertSafeLocalPathString(chosen.filePath);
  const { buffer } = await v1RequestBinary(`/files/${encoded}/content`);
  try {
    await writeNewCopy(target, buffer);
  } catch (error) {
    if (error?.code === "EEXIST") return { error: "exists" };
    if (error?.code === "ENOSPC") return { error: "space" };
    if (error?.code === "EPERM" || error?.code === "EACCES") return { error: "denied" };
    throw error;
  }
  return { path: target };
}

async function handleV1OpenFile(opts) {
  if (!opts || typeof opts !== "object") {
    throw new Error("Invalid file open request");
  }
  const safeId = assertValidV1OpaqueId(opts.fileId, "fileId");
  const encodedId = encodeURIComponent(safeId);
  const reveal = Boolean(opts.reveal);
  const file = await v1Request("GET", `/files/${encodedId}`);

  if (
    file &&
    typeof file.workspace_path === "string" &&
    file.workspace_path.trim().length > 0 &&
    typeof opts.workspaceRoot === "string" &&
    opts.workspaceRoot.trim().length > 0
  ) {
    const relWorkspacePath = file.workspace_path.trim();
    if (relWorkspacePath.includes("\0") || path.isAbsolute(relWorkspacePath)) {
      throw new Error("Invalid workspace file path");
    }
    const realRoot = await resolveExistingLocalDir(opts.workspaceRoot);
    const resolvedTarget = path.resolve(realRoot, relWorkspacePath);
    if (!isPathInsideDir(resolvedTarget, realRoot)) {
      throw new Error("Workspace file escapes project root");
    }
    const realTarget = await fs.promises.realpath(resolvedTarget);
    if (!isPathInsideDir(realTarget, realRoot)) {
      throw new Error("Workspace file symlink escapes project root");
    }
    const openRes = await openResolvedLocalPath(shell, resolvedTarget, realTarget, reveal);
    return { ...openRes, path: realTarget };
  }

  const { buffer } = await v1RequestBinary(`/files/${encodedId}/content`);
  const cacheId = sanitizeV1CacheSegment(file?.id || safeId, "file");
  const cachePath = await cacheAttachment(os.tmpdir(), cacheId, attachmentFileName(file), buffer);
  const openRes = await safeOpenLocalPath(cachePath, reveal);
  return { ...openRes, path: cachePath };
}

async function handleV1UploadLocalFile(payload) {
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid file upload payload");
  }
  const chatId = assertValidV1OpaqueId(payload.chatId, "chatId");
  const safeInput = assertSafeLocalPathString(payload.filePath);
  const realPath = await fs.promises.realpath(path.resolve(safeInput));
  assertSafeLocalPathString(realPath);

  const stat = await fs.promises.stat(realPath);
  if (!stat.isFile()) {
    throw new Error("Selected upload path is not a regular file");
  }
  if (stat.size > V1_MAX_UPLOAD_BYTES) {
    throw new Error("Selected file exceeds 16 MiB upload limit");
  }

  const buffer = await fs.promises.readFile(realPath);
  const data_base64 = buffer.toString("base64");
  return v1Request("POST", `/chats/${encodeURIComponent(chatId)}/files`, {
    name: path.basename(realPath),
    data_base64,
  });
}

async function handleV1McpOAuthStart(serverId) {
  const safeServerId = assertValidV1OpaqueId(serverId, "serverId");
  const res = await v1Request(
    "POST",
    `/extensions/mcp_servers/${encodeURIComponent(safeServerId)}/oauth/start`
  );
  const rawUrl =
    res && typeof res === "object" && typeof res.authorization_url === "string"
      ? res.authorization_url
      : "";
  if (!rawUrl || rawUrl.length > 8192) {
    throw new Error("Invalid MCP OAuth authorization URL");
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid MCP OAuth authorization URL");
  }

  const isAllowedProtocol =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && parsed.hostname === "127.0.0.1");
  if (!isAllowedProtocol || parsed.username !== "" || parsed.password !== "") {
    throw new Error("Refused to open untrusted MCP OAuth authorization URL");
  }

  await shell.openExternal(parsed.href);
  return {
    ok: true,
    ...(typeof res.expires_at === "number" ? { expires_at: res.expires_at } : {}),
  };
}

async function handleV1ChatgptLoginStart() {
  const res = await v1Request("POST", "/auth/chatgpt/login/start", {});
  const rawUrl =
    res && typeof res === "object" && typeof res.authorization_url === "string"
      ? res.authorization_url
      : "";
  if (!rawUrl || rawUrl.length > 8192) {
    throw new Error("Invalid ChatGPT OAuth authorization URL");
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid ChatGPT OAuth authorization URL");
  }

  const isOfficialOpenAI =
    parsed.protocol === "https:" &&
    parsed.hostname === "auth.openai.com" &&
    parsed.port === "";
  if (!isOfficialOpenAI || parsed.username !== "" || parsed.password !== "") {
    throw new Error("Refused to open untrusted ChatGPT authorization URL");
  }

  await shell.openExternal(parsed.href);
  return {
    ok: true,
    ...(typeof res.expires_at === "number" ? { expires_at: res.expires_at } : {}),
    ...(typeof res.callback_port === "number"
      ? { callback_port: res.callback_port }
      : {}),
  };
}

async function handlePickSingleFile(options) {
  /** @type {import("electron").OpenDialogOptions} */
  const dialogOptions = {
    properties: ["openFile"],
  };
  if (options && typeof options === "object") {
    if (typeof options.title === "string" && options.title.trim().length > 0) {
      dialogOptions.title = options.title.trim().slice(0, 120);
    }
    if (Array.isArray(options.filters)) {
      const cleanFilters = [];
      for (const item of options.filters.slice(0, 20)) {
        if (!item || typeof item !== "object") continue;
        const name =
          typeof item.name === "string" && item.name.trim().length > 0
            ? item.name.trim().slice(0, 80)
            : "Files";
        const extensions = Array.isArray(item.extensions)
          ? item.extensions
              .filter(
                (ext) =>
                  typeof ext === "string" && /^[a-zA-Z0-9*]{1,16}$/.test(ext)
              )
              .slice(0, 32)
          : [];
        if (extensions.length > 0) {
          cleanFilters.push({ name, extensions });
        }
      }
      if (cleanFilters.length > 0) {
        dialogOptions.filters = cleanFilters;
      }
    }
  }

  const result = await dialog.showOpenDialog(mainWindow, dialogOptions);
  if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
    return { canceled: true };
  }
  const selected = result.filePaths[0];
  return {
    canceled: false,
    path: selected,
    name: path.basename(selected),
  };
}

function createMainWindow() {
  if (!desktopReady || (mainWindow && !mainWindow.isDestroyed())) return;
  const initialState = loadWindowState(app, screen);
  const iconPath = resolveAppIcon();

  mainWindow = new BrowserWindow({
    x: initialState.x,
    y: initialState.y,
    width: initialState.width,
    height: initialState.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    frame: false,
    titleBarStyle: "hidden",
    backgroundColor: "#0b0c10",
    show: false,
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      webviewTag: false,
      allowRunningInsecureContent: false,
    },
  });

  if (process.platform === "win32") updateTaskbarProgress(mainWindow, desktopUpdater?.status());
  mainWindow.webContents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) menuReady = false;
  });
  trackWindowState(mainWindow, app, initialState);

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  mainWindow.webContents.on("will-navigate", (event, targetUrl) => {
    try {
      const parsed = new URL(targetUrl);
      if (activeDevUrl && parsed.origin === DEV_ORIGIN) {
        return;
      }
      if (
        !activeDevUrl &&
        parsed.protocol === "file:" &&
        normalizeFsPath(fileURLToPath(parsed)) === normalizeFsPath(DIST_INDEX)
      ) {
        return;
      }
    } catch {
      // block malformed URLs
    }
    event.preventDefault();
  });

  mainWindow.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });

  mainWindow.webContents.on(
    "console-message",
    (event, legacyLevel, legacyMessage, legacyLine, legacySourceId) => {
      const rawLevel =
        event && typeof event === "object" && event.level !== undefined
          ? event.level
          : legacyLevel;
      const isErrorLevel =
        (typeof rawLevel === "number" && rawLevel >= 2) ||
        (typeof rawLevel === "string" &&
          (rawLevel.toLowerCase() === "error" ||
            rawLevel.toLowerCase() === "warning"));
      if (!isErrorLevel) return;

      const rawMessage =
        event && typeof event === "object" && typeof event.message === "string"
          ? event.message
          : typeof legacyMessage === "string"
            ? legacyMessage
            : "";
      if (!rawMessage) return;

      const sourceId =
        event && typeof event === "object" && typeof event.sourceId === "string"
          ? event.sourceId
          : typeof legacySourceId === "string"
            ? legacySourceId
            : "";
      const lineNumber =
        event && typeof event === "object" && typeof event.lineNumber === "number"
          ? event.lineNumber
          : typeof legacyLine === "number"
            ? legacyLine
            : 0;

      const levelTag =
        typeof rawLevel === "string"
          ? rawLevel.toUpperCase()
          : rawLevel >= 3
            ? "ERROR"
            : "WARN";
      const location = sourceId
        ? ` (${sourceId}${lineNumber ? `:${lineNumber}` : ""})`
        : "";
      const sanitizedText = rawMessage.replace(/[\r\n]+/g, " ").slice(0, 2000);
      appendUiLogLine(`[${levelTag}]${location} ${sanitizedText}`);
    }
  );

  mainWindow.webContents.on("context-menu", (_event, params) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    /** @type {import("electron").MenuItemConstructorOptions[]} */
    const menuItems = [];

    if (params.isEditable) {
      menuItems.push(
        { role: "undo", enabled: Boolean(params.editFlags?.canUndo) },
        { role: "redo", enabled: Boolean(params.editFlags?.canRedo) },
        { type: "separator" },
        { role: "cut", enabled: Boolean(params.editFlags?.canCut) },
        { role: "copy", enabled: Boolean(params.editFlags?.canCopy) },
        { role: "paste", enabled: Boolean(params.editFlags?.canPaste) },
        { role: "selectAll", enabled: Boolean(params.editFlags?.canSelectAll) }
      );
    } else if (
      typeof params.selectionText === "string" &&
      params.selectionText.trim().length > 0
    ) {
      menuItems.push({ role: "copy" }, { role: "selectAll" });
    }

    if (typeof params.linkURL === "string" && /^https?:\/\//i.test(params.linkURL)) {
      let safeLinkHref = null;
      try {
        const parsedLink = new URL(params.linkURL);
        if (parsedLink.protocol === "https:" || parsedLink.protocol === "http:") {
          safeLinkHref = parsedLink.href;
        }
      } catch {
        // ignore invalid link URL
      }
      if (safeLinkHref) {
        if (menuItems.length > 0) {
          menuItems.push({ type: "separator" });
        }
        menuItems.push(
          {
            label: "Copy Link Address",
            click: () => {
              clipboard.writeText(safeLinkHref);
            },
          },
          {
            label: "Open Link in Browser",
            click: () => {
              void shell.openExternal(safeLinkHref).catch(() => {});
            },
          }
        );
      }
    }

    if (menuItems.length > 0) {
      Menu.buildFromTemplate(menuItems).popup({ window: mainWindow });
    }
  });

  mainWindow.on("focus", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.flashFrame(false);
    }
  });

  mainWindow.on("maximize", broadcastWindowState);
  mainWindow.on("unmaximize", broadcastWindowState);
  mainWindow.on("hide", broadcastWindowState);
  mainWindow.on("show", broadcastWindowState);
  mainWindow.on("minimize", broadcastWindowState);
  mainWindow.on("restore", broadcastWindowState);
  mainWindow.on("enter-full-screen", broadcastWindowState);
  mainWindow.on("leave-full-screen", broadcastWindowState);
  mainWindow.webContents.on("did-finish-load", broadcastWindowState);

  let shown = false;
  const revealWindow = () => {
    if (shown || !mainWindow || mainWindow.isDestroyed()) return;
    shown = true;
    if (initialState.maximized) {
      mainWindow.maximize();
    }
    mainWindow.show();
    broadcastWindowState();
  };

  mainWindow.once("ready-to-show", revealWindow);
  const showFallback = setTimeout(revealWindow, 2500);
  if (typeof showFallback.unref === "function") {
    showFallback.unref();
  }

  mainWindow.on("close", (event) => {
    if (!isQuitting && desktopPreferences.closeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on("closed", () => {
    menuReady = false;
    clearTimeout(showFallback);
    mainWindow = null;
  });

  if (activeDevUrl) {
    void mainWindow.loadURL(activeDevUrl);
  } else {
    void mainWindow.loadFile(DIST_INDEX);
  }
}

app.setAppUserModelId(APP_ID);
app.setName(APP_NAME);

// Keep built-in browser tabs natively visible (`document.visibilityState === "visible"`)
// even when covered by other windows or parked in the invisible host window.
{
  const disabledFeatures = String(app.commandLine.getSwitchValue("disable-features") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!disabledFeatures.includes("CalculateNativeWinOcclusion")) {
    disabledFeatures.push("CalculateNativeWinOcclusion");
    app.commandLine.appendSwitch("disable-features", disabledFeatures.join(","));
  }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock({ newChat: pendingNewChat });
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  if (process.platform === "win32") {
    registerWindowsIdentity({
      app, shell, execPath: process.execPath, sourceDir: app.getAppPath(),
      iconPath: resolveAppIcon(), warn: (message) => appendUiLogLine(`[WARN] ${message}`),
    });
  }
  app.on("second-instance", (_event, _argv, _cwd, data) => {
    if (data?.newChat === true) pendingNewChat = true;
    showMainWindow();
    flushNewChat();
  });

  app.on("web-contents-created", (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => {
      event.preventDefault();
    });
  });

  app.on("before-quit", (event) => {
    // The restart transaction may still abort. Keep the desktop available
    // until the helper receives the backend's durable commit.
    if (agentRestartReserved) { event.preventDefault(); return; }
    isQuitting = true;
    if (!backendShutdownDone) {
      event.preventDefault();
      if (backendShutdownInFlight) return;
      backendShutdownInFlight = true;
      automationsManager?.stop();
      const update = pendingDesktopUpdate;
      const options = update ? { forUpdate: true }
        : quitFromTray ? { cancelAgents: true } : { preserveResponsibilities: true };
      void shutdownBackend(options).then(async () => {
        // A tray click can arrive while an ordinary window close checks whether
        // to keep the service running.
        if (quitFromTray && !options.cancelAgents && !update) await shutdownBackend({ cancelAgents: true });
        update?.installer.unref();
        backendShutdownDone = true;
        app.quit();
      }).catch(async (error) => {
        if (update) {
          await update.cancel();
          pendingDesktopUpdate = null;
          desktopUpdater.installFailed(error.code === "update_busy" ? "busy" : "install");
        }
        backendShutdownInFlight = false;
        isQuitting = false;
        quitFromTray = false;
        automationsManager?.start();
        showMainWindow();
        if (!update) dialog.showErrorBox("Subwake", `无法确认 Subwake 后端已退出。\n${error.message}`);
      });
      return;
    }
    stopEventStream();
    desktopUpdater?.stop();
    abortAllRequests();
    clearLoginExpiryTimer();
    clearLoginPollTimer();
    if (builtinBrowser) {
      void builtinBrowser.shutdown().catch(() => {});
    }
    if (accountsManager) {
      accountsManager.stopAutoMonitor();
    }
    if (tray && !tray.isDestroyed()) {
      tray.destroy();
      tray = null;
    }
  });

  app.on("window-all-closed", () => {
    if (
      process.platform !== "darwin" &&
      (!desktopPreferences.closeToTray || isQuitting)
    ) {
      app.quit();
    }
  });

  app.on("activate", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      showMainWindow();
    } else if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });

  void app.whenReady().then(async () => {
    if (process.platform === "win32" && path.basename(process.execPath).toLowerCase() === "subwakeapp.exe") {
      listenForAgentRestart({
        dataDir: getV1DataDir(),
        reserve() {
          if (isQuitting || backendShutdownInFlight || pendingDesktopUpdate || agentRestartReserved) return false;
          if (!reserveBackendRestart()) return false;
          agentRestartReserved = true;
          return true;
        },
        release() { agentRestartReserved = false; releaseBackendRestart(); },
        commit() {
          agentRestartReserved = false;
          isQuitting = true;
          backendShutdownDone = true; // The originating backend owns its graceful shutdown.
          automationsManager?.stop();
          if (builtinBrowser) {
            void builtinBrowser.shutdown().catch(() => {});
          }
          // A renderer's beforeunload handler can veto app.quit(). The helper
          // already has a committed restart and is waiting for this exact desktop.
          setTimeout(() => app.exit(0), 8000).unref();
          app.quit();
        },
        log: appendUiLogLine,
      });
    }
    await loadDesktopPreferences().catch(() => {});
    desktopUpdater = new DesktopUpdater({
      userData: app.getPath("userData"),
      ...installationInfo(process.execPath, app.getAppPath()),
      fetch: (url, options) => net.fetch(url, options),
      onChange: (state) => {
        if (process.platform === "win32") updateTaskbarProgress(mainWindow, state);
        const contents = mainWindow?.webContents;
        if (contents && !contents.isDestroyed()) contents.send("subwake:update-status", state);
      },
    });
    await desktopUpdater.start();
    installApplicationMenu();
    registerIpcHandlers();
    await getBuiltinBrowser()
      .startRpcServer()
      .catch((err) => {
        appendUiLogLine(
          `[WARN] Built-in browser RPC startup failed: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    installSystemTray();
    getAutomationsManager().start();
    await getAccountsManager().init().catch(() => {});
    getAccountsManager().startAutoMonitor();
    desktopReady = true;
    createMainWindow();
  });
}
