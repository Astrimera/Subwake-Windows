"use strict";

const { contextBridge, ipcRenderer, webUtils } = require("electron");

// A sandboxed preload can’t import local modules.
const supportedLocales = new Set(["zh-CN", "zh-TW", "en-US", "ja-JP", "es-ES", "fr-FR", "de-DE"]);

// Page load can finish before React subscribes. Release the main process's
// ordered queue only when both kinds of navigation have a live listener.
let navigationReady = false;
function syncNavigationReady() {
  const ready = ipcRenderer.listenerCount("subwake:menu-command") > 0 &&
    ipcRenderer.listenerCount("subwake:notification-click") > 0;
  if (ready === navigationReady) return;
  navigationReady = ready;
  ipcRenderer.send("subwake:navigation-ready", ready);
}

function subscribeNavigation(channel, handler) {
  ipcRenderer.on(channel, handler);
  syncNavigationReady();
  return () => {
    ipcRenderer.removeListener(channel, handler);
    syncNavigationReady();
  };
}

const subwakeBridge = Object.freeze({
  developmentBuild: typeof process !== "undefined" && process.argv.includes("--subwake-development-build"),
  request(routePath, body, options) {
    const cleanOptions =
      options && typeof options === "object"
        ? {
            requestId:
              typeof options.requestId === "string"
                ? options.requestId
                : undefined,
            timeout:
              typeof options.timeout === "number" ? options.timeout : undefined,
            target:
              options.target === "runtime" || options.target === "coordinator"
                ? options.target
                : undefined,
          }
        : undefined;

    return ipcRenderer.invoke("subwake:request", {
      path: routePath,
      body,
      options: cleanOptions,
    });
  },

  abort(requestId) {
    if (typeof requestId !== "string" || requestId.length === 0) {
      return Promise.resolve();
    }
    return ipcRenderer.invoke("subwake:abort", requestId);
  },

  pickFolder() {
    return ipcRenderer.invoke("subwake:pick-folder");
  },

  pickFiles(options) {
    const cleanOptions =
      options && typeof options === "object"
        ? {
            multiple: options.multiple !== false,
            title:
              typeof options.title === "string" ? options.title : undefined,
            filters: Array.isArray(options.filters)
              ? options.filters
                  .filter((f) => f && typeof f === "object")
                  .map((f) => ({
                    name: typeof f.name === "string" ? f.name : "Files",
                    extensions: Array.isArray(f.extensions)
                      ? f.extensions.filter((e) => typeof e === "string")
                      : [],
                  }))
              : undefined,
          }
        : undefined;
    return ipcRenderer.invoke("subwake:pick-files", cleanOptions);
  },

  listProjects() {
    return ipcRenderer.invoke("subwake:list-projects");
  },

  saveProjects(projects) {
    return ipcRenderer.invoke("subwake:save-projects", projects);
  },

  openPathSafe(targetPath, revealOnly = false) {
    return ipcRenderer.invoke(
      "subwake:open-path-safe",
      targetPath,
      Boolean(revealOnly)
    );
  },

  inspectLocalPaths(paths, options) {
    const cleanPaths = Array.isArray(paths)
      ? paths.filter((p) => typeof p === "string").slice(0, 32)
      : [];
    const cleanOptions =
      options && typeof options === "object"
        ? {
            includeThumbnails: Boolean(options.includeThumbnails),
            includeChildren: options.includeChildren !== false,
            maxChildren:
              typeof options.maxChildren === "number" ? options.maxChildren : undefined,
          }
        : undefined;
    return ipcRenderer.invoke("subwake:inspect-local-paths", cleanPaths, cleanOptions);
  },

  previewLocalFile(targetPath) {
    return ipcRenderer.invoke("subwake:preview-local-file", targetPath);
  },

  startFileDrag(targetPath) {
    if (typeof targetPath !== "string" || !targetPath.trim()) return;
    ipcRenderer.send("subwake:start-file-drag", targetPath);
  },

  getPathForFile(file) {
    try {
      if (webUtils && typeof webUtils.getPathForFile === "function") {
        const resolved = webUtils.getPathForFile(file);
        return typeof resolved === "string" && resolved.trim() ? resolved.trim() : "";
      }
    } catch {
      // Non-native File objects (e.g. pasted blobs) have no disk path
    }
    return "";
  },

  openExternal(url) {
    return ipcRenderer.invoke("subwake:open-external", url);
  },

  windowAction(action) {
    return ipcRenderer.invoke("subwake:window-action", action);
  },

  onWindowState(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    const handler = (_event, state) => {
      if (state && typeof state === "object") {
        listener({
          maximized: Boolean(state.maximized),
          hidden: Boolean(state.hidden),
          platform:
            typeof state.platform === "string" ? state.platform : "win32",
        });
      }
    };
    ipcRenderer.on("subwake:window-state", handler);
    return () => {
      ipcRenderer.removeListener("subwake:window-state", handler);
    };
  },

  onMenuCommand(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    const handler = (_event, command) => {
      if (typeof command === "string") {
        listener(command);
      }
    };
    return subscribeNavigation("subwake:menu-command", handler);
  },

  ensureBackend() {
    return ipcRenderer.invoke("subwake:ensure-backend");
  },

  listAgentRoles(projectCwd) {
    return ipcRenderer.invoke(
      "subwake:list-agent-roles",
      typeof projectCwd === "string" ? projectCwd : null
    );
  },

  saveAgentRole(input) {
    if (!input || typeof input !== "object") {
      return Promise.reject(new Error("Invalid agent role payload"));
    }
    return ipcRenderer.invoke("subwake:save-agent-role", {
      scope: input.scope,
      fileName: input.fileName,
      content: input.content,
      expectedRevision: input.expectedRevision,
      projectCwd:
        typeof input.projectCwd === "string" ? input.projectCwd : null,
    });
  },

  deleteAgentRole(targetPath, expectedRevision) {
    return ipcRenderer.invoke("subwake:delete-agent-role", targetPath, expectedRevision);
  },

  getTraySettings() {
    return ipcRenderer.invoke("subwake:get-tray-settings");
  },

  setTraySettings(opts) {
    const closeToTray =
      opts && typeof opts === "object" && opts.closeToTray !== undefined
        ? Boolean(opts.closeToTray)
        : undefined;
    return ipcRenderer.invoke("subwake:set-tray-settings", { closeToTray });
  },

  setTrayStatus(info) {
    const cleanInfo =
      info && typeof info === "object"
        ? {
            locale: supportedLocales.has(info.locale) ? info.locale : undefined,
            scheduled: Number.isSafeInteger(info.scheduled) ? info.scheduled : 0,
            running:
              typeof info.running === "number" && Number.isFinite(info.running)
                ? info.running
                : 0,
            unread:
              typeof info.unread === "number" && Number.isFinite(info.unread)
                ? info.unread
                : 0,
            approvals:
              typeof info.approvals === "number" &&
              Number.isFinite(info.approvals)
                ? info.approvals
                : 0,
          }
        : { running: 0, unread: 0, approvals: 0 };
    return ipcRenderer.invoke("subwake:set-tray-status", cleanInfo);
  },

  getUpdateStatus() {
    return ipcRenderer.invoke("subwake:get-update-status");
  },

  checkForUpdate() {
    return ipcRenderer.invoke("subwake:check-for-update");
  },

  setUpdatePreferences(patch) {
    const settings = {};
    if (typeof patch?.enabled === "boolean") settings.enabled = patch.enabled;
    if (patch?.channel === "stable" || patch?.channel === "beta") settings.channel = patch.channel;
    return ipcRenderer.invoke("subwake:set-update-preferences", settings);
  },

  installUpdate() {
    return ipcRenderer.invoke("subwake:install-update");
  },

  onUpdateStatus(listener) {
    const handle = (_event, status) => listener(status);
    ipcRenderer.on("subwake:update-status", handle);
    return () => ipcRenderer.removeListener("subwake:update-status", handle);
  },

  getDesktopPreferences() {
    return ipcRenderer.invoke("subwake:get-desktop-preferences");
  },

  setDesktopPreferences(patch) {
    const cleanPatch = {};
    if (patch && typeof patch === "object") {
      if (patch.closeToTray !== undefined) {
        cleanPatch.closeToTray = Boolean(patch.closeToTray);
      }
      if (patch.notificationsEnabled !== undefined) {
        cleanPatch.notificationsEnabled = Boolean(patch.notificationsEnabled);
      }
      if (patch.notificationPreviews !== undefined) {
        cleanPatch.notificationPreviews = Boolean(patch.notificationPreviews);
      }
    }
    return ipcRenderer.invoke("subwake:set-desktop-preferences", cleanPatch);
  },

  sendNotification(payload) {
    if (!payload || typeof payload !== "object") {
      return Promise.resolve({ ok: false });
    }
    const locale = typeof document === "undefined" ? undefined : document.documentElement.lang;
    const cleanPayload = {
      title: typeof payload.title === "string" ? payload.title : "",
      body: typeof payload.body === "string" ? payload.body : "",
      deliverySeq: Number.isSafeInteger(payload.deliverySeq) ? payload.deliverySeq : undefined,
      terminalRunId: typeof payload.terminalRunId === "string" ? payload.terminalRunId : undefined,
      locale: supportedLocales.has(locale) ? locale : undefined,
      tag: typeof payload.tag === "string" ? payload.tag : undefined,
      sessionId:
        typeof payload.sessionId === "string" ? payload.sessionId : undefined,
      threadId:
        typeof payload.threadId === "string" ? payload.threadId : undefined,
      page: typeof payload.page === "string" ? payload.page : undefined,
      urgent: Boolean(payload.urgent),
    };
    return ipcRenderer.invoke("subwake:notify", cleanPayload);
  },

  onNotificationClick(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    const handler = (_event, payload) => {
      if (payload && typeof payload === "object") {
        listener({
          deliverySeq: Number.isSafeInteger(payload.deliverySeq) ? payload.deliverySeq : undefined,
          sessionId:
            typeof payload.sessionId === "string"
              ? payload.sessionId
              : undefined,
          threadId:
            typeof payload.threadId === "string" ? payload.threadId : undefined,
          page: typeof payload.page === "string" ? payload.page : undefined,
        });
      }
    };
    return subscribeNavigation("subwake:notification-click", handler);
  },

  gitStatus(cwd) {
    return ipcRenderer.invoke(
      "subwake:git-status",
      typeof cwd === "string" ? cwd : ""
    );
  },

  gitDiff(cwd, filePath = null, staged = false) {
    return ipcRenderer.invoke("subwake:git-diff", {
      cwd: typeof cwd === "string" ? cwd : "",
      filePath: typeof filePath === "string" ? filePath : null,
      staged: Boolean(staged),
    });
  },

  gitStage(cwd, paths = [], all = false) {
    return ipcRenderer.invoke("subwake:git-stage", {
      cwd: typeof cwd === "string" ? cwd : "",
      paths: Array.isArray(paths)
        ? paths.filter((p) => typeof p === "string")
        : [],
      all: Boolean(all),
    });
  },

  gitUnstage(cwd, paths = [], all = false) {
    return ipcRenderer.invoke("subwake:git-unstage", {
      cwd: typeof cwd === "string" ? cwd : "",
      paths: Array.isArray(paths)
        ? paths.filter((p) => typeof p === "string")
        : [],
      all: Boolean(all),
    });
  },

  gitDiscard(cwd, filePath, untracked = false) {
    return ipcRenderer.invoke("subwake:git-discard", {
      cwd: typeof cwd === "string" ? cwd : "",
      filePath: typeof filePath === "string" ? filePath : "",
      untracked: Boolean(untracked),
    });
  },

  gitBranches(cwd) {
    return ipcRenderer.invoke(
      "subwake:git-branches",
      typeof cwd === "string" ? cwd : ""
    );
  },

  gitSwitchBranch(cwd, branch, create = false) {
    return ipcRenderer.invoke("subwake:git-switch-branch", {
      cwd: typeof cwd === "string" ? cwd : "",
      branch: typeof branch === "string" ? branch : "",
      create: Boolean(create),
    });
  },

  gitCommit(cwd, message, expectedStaged, confirmedTree) {
    return ipcRenderer.invoke("subwake:git-commit", {
      expectedStaged, confirmedTree,
      cwd: typeof cwd === "string" ? cwd : "",
      message: typeof message === "string" ? message : "",
    });
  },

  readCodexConfig() {
    return ipcRenderer.invoke("subwake:read-codex-config");
  },

  saveCodexConfig(content, revision) {
    return ipcRenderer.invoke("subwake:save-codex-config", content, revision);
  },

  openInApp(cwd, target) {
    return ipcRenderer.invoke("subwake:open-in-app", {
      cwd: typeof cwd === "string" ? cwd : "",
      target: typeof target === "string" ? target : "",
    });
  },

  saveMarkdownFile(defaultName, content) {
    return ipcRenderer.invoke("subwake:save-markdown", {
      defaultName:
        typeof defaultName === "string" && defaultName.trim().length > 0
          ? defaultName
          : "export.md",
      content: typeof content === "string" ? content : "",
    });
  },

  saveSvgCopy(name, content) {
    return ipcRenderer.invoke("subwake:save-svg-copy", { name, content });
  },

  saveFollowupsFile(defaultName, content) {
    return ipcRenderer.invoke("subwake:save-followups", {
      defaultName: typeof defaultName === "string" ? defaultName : "followups.json",
      content: typeof content === "string" ? content : "",
    });
  },

  listAutomations() {
    return ipcRenderer.invoke("subwake:automations-list");
  },

  saveAutomation(item) {
    if (!item || typeof item !== "object") {
      return Promise.reject(new Error("Invalid automation payload"));
    }
    return ipcRenderer.invoke("subwake:automations-save", item);
  },

  setAutomationEnabled(id, enabled) {
    return ipcRenderer.invoke("subwake:automations-enabled", id, enabled);
  },

  deleteAutomation(id) {
    return ipcRenderer.invoke(
      "subwake:automations-delete",
      typeof id === "string" ? id : ""
    );
  },

  runAutomationNow(id) {
    return ipcRenderer.invoke(
      "subwake:automations-run",
      typeof id === "string" ? id : ""
    );
  },

  onAutomationsUpdated(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    const handler = (_event, items) => {
      if (Array.isArray(items)) {
        listener(items);
      }
    };
    ipcRenderer.on("subwake:automations-updated", handler);
    return () => {
      ipcRenderer.removeListener("subwake:automations-updated", handler);
    };
  },

  listAccounts() {
    return ipcRenderer.invoke("subwake:accounts-list");
  },

  addApiAccount(input) {
    if (!input || typeof input !== "object") {
      return Promise.reject(new Error("Invalid API account payload"));
    }
    const cleanInput = {
      provider: typeof input.provider === "string" ? input.provider : "custom",
      label: typeof input.label === "string" ? input.label : undefined,
      url: typeof input.url === "string" ? input.url : "",
      api_key: typeof input.api_key === "string" ? input.api_key : undefined,
      protocol:
        input.protocol === "responses" ||
        input.protocol === "chat_completions" ||
        input.protocol === ""
          ? input.protocol
          : undefined,
      model: typeof input.model === "string" ? input.model : undefined,
      name: typeof input.name === "string" ? input.name : undefined,
      context_window:
        typeof input.context_window === "number" &&
        Number.isFinite(input.context_window)
          ? input.context_window
          : undefined,
      input_price:
        typeof input.input_price === "number" &&
        Number.isFinite(input.input_price)
          ? input.input_price
          : input.input_price === null
            ? null
            : undefined,
      output_price:
        typeof input.output_price === "number" &&
        Number.isFinite(input.output_price)
          ? input.output_price
          : input.output_price === null
            ? null
            : undefined,
      efforts: Array.isArray(input.efforts)
        ? input.efforts.filter((item) => typeof item === "string")
        : undefined,
      vision: typeof input.vision === "boolean" ? input.vision : undefined,
    };
    return ipcRenderer.invoke("subwake:accounts-add-api", cleanInput);
  },

  updateAccount(id, patch) {
    const cleanPatch = {};
    if (patch && typeof patch === "object") {
      if (typeof patch.label === "string") {
        cleanPatch.label = patch.label;
      }
      if (typeof patch.enabled === "boolean") {
        cleanPatch.enabled = patch.enabled;
      }
    }
    return ipcRenderer.invoke("subwake:accounts-update", {
      id: typeof id === "string" ? id : "",
      patch: cleanPatch,
    });
  },

  removeAccount(id, deleteModels = false) {
    return ipcRenderer.invoke("subwake:accounts-remove", {
      id: typeof id === "string" ? id : "",
      deleteModels: Boolean(deleteModels),
    });
  },

  reorderAccounts(orderedIds) {
    return ipcRenderer.invoke(
      "subwake:accounts-reorder",
      Array.isArray(orderedIds)
        ? orderedIds.filter((item) => typeof item === "string")
        : []
    );
  },

  activateAccount(id) {
    return ipcRenderer.invoke(
      "subwake:accounts-activate",
      typeof id === "string" ? id : ""
    );
  },

  setAccountsAutoManage(opts) {
    const cleanOpts = {};
    if (opts && typeof opts === "object") {
      if (typeof opts.autoManage === "boolean") {
        cleanOpts.autoManage = opts.autoManage;
      }
      if (
        typeof opts.failoverThresholdPct === "number" &&
        Number.isFinite(opts.failoverThresholdPct)
      ) {
        cleanOpts.failoverThresholdPct = opts.failoverThresholdPct;
      }
    }
    return ipcRenderer.invoke("subwake:accounts-set-auto", cleanOpts);
  },

  syncAccounts(opts) {
    const cleanOpts =
      opts && typeof opts === "object"
        ? { checkFailover: Boolean(opts.checkFailover) }
        : { checkFailover: false };
    return ipcRenderer.invoke("subwake:accounts-sync", cleanOpts);
  },

  onAccountsUpdated(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    const handler = (_event, state) => {
      if (state && typeof state === "object") {
        listener(state);
      }
    };
    ipcRenderer.on("subwake:accounts-updated", handler);
    return () => {
      ipcRenderer.removeListener("subwake:accounts-updated", handler);
    };
  },

  // Subwake Rust Backend v1 IPC
  v1Request(method, routePath, body, options) {
    const cleanOptions =
      options && typeof options === "object"
        ? {
            requestId:
              typeof options.requestId === "string"
                ? options.requestId
                : undefined,
            timeout:
              typeof options.timeout === "number" &&
              Number.isFinite(options.timeout)
                ? options.timeout
                : undefined,
          }
        : undefined;
    return ipcRenderer.invoke("subwake:v1-request", {
      method: typeof method === "string" ? method : "",
      path: typeof routePath === "string" ? routePath : "",
      body,
      options: cleanOptions,
    });
  },

  v1Capabilities() {
    return ipcRenderer.invoke("subwake:v1-capabilities");
  },

  v1FileContent(fileId, previewOnly = false) {
    return ipcRenderer.invoke(
      "subwake:v1-file-content",
      typeof fileId === "string" ? fileId : "",
      previewOnly === true
    );
  },

  v1SaveFile(fileId) {
    return ipcRenderer.invoke("subwake:v1-save-file", typeof fileId === "string" ? fileId : "");
  },

  v1OpenFile(opts) {
    const cleanOpts =
      opts && typeof opts === "object"
        ? {
            fileId: typeof opts.fileId === "string" ? opts.fileId : "",
            reveal: Boolean(opts.reveal),
            workspaceRoot:
              typeof opts.workspaceRoot === "string"
                ? opts.workspaceRoot
                : null,
          }
        : { fileId: "", reveal: false, workspaceRoot: null };
    return ipcRenderer.invoke("subwake:v1-open-file", cleanOpts);
  },

  v1UploadLocalFile(chatId, filePath) {
    return ipcRenderer.invoke("subwake:v1-upload-local-file", {
      chatId: typeof chatId === "string" ? chatId : "",
      filePath: typeof filePath === "string" ? filePath : "",
    });
  },

  v1StreamStart(afterSeq) {
    return ipcRenderer.invoke(
      "subwake:v1-stream-start",
      typeof afterSeq === "number" && Number.isFinite(afterSeq) ? afterSeq : 0
    );
  },

  v1StreamStop() {
    return ipcRenderer.invoke("subwake:v1-stream-stop");
  },

  onV1Event(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    const handler = (_event, payload) => {
      if (payload && typeof payload === "object") {
        listener(payload);
      }
    };
    ipcRenderer.on("subwake:v1-event", handler);
    return () => {
      ipcRenderer.removeListener("subwake:v1-event", handler);
    };
  },

  onV1StreamStatus(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    const handler = (_event, status) => {
      if (status && typeof status === "object") {
        listener(status);
      }
    };
    ipcRenderer.on("subwake:v1-stream-status", handler);
    return () => {
      ipcRenderer.removeListener("subwake:v1-stream-status", handler);
    };
  },

  v1StartMcpOAuth(serverId) {
    return ipcRenderer.invoke(
      "subwake:v1-mcp-oauth-start",
      typeof serverId === "string" ? serverId : ""
    );
  },

  v1StartChatgptLogin(options) {
    return ipcRenderer.invoke("subwake:v1-chatgpt-login-start", options);
  },

  pickSingleFile(options) {
    const cleanOptions =
      options && typeof options === "object"
        ? {
            title:
              typeof options.title === "string" ? options.title : undefined,
            filters: Array.isArray(options.filters)
              ? options.filters
                  .filter((f) => f && typeof f === "object")
                  .map((f) => ({
                    name: typeof f.name === "string" ? f.name : "Files",
                    extensions: Array.isArray(f.extensions)
                      ? f.extensions.filter((e) => typeof e === "string")
                      : [],
                  }))
              : undefined,
          }
        : undefined;
    return ipcRenderer.invoke("subwake:pick-single-file", cleanOptions);
  },

  openBuiltinBrowser(url) {
    return ipcRenderer.invoke(
      "subwake:browser-open",
      typeof url === "string" ? url : undefined
    );
  },

  getBuiltinBrowserStatus() {
    return ipcRenderer.invoke("subwake:browser-status");
  },

  previewBuiltinBrowserTab(id, url) {
    return ipcRenderer.invoke("subwake:browser-tab-preview", id, url);
  },

  runBuiltinBrowserAction(payload) {
    return ipcRenderer.invoke("subwake:browser-action", payload);
  },

  setBuiltinBrowserViewport(rect) {
    const clean =
      rect && typeof rect === "object"
        ? {
            visible: Boolean(rect.visible),
            owner: rect.owner === "page" || rect.owner === "dock" ? rect.owner : undefined,
            project_id: typeof rect.project_id === "string" || rect.project_id === null ? rect.project_id : undefined,
            x: typeof rect.x === "number" && Number.isFinite(rect.x) ? rect.x : undefined,
            y: typeof rect.y === "number" && Number.isFinite(rect.y) ? rect.y : undefined,
            width: typeof rect.width === "number" && Number.isFinite(rect.width) ? rect.width : undefined,
            height: typeof rect.height === "number" && Number.isFinite(rect.height) ? rect.height : undefined,
          }
        : { visible: false };
    return ipcRenderer.invoke("subwake:browser-set-viewport", clean);
  },

  onBuiltinBrowserStatus(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    const handler = (_event, status) => {
      if (status && typeof status === "object") {
        listener(status);
      }
    };
    ipcRenderer.on("subwake:browser-status", handler);
    return () => {
      ipcRenderer.removeListener("subwake:browser-status", handler);
    };
  },

  onBuiltinBrowserReveal(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    const handler = (_event, req) => {
      if (req && typeof req === "object") {
        listener(req);
      }
    };
    ipcRenderer.on("subwake:browser-reveal", handler);
    return () => {
      ipcRenderer.removeListener("subwake:browser-reveal", handler);
    };
  },

  listDesktopPlugins() {
    return ipcRenderer.invoke("subwake:desktop-plugins-list");
  },

  setDesktopPluginEnabled(id, enabled) {
    return ipcRenderer.invoke("subwake:desktop-plugins-set-enabled", id, enabled);
  },

  runDesktopPluginAction(id, action) {
    return ipcRenderer.invoke("subwake:desktop-plugins-run-action", id, action);
  },

  onDesktopPluginsChanged(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    const handler = () => listener();
    ipcRenderer.on("subwake:desktop-plugins-changed", handler);
    return () => {
      ipcRenderer.removeListener("subwake:desktop-plugins-changed", handler);
    };
  },
});

contextBridge.exposeInMainWorld("subwake", subwakeBridge);
