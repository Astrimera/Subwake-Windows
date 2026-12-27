"use strict";

// Desktop components for installed plugins.
//
// A desktop plugin is an ordinary Codex plugin bundle (`.codex-plugin/plugin.json`).
// The Codex manifest keeps host-specific data under a namespaced `extensions`
// object (Codex itself reads `extensions["com.openai"]`), so Subwake reads
// `extensions.subwake.desktop`:
//
//   "extensions": { "subwake": { "desktop": { "main": "./desktop/main.cjs" } } }
//
// Plugins are installed through the normal plugin import, which snapshots them
// into `<data>/installed-plugins/`, outside the application directory, so
// updates never remove them. A desktop component only runs after the user
// enables it, and it talks to Subwake with a subset of the Codex app-server
// v2 protocol (`thread/start`, `turn/start`, ... and their notifications)
// instead of a Subwake-specific API.

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const EXTENSION_NAMESPACE = "subwake";
const MANIFEST_PATHS = [".codex-plugin/plugin.json", "plugin.json"];
const SNAPSHOT_DIR = "installed-plugins";
const SNAPSHOT_RE = /^package-[A-Za-z0-9_-]{1,64}$/;
const MAX_MANIFEST_BYTES = 256 * 1024;
const ENTRY_EXTENSIONS = new Set([".cjs", ".js"]);
const ACTIVE_RUN_STATES = new Set(["queued", "running", "waiting_approval", "waiting_workers"]);
const MAX_TURN_WAIT_MS = 10 * 60 * 1000;
const MAX_INPUT_FILES = 8;

/** Codex app-server v2 methods available to desktop components. */
const APP_SERVER_METHODS = Object.freeze([
  "model/list",
  "thread/start",
  "thread/resume",
  "turn/start",
  "turn/interrupt",
]);

class AppServerError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}

/** Resolve a manifest `./relative` path inside the plugin root. */
function resolvePluginPath(root, value) {
  if (typeof value !== "string" || !value.startsWith("./") || value.includes("\0")) {
    return null;
  }
  const resolved = path.resolve(root, value);
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return resolved;
}

function readJsonFile(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) {
    throw new Error("plugin manifest is missing or too large");
  }
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(text);
}

/**
 * Read the desktop component declared by the plugin at `root`.
 * Returns null when the plugin has no desktop component.
 */
function readDesktopComponent(root) {
  const realRoot = fs.realpathSync(root);
  for (const relative of MANIFEST_PATHS) {
    const file = path.join(realRoot, relative);
    if (!fs.existsSync(file)) continue;
    const manifest = readJsonFile(file);
    if (!isPlainObject(manifest)) throw new Error(`${relative} must contain a JSON object`);
    const extension = isPlainObject(manifest.extensions) ? manifest.extensions[EXTENSION_NAMESPACE] : null;
    const desktop = isPlainObject(extension) ? extension.desktop : null;
    if (desktop === undefined || desktop === null) continue;
    if (!isPlainObject(desktop)) throw new Error(`extensions.${EXTENSION_NAMESPACE}.desktop must be an object`);
    const main = resolvePluginPath(realRoot, desktop.main);
    if (!main || !ENTRY_EXTENSIONS.has(path.extname(main).toLowerCase())) {
      throw new Error(`extensions.${EXTENSION_NAMESPACE}.desktop.main must be a ./relative .cjs or .js file`);
    }
    const realMain = fs.realpathSync(main);
    if (!realMain.startsWith(realRoot + path.sep) || !fs.statSync(realMain).isFile()) {
      throw new Error("desktop entry must be a file inside the plugin");
    }
    const ui = isPlainObject(manifest.interface) ? manifest.interface : {};
    return {
      root: realRoot,
      manifestPath: relative,
      main: realMain,
      name: typeof manifest.name === "string" ? manifest.name : "",
      version: typeof manifest.version === "string" ? manifest.version : null,
      displayName: typeof ui.displayName === "string" ? ui.displayName : null,
      description:
        typeof ui.shortDescription === "string"
          ? ui.shortDescription
          : typeof manifest.description === "string"
            ? manifest.description
            : "",
      capabilities: Array.isArray(ui.capabilities)
        ? ui.capabilities.filter((item) => typeof item === "string").slice(0, 16)
        : [],
    };
  }
  return null;
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function threadFromChat(chat) {
  return {
    id: chat.id,
    name: typeof chat.title === "string" ? chat.title : null,
    preview: "",
    createdAt: typeof chat.created_at === "number" ? Math.floor(chat.created_at / 1000) : nowSeconds(),
    updatedAt: typeof chat.updated_at === "number" ? Math.floor(chat.updated_at / 1000) : nowSeconds(),
    turns: [],
  };
}

function turnStatus(state) {
  if (ACTIVE_RUN_STATES.has(state)) return "inProgress";
  if (state === "succeeded") return "completed";
  if (state === "cancelled") return "interrupted";
  return "failed";
}

function turnFromRun(run, items = []) {
  const status = turnStatus(run.state);
  const failed = status === "failed" || (status === "interrupted" && run.error);
  return {
    id: run.id,
    rootTurnId: run.id,
    items,
    itemsView: "full",
    status,
    error: failed
      ? {
          message: run.error || `run ended in state ${run.state}`,
          codexErrorInfo: null,
          additionalDetails: null,
          misalignment: null,
        }
      : null,
    startedAt: typeof run.started_at === "number" ? Math.floor(run.started_at / 1000) : null,
    completedAt: status === "inProgress" ? null : nowSeconds(),
  };
}

function textFromInput(input) {
  const parts = [];
  const files = [];
  for (const item of input) {
    if (!isPlainObject(item)) throw new AppServerError(INVALID_PARAMS, "input items must be objects");
    if (item.type === "text") {
      if (typeof item.text !== "string") throw new AppServerError(INVALID_PARAMS, "text input requires text");
      parts.push(item.text);
    } else if (item.type === "localImage" || item.type === "mention") {
      if (typeof item.path !== "string" || !path.isAbsolute(item.path)) {
        throw new AppServerError(INVALID_PARAMS, `${item.type} input requires an absolute path`);
      }
      files.push(item.path);
    } else {
      throw new AppServerError(INVALID_PARAMS, `input type ${String(item.type)} is not supported`);
    }
  }
  if (files.length > MAX_INPUT_FILES) throw new AppServerError(INVALID_PARAMS, "too many input files");
  return { text: parts.join("\n"), files };
}

/**
 * The Codex app-server v2 subset a desktop component may use. Threads map to
 * Subwake quick chats and turns map to runs, so conversations appear in the
 * quick chat list like any other.
 */
class AppServerBridge {
  constructor({ v1Request, uploadLocalFile, title, pollIntervalMs = 700, sleep } = {}) {
    if (typeof v1Request !== "function") throw new TypeError("v1Request is required");
    this.v1Request = v1Request;
    this.uploadLocalFile = uploadLocalFile;
    this.title = title || "Desktop plugin";
    this.pollIntervalMs = pollIntervalMs;
    this.sleep = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.listeners = new Set();
    this.threadModels = new Map();
    this.closed = false;
  }

  onNotification(listener) {
    if (typeof listener !== "function") return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(method, params) {
    if (this.closed) return;
    for (const listener of this.listeners) {
      try {
        listener({ method, params });
      } catch {
        // A faulty listener must not break the bridge.
      }
    }
  }

  close() {
    this.closed = true;
    this.listeners.clear();
  }

  async request(method, params = {}) {
    if (this.closed) throw new AppServerError(INTERNAL_ERROR, "plugin connection is closed");
    if (!isPlainObject(params)) throw new AppServerError(INVALID_PARAMS, "params must be an object");
    switch (method) {
      case "model/list":
        return this.listModels();
      case "thread/start":
        return this.startThread(params);
      case "thread/resume":
        return this.resumeThread(params);
      case "turn/start":
        return this.startTurn(params);
      case "turn/interrupt":
        return this.interruptTurn(params);
      default:
        throw new AppServerError(METHOD_NOT_FOUND, `method ${String(method)} is not available to desktop plugins`);
    }
  }

  async listModels() {
    const [{ models = [] }, defaultModel] = await Promise.all([
      this.v1Request("GET", "/models"),
      this.defaultModelId().catch(() => null),
    ]);
    return {
      data: models.map((model) => ({
        id: model.id,
        model: model.id,
        displayName: model.spec?.name || model.id,
        description: model.spec?.model || "",
        supportedReasoningEfforts: Array.isArray(model.spec?.efforts)
          ? model.spec.efforts.map((effort) => ({ reasoningEffort: effort, description: "" }))
          : [],
        defaultReasoningEffort: null,
        isDefault: model.id === defaultModel,
      })),
      nextCursor: null,
    };
  }

  async defaultModelId() {
    const state = await this.v1Request("GET", "/state");
    if (typeof state?.default_model_id === "string") return state.default_model_id;
    const preferred = Array.isArray(state?.model_preferences)
      ? state.model_preferences.find((id) => typeof id === "string")
      : null;
    if (preferred) return preferred;
    const first = Array.isArray(state?.models) ? state.models.find((m) => typeof m?.id === "string") : null;
    return first ? first.id : null;
  }

  async startThread(params) {
    if (params.model != null && typeof params.model !== "string") {
      throw new AppServerError(INVALID_PARAMS, "model must be a string");
    }
    const model = params.model || (await this.defaultModelId());
    const chat = await this.v1Request("POST", "/chats", { title: this.title, mode: "quick" });
    if (model) this.threadModels.set(chat.id, model);
    return this.threadResponse(chat, model);
  }

  async resumeThread(params) {
    if (typeof params.threadId !== "string" || !params.threadId) {
      throw new AppServerError(INVALID_PARAMS, "threadId is required");
    }
    const chat = await this.v1Request("GET", `/chats/${encodeURIComponent(params.threadId)}`);
    if (typeof params.model === "string" && params.model) this.threadModels.set(chat.id, params.model);
    const model = this.threadModels.get(chat.id) || (await this.defaultModelId());
    if (model) this.threadModels.set(chat.id, model);
    return this.threadResponse(chat, model);
  }

  threadResponse(chat, model) {
    return {
      thread: threadFromChat(chat),
      model: model || "",
      modelProvider: "subwake",
      serviceTier: null,
      disabledPluginIds: [],
      cwd: "",
      instructionSources: [],
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: { type: "readOnly" },
      reasoningEffort: null,
    };
  }

  async startTurn(params) {
    if (typeof params.threadId !== "string" || !params.threadId) {
      throw new AppServerError(INVALID_PARAMS, "threadId is required");
    }
    if (!Array.isArray(params.input) || params.input.length === 0) {
      throw new AppServerError(INVALID_PARAMS, "input must be a non-empty array");
    }
    const threadId = params.threadId;
    const { text, files } = textFromInput(params.input);
    if (!text.trim() && files.length === 0) throw new AppServerError(INVALID_PARAMS, "input is empty");
    if (typeof params.model === "string" && params.model) this.threadModels.set(threadId, params.model);
    const fileIds = [];
    for (const file of files) {
      if (typeof this.uploadLocalFile !== "function") {
        throw new AppServerError(INVALID_PARAMS, "file input is unavailable");
      }
      const uploaded = await this.uploadLocalFile(threadId, file);
      fileIds.push(uploaded.id);
    }
    const run = await this.v1Request("POST", `/chats/${encodeURIComponent(threadId)}/runs`, {
      request_id: typeof params.clientUserMessageId === "string" && params.clientUserMessageId
        ? params.clientUserMessageId
        : randomUUID(),
      input: { text, files: fileIds },
      model_id: this.threadModels.get(threadId) || null,
      effort: typeof params.effort === "string" ? params.effort : null,
    });
    const turn = turnFromRun(run);
    this.notify("turn/started", { threadId, turn });
    void this.followTurn(threadId, run);
    return { turn };
  }

  async followTurn(threadId, run) {
    let state = run;
    const startedAt = Date.now();
    try {
      while (!this.closed && ACTIVE_RUN_STATES.has(state.state)) {
        if (Date.now() - startedAt > MAX_TURN_WAIT_MS) {
          state = { ...state, state: "failed", error: "the turn did not finish in time" };
          break;
        }
        await this.sleep(this.pollIntervalMs);
        state = await this.v1Request("GET", `/runs/${encodeURIComponent(run.id)}`);
      }
      if (this.closed) return;
      const { messages = [] } = await this.v1Request(
        "GET",
        `/chats/${encodeURIComponent(threadId)}/messages?limit=200`
      );
      const items = [];
      for (const message of messages) {
        if (message.run_id !== run.id || message.item?.type !== "assistant") continue;
        const text = typeof message.item.text === "string" ? message.item.text : "";
        if (!text) continue;
        const item = { type: "agentMessage", id: `${run.id}:${message.seq}`, text, phase: null, memoryCitation: null };
        items.push(item);
        this.notify("item/completed", { item, threadId, turnId: run.id, completedAtMs: Date.now() });
      }
      this.notify("turn/completed", { threadId, turn: turnFromRun(state, items) });
    } catch (err) {
      this.notify("turn/completed", {
        threadId,
        turn: turnFromRun({ ...state, state: "failed", error: errorText(err) }),
      });
    }
  }

  async interruptTurn(params) {
    if (typeof params.turnId !== "string" || !params.turnId) {
      throw new AppServerError(INVALID_PARAMS, "turnId is required");
    }
    await this.v1Request("POST", `/runs/${encodeURIComponent(params.turnId)}/cancel`);
    return {};
  }
}

function readEnabledState(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return new Set(Array.isArray(value?.enabled) ? value.enabled.filter((id) => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

function writeEnabledState(file, enabled) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ enabled: Array.from(enabled).sort() }, null, 2));
  fs.renameSync(temp, file);
}

function normalizeActions(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((action) => isPlainObject(action) && typeof action.id === "string" && typeof action.title === "string")
    .slice(0, 8)
    .map((action) => ({ id: action.id, title: action.title }));
}

/**
 * Discovers installed plugins with a desktop component and runs the ones the
 * user enabled. `dependencies` keeps Electron out of this module for tests.
 */
class DesktopPluginHost {
  constructor({ v1Request, uploadLocalFile, getDataDir, userDataDir, requireModule, onChange, log } = {}) {
    this.v1Request = v1Request;
    this.uploadLocalFile = uploadLocalFile;
    this.getDataDir = getDataDir;
    this.userDataDir = userDataDir;
    this.requireModule = requireModule || ((file) => {
      delete require.cache[file];
      return require(file);
    });
    this.onChange = onChange || (() => {});
    this.log = log || (() => {});
    this.statePath = path.join(userDataDir, "desktop-plugins.json");
    this.enabled = readEnabledState(this.statePath);
    this.catalog = new Map();
    this.active = new Map();
    this.errors = new Map();
    this.lock = Promise.resolve();
  }

  serialized(task) {
    const next = this.lock.then(task, task);
    this.lock = next.catch(() => {});
    return next;
  }

  async discover() {
    const { plugins = [] } = await this.v1Request("GET", "/extensions");
    const dataDir = this.getDataDir();
    const catalog = new Map();
    for (const plugin of plugins) {
      if (!isPlainObject(plugin) || typeof plugin.id !== "string") continue;
      if (typeof plugin.snapshot !== "string" || !SNAPSHOT_RE.test(plugin.snapshot)) continue;
      const root = path.join(dataDir, SNAPSHOT_DIR, plugin.snapshot);
      try {
        const component = readDesktopComponent(root);
        if (component) catalog.set(plugin.id, { id: plugin.id, pluginName: plugin.name, ...component });
      } catch (err) {
        catalog.set(plugin.id, { id: plugin.id, pluginName: plugin.name, root, invalid: errorText(err) });
      }
    }
    this.catalog = catalog;
    for (const [id, instance] of this.active) {
      const entry = catalog.get(id);
      if (!entry || entry.invalid || entry.main !== instance.main) await this.deactivate(id);
    }
    return catalog;
  }

  describe(entry) {
    const instance = this.active.get(entry.id);
    let status = null;
    let actions = [];
    if (instance) {
      try {
        status = typeof instance.api.getStatus === "function" ? instance.api.getStatus() : null;
        actions = normalizeActions(typeof instance.api.getActions === "function" ? instance.api.getActions() : []);
      } catch (err) {
        status = { text: errorText(err), tone: "error" };
      }
    }
    return {
      id: entry.id,
      name: entry.displayName || entry.name || entry.pluginName,
      version: entry.version || null,
      description: entry.description || "",
      capabilities: entry.capabilities || [],
      enabled: this.enabled.has(entry.id),
      active: Boolean(instance),
      status: isPlainObject(status) ? { text: String(status.text ?? ""), tone: String(status.tone ?? "") } : null,
      actions,
      error: entry.invalid || this.errors.get(entry.id) || null,
    };
  }

  list() {
    return this.serialized(async () => {
      await this.discover();
      return Array.from(this.catalog.values()).map((entry) => this.describe(entry));
    });
  }

  /** Start every enabled component. Called once the backend is reachable. */
  restore() {
    return this.serialized(async () => {
      await this.discover();
      for (const id of this.enabled) {
        if (this.catalog.has(id) && !this.active.has(id)) await this.activate(id);
      }
      this.onChange();
    });
  }

  setEnabled(id, enabled) {
    return this.serialized(async () => {
      await this.discover();
      const entry = this.catalog.get(id);
      if (!entry) throw new Error("This plugin has no desktop component");
      if (enabled) {
        this.enabled.add(id);
        writeEnabledState(this.statePath, this.enabled);
        await this.activate(id);
      } else {
        this.enabled.delete(id);
        writeEnabledState(this.statePath, this.enabled);
        await this.deactivate(id);
        this.errors.delete(id);
      }
      this.onChange();
      return this.describe(entry);
    });
  }

  runAction(id, actionId) {
    return this.serialized(async () => {
      const instance = this.active.get(id);
      if (!instance || typeof instance.api.runAction !== "function") {
        throw new Error("This desktop component is not running");
      }
      await instance.api.runAction(String(actionId));
      this.onChange();
      return this.describe(this.catalog.get(id));
    });
  }

  async activate(id) {
    const entry = this.catalog.get(id);
    if (!entry || entry.invalid || this.active.has(id)) return;
    this.errors.delete(id);
    const bridge = new AppServerBridge({
      v1Request: this.v1Request,
      uploadLocalFile: this.uploadLocalFile,
      title: entry.displayName || entry.name || entry.pluginName,
    });
    const storageDir = path.join(this.userDataDir, "plugin-data", id);
    try {
      fs.mkdirSync(storageDir, { recursive: true });
      const mod = this.requireModule(entry.main);
      if (!mod || typeof mod.activate !== "function") throw new Error("desktop entry must export activate()");
      const context = Object.freeze({
        plugin: Object.freeze({
          id,
          name: entry.name,
          version: entry.version,
          root: entry.root,
          storageDir,
        }),
        appServer: Object.freeze({
          methods: APP_SERVER_METHODS,
          request: (method, params) => bridge.request(method, params),
          onNotification: (listener) => bridge.onNotification(listener),
        }),
        notifyChanged: () => this.onChange(),
        log: (message) => this.log(`[plugin ${entry.name || id}] ${String(message)}`),
      });
      const api = (await mod.activate(context)) || {};
      this.active.set(id, { api, bridge, main: entry.main });
    } catch (err) {
      bridge.close();
      this.errors.set(id, errorText(err));
      this.log(`[WARN] Desktop plugin ${entry.name || id} failed to start: ${errorText(err)}`);
    }
  }

  async deactivate(id) {
    const instance = this.active.get(id);
    if (!instance) return;
    this.active.delete(id);
    instance.bridge.close();
    try {
      await instance.api.deactivate?.();
    } catch (err) {
      this.log(`[WARN] Desktop plugin ${id} failed to stop: ${errorText(err)}`);
    }
  }

  async shutdown() {
    for (const id of Array.from(this.active.keys())) await this.deactivate(id);
  }
}

module.exports = {
  EXTENSION_NAMESPACE,
  APP_SERVER_METHODS,
  AppServerBridge,
  AppServerError,
  DesktopPluginHost,
  readDesktopComponent,
  resolvePluginPath,
};
