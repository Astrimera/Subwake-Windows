"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const SCHEMA_VERSION = 2;
const DEFAULT_FAILOVER_THRESHOLD_PCT = 98;
const MIN_FAILOVER_THRESHOLD_PCT = 50;
const MAX_FAILOVER_THRESHOLD_PCT = 100;
const DEFAULT_PREFERENCE_SLOTS = 5;
const DEFAULT_MONITOR_INTERVAL_MS = 90 * 1000;
const MAX_ACCOUNTS = 200;
const MAX_LABEL_LEN = 120;
const DEFAULT_REASONING_EFFORTS = Object.freeze([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

const PROVIDER_PRESETS = Object.freeze({
  chatgpt: Object.freeze({
    id: "chatgpt",
    kind: "chatgpt",
    label: "ChatGPT",
    defaultUrl: "",
    defaultProtocol: "",
  }),
  openai: Object.freeze({
    id: "openai",
    kind: "api",
    label: "OpenAI API",
    defaultUrl: "https://api.openai.com/v1",
    defaultProtocol: "responses",
  }),
  anthropic: Object.freeze({
    id: "anthropic",
    kind: "api",
    label: "Anthropic",
    defaultUrl: "https://api.anthropic.com/v1",
    defaultProtocol: "chat_completions",
  }),
  gemini: Object.freeze({
    id: "gemini",
    kind: "api",
    label: "Google Gemini",
    defaultUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultProtocol: "chat_completions",
  }),
  deepseek: Object.freeze({
    id: "deepseek",
    kind: "api",
    label: "DeepSeek",
    defaultUrl: "https://api.deepseek.com/v1",
    defaultProtocol: "chat_completions",
  }),
  aws: Object.freeze({
    id: "aws",
    kind: "api",
    label: "AWS Bedrock",
    defaultUrl: "",
    defaultProtocol: "chat_completions",
  }),
  xai: Object.freeze({
    id: "xai",
    kind: "api",
    label: "xAI (Grok)",
    defaultUrl: "https://api.x.ai/v1",
    defaultProtocol: "chat_completions",
  }),
  kimi: Object.freeze({
    id: "kimi",
    kind: "api",
    label: "Kimi (Moonshot)",
    defaultUrl: "https://api.moonshot.ai/v1",
    defaultProtocol: "chat_completions",
  }),
  qwen: Object.freeze({
    id: "qwen",
    kind: "api",
    label: "Qwen (DashScope)",
    defaultUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultProtocol: "chat_completions",
  }),
  openrouter: Object.freeze({
    id: "openrouter",
    kind: "api",
    label: "OpenRouter",
    defaultUrl: "https://openrouter.ai/api/v1",
    defaultProtocol: "chat_completions",
  }),
  ollama: Object.freeze({
    id: "ollama",
    kind: "api",
    label: "Ollama (Local)",
    defaultUrl: "http://127.0.0.1:11434/v1",
    defaultProtocol: "chat_completions",
  }),
  custom: Object.freeze({
    id: "custom",
    kind: "api",
    label: "Custom API",
    defaultUrl: "",
    defaultProtocol: "",
  }),
});

const VALID_PROVIDERS = new Set(Object.keys(PROVIDER_PRESETS));
const VALID_API_PROVIDERS = new Set(
  Object.keys(PROVIDER_PRESETS).filter((key) => key !== "chatgpt")
);
const VALID_STATUSES = new Set([
  "active",
  "ready",
  "limited",
  "disabled",
  "needs_auth",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clampThreshold(value, fallback = DEFAULT_FAILOVER_THRESHOLD_PCT) {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(
    MIN_FAILOVER_THRESHOLD_PCT,
    Math.min(MAX_FAILOVER_THRESHOLD_PCT, Math.round(num))
  );
}

function cleanString(value, maxLen = 256) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  return trimmed.slice(0, maxLen);
}

function generateId(prefix) {
  if (typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${crypto
    .randomBytes(6)
    .toString("hex")}`;
}

function normalizeTimestampMs(ts) {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) {
    return null;
  }
  return ts < 1e12 ? Math.round(ts * 1000) : Math.round(ts);
}

function normalizeOrigin(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin.toLowerCase();
    }
  } catch {
    // fallback below
  }
  return trimmed.replace(/\/+$/, "").toLowerCase();
}

function hostMatchesDomain(hostname, domain) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

/**
 * Detect provider preset identifier from an API endpoint URL and optional model name.
 *
 * @param {string | null | undefined} rawUrl
 * @param {string | null | undefined} [modelName]
 * @returns {string}
 */
function detectProviderFromUrl(rawUrl, modelName = "") {
  const urlStr = typeof rawUrl === "string" ? rawUrl.trim() : "";
  const modelLower = typeof modelName === "string" ? modelName.toLowerCase() : "";

  let hostname = "";
  let port = "";
  let pathname = "";
  let fullLower = urlStr.toLowerCase();

  if (urlStr) {
    let parsed = null;
    try {
      parsed = new URL(urlStr);
    } catch {
      try {
        parsed = new URL(`https://${urlStr}`);
      } catch {
        parsed = null;
      }
    }
    if (parsed) {
      hostname = parsed.hostname.toLowerCase();
      port = parsed.port || "";
      pathname = (parsed.pathname || "").toLowerCase();
      fullLower = parsed.href.toLowerCase();
    }
  }

  if (hostname === "api.openai.com" || hostMatchesDomain(hostname, "openai.com")) {
    return "openai";
  }
  if (
    hostname === "api.anthropic.com" ||
    hostMatchesDomain(hostname, "anthropic.com")
  ) {
    return "anthropic";
  }
  if (
    hostname === "generativelanguage.googleapis.com" ||
    hostMatchesDomain(hostname, "generativelanguage.googleapis.com") ||
    (hostMatchesDomain(hostname, "googleapis.com") && fullLower.includes("gemini"))
  ) {
    return "gemini";
  }
  if (
    hostname === "api.deepseek.com" ||
    hostMatchesDomain(hostname, "deepseek.com")
  ) {
    return "deepseek";
  }
  if (hostname === "api.x.ai" || hostMatchesDomain(hostname, "x.ai")) {
    return "xai";
  }
  if (
    hostMatchesDomain(hostname, "moonshot.ai") ||
    hostMatchesDomain(hostname, "moonshot.cn") ||
    hostMatchesDomain(hostname, "kimi.ai") ||
    hostMatchesDomain(hostname, "kimi.com")
  ) {
    return "kimi";
  }
  if (hostname.includes("dashscope")) {
    return "qwen";
  }
  if (hostMatchesDomain(hostname, "openrouter.ai")) {
    return "openrouter";
  }
  if (
    ((hostname === "127.0.0.1" ||
      hostname === "localhost" ||
      hostname === "::1" ||
      hostname === "[::1]") &&
      port === "11434") ||
    hostMatchesDomain(hostname, "ollama.com") ||
    hostname.includes("ollama")
  ) {
    return "ollama";
  }
  if (
    hostname.includes("amazonaws") ||
    hostname.includes("bedrock") ||
    hostname.includes("quick") ||
    pathname.includes("bedrock") ||
    modelLower.includes("aws") ||
    modelLower.includes("bedrock")
  ) {
    return "aws";
  }

  return "custom";
}

async function atomicWriteText(filePath, content) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto
    .randomBytes(4)
    .toString("hex")}.tmp`;
  await fs.promises.writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  try {
    await fs.promises.rename(tmpPath, filePath);
  } catch {
    await fs.promises.writeFile(filePath, content, {
      encoding: "utf8",
      mode: 0o600,
    });
    await fs.promises.unlink(tmpPath).catch(() => {});
  }
}

/**
 * Compute the 5-slot `/api/model-preferences` ordering strictly top-to-bottom
 * across the prioritized account pool.
 *
 * @param {Array<object>} accounts
 * @param {Array<{ id: string; name?: string; source: "openai" | "api" }>} preferenceModels
 * @param {{ autoManage?: boolean; slots?: number }} [options]
 * @returns {(string | null)[]}
 */
function computePriorityPreferences(accounts, preferenceModels, options = {}) {
  const slots =
    typeof options.slots === "number" &&
    Number.isFinite(options.slots) &&
    options.slots > 0
      ? Math.floor(options.slots)
      : DEFAULT_PREFERENCE_SLOTS;
  const autoManage = options.autoManage !== false;

  const accountList = Array.isArray(accounts) ? accounts : [];
  const prefModels = Array.isArray(preferenceModels) ? preferenceModels : [];

  const availableIds = new Set();
  const openaiModelIds = [];
  const seenOpenai = new Set();

  for (const model of prefModels) {
    if (!isPlainObject(model) || typeof model.id !== "string") continue;
    const id = model.id.trim();
    if (!id) continue;
    availableIds.add(id);
    if (model.source === "openai" && !seenOpenai.has(id)) {
      seenOpenai.add(id);
      openaiModelIds.push(id);
    }
  }

  const buildCandidates = (account) => {
    if (account.kind === "chatgpt") {
      return openaiModelIds;
    }
    if (account.kind === "api" && Array.isArray(account.modelIds)) {
      const seen = new Set();
      const ids = [];
      for (const rawId of account.modelIds) {
        if (typeof rawId !== "string") continue;
        const id = rawId.trim();
        if (id && availableIds.has(id) && !seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }
      return ids;
    }
    return [];
  };

  const enabledEntries = [];
  for (const account of accountList) {
    if (!isPlainObject(account)) continue;
    if (account.enabled === false || account.status === "disabled") continue;
    if (account.status === "needs_auth") continue;
    const candidates = buildCandidates(account);
    if (candidates.length === 0) continue;
    enabledEntries.push({ account, candidates });
  }

  let eligible = enabledEntries;
  if (autoManage) {
    const healthy = enabledEntries.filter(
      (entry) => entry.account.status !== "limited"
    );
    if (healthy.length > 0) {
      eligible = healthy;
    }
  }

  /** @type {(string | null)[]} */
  const result = [];
  const assigned = new Set();

  // Pass 1 (Top-to-bottom account round-robin #1): first unassigned model per account
  for (const entry of eligible) {
    if (result.length >= slots) break;
    const next = entry.candidates.find((id) => !assigned.has(id));
    if (next) {
      assigned.add(next);
      result.push(next);
    }
  }

  // Pass 2 (Fill remaining slots): subsequent unassigned models top-to-bottom
  while (result.length < slots) {
    let addedAny = false;
    for (const entry of eligible) {
      if (result.length >= slots) break;
      const next = entry.candidates.find((id) => !assigned.has(id));
      if (next) {
        assigned.add(next);
        result.push(next);
        addedAny = true;
      }
    }
    if (!addedAny) break;
  }

  while (result.length < slots) {
    result.push(null);
  }

  return result;
}

function sanitizeAutoSwitchEvent(raw) {
  if (!isPlainObject(raw)) return null;
  const toAccountId = cleanString(raw.toAccountId, 160);
  const toLabel = cleanString(raw.toLabel, MAX_LABEL_LEN);
  const reason = cleanString(raw.reason, 128);
  const at =
    typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : null;
  if (!toAccountId || !toLabel || !reason || at === null) {
    return null;
  }
  return {
    fromAccountId: cleanString(raw.fromAccountId, 160) || "",
    fromLabel: cleanString(raw.fromLabel, MAX_LABEL_LEN) || "",
    toAccountId,
    toLabel,
    reason,
    at,
  };
}

function sanitizeStoredAccount(raw, nowMs) {
  if (!isPlainObject(raw)) return null;
  const kind =
    raw.kind === "chatgpt" || raw.kind === "api" ? raw.kind : null;
  if (!kind) return null;

  const id = cleanString(raw.id, 160) || generateId(`acct-${kind}`);
  let provider =
    typeof raw.provider === "string" && VALID_PROVIDERS.has(raw.provider)
      ? raw.provider
      : kind === "chatgpt"
        ? "chatgpt"
        : detectProviderFromUrl(raw.baseUrl, raw.label);
  if (kind === "chatgpt") {
    provider = "chatgpt";
  } else if (provider === "chatgpt") {
    provider = "custom";
  }

  const label =
    cleanString(raw.label, MAX_LABEL_LEN) ||
    cleanString(raw.email, MAX_LABEL_LEN) ||
    PROVIDER_PRESETS[provider]?.label ||
    (kind === "chatgpt" ? "ChatGPT" : "Custom API");

  const modelIds = [];
  if (kind === "api" && Array.isArray(raw.modelIds)) {
    const seen = new Set();
    for (const mid of raw.modelIds) {
      const cleaned = cleanString(mid, 160);
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        modelIds.push(cleaned);
      }
    }
  }

  const enabled = raw.enabled !== false;
  const status = VALID_STATUSES.has(raw.status)
    ? raw.status
    : enabled
      ? "ready"
      : "disabled";

  // Obsolete desktop sign-ins are never usable credentials. Keep labels
  // and ordering for older installations while the plan provider owns OAuth.

  return {
    id,
    kind,
    provider,
    label,
    email: kind === "chatgpt" ? cleanString(raw.email, 256) : null,
    planType: kind === "chatgpt" ? cleanString(raw.planType, 64) : null,
    accountId: kind === "chatgpt" ? cleanString(raw.accountId, 256) : null,
    baseUrl: kind === "api" ? cleanString(raw.baseUrl, 512) : null,
    modelIds,
    enabled,
    status,
    quota: null,
    lastUsedAt:
      typeof raw.lastUsedAt === "number" && Number.isFinite(raw.lastUsedAt)
        ? raw.lastUsedAt
        : null,
    createdAt:
      typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
        ? raw.createdAt
        : nowMs,
  };
}

function toPublicAccount(account) {
  return {
    id: account.id,
    kind: account.kind,
    provider: account.provider,
    label: account.label,
    email: account.email ?? null,
    planType: account.planType ?? null,
    accountId: account.accountId ?? null,
    baseUrl: account.baseUrl ?? null,
    modelIds: Array.isArray(account.modelIds) ? [...account.modelIds] : [],
    enabled: Boolean(account.enabled),
    status: account.status,
    quota: account.quota ? { ...account.quota } : null,
    lastUsedAt:
      typeof account.lastUsedAt === "number" && Number.isFinite(account.lastUsedAt)
        ? account.lastUsedAt
        : null,
    createdAt: account.createdAt,
  };
}

function deriveApiAccountLabel(provider, rawUrl, groupModels) {
  if (provider === "aws") {
    const looksQuick = groupModels.some((m) =>
      /quick/i.test(`${m?.name || ""} ${m?.model || ""} ${m?.url || ""}`)
    );
    return looksQuick ? "AWS Quick" : "AWS Bedrock";
  }
  if (provider !== "custom" && PROVIDER_PRESETS[provider]) {
    return PROVIDER_PRESETS[provider].label;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.host) {
      return parsed.host.slice(0, MAX_LABEL_LEN);
    }
  } catch {
    // ignore
  }
  const firstName = cleanString(groupModels[0]?.name, MAX_LABEL_LEN);
  return firstName || "Custom API";
}

class AccountsManager {
  /**
   * @param {{
   *   storagePath: string;
   *   requestBackend?: (routePath: string, body?: unknown, opts?: object) => Promise<any>;
   *   syncConnectionsAndNative?: (state?: any, opts?: { forceRestartIfRunning?: boolean }) => Promise<any>;
   *   onUpdate?: (state: object) => void;
   *   onNotify?: (payload: object) => void;
   *   nowFn?: () => number;
   *   monitorIntervalMs?: number;
   *   isQuittingFn?: () => boolean;
   * }} options
   */
  constructor(options = {}) {
    if (!options || typeof options.storagePath !== "string" || !options.storagePath) {
      throw new Error("AccountsManager requires a valid storagePath");
    }
    this._storagePath = options.storagePath;
    this._requestBackend =
      typeof options.requestBackend === "function" ? options.requestBackend : null;
    this._syncConnectionsAndNative =
      typeof options.syncConnectionsAndNative === "function"
        ? options.syncConnectionsAndNative
        : null;
    this._onUpdate =
      typeof options.onUpdate === "function" ? options.onUpdate : null;
    this._onNotify =
      typeof options.onNotify === "function" ? options.onNotify : null;
    this._nowFn =
      typeof options.nowFn === "function" ? options.nowFn : () => Date.now();
    this._monitorIntervalMs =
      typeof options.monitorIntervalMs === "number" &&
      Number.isFinite(options.monitorIntervalMs) &&
      options.monitorIntervalMs > 0
        ? options.monitorIntervalMs
        : DEFAULT_MONITOR_INTERVAL_MS;
    this._isQuittingFn =
      typeof options.isQuittingFn === "function"
        ? options.isQuittingFn
        : () => false;

    this._loaded = false;
    this._hasSyncedOnce = false;
    this._opQueue = Promise.resolve();
    this._monitorTimer = null;

    this._state = this._createDefaultState();
  }

  _createDefaultState() {
    return {
      version: SCHEMA_VERSION,
      autoManage: false,
      failoverThresholdPct: DEFAULT_FAILOVER_THRESHOLD_PCT,
      activeChatgptAccountId: null,
      lastAutoSwitch: null,
      accounts: [],
    };
  }

  _runSerialized(taskFn) {
    const next = this._opQueue.then(taskFn, taskFn);
    this._opQueue = next.catch(() => {});
    return next;
  }

  _emitUpdate() {
    if (!this._onUpdate) return;
    try {
      this._onUpdate(this.getPublicState());
    } catch {
      // Never allow listener errors to disrupt manager state
    }
  }

  _notify(payload) {
    if (!this._onNotify) return;
    try {
      this._onNotify(payload);
    } catch {
      // ignore notification callback errors
    }
  }

  /**
   * Return the renderer-safe public AccountsState (strictly strips all secret fields).
   */
  getPublicState() {
    return {
      autoManage: Boolean(this._state.autoManage),
      failoverThresholdPct: this._state.failoverThresholdPct,
      activeChatgptAccountId: this._state.activeChatgptAccountId ?? null,
      pendingChatgptAdd: false,
      lastAutoSwitch: this._state.lastAutoSwitch
        ? { ...this._state.lastAutoSwitch }
        : null,
      accounts: this._state.accounts.map(toPublicAccount),
    };
  }

  async _loadFromDisk() {
    const nowMs = this._nowFn();
    let rawText = null;
    let retireLegacy = false;
    try {
      rawText = await fs.promises.readFile(this._storagePath, "utf8");
    } catch {
      this._state = this._createDefaultState();
      this._loaded = true;
      return;
    }

    try {
      const parsed = JSON.parse(rawText.replace(/^\uFEFF/, ""));
      if (!isPlainObject(parsed)) {
        this._state = this._createDefaultState();
        this._loaded = true;
        return;
      }

      const rawAccounts = Array.isArray(parsed.accounts) ? parsed.accounts : [];
      const seenIds = new Set();
      const accounts = [];
      for (const item of rawAccounts) {
        if (accounts.length >= MAX_ACCOUNTS) break;
        const clean = sanitizeStoredAccount(item, nowMs);
        if (!clean || seenIds.has(clean.id)) continue;
        seenIds.add(clean.id);
        accounts.push(clean);
      }

      retireLegacy = rawAccounts.some(a => a?.kind === "chatgpt" && a.encryptedAuthBlob != null);
      for (const profile of accounts) {
        if (profile.kind === "chatgpt") profile.status = profile.enabled ? "needs_auth" : "disabled";
      }

      this._state = {
        version: SCHEMA_VERSION,
        autoManage: parsed.version >= 2 && parsed.autoManage === true,
        failoverThresholdPct: clampThreshold(parsed.failoverThresholdPct),
        activeChatgptAccountId: null,
        lastAutoSwitch: sanitizeAutoSwitchEvent(parsed.lastAutoSwitch),
        accounts,
      };
    } catch {
      this._state = this._createDefaultState();
    }

    if (retireLegacy) await this._save();
    this._loaded = true;
  }

  async _ensureLoaded() {
    if (!this._loaded) {
      await this._loadFromDisk();
    }
  }

  async _save() {
    const serialized = JSON.stringify(
      {
        version: SCHEMA_VERSION,
        autoManage: Boolean(this._state.autoManage),
        failoverThresholdPct: clampThreshold(this._state.failoverThresholdPct),
        activeChatgptAccountId: this._state.activeChatgptAccountId ?? null,
        lastAutoSwitch: this._state.lastAutoSwitch ?? null,
        accounts: this._state.accounts,
      },
      null,
      2
    );
    await atomicWriteText(this._storagePath, serialized);
  }

  async load() {
    return this._runSerialized(async () => {
      await this._loadFromDisk();
      return this.getPublicState();
    });
  }

  async init() {
    return this._runSerialized(async () => {
      await this._ensureLoaded();
      return this.getPublicState();
    });
  }

  async list() {
    await this.init();
    if (!this._hasSyncedOnce) {
      await this.syncFromRuntime({ checkFailover: false }).catch(() => {});
    }
    return this.getPublicState();
  }

  async _fetchConnections() {
    if (!this._requestBackend) return null;
    try {
      const res = await this._requestBackend("/api/model-connections", undefined, {
        timeout: 5000,
        target: "coordinator",
      });
      return isPlainObject(res) ? res : null;
    } catch {
      return null;
    }
  }

  _syncApiAccountsFromConnections(connections, nowMs) {
    if (!isPlainObject(connections) || !Array.isArray(connections.models)) {
      return;
    }

    const models = connections.models.filter(
      (m) => isPlainObject(m) && typeof m.id === "string" && m.id.trim().length > 0
    );
    const validIds = new Set(models.map((m) => m.id));
    const ownedIds = new Set();

    // Prune dead model IDs from existing API accounts
    for (const account of this._state.accounts) {
      if (account.kind !== "api") continue;
      account.modelIds = account.modelIds.filter((id) => validIds.has(id));
      for (const id of account.modelIds) {
        ownedIds.add(id);
      }
    }

    // Group unowned custom API models by normalized origin
    /** @type {Map<string, Array<any>>} */
    const groupedByOrigin = new Map();
    for (const model of models) {
      if (ownedIds.has(model.id)) continue;
      const origin = normalizeOrigin(model.url) || `model:${model.id}`;
      let list = groupedByOrigin.get(origin);
      if (!list) {
        list = [];
        groupedByOrigin.set(origin, list);
      }
      list.push(model);
    }

    for (const [origin, groupModels] of groupedByOrigin.entries()) {
      const existing = this._state.accounts.find(
        (a) =>
          a.kind === "api" &&
          a.baseUrl &&
          normalizeOrigin(a.baseUrl) === origin
      );
      if (existing) {
        for (const m of groupModels) {
          if (!existing.modelIds.includes(m.id)) {
            existing.modelIds.push(m.id);
          }
        }
        continue;
      }

      if (this._state.accounts.length >= MAX_ACCOUNTS) break;
      const first = groupModels[0];
      const provider = detectProviderFromUrl(
        first.url,
        `${first.name || ""} ${first.model || ""}`.trim()
      );
      const label = deriveApiAccountLabel(provider, first.url, groupModels);

      this._state.accounts.push({
        id: generateId("acct-api"),
        kind: "api",
        provider,
        label,
        email: null,
        planType: null,
        accountId: null,
        baseUrl: origin.startsWith("model:") ? cleanString(first.url, 512) : origin,
        modelIds: groupModels.map((m) => m.id),
        enabled: true,
        status: "ready",
        quota: null,
        lastUsedAt: null,
        createdAt: nowMs,
      });
    }
  }

  _recomputeStatuses(connections = null, nowMs = this._nowFn()) {
    const topPrefModelId =
      Array.isArray(connections?.modelPreferences) &&
      typeof connections.modelPreferences[0] === "string"
        ? connections.modelPreferences[0]
        : null;

    for (const account of this._state.accounts) {
      if (!account.enabled) {
        account.status = "disabled";
        continue;
      }

      if (account.kind === "chatgpt") {
        account.status = "needs_auth";
      } else {
        if (!Array.isArray(account.modelIds) || account.modelIds.length === 0) {
          account.status = "needs_auth";
          continue;
        }
        account.status =
          topPrefModelId && account.modelIds.includes(topPrefModelId)
            ? "active"
            : "ready";
      }
    }
  }

  async _pushModelPreferences(connections) {
    if (!this._requestBackend || !isPlainObject(connections)) {
      return null;
    }
    const preferences = computePriorityPreferences(
      this._state.accounts,
      connections.preferenceModels || [],
      { autoManage: this._state.autoManage }
    );
    try {
      await this._requestBackend(
        "/api/model-preferences",
        { preferences },
        { timeout: 6000, target: "coordinator" }
      );
      connections.modelPreferences = preferences;
      return preferences;
    } catch {
      return null;
    }
  }

  async _applyPriorityOrder(
    connectionsHint = null,
    { forcePostPrefs = true } = {}
  ) {
    const nowMs = this._nowFn();
    let connections = connectionsHint || (await this._fetchConnections());

    this._recomputeStatuses(connections, nowMs);

    if (connections && forcePostPrefs) {
      await this._pushModelPreferences(connections);
      this._recomputeStatuses(connections, nowMs);
    }

    return connections;
  }

  async _syncFromRuntimeInternal({
    forcePostPrefs = false,
  } = {}) {
    await this._ensureLoaded();
    const nowMs = this._nowFn();
    let connections = await this._fetchConnections();
    if (connections) {
      this._syncApiAccountsFromConnections(connections, nowMs);
    }

    if (forcePostPrefs && connections) {
      await this._pushModelPreferences(connections);
    }

    this._recomputeStatuses(connections, nowMs);
    this._hasSyncedOnce = true;
    await this._save();
    this._emitUpdate();
    return this.getPublicState();
  }

  async syncFromRuntime(opts = {}) {
    return this._runSerialized(() =>
      this._syncFromRuntimeInternal({
        checkFailover: Boolean(opts && opts.checkFailover),
      })
    );
  }

  async addApiAccount(input) {
    return this._runSerialized(async () => {
      await this._ensureLoaded();
      if (!isPlainObject(input)) {
        throw new Error("Invalid API account input");
      }
      if (!this._requestBackend) {
        throw new Error("Backend request channel unavailable");
      }

      const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
      if (!rawUrl) {
        throw new Error("API base URL is required");
      }
      let parsedUrl;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        throw new Error("Invalid API base URL");
      }
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        throw new Error("API URL must use http or https");
      }

      /** @type {Record<string, unknown>} */
      const connectPayload = {
        url: rawUrl,
        api_key: typeof input.api_key === "string" ? input.api_key : "",
        protocol:
          input.protocol === "responses" ||
          input.protocol === "chat_completions"
            ? input.protocol
            : "",
        model: typeof input.model === "string" ? input.model.trim() : "",
        name: typeof input.name === "string" ? input.name.trim() : "",
      };
      if (
        typeof input.context_window === "number" &&
        Number.isFinite(input.context_window) &&
        input.context_window > 0
      ) {
        connectPayload.context_window = Math.round(input.context_window);
      }
      if (
        typeof input.input_price === "number" &&
        Number.isFinite(input.input_price)
      ) {
        connectPayload.input_price = input.input_price;
      } else if (input.input_price === null) {
        connectPayload.input_price = null;
      }
      if (
        typeof input.output_price === "number" &&
        Number.isFinite(input.output_price)
      ) {
        connectPayload.output_price = input.output_price;
      } else if (input.output_price === null) {
        connectPayload.output_price = null;
      }
      if (Array.isArray(input.efforts)) {
        connectPayload.efforts = input.efforts.filter(
          (e) => typeof e === "string" && e.trim().length > 0
        );
      } else {
        connectPayload.efforts = [...DEFAULT_REASONING_EFFORTS];
      }
      if (typeof input.vision === "boolean") {
        connectPayload.vision = input.vision;
      }

      const res = await this._requestBackend(
        "/api/custom-models/connect",
        connectPayload,
        { timeout: 20000, target: "coordinator" }
      );

      const createdItems = Array.isArray(res)
        ? res
        : isPlainObject(res) && Array.isArray(res.models)
          ? res.models
          : isPlainObject(res) && typeof res.id === "string"
            ? [res]
            : [];

      const createdIds = [];
      const seenCreated = new Set();
      for (const item of createdItems) {
        const mid = cleanString(item?.id, 160);
        if (mid && !seenCreated.has(mid)) {
          seenCreated.add(mid);
          createdIds.push(mid);
        }
      }

      const origin = normalizeOrigin(rawUrl);
      const provider = VALID_API_PROVIDERS.has(input.provider)
        ? input.provider
        : detectProviderFromUrl(
            rawUrl,
            `${connectPayload.name} ${connectPayload.model}`.trim()
          );
      const explicitLabel = cleanString(input.label, MAX_LABEL_LEN);
      const nowMs = this._nowFn();

      let account = this._state.accounts.find(
        (a) =>
          a.kind === "api" &&
          a.baseUrl &&
          normalizeOrigin(a.baseUrl) === origin
      );

      if (account) {
        for (const mid of createdIds) {
          if (!account.modelIds.includes(mid)) {
            account.modelIds.push(mid);
          }
        }
        if (explicitLabel) {
          account.label = explicitLabel;
        }
        if (account.provider === "custom" && provider !== "custom") {
          account.provider = provider;
        }
        account.enabled = true;
      } else {
        const label =
          explicitLabel ||
          deriveApiAccountLabel(provider, rawUrl, createdItems);
        account = {
          id: generateId("acct-api"),
          kind: "api",
          provider,
          label,
          email: null,
          planType: null,
          accountId: null,
          baseUrl: origin,
          modelIds: createdIds,
          enabled: true,
          status: "ready",
          quota: null,
          lastUsedAt: null,
          createdAt: nowMs,
        };
        this._state.accounts.push(account);
      }

      const connections = await this._fetchConnections();
      if (connections) {
        this._syncApiAccountsFromConnections(connections, nowMs);
        if (this._syncConnectionsAndNative) {
          await this._syncConnectionsAndNative(connections, {
            forceRestartIfRunning: false,
          }).catch(() => {});
        }
      }

      await this._applyPriorityOrder(connections, {
        forcePostPrefs: true,
      });

      await this._save();
      this._emitUpdate();

      return {
        ok: true,
        account: toPublicAccount(account),
        state: this.getPublicState(),
      };
    });
  }

  async reorderAccounts(orderedIds) {
    return this._runSerialized(async () => {
      await this._ensureLoaded();
      if (!Array.isArray(orderedIds)) {
        throw new Error("orderedIds must be an array");
      }

      const byId = new Map(this._state.accounts.map((a) => [a.id, a]));
      const next = [];
      const seen = new Set();

      for (const id of orderedIds) {
        if (typeof id !== "string" || !byId.has(id) || seen.has(id)) continue;
        seen.add(id);
        next.push(byId.get(id));
      }
      for (const account of this._state.accounts) {
        if (!seen.has(account.id)) {
          seen.add(account.id);
          next.push(account);
        }
      }

      this._state.accounts = next;

      await this._applyPriorityOrder(null, {
        forcePostPrefs: true,
      });

      await this._save();
      this._emitUpdate();
      return this.getPublicState();
    });
  }

  async activateAccount(id) {
    return this._runSerialized(async () => {
      await this._ensureLoaded();
      const targetId = cleanString(id, 160);
      if (!targetId) {
        throw new Error("Invalid account id");
      }
      const index = this._state.accounts.findIndex((a) => a.id === targetId);
      if (index === -1) {
        throw new Error("Account not found");
      }

      const account = this._state.accounts[index];
      account.enabled = true;

      if (account.kind === "chatgpt") {
        throw new Error("Sign in with ChatGPT under Models & API");
      } else {
        // Move API account to top priority slot #1
        if (index > 0) {
          this._state.accounts.splice(index, 1);
          this._state.accounts.unshift(account);
        }
        await this._applyPriorityOrder(null, {
          forcePostPrefs: true,
        });
      }

      await this._save();
      this._emitUpdate();
      return this.getPublicState();
    });
  }

  async updateAccount(id, patch) {
    return this._runSerialized(async () => {
      await this._ensureLoaded();
      const targetId = cleanString(id, 160);
      if (!targetId) {
        throw new Error("Invalid account id");
      }
      const account = this._state.accounts.find((a) => a.id === targetId);
      if (!account) {
        throw new Error("Account not found");
      }

      if (isPlainObject(patch)) {
        if (typeof patch.label === "string") {
          const cleanedLabel = cleanString(patch.label, MAX_LABEL_LEN);
          if (cleanedLabel) {
            account.label = cleanedLabel;
          }
        }
        if (typeof patch.enabled === "boolean") {
          account.enabled = patch.enabled;
        }
      }

      await this._applyPriorityOrder(null, {
        forcePostPrefs: true,
      });

      await this._save();
      this._emitUpdate();
      return this.getPublicState();
    });
  }

  async removeAccount(id, deleteModels = false) {
    return this._runSerialized(async () => {
      await this._ensureLoaded();
      const targetId = cleanString(id, 160);
      if (!targetId) {
        return this.getPublicState();
      }
      const index = this._state.accounts.findIndex((a) => a.id === targetId);
      if (index === -1) {
        return this.getPublicState();
      }

      const [removed] = this._state.accounts.splice(index, 1);

      if (
        Boolean(deleteModels) &&
        removed.kind === "api" &&
        this._requestBackend &&
        Array.isArray(removed.modelIds)
      ) {
        for (const modelId of removed.modelIds) {
          await this._requestBackend(
            "/api/custom-models/remove",
            { id: modelId },
            { timeout: 6000, target: "coordinator" }
          ).catch(() => {});
        }
      }

      let connections = null;
      if (!connections) {
        connections = await this._fetchConnections();
        if (Boolean(deleteModels) && connections && this._syncConnectionsAndNative) {
          await this._syncConnectionsAndNative(connections, {
            forceRestartIfRunning: false,
          }).catch(() => {});
        }
      }

      await this._applyPriorityOrder(connections, {
        forcePostPrefs: true,
      });

      await this._save();
      this._emitUpdate();
      return this.getPublicState();
    });
  }

  async setAutoManage(opts = {}) {
    return this._runSerialized(async () => {
      await this._ensureLoaded();
      if (isPlainObject(opts)) {
        if (typeof opts.autoManage === "boolean") {
          this._state.autoManage = opts.autoManage;
        }
        if (
          typeof opts.failoverThresholdPct === "number" &&
          Number.isFinite(opts.failoverThresholdPct)
        ) {
          this._state.failoverThresholdPct = clampThreshold(
            opts.failoverThresholdPct,
            this._state.failoverThresholdPct
          );
        }
      }

      if (this._state.autoManage) {
        return this._syncFromRuntimeInternal({
          checkFailover: true,
          forcePostPrefs: true,
        });
      }

      await this._applyPriorityOrder(null, {
        forcePostPrefs: true,
      });
      await this._save();
      this._emitUpdate();
      return this.getPublicState();
    });
  }

  startAutoMonitor() {
    if (this._monitorTimer) return;
    this._monitorTimer = setInterval(() => {
      if (this._isQuittingFn()) return;
      if (!this._state.autoManage) return;
      void this.syncFromRuntime({ checkFailover: true }).catch(() => {});
    }, this._monitorIntervalMs);
    if (typeof this._monitorTimer.unref === "function") {
      this._monitorTimer.unref();
    }
  }

  stopAutoMonitor() {
    if (this._monitorTimer) {
      clearInterval(this._monitorTimer);
      this._monitorTimer = null;
    }
  }
}

module.exports = {
  AccountsManager,
  computePriorityPreferences,
  detectProviderFromUrl,
  PROVIDER_PRESETS,
};
