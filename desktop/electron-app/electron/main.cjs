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
  nativeTheme,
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
  requestBackend,
  abortRequest,
  abortAllRequests,
  ensureBackend,
  shutdownBackend,
  v1Request,
  v1RequestBinary,
  getBackendCapabilities,
  startEventStream,
  stopEventStream,
} = require("./coordinatorClient.cjs");
const {
  ALLOWED_NATIVE_RPC_METHODS,
  nativeAppServerClient,
  parseAgentRoleToml,
  desktopRoot,
} = require("./nativeAppServerClient.cjs");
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
const { AutomationsManager } = require("./automationsManager.cjs");
const { AccountsManager } = require("./accountsManager.cjs");

const DEV_ORIGIN = "http://127.0.0.1:5178";
const DIST_DIR = path.resolve(__dirname, "..", "dist");
const DIST_INDEX = path.join(DIST_DIR, "index.html");
const ASSETS_DIR = path.resolve(__dirname, "..", "..", "assets");

const LOGIN_EXPIRY_MS = 10 * 60 * 1000;
const LOGIN_WATCH_INTERVAL_MS = 2500;
const MAX_PROJECTS = 500;
const MAX_CODEX_CONFIG_BYTES = 1024 * 1024;
const MAX_CODEX_GLOBAL_STATE_BYTES = 16 * 1024 * 1024;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_UI_LOG_BYTES = 2 * 1024 * 1024;
const UI_LOG_PATH = path.join(desktopRoot, "logs", "codey-ui.log");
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
// uuid.uuid5(uuid.NAMESPACE_DNS, "codey.desktop.tray.rainbow")
const WINDOWS_TRAY_GUID = computeUuidV5(
  UUID_NAMESPACE_DNS,
  "codey.desktop.tray.rainbow"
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

const DANGEROUS_EXTENSIONS = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".ps1",
  ".vbs",
  ".vbe",
  ".js",
  ".jse",
  ".wsf",
  ".wsh",
  ".msi",
  ".msp",
  ".scr",
  ".com",
  ".pif",
  ".lnk",
  ".hta",
  ".reg",
  ".cpl",
  ".jar",
]);

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
]);

const WINDOWS_RESERVED_DEVICE_RE =
  /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

const MAX_AGENT_ROLE_BYTES = 512 * 1024;
const MAX_MARKDOWN_SAVE_BYTES = 32 * 1024 * 1024;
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
  ".env",
  ".lock",
  ".diff",
  ".patch",
]);
const SAFE_AGENT_ROLE_FILENAME_RE = /^[a-zA-Z0-9_-]{1,64}\.toml$/;
const ALLOWED_NOTIFICATION_PAGES = new Set([
  "codey",
  "codex",
  "skills",
  "plugins",
  "mcp",
  "agents",
  "automations",
  "monitor",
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
let backendShutdownDone = false;
let backendShutdownInFlight = false;
let desktopPreferences = {
  closeToTray: true,
  notificationsEnabled: true,
};
/** @type {AutomationsManager | null} */
let automationsManager = null;
/** @type {AccountsManager | null} */
let accountsManager = null;
/** @type {Set<import("electron").Notification>} */
const activeNotifications = new Set();

let currentTrayTooltip = "CodeY";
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
  uiLogWriteQueue = uiLogWriteQueue
    .then(async () => {
      await fs.promises.mkdir(path.dirname(UI_LOG_PATH), { recursive: true });
      try {
        const stat = await fs.promises.stat(UI_LOG_PATH);
        if (stat.size >= MAX_UI_LOG_BYTES) {
          const rotatedPath = `${UI_LOG_PATH}.1`;
          try {
            await fs.promises.rename(UI_LOG_PATH, rotatedPath);
          } catch {
            await fs.promises.truncate(UI_LOG_PATH, 0).catch(() => {});
          }
        }
      } catch {
        // file does not exist yet
      }
      await fs.promises.appendFile(UI_LOG_PATH, line, "utf8");
    })
    .catch(() => {
      // Never allow diagnostic logging errors to crash the main process
    });
}

function resolveDevUrl() {
  const raw = process.env.CODEY_DEV_URL;
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw);
    if (parsed.origin === DEV_ORIGIN) {
      return parsed.href;
    }
  } catch {
    // ignore invalid CODEY_DEV_URL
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
    throw new Error("CodeY IPC requires the main application frame");
  }
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    event.sender !== mainWindow.webContents
  ) {
    throw new Error("CodeY IPC requires the main application window");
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
  const candidates = [
    path.join(ASSETS_DIR, "codey.ico"),
    path.join(ASSETS_DIR, "codey.png"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // try next icon
    }
  }
  return undefined;
}

function resolveTrayIcon() {
  const preferred = nativeTheme.shouldUseDarkColors
    ? ["codey-tray-dark.ico", "codey-tray-light.ico", "codey.ico", "codey.png"]
    : ["codey-tray-light.ico", "codey-tray-dark.ico", "codey.ico", "codey.png"];
  for (const fileName of preferred) {
    const candidate = path.join(ASSETS_DIR, fileName);
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // try next tray icon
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

function assertSafeLocalPathString(targetPath) {
  if (
    typeof targetPath !== "string" ||
    targetPath.length === 0 ||
    targetPath.includes("\0")
  ) {
    throw new Error("Invalid local file path");
  }
  const trimmed = targetPath.trim();
  if (!trimmed) {
    throw new Error("Invalid local file path");
  }
  // Reject UNC paths (\\server\share, //server/share) and Windows device/extended paths (\\.\, \\?\, \\?\UNC\)
  if (
    /^[\\/]{2}/.test(trimmed) ||
    /^\\\\[.?]\\/i.test(trimmed) ||
    /^\/\/[.?]\//i.test(trimmed)
  ) {
    throw new Error("UNC and device paths are not allowed");
  }
  if (!path.isAbsolute(trimmed)) {
    throw new Error("Path must be absolute");
  }
  if (process.platform === "win32") {
    if (!/^[A-Za-z]:[\\/]/.test(trimmed)) {
      throw new Error("Windows path must include a local drive letter");
    }
    const segments = trimmed.slice(3).split(/[\\/]+/).filter(Boolean);
    for (const segment of segments) {
      if (WINDOWS_RESERVED_DEVICE_RE.test(segment)) {
        throw new Error("Reserved Windows device paths are not allowed");
      }
    }
  }
  return trimmed;
}

async function safeOpenLocalPath(targetPath, revealOnly = false) {
  const safeInput = assertSafeLocalPathString(targetPath);
  const resolved = path.resolve(safeInput);

  if (
    /^[\\/]{2}/.test(resolved) ||
    (process.platform === "win32" && !/^[A-Za-z]:\\/.test(resolved))
  ) {
    throw new Error("Resolved path is not a safe local path");
  }

  let realPath;
  try {
    realPath = await fs.promises.realpath(resolved);
  } catch {
    throw new Error("Target file or folder does not exist");
  }

  // Re-verify realpath to block symlinks/junctions pointing to UNC shares or device paths
  if (
    /^[\\/]{2}/.test(realPath) ||
    (process.platform === "win32" && !/^[A-Za-z]:\\/.test(realPath))
  ) {
    throw new Error("Symlink target points outside local filesystem");
  }

  const extResolved = path.extname(resolved).toLowerCase();
  const extReal = path.extname(realPath).toLowerCase();
  const isDangerous =
    DANGEROUS_EXTENSIONS.has(extResolved) || DANGEROUS_EXTENSIONS.has(extReal);

  if (Boolean(revealOnly) || isDangerous) {
    shell.showItemInFolder(realPath);
    return { ok: true, revealed: true, opened: false };
  }

  const openError = await shell.openPath(realPath);
  if (openError) {
    throw new Error(openError);
  }
  return { ok: true, opened: true, revealed: false };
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

async function readPreferencesObject() {
  try {
    const raw = await fs.promises.readFile(getPreferencesFilePath(), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

async function loadDesktopPreferences() {
  const prefs = await readPreferencesObject();
  desktopPreferences = {
    closeToTray: prefs.closeToTray !== false,
    notificationsEnabled: prefs.notificationsEnabled !== false,
  };
  return { ...desktopPreferences };
}

async function saveDesktopPreferences(patch) {
  const existing = await readPreferencesObject();
  const nextCloseToTray =
    patch && typeof patch === "object" && patch.closeToTray !== undefined
      ? Boolean(patch.closeToTray)
      : desktopPreferences.closeToTray;
  const nextNotificationsEnabled =
    patch && typeof patch === "object" && patch.notificationsEnabled !== undefined
      ? Boolean(patch.notificationsEnabled)
      : desktopPreferences.notificationsEnabled;

  const updated = {
    ...existing,
    closeToTray: nextCloseToTray,
    notificationsEnabled: nextNotificationsEnabled,
  };

  const filePath = getPreferencesFilePath();
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const data = JSON.stringify(updated, null, 2);

  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(tmpPath, data, "utf8");
  try {
    await fs.promises.rename(tmpPath, filePath);
  } catch {
    await fs.promises.writeFile(filePath, data, "utf8");
    await fs.promises.unlink(tmpPath).catch(() => {});
  }

  desktopPreferences = {
    closeToTray: nextCloseToTray,
    notificationsEnabled: nextNotificationsEnabled,
  };
  return { ...desktopPreferences };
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
      : "CodeY";
  const body =
    typeof payload.body === "string" ? payload.body.trim().slice(0, 500) : "";

  /** @type {{ sessionId?: string; threadId?: string; page?: string }} */
  const clickPayload = {};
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
    const notif = new Notification({
      title,
      body,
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
        mainWindow.webContents.send("codey:notification-click", clickPayload);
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
  } catch {
    throw new Error("Workspace directory does not exist");
  }
  assertSafeLocalPathString(realPath);
  if (/[\r\n]/.test(realPath)) {
    throw new Error("Resolved directory path contains invalid newline characters");
  }
  const stat = await fs.promises.stat(realPath);
  if (!stat.isDirectory()) {
    throw new Error("Target path must be a directory");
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
      ["/d", "/c", `"${onPathCmd}" "%CODEY_OPEN_TARGET%"`],
      {
        windowsHide: true,
        windowsVerbatimArguments: true,
        env: {
          ...process.env,
          CODEY_OPEN_TARGET: realPath,
        },
      }
    );
  }

  return {
    ok: false,
    error: isVsCode ? "VS Code not found on this machine" : "Cursor not found on this machine",
  };
}

async function openWorkspaceInApp(cwd, target) {
  if (typeof target !== "string" || !ALLOWED_OPEN_APP_TARGETS.has(target)) {
    return { ok: false, error: "Unsupported external application target" };
  }

  const realPath = await resolveExistingLocalDir(cwd);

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

async function saveMarkdownFileDialog(payload) {
  if (!payload || typeof payload !== "object" || typeof payload.content !== "string") {
    throw new Error("Invalid markdown save payload");
  }
  if (Buffer.byteLength(payload.content, "utf8") > MAX_MARKDOWN_SAVE_BYTES) {
    throw new Error("Markdown content exceeds maximum allowed size");
  }

  const sanitizedName = sanitizeSaveFileName(payload.defaultName, "export");
  const defaultPath = sanitizedName.toLowerCase().endsWith(".md")
    ? sanitizedName
    : `${sanitizedName}.md`;

  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath,
    filters: [{ name: "Markdown", extensions: ["md"] }],
  });
  if (result.canceled || !result.filePath) {
    return { canceled: true };
  }

  await fs.promises.writeFile(result.filePath, payload.content, "utf8");
  return { canceled: false, path: result.filePath };
}

function getAutomationsManager() {
  if (!automationsManager) {
    automationsManager = new AutomationsManager({
      storagePath: path.join(app.getPath("userData"), "automations.json"),
      nativeClient: nativeAppServerClient,
      validateCwd: assertSafeLocalPathString,
      onUpdate: (items) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents.send("codey:automations-updated", items);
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
      syncConnectionsAndNative: async (state, options = {}) => {
        const freshState =
          state && typeof state === "object"
            ? state
            : await requestBackend("/api/model-connections", undefined, {
                timeout: 5000,
                target: "coordinator",
              }).catch(() => null);
        if (freshState) {
          await syncNativeClientWithConnections(freshState, {
            forceRestartIfRunning: Boolean(options.forceRestartIfRunning),
          }).catch(() => {});
          notifyModelConnectionsUpdated(freshState);
        }
        return freshState;
      },
      readNativeAccount: async () => {
        if (nativeAppServerClient.getStatus().state !== "ready") {
          return null;
        }
        try {
          return await nativeAppServerClient.request(
            "account/read",
            { refreshToken: false },
            { timeout: 4000 }
          );
        } catch {
          return null;
        }
      },
      readNativeRateLimits: async () => {
        if (nativeAppServerClient.getStatus().state !== "ready") {
          return null;
        }
        try {
          return await nativeAppServerClient.request(
            "account/rateLimits/read",
            {},
            { timeout: 4000 }
          );
        } catch {
          return null;
        }
      },
      openExternal: (u) => shell.openExternal(u),
      onUpdate: (state) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents.send("codey:accounts-updated", state);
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
      return { path: configPath, exists: false, content: "" };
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
  return { path: configPath, exists: true, content };
}

async function saveCodexConfigFile(content) {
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
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;

  await fs.promises.writeFile(tmpPath, content, "utf8");
  try {
    await fs.promises.rename(tmpPath, targetPath);
  } catch {
    await fs.promises.writeFile(targetPath, content, "utf8");
    await fs.promises.unlink(tmpPath).catch(() => {});
  }

  return { ok: true, path: configPath };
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
  return path.join(getCodexHomeDir(), "codey-agents");
}

function getProjectAgentRolesDir(projectCwd) {
  const safeCwd = assertSafeLocalPathString(projectCwd);
  return path.join(path.resolve(safeCwd), ".codex", "codey-agents");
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
      const stat = await fs.promises.stat(fullPath);
      if (!stat.isFile() || stat.size > MAX_AGENT_ROLE_BYTES) {
        continue;
      }
      const realFile = await fs.promises.realpath(fullPath);
      if (!isPathInsideDir(realFile, realDir)) {
        continue;
      }
      const content = await fs.promises.readFile(realFile, "utf8");
      results.push(
        parseAgentRoleToml(content, {
          scope,
          path: fullPath,
          readOnly,
        })
      );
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
    targetDir = path.join(realProjectCwd, ".codex", "codey-agents");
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

  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmpPath, content, "utf8");
  try {
    await fs.promises.rename(tmpPath, targetPath);
  } catch {
    await fs.promises.writeFile(targetPath, content, "utf8");
    await fs.promises.unlink(tmpPath).catch(() => {});
  }

  return parseAgentRoleToml(content, {
    scope,
    path: targetPath,
    readOnly: false,
  });
}

async function deleteAgentRole(targetPath) {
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
    path.basename(parentDir).toLowerCase() === "codey-agents" &&
    path.basename(path.dirname(parentDir)).toLowerCase() === ".codex";

  if (!isUserRole && !isProjectRole) {
    throw new Error(
      "Agent role deletion is restricted to user or project codey-agents directories"
    );
  }

  await fs.promises.unlink(realFile);
  return { ok: true };
}

async function syncNativeClientWithConnections(state, options = {}) {
  if (!state || typeof state !== "object") return;
  const forceRestartIfRunning = Boolean(options.forceRestartIfRunning);
  const status = nativeAppServerClient.getStatus();
  const isRunning = status.state === "ready" || status.state === "starting";
  const prevConfig = nativeAppServerClient.getActiveLaunchConfig();
  const nextConfig = nativeAppServerClient.setLaunchConnections(state);

  if (!isRunning) {
    return;
  }

  let shouldRestart = forceRestartIfRunning;
  if (!shouldRestart && prevConfig) {
    const models = Array.isArray(state.models) ? state.models : [];
    const activeEntryStillExists =
      typeof prevConfig.entryModel === "string" &&
      models.some(
        (m) => m && typeof m.id === "string" && m.id === prevConfig.entryModel
      );
    if (
      prevConfig.apiOnly !== nextConfig.apiOnly ||
      prevConfig.unconfigured !== nextConfig.unconfigured ||
      (prevConfig.apiOnly && nextConfig.apiOnly && !activeEntryStillExists)
    ) {
      shouldRestart = true;
    }
  }

  if (shouldRestart) {
    await nativeAppServerClient.restart();
  }
}

function notifyModelConnectionsUpdated(state) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("codey:native-event", {
    kind: "notification",
    method: "account/updated",
    params: {
      chatgpt: Boolean(state?.chatgpt),
      openai: Boolean(state?.openai),
      ready: Boolean(
        state?.openai ||
          state?.chatgpt ||
          (Array.isArray(state?.models) && state.models.length > 0)
      ),
    },
  });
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
  if (body && typeof body === "object" && body.apply === true) {
    await syncNativeClientWithConnections(state, {
      forceRestartIfRunning: false,
    }).catch(() => {});
  } else if (nativeAppServerClient.getStatus().state === "stopped") {
    nativeAppServerClient.setLaunchConnections(state);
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
  return {
    maximized: Boolean(
      mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized()
    ),
    platform: process.platform,
  };
}

function broadcastWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("codey:window-state", getWindowStateInfo());
}

function emitMenuCommand(command) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("codey:menu-command", command);
}

function showMainWindow() {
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

function formatTrayTooltip(info) {
  if (!info || typeof info !== "object") {
    return "CodeY";
  }
  const clampCount = (v) =>
    typeof v === "number" && Number.isFinite(v) && v > 0
      ? Math.min(Math.floor(v), 9999)
      : 0;
  const running = clampCount(info.running);
  const approvals = clampCount(info.approvals);
  const unread = clampCount(info.unread);
  const parts = [];
  if (running > 0) parts.push(`${running} running`);
  if (approvals > 0) {
    parts.push(`${approvals} pending approval${approvals === 1 ? "" : "s"}`);
  }
  if (unread > 0) parts.push(`${unread} unread`);
  return parts.length > 0 ? `CodeY · ${parts.join(" · ")}` : "CodeY";
}

function updateTrayStatus(info) {
  currentTrayTooltip = formatTrayTooltip(info);
  if (!tray || tray.isDestroyed()) {
    return { ok: false };
  }
  try {
    tray.setToolTip(currentTrayTooltip);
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
    tray.setToolTip(currentTrayTooltip);
    const contextMenu = Menu.buildFromTemplate([
      {
        label: "Show CodeY",
        click: () => showMainWindow(),
      },
      {
        label: "Global Agents Monitor",
        click: () => {
          showMainWindow();
          emitMenuCommand("open-monitor");
        },
      },
      {
        label: "Settings",
        click: () => {
          showMainWindow();
          emitMenuCommand("open-settings");
        },
      },
      { type: "separator" },
      {
        label: "Quit",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(contextMenu);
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
          label: "Native Codex",
          click: () => emitMenuCommand("open-codex"),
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
          id: "codey-agents-tasks",
          label: "CodeY Agents & Tasks",
          click: () => emitMenuCommand("open-monitor"),
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpcHandlers() {
  if (ipcRegistered) return;
  ipcRegistered = true;

  ipcMain.handle("codey:request", async (event, req) => {
    assertTrustedSender(event);
    if (!req || typeof req !== "object" || typeof req.path !== "string") {
      throw new Error("Invalid CodeY request");
    }

    const rawPath = req.path;
    const qIdx = rawPath.indexOf("?");
    const rawPathname = qIdx === -1 ? rawPath : rawPath.slice(0, qIdx);
    if (
      !rawPathname.startsWith("/") ||
      rawPathname.startsWith("//") ||
      rawPathname.includes("\\")
    ) {
      throw new Error("Invalid CodeY request path");
    }

    const targetUrl = new URL(rawPath, "http://127.0.0.1");
    if (targetUrl.origin !== "http://127.0.0.1") {
      throw new Error("Invalid CodeY request target");
    }

    const pathname = targetUrl.pathname;
    if (pathname === "/api/rpc") {
      const method =
        req.body && typeof req.body === "object" ? req.body.method : undefined;
      if (typeof method !== "string" || !ALLOWED_RPC_METHODS.has(method)) {
        throw new Error("Unsupported CodeY RPC method");
      }
    } else if (!ALLOWED_ROUTES.has(pathname)) {
      throw new Error("Unsupported CodeY operation");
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

  ipcMain.handle("codey:abort", async (event, requestId) => {
    assertTrustedSender(event);
    if (typeof requestId === "string" && requestId.length > 0) {
      abortRequest(requestId);
    }
  });

  ipcMain.handle("codey:pick-folder", async (event) => {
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

  ipcMain.handle("codey:pick-files", async (event) => {
    assertTrustedSender(event);
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ["openFile", "multiSelections"],
    });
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

  ipcMain.handle("codey:list-projects", async (event) => {
    assertTrustedSender(event);
    return listProjects();
  });

  ipcMain.handle("codey:save-projects", async (event, projects) => {
    assertTrustedSender(event);
    return saveProjects(projects);
  });

  ipcMain.handle("codey:open-path-safe", async (event, targetPath, revealOnly) => {
    assertTrustedSender(event);
    return safeOpenLocalPath(targetPath, Boolean(revealOnly));
  });

  ipcMain.handle("codey:open-external", async (event, rawUrl) => {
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

  ipcMain.handle("codey:window-action", async (event, action) => {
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
        const snapshot = getWindowStateInfo();
        mainWindow.close();
        return snapshot;
      }
      case "getState":
        return getWindowStateInfo();
      default:
        throw new Error("Unsupported window action");
    }
  });

  ipcMain.handle("codey:ensure-backend", async (event) => {
    assertTrustedSender(event);
    return ensureBackend();
  });

  ipcMain.handle("codey:native-rpc", async (event, req) => {
    assertTrustedSender(event);
    if (!req || typeof req !== "object" || typeof req.method !== "string") {
      throw new Error("Invalid native RPC request");
    }

    const method = req.method;
    if (!ALLOWED_NATIVE_RPC_METHODS.has(method)) {
      throw new Error(`Unsupported native RPC method: ${method}`);
    }

    const params = req.params;
    if (method === "fs/readFile") {
      await assertSafeNativeReadFileParams(params);
    }

    const opts =
      req.options && typeof req.options === "object" ? req.options : {};
    const timeout =
      typeof opts.timeout === "number" &&
      Number.isFinite(opts.timeout) &&
      opts.timeout > 0
        ? opts.timeout
        : undefined;

    const result = await nativeAppServerClient.request(method, params, {
      timeout,
    });

    if (
      method === "mcpServer/oauth/login" &&
      result &&
      typeof result === "object" &&
      typeof result.authorizationUrl === "string" &&
      result.authorizationUrl.length > 0
    ) {
      let parsed;
      try {
        parsed = new URL(result.authorizationUrl);
      } catch {
        throw new Error("Invalid MCP OAuth authorization URL");
      }
      if (
        parsed.protocol !== "https:" ||
        parsed.username !== "" ||
        parsed.password !== ""
      ) {
        throw new Error("Refused untrusted MCP OAuth authorization URL");
      }
      return {
        ...result,
        authorizationUrl: parsed.href,
      };
    }

    return result;
  });

  ipcMain.handle("codey:native-respond", async (event, payload) => {
    assertTrustedSender(event);
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid native RPC response payload");
    }
    const { requestId, result, error } = payload;
    if (typeof requestId !== "string" && typeof requestId !== "number") {
      throw new Error("Invalid native RPC requestId");
    }
    const cleanError =
      error && typeof error === "object"
        ? {
            code: typeof error.code === "number" ? error.code : -32000,
            message:
              typeof error.message === "string"
                ? error.message
                : "Request rejected",
          }
        : undefined;
    return nativeAppServerClient.respond(requestId, result, cleanError);
  });

  ipcMain.handle("codey:native-status", async (event) => {
    assertTrustedSender(event);
    return nativeAppServerClient.getStatus();
  });

  ipcMain.handle("codey:native-restart", async (event) => {
    assertTrustedSender(event);
    return nativeAppServerClient.restart({ refreshConnections: true });
  });

  if (!nativeEventsWired) {
    nativeEventsWired = true;
    nativeAppServerClient.onEvent((payload) => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      mainWindow.webContents.send("codey:native-event", payload);
    });
  }

  ipcMain.handle("codey:list-agent-roles", async (event, projectCwd) => {
    assertTrustedSender(event);
    return listAgentRoles(projectCwd);
  });

  ipcMain.handle("codey:save-agent-role", async (event, input) => {
    assertTrustedSender(event);
    return saveAgentRole(input);
  });

  ipcMain.handle("codey:delete-agent-role", async (event, targetPath) => {
    assertTrustedSender(event);
    return deleteAgentRole(targetPath);
  });

  ipcMain.handle("codey:get-tray-settings", async (event) => {
    assertTrustedSender(event);
    return loadTraySettings();
  });

  ipcMain.handle("codey:set-tray-settings", async (event, opts) => {
    assertTrustedSender(event);
    return saveTraySettings(opts);
  });

  ipcMain.handle("codey:set-tray-status", async (event, info) => {
    assertTrustedSender(event);
    return updateTrayStatus(info);
  });

  ipcMain.handle("codey:get-desktop-preferences", async (event) => {
    assertTrustedSender(event);
    return loadDesktopPreferences();
  });

  ipcMain.handle("codey:set-desktop-preferences", async (event, patch) => {
    assertTrustedSender(event);
    return saveDesktopPreferences(patch);
  });

  ipcMain.handle("codey:notify", async (event, payload) => {
    assertTrustedSender(event);
    return showDesktopNotification(payload);
  });

  ipcMain.handle("codey:git-status", async (event, cwd) => {
    assertTrustedSender(event);
    return getGitStatus(cwd, assertSafeLocalPathString);
  });

  ipcMain.handle("codey:git-diff", async (event, payload) => {
    assertTrustedSender(event);
    const cwd = payload && typeof payload === "object" ? payload.cwd : undefined;
    const filePath =
      payload && typeof payload === "object" && typeof payload.filePath === "string"
        ? payload.filePath
        : null;
    const staged = Boolean(payload && typeof payload === "object" && payload.staged);
    return getGitDiff(cwd, filePath, staged, assertSafeLocalPathString);
  });

  ipcMain.handle("codey:git-stage", async (event, payload) => {
    assertTrustedSender(event);
    const cwd = payload && typeof payload === "object" ? payload.cwd : undefined;
    const paths =
      payload && typeof payload === "object" && Array.isArray(payload.paths)
        ? payload.paths
        : [];
    const all = Boolean(payload && typeof payload === "object" && payload.all);
    return gitStage(cwd, paths, all, assertSafeLocalPathString);
  });

  ipcMain.handle("codey:git-unstage", async (event, payload) => {
    assertTrustedSender(event);
    const cwd = payload && typeof payload === "object" ? payload.cwd : undefined;
    const paths =
      payload && typeof payload === "object" && Array.isArray(payload.paths)
        ? payload.paths
        : [];
    const all = Boolean(payload && typeof payload === "object" && payload.all);
    return gitUnstage(cwd, paths, all, assertSafeLocalPathString);
  });

  ipcMain.handle("codey:git-discard", async (event, payload) => {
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

  ipcMain.handle("codey:git-branches", async (event, cwd) => {
    assertTrustedSender(event);
    return gitBranches(cwd, assertSafeLocalPathString);
  });

  ipcMain.handle("codey:git-switch-branch", async (event, payload) => {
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

  ipcMain.handle("codey:git-commit", async (event, payload) => {
    assertTrustedSender(event);
    const cwd = payload && typeof payload === "object" ? payload.cwd : undefined;
    const message =
      payload && typeof payload === "object" && typeof payload.message === "string"
        ? payload.message
        : "";
    return gitCommit(cwd, message, assertSafeLocalPathString);
  });

  ipcMain.handle("codey:read-codex-config", async (event) => {
    assertTrustedSender(event);
    return readCodexConfigFile();
  });

  ipcMain.handle("codey:save-codex-config", async (event, content) => {
    assertTrustedSender(event);
    return saveCodexConfigFile(content);
  });

  ipcMain.handle("codey:read-codex-sidebar-state", async (event) => {
    assertTrustedSender(event);
    return readCodexSidebarStateFile();
  });

  ipcMain.handle("codey:open-in-app", async (event, payload) => {
    assertTrustedSender(event);
    const cwd = payload && typeof payload === "object" ? payload.cwd : undefined;
    const target = payload && typeof payload === "object" ? payload.target : undefined;
    return openWorkspaceInApp(cwd, target);
  });

  ipcMain.handle("codey:save-markdown", async (event, payload) => {
    assertTrustedSender(event);
    return saveMarkdownFileDialog(payload);
  });

  ipcMain.handle("codey:automations-list", async (event) => {
    assertTrustedSender(event);
    return getAutomationsManager().list();
  });

  ipcMain.handle("codey:automations-save", async (event, item) => {
    assertTrustedSender(event);
    return getAutomationsManager().save(item);
  });

  ipcMain.handle("codey:automations-delete", async (event, id) => {
    assertTrustedSender(event);
    return getAutomationsManager().remove(id);
  });

  ipcMain.handle("codey:automations-run", async (event, id) => {
    assertTrustedSender(event);
    return getAutomationsManager().runNow(id);
  });

  ipcMain.handle("codey:accounts-list", async (event) => {
    assertTrustedSender(event);
    return getAccountsManager().list();
  });

  ipcMain.handle("codey:accounts-add-chatgpt", async (event, label) => {
    assertTrustedSender(event);
    return getAccountsManager().addChatgptAccount(
      typeof label === "string" ? label : undefined
    );
  });

  ipcMain.handle("codey:accounts-cancel-chatgpt", async (event) => {
    assertTrustedSender(event);
    return getAccountsManager().cancelChatgptAccountAdd();
  });

  ipcMain.handle("codey:accounts-add-api", async (event, input) => {
    assertTrustedSender(event);
    return getAccountsManager().addApiAccount(input);
  });

  ipcMain.handle("codey:accounts-update", async (event, payload) => {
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

  ipcMain.handle("codey:accounts-remove", async (event, payload) => {
    assertTrustedSender(event);
    const id = payload && typeof payload === "object" ? payload.id : "";
    const deleteModels = Boolean(
      payload && typeof payload === "object" && payload.deleteModels
    );
    return getAccountsManager().removeAccount(id, deleteModels);
  });

  ipcMain.handle("codey:accounts-reorder", async (event, orderedIds) => {
    assertTrustedSender(event);
    return getAccountsManager().reorderAccounts(orderedIds);
  });

  ipcMain.handle("codey:accounts-activate", async (event, id) => {
    assertTrustedSender(event);
    return getAccountsManager().activateAccount(
      typeof id === "string" ? id : ""
    );
  });

  ipcMain.handle("codey:accounts-set-auto", async (event, opts) => {
    assertTrustedSender(event);
    return getAccountsManager().setAutoManage(
      opts && typeof opts === "object" ? opts : {}
    );
  });

  ipcMain.handle("codey:accounts-sync", async (event, opts) => {
    assertTrustedSender(event);
    return getAccountsManager().syncFromRuntime(
      opts && typeof opts === "object"
        ? { checkFailover: Boolean(opts.checkFailover) }
        : { checkFailover: false }
    );
  });

  // CodeY Rust v1 Backend IPC Handlers
  ipcMain.handle("codey:v1-request", async (event, req) => {
    assertTrustedSender(event);
    if (
      !req ||
      typeof req !== "object" ||
      typeof req.method !== "string" ||
      typeof req.path !== "string"
    ) {
      throw new Error("Invalid CodeY v1 request");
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

  ipcMain.handle("codey:v1-capabilities", async (event) => {
    assertTrustedSender(event);
    return getBackendCapabilities();
  });

  ipcMain.handle("codey:v1-file-content", async (event, fileId) => {
    assertTrustedSender(event);
    return handleV1FileContent(fileId);
  });

  ipcMain.handle("codey:v1-open-file", async (event, opts) => {
    assertTrustedSender(event);
    return handleV1OpenFile(opts);
  });

  ipcMain.handle("codey:v1-upload-local-file", async (event, payload) => {
    assertTrustedSender(event);
    return handleV1UploadLocalFile(payload);
  });

  ipcMain.handle("codey:v1-stream-start", async (event, afterSeq) => {
    assertTrustedSender(event);
    const cursor =
      typeof afterSeq === "number" && Number.isFinite(afterSeq) && afterSeq > 0
        ? Math.floor(afterSeq)
        : 0;
    return startEventStream({
      afterSeq: cursor,
      onEvent: (ev) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents.send("codey:v1-event", ev);
      },
      onStatus: (status) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents.send("codey:v1-stream-status", status);
      },
    });
  });

  ipcMain.handle("codey:v1-stream-stop", async (event) => {
    assertTrustedSender(event);
    stopEventStream();
    return { ok: true };
  });

  ipcMain.handle("codey:v1-mcp-oauth-start", async (event, serverId) => {
    assertTrustedSender(event);
    return handleV1McpOAuthStart(serverId);
  });

  ipcMain.handle("codey:pick-single-file", async (event, options) => {
    assertTrustedSender(event);
    return handlePickSingleFile(options);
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

async function handleV1FileContent(fileId) {
  const safeId = assertValidV1OpaqueId(fileId, "fileId");
  const encodedId = encodeURIComponent(safeId);
  const file = await v1Request("GET", `/files/${encodedId}`);
  const { buffer, contentType } = await v1RequestBinary(
    `/files/${encodedId}/content`
  );
  const base64 = buffer.toString("base64");
  const rawMime =
    (file && typeof file.media_type === "string" && file.media_type) ||
    contentType ||
    "application/octet-stream";
  const baseMime = rawMime.split(";")[0].trim().toLowerCase();

  /** @type {{ file: unknown; base64: string; dataUrl?: string; text?: string; truncated?: boolean }} */
  const result = { file, base64 };
  if (baseMime.startsWith("image/") && /^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/i.test(baseMime)) {
    result.dataUrl = `data:${baseMime};base64,${base64}`;
  }
  if (isV1TextPreviewable(baseMime, file?.name || "")) {
    if (buffer.length <= V1_TEXT_PREVIEW_MAX_BYTES) {
      result.text = buffer.toString("utf8");
      result.truncated = false;
    } else {
      result.text = buffer.subarray(0, V1_TEXT_PREVIEW_MAX_BYTES).toString("utf8");
      result.truncated = true;
    }
  }
  return result;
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
    const openRes = await safeOpenLocalPath(realTarget, reveal);
    return { ...openRes, path: realTarget };
  }

  const { buffer } = await v1RequestBinary(`/files/${encodedId}/content`);
  const cacheRoot = path.join(os.tmpdir(), "codey-v1-files");
  const cacheId = sanitizeV1CacheSegment(file?.id || safeId, "file");
  const cacheName = sanitizeSaveFileName(
    path.basename(typeof file?.name === "string" ? file.name : "attachment"),
    "attachment"
  );
  const fileDir = path.join(cacheRoot, cacheId);
  const cachePath = path.join(fileDir, cacheName);
  if (!isPathInsideDir(cachePath, cacheRoot)) {
    throw new Error("Cached file path escaped temp directory");
  }
  await fs.promises.mkdir(fileDir, { recursive: true });
  await fs.promises.writeFile(cachePath, buffer);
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
  const initialState = loadWindowState(app, screen);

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
    icon: resolveAppIcon(),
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
    clearTimeout(showFallback);
    mainWindow = null;
  });

  if (activeDevUrl) {
    void mainWindow.loadURL(activeDevUrl);
  } else {
    void mainWindow.loadFile(DIST_INDEX);
  }
}

app.setAppUserModelId("CodeY.Desktop");
app.setName("CodeY");

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showMainWindow();
  });

  app.on("web-contents-created", (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => {
      event.preventDefault();
    });
  });

  app.on("before-quit", (event) => {
    isQuitting = true;
    stopEventStream();
    abortAllRequests();
    clearLoginExpiryTimer();
    clearLoginPollTimer();
    if (automationsManager) {
      automationsManager.stop();
    }
    if (accountsManager) {
      accountsManager.stopAutoMonitor();
    }
    if (tray && !tray.isDestroyed()) {
      tray.destroy();
      tray = null;
    }
    void nativeAppServerClient.shutdown();
    if (!backendShutdownDone) {
      event.preventDefault();
      if (!backendShutdownInFlight) {
        backendShutdownInFlight = true;
        void shutdownBackend()
          .catch(() => {})
          .finally(() => {
            backendShutdownDone = true;
            app.quit();
          });
      }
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
    await loadDesktopPreferences().catch(() => {});
    installApplicationMenu();
    registerIpcHandlers();
    installSystemTray();
    getAutomationsManager().start();
    await getAccountsManager().init().catch(() => {});
    getAccountsManager().startAutoMonitor();
    createMainWindow();
  });
}
