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
const DEFAULT_CHATGPT_POLL_INTERVAL_MS = 2000;
const DEFAULT_LOGIN_EXPIRY_MS = 10 * 60 * 1000;
const MAX_ACCOUNTS = 200;
const MAX_AUTH_FILE_BYTES = 2 * 1024 * 1024;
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

function decodeJwtPayload(token) {
  if (typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4;
    if (pad === 2) b64 += "==";
    else if (pad === 3) b64 += "=";
    else if (pad === 1) return null;
    const decoded = Buffer.from(b64, "base64").toString("utf8");
    const parsed = JSON.parse(decoded);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readNestedOrFlatClaim(payload, namespaceKey, fieldKey) {
  if (!isPlainObject(payload)) return null;
  const nested = payload[namespaceKey];
  if (isPlainObject(nested) && typeof nested[fieldKey] === "string") {
    const cleaned = cleanString(nested[fieldKey], 256);
    if (cleaned) return cleaned;
  }
  const flatKey = `${namespaceKey}.${fieldKey}`;
  if (typeof payload[flatKey] === "string") {
    const cleaned = cleanString(payload[flatKey], 256);
    if (cleaned) return cleaned;
  }
  return null;
}

/**
 * Safely parse `~/.codex/auth.json` metadata and JWT claims without logging or exposing tokens.
 *
 * @param {string} rawJsonText
 * @returns {{
 *   valid: boolean;
 *   isChatgpt: boolean;
 *   accountId: string | null;
 *   email: string | null;
 *   planType: string | null;
 *   fingerprint: string | null;
 * }}
 */
function parseJwtClaimsFromAuthJson(rawJsonText) {
  if (typeof rawJsonText !== "string" || rawJsonText.trim().length === 0) {
    return {
      valid: false,
      isChatgpt: false,
      accountId: null,
      email: null,
      planType: null,
      fingerprint: null,
    };
  }

  const fingerprint = crypto
    .createHash("sha256")
    .update(rawJsonText, "utf8")
    .digest("hex");

  let parsed;
  try {
    parsed = JSON.parse(rawJsonText.replace(/^\uFEFF/, ""));
  } catch {
    return {
      valid: false,
      isChatgpt: false,
      accountId: null,
      email: null,
      planType: null,
      fingerprint,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      valid: false,
      isChatgpt: false,
      accountId: null,
      email: null,
      planType: null,
      fingerprint,
    };
  }

  const tokens = isPlainObject(parsed.tokens) ? parsed.tokens : null;
  const authMode =
    typeof parsed.auth_mode === "string"
      ? parsed.auth_mode.trim().toLowerCase()
      : "";
  const hasTokenStrings = Boolean(
    tokens &&
      ((typeof tokens.id_token === "string" && tokens.id_token.trim().length > 0) ||
        (typeof tokens.access_token === "string" &&
          tokens.access_token.trim().length > 0))
  );
  const isChatgpt =
    authMode === "chatgpt" ||
    authMode === "chatgptauthtokens" ||
    hasTokenStrings;

  const idPayload = tokens ? decodeJwtPayload(tokens.id_token) : null;
  const accessPayload = tokens ? decodeJwtPayload(tokens.access_token) : null;

  const accountId =
    cleanString(tokens?.account_id, 256) ||
    cleanString(tokens?.login_owner_id, 256) ||
    readNestedOrFlatClaim(
      idPayload,
      "https://api.openai.com/auth",
      "chatgpt_account_id"
    ) ||
    readNestedOrFlatClaim(
      accessPayload,
      "https://api.openai.com/auth",
      "chatgpt_account_id"
    ) ||
    cleanString(idPayload?.chatgpt_account_id, 256) ||
    cleanString(idPayload?.sub, 256) ||
    cleanString(accessPayload?.sub, 256) ||
    null;

  const email =
    cleanString(idPayload?.email, 256) ||
    readNestedOrFlatClaim(idPayload, "https://api.openai.com/profile", "email") ||
    cleanString(accessPayload?.email, 256) ||
    readNestedOrFlatClaim(
      accessPayload,
      "https://api.openai.com/profile",
      "email"
    ) ||
    null;

  const planType =
    readNestedOrFlatClaim(
      idPayload,
      "https://api.openai.com/auth",
      "chatgpt_plan_type"
    ) ||
    readNestedOrFlatClaim(
      accessPayload,
      "https://api.openai.com/auth",
      "chatgpt_plan_type"
    ) ||
    cleanString(idPayload?.chatgpt_plan_type, 64) ||
    cleanString(idPayload?.plan_type, 64) ||
    cleanString(accessPayload?.plan_type, 64) ||
    null;

  return {
    valid: true,
    isChatgpt,
    accountId,
    email,
    planType,
    fingerprint,
  };
}

function encryptSecret(plainText, safeStorage) {
  if (typeof plainText !== "string") return null;
  if (
    safeStorage &&
    typeof safeStorage.isEncryptionAvailable === "function" &&
    safeStorage.isEncryptionAvailable() &&
    typeof safeStorage.encryptString === "function"
  ) {
    const encrypted = safeStorage.encryptString(plainText);
    return `enc:${Buffer.from(encrypted).toString("base64")}`;
  }
  throw new Error("Secure credential storage is unavailable");
}

function decryptSecret(blob, safeStorage) {
  if (typeof blob !== "string" || blob.length === 0) return null;
  if (blob.startsWith("enc:")) {
    if (!safeStorage || typeof safeStorage.decryptString !== "function") {
      return null;
    }
    try {
      const buf = Buffer.from(blob.slice(4), "base64");
      return safeStorage.decryptString(buf);
    } catch {
      return null;
    }
  }
  if (blob.startsWith("plain:")) {
    try {
      return Buffer.from(blob.slice(6), "base64").toString("utf8");
    } catch {
      return null;
    }
  }
  return null;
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
 * Determine whether a ChatGPT account's quota snapshot is currently exhausted.
 * Supports both epoch-seconds and epoch-milliseconds for `resetsAt`.
 *
 * @param {object | null | undefined} quota
 * @param {number} [thresholdPct=98]
 * @param {number} [nowMs=Date.now()]
 * @returns {boolean}
 */
function isQuotaExhausted(
  quota,
  thresholdPct = DEFAULT_FAILOVER_THRESHOLD_PCT,
  nowMs = Date.now()
) {
  if (!isPlainObject(quota)) return false;

  const threshold = clampThreshold(thresholdPct);
  const now =
    typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();

  const primaryPct =
    typeof quota.primaryUsedPercent === "number" &&
    Number.isFinite(quota.primaryUsedPercent)
      ? quota.primaryUsedPercent
      : null;
  const secondaryPct =
    typeof quota.secondaryUsedPercent === "number" &&
    Number.isFinite(quota.secondaryUsedPercent)
      ? quota.secondaryUsedPercent
      : null;

  const primaryResetMs = normalizeTimestampMs(quota.primaryResetsAt);
  const secondaryResetMs = normalizeTimestampMs(quota.secondaryResetsAt);

  const primaryOver = primaryPct !== null && primaryPct >= threshold;
  const secondaryOver = secondaryPct !== null && secondaryPct >= threshold;

  const primaryResetPassed = primaryResetMs !== null && primaryResetMs <= now;
  const secondaryResetPassed =
    secondaryResetMs !== null && secondaryResetMs <= now;

  const primaryExhausted = primaryOver && !primaryResetPassed;
  const secondaryExhausted = secondaryOver && !secondaryResetPassed;

  if (primaryExhausted || secondaryExhausted) {
    return true;
  }

  const flaggedLimited =
    quota.ordinaryUsageAllowed === false || Boolean(quota.rateLimitReachedType);
  if (!flaggedLimited) {
    return false;
  }

  // If one or more windows were over threshold and ALL over-threshold windows
  // have passed their reset timestamps, the rate-limit window has recovered.
  if (primaryOver || secondaryOver) {
    return false;
  }

  // Otherwise check whether the snapshot captured future reset deadlines that
  // have all now elapsed since `updatedAt`.
  const updatedAtMs = normalizeTimestampMs(quota.updatedAt);
  if (updatedAtMs !== null) {
    const deadlines = [primaryResetMs, secondaryResetMs].filter(
      (ts) => ts !== null && ts > updatedAtMs
    );
    if (deadlines.length > 0 && deadlines.every((ts) => ts <= now)) {
      return false;
    }
  }

  return true;
}

/**
 * Select the highest-priority (top-to-bottom) enabled ChatGPT account that is
 * NOT exhausted and has stored credentials (or is currently active).
 *
 * @param {Array<object>} accounts
 * @param {string | null} activeId
 * @param {number} [thresholdPct=98]
 * @param {number} [nowMs=Date.now()]
 * @returns {object | null}
 */
function selectFailoverChatgptAccount(
  accounts,
  activeId = null,
  thresholdPct = DEFAULT_FAILOVER_THRESHOLD_PCT,
  nowMs = Date.now()
) {
  if (!Array.isArray(accounts)) return null;

  for (const account of accounts) {
    if (!isPlainObject(account) || account.kind !== "chatgpt") continue;
    if (account.enabled === false || account.status === "disabled") continue;

    const isActive = Boolean(activeId && account.id === activeId);
    const hasExplicitBlobProp = Object.prototype.hasOwnProperty.call(
      account,
      "encryptedAuthBlob"
    );
    const hasCredentials = hasExplicitBlobProp
      ? Boolean(account.encryptedAuthBlob) || isActive
      : account.status !== "needs_auth" || isActive;

    if (!hasCredentials) continue;

    if (account.quota) {
      if (isQuotaExhausted(account.quota, thresholdPct, nowMs)) {
        continue;
      }
      return account;
    }

    if (account.status === "limited") {
      continue;
    }

    return account;
  }

  return null;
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

function extractQuotaFromRateLimits(resp, nowMs) {
  if (!isPlainObject(resp)) return null;
  const snapshot = isPlainObject(resp.rateLimits) ? resp.rateLimits : resp;

  const primaryWin = isPlainObject(snapshot.primary) ? snapshot.primary : null;
  const secondaryWin = isPlainObject(snapshot.secondary)
    ? snapshot.secondary
    : null;

  const primaryUsedPercent =
    typeof primaryWin?.usedPercent === "number" &&
    Number.isFinite(primaryWin.usedPercent)
      ? primaryWin.usedPercent
      : typeof snapshot.primaryUsedPercent === "number" &&
          Number.isFinite(snapshot.primaryUsedPercent)
        ? snapshot.primaryUsedPercent
        : null;

  const secondaryUsedPercent =
    typeof secondaryWin?.usedPercent === "number" &&
    Number.isFinite(secondaryWin.usedPercent)
      ? secondaryWin.usedPercent
      : typeof snapshot.secondaryUsedPercent === "number" &&
          Number.isFinite(snapshot.secondaryUsedPercent)
        ? snapshot.secondaryUsedPercent
        : null;

  const primaryResetsAt = normalizeTimestampMs(
    primaryWin?.resetsAt ?? snapshot.primaryResetsAt ?? null
  );
  const secondaryResetsAt = normalizeTimestampMs(
    secondaryWin?.resetsAt ?? snapshot.secondaryResetsAt ?? null
  );

  const rateLimitReachedType = cleanString(snapshot.rateLimitReachedType, 128);
  const ordinaryUsageAllowed =
    typeof resp.ordinaryUsageAllowed === "boolean"
      ? resp.ordinaryUsageAllowed
      : typeof snapshot.ordinaryUsageAllowed === "boolean"
        ? snapshot.ordinaryUsageAllowed
        : null;

  const credits = isPlainObject(snapshot.credits) ? snapshot.credits : null;
  const creditsBalance =
    cleanString(credits?.balance, 64) ||
    cleanString(snapshot.creditsBalance, 64) ||
    null;
  const creditsUnlimited = Boolean(
    credits?.unlimited ?? snapshot.creditsUnlimited ?? false
  );

  const hasAnySignal =
    primaryUsedPercent !== null ||
    secondaryUsedPercent !== null ||
    rateLimitReachedType !== null ||
    ordinaryUsageAllowed !== null ||
    creditsBalance !== null ||
    creditsUnlimited;

  if (!hasAnySignal) return null;

  const updatedAt =
    typeof snapshot.updatedAt === "number" && Number.isFinite(snapshot.updatedAt)
      ? snapshot.updatedAt
      : nowMs;

  return {
    primaryUsedPercent,
    primaryResetsAt,
    secondaryUsedPercent,
    secondaryResetsAt,
    rateLimitReachedType,
    ordinaryUsageAllowed,
    creditsBalance,
    creditsUnlimited,
    updatedAt,
  };
}

function sanitizeQuota(raw) {
  if (!isPlainObject(raw)) return null;
  const updatedAt =
    typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
      ? raw.updatedAt
      : Date.now();
  return extractQuotaFromRateLimits(raw, updatedAt);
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

  const encryptedAuthBlob =
    kind === "chatgpt" &&
    typeof raw.encryptedAuthBlob === "string" &&
    (raw.encryptedAuthBlob.startsWith("enc:") ||
      raw.encryptedAuthBlob.startsWith("plain:"))
      ? raw.encryptedAuthBlob
      : null;

  const authFingerprint =
    kind === "chatgpt" ? cleanString(raw.authFingerprint, 128) : null;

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
    quota: kind === "chatgpt" ? sanitizeQuota(raw.quota) : null,
    lastUsedAt:
      typeof raw.lastUsedAt === "number" && Number.isFinite(raw.lastUsedAt)
        ? raw.lastUsedAt
        : null,
    createdAt:
      typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
        ? raw.createdAt
        : nowMs,
    encryptedAuthBlob,
    authFingerprint,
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

function formatPlanLabel(planType) {
  if (typeof planType !== "string" || !planType.trim()) return "";
  const cleaned = planType.trim();
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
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

function validateChatgptAuthUrl(rawAuthUrl, loginId) {
  if (typeof loginId !== "string" || loginId.trim().length === 0) {
    throw new Error("Missing ChatGPT login identifier");
  }
  if (typeof rawAuthUrl !== "string" || rawAuthUrl.trim().length === 0) {
    throw new Error("Invalid ChatGPT authorization URL");
  }
  let parsed;
  try {
    parsed = new URL(rawAuthUrl);
  } catch {
    throw new Error("Invalid ChatGPT authorization URL");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "auth.openai.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new Error("Refused to open untrusted ChatGPT authorization URL");
  }
  return parsed;
}

class AccountsManager {
  /**
   * @param {{
   *   storagePath: string;
   *   authFilePath: string;
   *   safeStorage?: { isEncryptionAvailable?: () => boolean; encryptString?: (s: string) => Buffer; decryptString?: (b: Buffer) => string } | null;
   *   requestBackend?: (routePath: string, body?: unknown, opts?: object) => Promise<any>;
   *   syncConnectionsAndNative?: (state?: any, opts?: { forceRestartIfRunning?: boolean }) => Promise<any>;
   *   readNativeAccount?: () => Promise<any>;
   *   readNativeRateLimits?: () => Promise<any>;
   *   openExternal?: (url: string) => Promise<any>;
   *   onUpdate?: (state: object) => void;
   *   onNotify?: (payload: object) => void;
   *   nowFn?: () => number;
   *   monitorIntervalMs?: number;
   *   pollIntervalMs?: number;
   *   loginExpiryMs?: number;
   *   isQuittingFn?: () => boolean;
   * }} options
   */
  constructor(options = {}) {
    if (!options || typeof options.storagePath !== "string" || !options.storagePath) {
      throw new Error("AccountsManager requires a valid storagePath");
    }
    if (typeof options.authFilePath !== "string" || !options.authFilePath) {
      throw new Error("AccountsManager requires a valid authFilePath");
    }

    this._storagePath = options.storagePath;
    this._authFilePath = options.authFilePath;
    this._safeStorage = options.safeStorage || null;
    this._requestBackend =
      typeof options.requestBackend === "function" ? options.requestBackend : null;
    this._syncConnectionsAndNative =
      typeof options.syncConnectionsAndNative === "function"
        ? options.syncConnectionsAndNative
        : null;
    this._readNativeAccount =
      typeof options.readNativeAccount === "function"
        ? options.readNativeAccount
        : null;
    this._readNativeRateLimits =
      typeof options.readNativeRateLimits === "function"
        ? options.readNativeRateLimits
        : null;
    this._openExternal =
      typeof options.openExternal === "function" ? options.openExternal : null;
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
    this._pollIntervalMs =
      typeof options.pollIntervalMs === "number" &&
      Number.isFinite(options.pollIntervalMs) &&
      options.pollIntervalMs > 0
        ? options.pollIntervalMs
        : DEFAULT_CHATGPT_POLL_INTERVAL_MS;
    this._loginExpiryMs =
      typeof options.loginExpiryMs === "number" &&
      Number.isFinite(options.loginExpiryMs) &&
      options.loginExpiryMs > 0
        ? options.loginExpiryMs
        : DEFAULT_LOGIN_EXPIRY_MS;
    this._isQuittingFn =
      typeof options.isQuittingFn === "function"
        ? options.isQuittingFn
        : () => false;

    this._loaded = false;
    this._hasSyncedOnce = false;
    this._opQueue = Promise.resolve();
    this._monitorTimer = null;
    this._pendingChatgpt = null;
    this._manualActiveChatgptId = null;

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
      pendingChatgptAdd: Boolean(this._pendingChatgpt),
      lastAutoSwitch: this._state.lastAutoSwitch
        ? { ...this._state.lastAutoSwitch }
        : null,
      accounts: this._state.accounts.map(toPublicAccount),
    };
  }

  async _loadFromDisk() {
    const nowMs = this._nowFn();
    let rawText = null;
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

      const activeId = cleanString(parsed.activeChatgptAccountId, 160);
      const activeValid =
        activeId &&
        accounts.some((a) => a.id === activeId && a.kind === "chatgpt")
          ? activeId
          : null;

      this._state = {
        version: SCHEMA_VERSION,
        autoManage: parsed.version >= 2 && parsed.autoManage === true,
        failoverThresholdPct: clampThreshold(parsed.failoverThresholdPct),
        activeChatgptAccountId: activeValid,
        lastAutoSwitch: sanitizeAutoSwitchEvent(parsed.lastAutoSwitch),
        accounts,
      };
    } catch {
      this._state = this._createDefaultState();
    }

    // Upgrade an older vault only after every legacy secret can be protected.
    // On failure the original file remains available for a later migration.
    let migrated = false;
    for (const account of this._state.accounts) {
      if (account.encryptedAuthBlob?.startsWith("plain:")) {
        account.encryptedAuthBlob = encryptSecret(
          decryptSecret(account.encryptedAuthBlob, this._safeStorage), this._safeStorage
        );
        migrated = true;
      }
    }
    if (migrated) await this._save();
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

  async _readAuthFileRaw() {
    try {
      const stat = await fs.promises.stat(this._authFilePath);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_AUTH_FILE_BYTES) {
        return null;
      }
      return await fs.promises.readFile(this._authFilePath, "utf8");
    } catch {
      return null;
    }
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

  _findMatchingChatgptAccount({ accountId, email, fingerprint }) {
    if (accountId) {
      const byAcc = this._state.accounts.find(
        (a) => a.kind === "chatgpt" && a.accountId && a.accountId === accountId
      );
      if (byAcc) return byAcc;
    }
    if (email) {
      const lowerEmail = email.toLowerCase();
      const byEmail = this._state.accounts.find(
        (a) =>
          a.kind === "chatgpt" &&
          a.email &&
          a.email.toLowerCase() === lowerEmail
      );
      if (byEmail) return byEmail;
    }
    if (fingerprint) {
      const byFp = this._state.accounts.find(
        (a) => a.kind === "chatgpt" && a.authFingerprint === fingerprint
      );
      if (byFp) return byFp;
    }
    return null;
  }

  async _snapshotCurrentAuthFile(nativeAccountInfo = null, explicitLabel = null, allowImport = false) {
    const nowMs = this._nowFn();
    const rawText = await this._readAuthFileRaw();
    const claims = rawText
      ? parseJwtClaimsFromAuthJson(rawText)
      : {
          valid: false,
          isChatgpt: false,
          accountId: null,
          email: null,
          planType: null,
          fingerprint: null,
        };

    const nativeChatgpt =
      isPlainObject(nativeAccountInfo?.account) &&
      nativeAccountInfo.account.type === "chatgpt"
        ? nativeAccountInfo.account
        : null;

    if (!claims.isChatgpt && !nativeChatgpt) {
      return null;
    }

    const email =
      claims.email || cleanString(nativeChatgpt?.email, 256) || null;
    const planType =
      claims.planType || cleanString(nativeChatgpt?.planType, 64) || null;
    const accountId =
      claims.accountId || cleanString(nativeAccountInfo?.userId, 256) || null;

    let account = this._findMatchingChatgptAccount({
      accountId,
      email,
      fingerprint: claims.fingerprint,
    });

    if (!account && !allowImport) return null;
    if (!account && this._state.activeChatgptAccountId) {
      const currentActive = this._state.accounts.find(
        (a) =>
          a.id === this._state.activeChatgptAccountId &&
          a.kind === "chatgpt" &&
          !a.accountId &&
          !a.email
      );
      if (currentActive) {
        account = currentActive;
      }
    }

    const encryptedBlob =
      rawText && claims.valid && claims.isChatgpt
        ? encryptSecret(rawText, this._safeStorage)
        : null;

    if (account) {
      if (email) account.email = email;
      if (planType) account.planType = planType;
      if (accountId) account.accountId = accountId;
      if (explicitLabel) {
        account.label = explicitLabel.slice(0, MAX_LABEL_LEN);
      } else if (
        email &&
        (account.label === "ChatGPT" || account.label.startsWith("ChatGPT ("))
      ) {
        account.label = email;
      }
      if (encryptedBlob) {
        account.encryptedAuthBlob = encryptedBlob;
        account.authFingerprint = claims.fingerprint;
      }
      account.lastUsedAt = nowMs;
    } else {
      const planLabel = formatPlanLabel(planType);
      const label =
        cleanString(explicitLabel, MAX_LABEL_LEN) ||
        email ||
        (planLabel ? `ChatGPT (${planLabel})` : "ChatGPT");

      account = {
        id: generateId("acct-chatgpt"),
        kind: "chatgpt",
        provider: "chatgpt",
        label,
        email,
        planType,
        accountId,
        baseUrl: null,
        modelIds: [],
        enabled: true,
        status: "active",
        quota: null,
        lastUsedAt: nowMs,
        createdAt: nowMs,
        encryptedAuthBlob: encryptedBlob,
        authFingerprint: claims.fingerprint,
      };
      this._state.accounts.push(account);
    }

    this._state.activeChatgptAccountId = account.id;
    return account;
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
        encryptedAuthBlob: null,
        authFingerprint: null,
      });
    }
  }

  _recoverExpiredQuota(account, nowMs) {
    if (!account || account.kind !== "chatgpt" || !isPlainObject(account.quota)) {
      return;
    }
    const threshold = this._state.failoverThresholdPct;
    const quota = account.quota;
    if (isQuotaExhausted(quota, threshold, nowMs)) {
      return;
    }

    const primaryResetMs = normalizeTimestampMs(quota.primaryResetsAt);
    const secondaryResetMs = normalizeTimestampMs(quota.secondaryResetsAt);
    const primaryExpired = primaryResetMs !== null && primaryResetMs <= nowMs;
    const secondaryExpired =
      secondaryResetMs !== null && secondaryResetMs <= nowMs;

    if (
      primaryExpired &&
      typeof quota.primaryUsedPercent === "number" &&
      quota.primaryUsedPercent >= threshold
    ) {
      quota.primaryUsedPercent = 0;
      quota.primaryResetsAt = null;
    }
    if (
      secondaryExpired &&
      typeof quota.secondaryUsedPercent === "number" &&
      quota.secondaryUsedPercent >= threshold
    ) {
      quota.secondaryUsedPercent = 0;
      quota.secondaryResetsAt = null;
    }
    if (quota.rateLimitReachedType) {
      quota.rateLimitReachedType = null;
    }
    if (quota.ordinaryUsageAllowed === false) {
      quota.ordinaryUsageAllowed = true;
    }
  }

  _recomputeStatuses(connections = null, nowMs = this._nowFn()) {
    const threshold = this._state.failoverThresholdPct;
    const topPrefModelId =
      Array.isArray(connections?.modelPreferences) &&
      typeof connections.modelPreferences[0] === "string"
        ? connections.modelPreferences[0]
        : null;

    for (const account of this._state.accounts) {
      if (account.kind === "chatgpt") {
        this._recoverExpiredQuota(account, nowMs);
      }

      if (!account.enabled) {
        account.status = "disabled";
        continue;
      }

      if (account.kind === "chatgpt") {
        const isActive = account.id === this._state.activeChatgptAccountId;
        const hasAuth =
          Boolean(account.encryptedAuthBlob) ||
          (isActive && Boolean(connections?.chatgpt));
        if (!hasAuth) {
          account.status = "needs_auth";
          continue;
        }
        if (account.quota && isQuotaExhausted(account.quota, threshold, nowMs)) {
          account.status = "limited";
          continue;
        }
        account.status = isActive ? "active" : "ready";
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

  async _swapChatgptAuthAndReload(targetAccount) {
    if (!targetAccount || targetAccount.kind !== "chatgpt") {
      throw new Error("Target account is not a ChatGPT account");
    }
    const decrypted = decryptSecret(
      targetAccount.encryptedAuthBlob,
      this._safeStorage
    );
    const claims = decrypted ? parseJwtClaimsFromAuthJson(decrypted) : null;
    if (!decrypted || !claims || !claims.valid || !claims.isChatgpt) {
      targetAccount.status = "needs_auth";
      throw new Error(
        `Stored credentials for ${targetAccount.label} are missing or could not be decrypted`
      );
    }

    // Preserve any refreshed tokens from the currently active auth.json before overwriting
    if (
      this._state.activeChatgptAccountId &&
      this._state.activeChatgptAccountId !== targetAccount.id
    ) {
      const currentRaw = await this._readAuthFileRaw();
      if (currentRaw) {
        const currentClaims = parseJwtClaimsFromAuthJson(currentRaw);
        if (currentClaims.valid && currentClaims.isChatgpt) {
          const prevActive = this._state.accounts.find(
            (a) =>
              a.id === this._state.activeChatgptAccountId &&
              a.kind === "chatgpt"
          );
          if (prevActive) {
            const matchesPrev =
              (!prevActive.accountId ||
                !currentClaims.accountId ||
                prevActive.accountId === currentClaims.accountId) &&
              (!prevActive.email ||
                !currentClaims.email ||
                prevActive.email.toLowerCase() ===
                  currentClaims.email.toLowerCase());
            if (matchesPrev) {
              prevActive.encryptedAuthBlob = encryptSecret(
                currentRaw,
                this._safeStorage
              );
              prevActive.authFingerprint = currentClaims.fingerprint;
            }
          }
        }
      }
    }

    await atomicWriteText(this._authFilePath, decrypted);
    this._state.activeChatgptAccountId = targetAccount.id;
    targetAccount.lastUsedAt = this._nowFn();
    targetAccount.authFingerprint = claims.fingerprint;

    let freshConnections = await this._fetchConnections();
    if (this._syncConnectionsAndNative) {
      try {
        const synced = await this._syncConnectionsAndNative(freshConnections, {
          forceRestartIfRunning: true,
        });
        if (isPlainObject(synced)) {
          freshConnections = synced;
        }
      } catch {
        // Keep moving even if native client restart fails
      }
    }

    return freshConnections;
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
    { syncChatgptActive = true, forcePostPrefs = true } = {}
  ) {
    const nowMs = this._nowFn();
    let connections = connectionsHint || (await this._fetchConnections());

    this._recomputeStatuses(connections, nowMs);

    if (syncChatgptActive) {
      const topChatgpt = selectFailoverChatgptAccount(
        this._state.accounts,
        this._state.activeChatgptAccountId,
        this._state.failoverThresholdPct,
        nowMs
      );
      if (
        topChatgpt &&
        topChatgpt.id !== this._state.activeChatgptAccountId &&
        topChatgpt.encryptedAuthBlob
      ) {
        const swappedConnections = await this._swapChatgptAuthAndReload(
          topChatgpt
        ).catch(() => null);
        if (swappedConnections) {
          connections = swappedConnections;
        }
      }
    }

    this._recomputeStatuses(connections, nowMs);

    if (connections && forcePostPrefs) {
      await this._pushModelPreferences(connections);
      this._recomputeStatuses(connections, nowMs);
    }

    return connections;
  }

  async _syncFromRuntimeInternal({
    checkFailover = false,
    forcePostPrefs = false,
    importCurrent = false,
  } = {}) {
    await this._ensureLoaded();
    const nowMs = this._nowFn();
    const threshold = this._state.failoverThresholdPct;

    let nativeAccount = null;
    if (this._readNativeAccount) {
      try {
        nativeAccount = await this._readNativeAccount();
      } catch {
        nativeAccount = null;
      }
    }

    if (this._state.autoManage) {
      await this._snapshotCurrentAuthFile(nativeAccount, null, importCurrent);
    }

    let connections = await this._fetchConnections();
    if (connections) {
      this._syncApiAccountsFromConnections(connections, nowMs);
    }

    if (this._readNativeRateLimits && this._state.activeChatgptAccountId) {
      let rateLimitsResp = null;
      try {
        rateLimitsResp = await this._readNativeRateLimits();
      } catch {
        rateLimitsResp = null;
      }
      const quota = extractQuotaFromRateLimits(rateLimitsResp, nowMs);
      if (quota) {
        const activeAccount = this._state.accounts.find(
          (a) =>
            a.id === this._state.activeChatgptAccountId && a.kind === "chatgpt"
        );
        if (activeAccount) {
          const respAcctId = cleanString(rateLimitsResp?.accountId, 256);
          if (
            !respAcctId ||
            !activeAccount.accountId ||
            respAcctId === activeAccount.accountId
          ) {
            activeAccount.quota = quota;
          }
        }
      }
    }

    // Track previously-limited ChatGPT accounts before recomputing statuses so we detect recovery
    const wasLimitedIds = new Set(
      this._state.accounts
        .filter((a) => a.kind === "chatgpt" && a.status === "limited")
        .map((a) => a.id)
    );

    // Recompute statuses (also auto-recovers previously-limited accounts past resetsAt)
    this._recomputeStatuses(connections, nowMs);

    const recoveredIds = new Set(
      this._state.accounts
        .filter(
          (a) =>
            a.kind === "chatgpt" &&
            wasLimitedIds.has(a.id) &&
            a.status === "ready"
        )
        .map((a) => a.id)
    );

    let prefsPushed = false;

    if (this._state.autoManage && checkFailover) {
      const activeChatgpt =
        this._state.accounts.find(
          (a) =>
            a.id === this._state.activeChatgptAccountId && a.kind === "chatgpt"
        ) || null;

      const activeExhausted = Boolean(
        activeChatgpt &&
          (activeChatgpt.status === "limited" ||
            (activeChatgpt.quota &&
              isQuotaExhausted(activeChatgpt.quota, threshold, nowMs)))
      );

      const bestChatgpt = selectFailoverChatgptAccount(
        this._state.accounts,
        this._state.activeChatgptAccountId,
        threshold,
        nowMs
      );

      const bestIdx = bestChatgpt
        ? this._state.accounts.findIndex((a) => a.id === bestChatgpt.id)
        : -1;
      const activeIdx = activeChatgpt
        ? this._state.accounts.findIndex((a) => a.id === activeChatgpt.id)
        : -1;
      const higherPriorityRecovered =
        bestIdx !== -1 &&
        activeIdx !== -1 &&
        bestIdx < activeIdx &&
        (recoveredIds.has(bestChatgpt.id) ||
          (this._manualActiveChatgptId !== activeChatgpt.id &&
            this._state.lastAutoSwitch?.fromAccountId === bestChatgpt.id));

      if (
        activeExhausted &&
        bestChatgpt &&
        bestChatgpt.id !== activeChatgpt?.id &&
        bestChatgpt.encryptedAuthBlob
      ) {
        const fromId = activeChatgpt ? activeChatgpt.id : "";
        const fromLabel = activeChatgpt ? activeChatgpt.label : "ChatGPT";
        const swapped = await this._swapChatgptAuthAndReload(bestChatgpt).catch(
          () => null
        );
        if (swapped) {
          connections = swapped;
        }
        this._manualActiveChatgptId = null;
        this._state.lastAutoSwitch = {
          fromAccountId: fromId,
          fromLabel,
          toAccountId: bestChatgpt.id,
          toLabel: bestChatgpt.label,
          reason: "quota_exhausted",
          at: nowMs,
        };
        this._notify({
          title: "Subwake Account Switched",
          body: `Switched from ${fromLabel} to ${bestChatgpt.label} because quota limit was reached.`,
          page: "settings",
        });
        this._recomputeStatuses(connections, nowMs);
        await this._pushModelPreferences(connections);
        prefsPushed = true;
      } else if (
        !activeExhausted &&
        higherPriorityRecovered &&
        bestChatgpt &&
        activeChatgpt &&
        bestChatgpt.id !== activeChatgpt.id &&
        bestChatgpt.encryptedAuthBlob
      ) {
        // A higher-priority ChatGPT account recovered from rate limit
        const fromId = activeChatgpt.id;
        const fromLabel = activeChatgpt.label;
        const swapped = await this._swapChatgptAuthAndReload(bestChatgpt).catch(
          () => null
        );
        if (swapped) {
          connections = swapped;
        }
        this._manualActiveChatgptId = null;
        this._state.lastAutoSwitch = {
          fromAccountId: fromId,
          fromLabel,
          toAccountId: bestChatgpt.id,
          toLabel: bestChatgpt.label,
          reason: "priority_recovered",
          at: nowMs,
        };
        this._notify({
          title: "Subwake Account Restored",
          body: `Restored higher-priority account ${bestChatgpt.label}.`,
          page: "settings",
        });
        this._recomputeStatuses(connections, nowMs);
        await this._pushModelPreferences(connections);
        prefsPushed = true;
      } else if (activeExhausted && !bestChatgpt && connections) {
        // All ChatGPT accounts exhausted: push updated preferences so API accounts take priority
        await this._pushModelPreferences(connections);
        prefsPushed = true;
        const topApi = this._state.accounts.find(
          (a) =>
            a.kind === "api" &&
            a.enabled &&
            Array.isArray(a.modelIds) &&
            a.modelIds.length > 0
        );
        if (
          topApi &&
          activeChatgpt &&
          !(
            this._state.lastAutoSwitch &&
            this._state.lastAutoSwitch.fromAccountId === activeChatgpt.id &&
            this._state.lastAutoSwitch.toAccountId === topApi.id &&
            this._state.lastAutoSwitch.reason === "quota_fallback_api"
          )
        ) {
          this._state.lastAutoSwitch = {
            fromAccountId: activeChatgpt.id,
            fromLabel: activeChatgpt.label,
            toAccountId: topApi.id,
            toLabel: topApi.label,
            reason: "quota_fallback_api",
            at: nowMs,
          };
          this._notify({
            title: "Subwake Account Fallback",
            body: `ChatGPT quota reached on ${activeChatgpt.label}; routing priority to ${topApi.label}.`,
            page: "settings",
          });
        }
      }
    }

    if (forcePostPrefs && !prefsPushed && connections) {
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

  _clearPendingChatgptTimers() {
    if (!this._pendingChatgpt) return;
    if (this._pendingChatgpt.pollTimer) {
      clearTimeout(this._pendingChatgpt.pollTimer);
      this._pendingChatgpt.pollTimer = null;
    }
    if (this._pendingChatgpt.expiryTimer) {
      clearTimeout(this._pendingChatgpt.expiryTimer);
      this._pendingChatgpt.expiryTimer = null;
    }
  }

  _schedulePendingChatgptPoll(expectedLoginId) {
    if (!this._pendingChatgpt || this._pendingChatgpt.loginId !== expectedLoginId) {
      return;
    }
    if (this._isQuittingFn()) return;

    this._pendingChatgpt.pollTimer = setTimeout(async () => {
      if (!this._pendingChatgpt || this._pendingChatgpt.loginId !== expectedLoginId) {
        return;
      }
      this._pendingChatgpt.pollTimer = null;

      if (this._isQuittingFn()) return;

      const elapsed = this._nowFn() - this._pendingChatgpt.startedAt;
      if (elapsed >= this._loginExpiryMs) {
        await this.cancelChatgptAccountAdd().catch(() => {});
        return;
      }

      const rawAuth = await this._readAuthFileRaw();
      if (!this._pendingChatgpt || this._pendingChatgpt.loginId !== expectedLoginId) {
        return;
      }

      if (rawAuth) {
        const claims = parseJwtClaimsFromAuthJson(rawAuth);
        if (
          claims.valid &&
          claims.isChatgpt &&
          claims.fingerprint &&
          claims.fingerprint !== this._pendingChatgpt.baselineFingerprint
        ) {
          const pendingLabel = this._pendingChatgpt.pendingLabel;
          this._clearPendingChatgptTimers();
          this._pendingChatgpt = null;

          await this._runSerialized(async () => {
            await this._ensureLoaded();
            await this._snapshotCurrentAuthFile(null, pendingLabel || null, true);
            const connections = await this._fetchConnections();
            if (this._syncConnectionsAndNative) {
              await this._syncConnectionsAndNative(connections, {
                forceRestartIfRunning: true,
              }).catch(() => {});
            }
            await this._applyPriorityOrder(connections, {
              syncChatgptActive: false,
              forcePostPrefs: true,
            });
            await this._save();
            this._emitUpdate();
          }).catch(() => {});
          return;
        }
      }

      this._schedulePendingChatgptPoll(expectedLoginId);
    }, this._pollIntervalMs);

    if (typeof this._pendingChatgpt.pollTimer.unref === "function") {
      this._pendingChatgpt.pollTimer.unref();
    }
  }

  async addChatgptAccount(label) {
    return this._runSerialized(async () => {
      await this._ensureLoaded();

      if (this._pendingChatgpt) {
        const elapsed = this._nowFn() - this._pendingChatgpt.startedAt;
        if (elapsed < this._loginExpiryMs) {
          throw new Error("ChatGPT account login is already in progress");
        }
        this._clearPendingChatgptTimers();
        this._pendingChatgpt = null;
      }

      if (!this._requestBackend) {
        throw new Error("Backend request channel unavailable");
      }
      if (!this._openExternal) {
        throw new Error("External browser opener unavailable");
      }

      if (!this._safeStorage?.isEncryptionAvailable?.()) throw new Error("Secure credential storage is unavailable");
      // Refresh an already linked account before switching the active sign-in.
      await this._snapshotCurrentAuthFile(null);
      await this._save();

      const baselineRaw = await this._readAuthFileRaw();
      const baselineFingerprint = baselineRaw
        ? parseJwtClaimsFromAuthJson(baselineRaw).fingerprint
        : null;
      const pendingLabel = cleanString(label, MAX_LABEL_LEN) || "";

      // 2) Start ChatGPT OAuth flow
      let loginId = null;
      try {
        const result = await this._requestBackend(
          "/api/model-connections/chatgpt",
          { action: "start" },
          { timeout: 10000, target: "coordinator" }
        );
        loginId = cleanString(result?.loginId, 160);
        const authUrl = validateChatgptAuthUrl(result?.authUrl, loginId);

        await this._openExternal(authUrl.href);

        this._pendingChatgpt = {
          loginId,
          baselineFingerprint,
          pendingLabel,
          startedAt: this._nowFn(),
          pollTimer: null,
          expiryTimer: null,
        };

        this._pendingChatgpt.expiryTimer = setTimeout(() => {
          if (this._pendingChatgpt && this._pendingChatgpt.loginId === loginId) {
            void this.cancelChatgptAccountAdd().catch(() => {});
          }
        }, this._loginExpiryMs);
        if (typeof this._pendingChatgpt.expiryTimer.unref === "function") {
          this._pendingChatgpt.expiryTimer.unref();
        }

        this._schedulePendingChatgptPoll(loginId);
        this._emitUpdate();
        return { ok: true, state: this.getPublicState() };
      } catch (err) {
        if (loginId && this._requestBackend) {
          await this._requestBackend(
            "/api/model-connections/chatgpt",
            { action: "cancel", loginId },
            { timeout: 4000, target: "coordinator" }
          ).catch(() => {});
        }
        throw err;
      }
    });
  }

  async cancelChatgptAccountAdd() {
    return this._runSerialized(async () => {
      await this._ensureLoaded();
      const loginId = this._pendingChatgpt?.loginId || null;
      this._clearPendingChatgptTimers();
      this._pendingChatgpt = null;

      if (loginId && this._requestBackend) {
        await this._requestBackend(
          "/api/model-connections/chatgpt",
          { action: "cancel", loginId },
          { timeout: 4000, target: "coordinator" }
        ).catch(() => {});
      }

      this._emitUpdate();
      return { ok: true, state: this.getPublicState() };
    });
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
          encryptedAuthBlob: null,
          authFingerprint: null,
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
        syncChatgptActive: false,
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
      this._manualActiveChatgptId = null;

      await this._applyPriorityOrder(null, {
        syncChatgptActive: true,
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
        let connections = null;
        if (account.id !== this._state.activeChatgptAccountId) {
          connections = await this._swapChatgptAuthAndReload(account);
        } else {
          connections = await this._fetchConnections();
          if (this._syncConnectionsAndNative) {
            await this._syncConnectionsAndNative(connections, {
              forceRestartIfRunning: true,
            }).catch(() => {});
          }
        }
        this._manualActiveChatgptId = account.id;
        await this._applyPriorityOrder(connections, {
          syncChatgptActive: false,
          forcePostPrefs: true,
        });
      } else {
        // Move API account to top priority slot #1
        if (index > 0) {
          this._state.accounts.splice(index, 1);
          this._state.accounts.unshift(account);
        }
        await this._applyPriorityOrder(null, {
          syncChatgptActive: false,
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
        syncChatgptActive: true,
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
      if (removed.id === this._state.activeChatgptAccountId) {
        this._state.activeChatgptAccountId = null;
        const nowMs = this._nowFn();
        const nextChatgpt =
          selectFailoverChatgptAccount(
            this._state.accounts,
            null,
            this._state.failoverThresholdPct,
            nowMs
          ) ||
          this._state.accounts.find(
            (a) => a.kind === "chatgpt" && a.enabled && a.encryptedAuthBlob
          ) ||
          this._state.accounts.find(
            (a) => a.kind === "chatgpt" && a.encryptedAuthBlob
          ) ||
          null;

        if (nextChatgpt) {
          connections = await this._swapChatgptAuthAndReload(nextChatgpt).catch(
            () => null
          );
        }
      }

      if (!connections) {
        connections = await this._fetchConnections();
        if (Boolean(deleteModels) && connections && this._syncConnectionsAndNative) {
          await this._syncConnectionsAndNative(connections, {
            forceRestartIfRunning: false,
          }).catch(() => {});
        }
      }

      await this._applyPriorityOrder(connections, {
        syncChatgptActive: false,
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
          if (opts.autoManage && !this._safeStorage?.isEncryptionAvailable?.()) {
            throw new Error("Secure credential storage is unavailable");
          }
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
          importCurrent: opts.autoManage === true,
        });
      }

      await this._applyPriorityOrder(null, {
        syncChatgptActive: false,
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
      if (this._pendingChatgpt) return;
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
    this._clearPendingChatgptTimers();
  }
}

module.exports = {
  AccountsManager,
  computePriorityPreferences,
  detectProviderFromUrl,
  parseJwtClaimsFromAuthJson,
  isQuotaExhausted,
  selectFailoverChatgptAccount,
  PROVIDER_PRESETS,
};
