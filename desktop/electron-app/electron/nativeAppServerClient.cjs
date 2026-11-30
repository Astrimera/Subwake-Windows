"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { requestBackend } = require("./coordinatorClient.cjs");

const desktopRoot = path.resolve(__dirname, "..", "..");
const repoRoot = path.resolve(desktopRoot, "..");

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const INIT_TIMEOUT_MS = 30_000;
const MODEL_CONNECTIONS_FETCH_TIMEOUT_MS = 2_000;
const MAX_LINE_BUFFER_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_TAIL_CHARS = 4096;

const UNCONFIGURED_MODEL_ID = "subwake-unconfigured";
const CUSTOM_MODEL_ID_RE = /^subwake-custom-[0-9a-f]{32}$/;
const SUBWAKE_LOCAL_PROVIDER_OVERRIDE =
  'model_providers.subwake_local={name="Subwake local models",wire_api="responses",base_url="http://127.0.0.1:1/v1",requires_openai_auth=false}';

const APP_SERVER_FEATURE_ARGS = Object.freeze([
  "-c",
  "features.multi_agent_v2={enabled=true,non_code_mode_only=false}",
  "-c",
  "features.step_model_switching=true",
]);

const ALLOWED_NATIVE_RPC_METHODS = new Set([
  // Projects
  "project/list",
  "project/read",
  "project/create",
  "project/update",
  "project/delete",
  "project/move",
  // Threads
  "thread/list",
  "thread/start",
  "thread/resume",
  "thread/read",
  "thread/turns/list",
  "thread/name/set",
  "thread/archive",
  "thread/unarchive",
  "thread/delete",
  "thread/fork",
  "thread/compact/start",
  "thread/settings/update",
  "thread/metadata/update",
  "thread/unsubscribe",
  "thread/memory/read",
  "thread/memoryMode/set",
  "thread/revert",
  "thread/approveGuardianDeniedAction",
  "thread/shellCommand",
  "thread/backgroundTerminals/list",
  "thread/backgroundTerminals/terminate",
  "thread/backgroundTerminals/clean",
  "thread/queue/add",
  "thread/queue/list",
  "thread/queue/update",
  "thread/queue/delete",
  "thread/queue/reorder",
  "thread/queue/start",
  "threadSection/list",
  "threadSection/create",
  "thread/section/move",
  // Turns, review & collaboration
  "turn/start",
  "turn/steer",
  "turn/interrupt",
  "review/start",
  "collaborationMode/list",
  // Skills
  "skills/list",
  "skills/config/write",
  "skills/extraRoots/set",
  // Plugins, apps & marketplaces
  "plugin/list",
  "plugin/installed",
  "plugin/search",
  "plugin/read",
  "plugin/install",
  "plugin/uninstall",
  "app/list",
  "app/installed",
  "marketplace/add",
  "marketplace/remove",
  "marketplace/upgrade",
  // MCP
  "mcpServerStatus/list",
  "config/mcpServer/reload",
  "mcpServer/oauth/login",
  // Hooks & external config migration
  "hooks/list",
  "externalAgentConfig/detect",
  "externalAgentConfig/import",
  "externalAgentConfig/import/readHistories",
  // Config, features & permissions
  "config/read",
  "config/value/write",
  "config/batchWrite",
  "configRequirements/read",
  "experimentalFeature/list",
  "experimentalFeature/enablement/set",
  "permissionProfile/list",
  // Account & usage
  "account/read",
  "account/logout",
  "account/rateLimits/read",
  "account/usage/read",
  // Memory, sandbox, diagnostics & files
  "memory/status",
  "memory/reset",
  "windowsSandbox/readiness",
  "windowsSandbox/setupStart",
  "server/diagnostics",
  "fuzzyFileSearch",
  "fs/readFile",
  "model/list",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFileSync(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Parse a single newline-delimited JSON-RPC 2.0 (or codex app-server) message line.
 * Returns null for empty, whitespace-only, malformed, or unrecognized lines.
 *
 * @param {string} rawLine
 * @returns {
 *   | { kind: "response"; id: string | number; result?: unknown; error?: unknown }
 *   | { kind: "serverRequest"; requestId: string | number; method: string; params: Record<string, unknown> }
 *   | { kind: "notification"; method: string; params: Record<string, unknown>; emittedAtMs?: number }
 *   | null
 * }
 */
function parseJsonRpcLine(rawLine) {
  if (typeof rawLine !== "string") {
    return null;
  }
  const cleaned = rawLine.replace(/\r$/, "").trim();
  if (!cleaned) {
    return null;
  }

  let msg;
  try {
    msg = JSON.parse(cleaned);
  } catch {
    return null;
  }

  if (!isPlainObject(msg)) {
    return null;
  }

  const hasId = typeof msg.id === "number" || typeof msg.id === "string";
  const hasMethod = typeof msg.method === "string" && msg.method.length > 0;

  if (hasId && msg.method === undefined) {
    if (!("result" in msg) && !("error" in msg)) {
      return null;
    }
    return {
      kind: "response",
      id: msg.id,
      result: msg.result,
      error: msg.error,
    };
  }

  if (hasId && hasMethod) {
    return {
      kind: "serverRequest",
      requestId: msg.id,
      method: msg.method,
      params: isPlainObject(msg.params) ? msg.params : {},
    };
  }

  if (msg.id === undefined && hasMethod) {
    /** @type {{ kind: "notification"; method: string; params: Record<string, unknown>; emittedAtMs?: number }} */
    const notification = {
      kind: "notification",
      method: msg.method,
      params: isPlainObject(msg.params) ? msg.params : {},
    };
    if (typeof msg.emittedAtMs === "number" && Number.isFinite(msg.emittedAtMs)) {
      notification.emittedAtMs = msg.emittedAtMs;
    }
    return notification;
  }

  return null;
}

/* -------------------------------------------------------------------------- */
/* Minimal Spec-Compliant TOML Scanner for Subwake Agent Role Files             */
/* -------------------------------------------------------------------------- */

function createTomlScanner(input) {
  const src = input.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const len = src.length;
  let pos = 0;

  function skipInlineWs() {
    while (pos < len && (src[pos] === " " || src[pos] === "\t")) {
      pos += 1;
    }
  }

  function skipWsAndComments() {
    while (pos < len) {
      const ch = src[pos];
      if (ch === " " || ch === "\t" || ch === "\n") {
        pos += 1;
      } else if (ch === "#") {
        while (pos < len && src[pos] !== "\n") {
          pos += 1;
        }
      } else {
        break;
      }
    }
  }

  function skipRestOfLine() {
    while (pos < len && src[pos] !== "\n") {
      pos += 1;
    }
    if (pos < len && src[pos] === "\n") {
      pos += 1;
    }
  }

  function readEscapeChar() {
    if (pos >= len) return "";
    const esc = src[pos];
    pos += 1;
    switch (esc) {
      case "b":
        return "\b";
      case "t":
        return "\t";
      case "n":
        return "\n";
      case "f":
        return "\f";
      case "r":
        return "\r";
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "u": {
        const hex = src.slice(pos, pos + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          pos += 4;
          return String.fromCodePoint(parseInt(hex, 16));
        }
        return "\\u";
      }
      case "U": {
        const hex = src.slice(pos, pos + 8);
        if (/^[0-9a-fA-F]{8}$/.test(hex)) {
          const codePoint = parseInt(hex, 16);
          pos += 8;
          if (codePoint <= 0x10ffff) {
            return String.fromCodePoint(codePoint);
          }
        }
        return "\\U";
      }
      default:
        return esc;
    }
  }

  function readMultilineBasicString() {
    pos += 3; // skip opening """
    if (src[pos] === "\n") {
      pos += 1;
    }
    let out = "";
    while (pos < len) {
      if (src.startsWith('"""', pos)) {
        let quotes = 0;
        while (pos + quotes < len && src[pos + quotes] === '"') {
          quotes += 1;
        }
        const extra = Math.min(2, quotes - 3);
        if (extra > 0) {
          out += '"'.repeat(extra);
        }
        pos += 3 + extra;
        return out;
      }
      const ch = src[pos];
      if (ch === "\\") {
        pos += 1;
        // Line-ending backslash trims trailing horizontal whitespace + newline + following whitespace
        let look = pos;
        while (look < len && (src[look] === " " || src[look] === "\t")) {
          look += 1;
        }
        if (src[look] === "\n") {
          pos = look + 1;
          while (
            pos < len &&
            (src[pos] === " " || src[pos] === "\t" || src[pos] === "\n")
          ) {
            pos += 1;
          }
        } else {
          out += readEscapeChar();
        }
      } else {
        out += ch;
        pos += 1;
      }
    }
    return out;
  }

  function readBasicString() {
    pos += 1; // skip opening "
    let out = "";
    while (pos < len) {
      const ch = src[pos];
      if (ch === '"') {
        pos += 1;
        return out;
      }
      if (ch === "\n") {
        return out;
      }
      if (ch === "\\") {
        pos += 1;
        out += readEscapeChar();
      } else {
        out += ch;
        pos += 1;
      }
    }
    return out;
  }

  function readMultilineLiteralString() {
    pos += 3; // skip opening '''
    if (src[pos] === "\n") {
      pos += 1;
    }
    let out = "";
    while (pos < len) {
      if (src.startsWith("'''", pos)) {
        let quotes = 0;
        while (pos + quotes < len && src[pos + quotes] === "'") {
          quotes += 1;
        }
        const extra = Math.min(2, quotes - 3);
        if (extra > 0) {
          out += "'".repeat(extra);
        }
        pos += 3 + extra;
        return out;
      }
      out += src[pos];
      pos += 1;
    }
    return out;
  }

  function readLiteralString() {
    pos += 1; // skip opening '
    let out = "";
    while (pos < len) {
      const ch = src[pos];
      if (ch === "'") {
        pos += 1;
        return out;
      }
      if (ch === "\n") {
        return out;
      }
      out += ch;
      pos += 1;
    }
    return out;
  }

  function readKeySegment() {
    skipInlineWs();
    if (pos >= len) return null;
    if (src[pos] === '"') return readBasicString();
    if (src[pos] === "'") return readLiteralString();
    const start = pos;
    while (pos < len && /[A-Za-z0-9_-]/.test(src[pos])) {
      pos += 1;
    }
    if (pos === start) return null;
    return src.slice(start, pos);
  }

  function readDottedKey() {
    const segments = [];
    const first = readKeySegment();
    if (first === null) return null;
    segments.push(first);
    while (pos < len) {
      skipInlineWs();
      if (src[pos] !== ".") break;
      pos += 1;
      const next = readKeySegment();
      if (next === null) break;
      segments.push(next);
    }
    return segments;
  }

  function readArray() {
    pos += 1; // skip [
    const items = [];
    while (pos < len) {
      skipWsAndComments();
      if (pos >= len) break;
      if (src[pos] === "]") {
        pos += 1;
        return items;
      }
      const val = readValue();
      if (val !== undefined) {
        items.push(val);
      }
      skipWsAndComments();
      if (src[pos] === ",") {
        pos += 1;
      } else if (src[pos] === "]") {
        pos += 1;
        return items;
      } else {
        // Recover gracefully from malformed array tokens
        while (pos < len && src[pos] !== "," && src[pos] !== "]" && src[pos] !== "\n") {
          pos += 1;
        }
        if (src[pos] === ",") {
          pos += 1;
        }
      }
    }
    return items;
  }

  function readInlineTable() {
    pos += 1; // skip {
    const table = {};
    while (pos < len) {
      skipInlineWs();
      if (pos >= len || src[pos] === "\n") break;
      if (src[pos] === "}") {
        pos += 1;
        return table;
      }
      const keyParts = readDottedKey();
      skipInlineWs();
      if (!keyParts || src[pos] !== "=") {
        while (pos < len && src[pos] !== "}" && src[pos] !== "\n") {
          pos += 1;
        }
        if (src[pos] === "}") pos += 1;
        return table;
      }
      pos += 1; // skip =
      skipInlineWs();
      const val = readValue();
      table[keyParts.join(".")] = val;
      skipInlineWs();
      if (src[pos] === ",") {
        pos += 1;
      } else if (src[pos] === "}") {
        pos += 1;
        return table;
      }
    }
    return table;
  }

  function readValue() {
    skipInlineWs();
    if (pos >= len) return undefined;
    if (src.startsWith('"""', pos)) return readMultilineBasicString();
    if (src[pos] === '"') return readBasicString();
    if (src.startsWith("'''", pos)) return readMultilineLiteralString();
    if (src[pos] === "'") return readLiteralString();
    if (src[pos] === "[") return readArray();
    if (src[pos] === "{") return readInlineTable();

    const start = pos;
    while (
      pos < len &&
      src[pos] !== "\n" &&
      src[pos] !== "#" &&
      src[pos] !== "," &&
      src[pos] !== "]" &&
      src[pos] !== "}"
    ) {
      pos += 1;
    }
    const raw = src.slice(start, pos).trim();
    if (!raw) return undefined;
    if (raw === "true") return true;
    if (raw === "false") return false;
    const numeric = raw.replace(/_/g, "");
    if (/^[+-]?\d+(?:\.\d+)?$/.test(numeric)) {
      return Number(numeric);
    }
    return raw;
  }

  function parseDocument() {
    /** @type {Record<string, unknown>} */
    const root = {};
    /** @type {Record<string, Record<string, unknown>>} */
    const tables = {};
    let currentSection = "";

    function assignValue(sectionName, keyParts, value) {
      if (keyParts.length === 0) return;
      if (sectionName === "" && keyParts.length === 1) {
        root[keyParts[0]] = value;
        return;
      }
      const tableParts = sectionName ? [sectionName, ...keyParts.slice(0, -1)] : keyParts.slice(0, -1);
      const tableKey = tableParts.join(".");
      const leafKey = keyParts[keyParts.length - 1];
      if (!tables[tableKey]) {
        tables[tableKey] = {};
      }
      tables[tableKey][leafKey] = value;
    }

    while (pos < len) {
      skipWsAndComments();
      if (pos >= len) break;

      if (src[pos] === "[") {
        const isArrayTable = src[pos + 1] === "[";
        pos += isArrayTable ? 2 : 1;
        const headerParts = readDottedKey();
        skipInlineWs();
        if (isArrayTable && src.startsWith("]]", pos)) {
          pos += 2;
        } else if (src[pos] === "]") {
          pos += 1;
        }
        currentSection = headerParts ? headerParts.join(".") : "__unknown__";
        skipRestOfLine();
        continue;
      }

      const keyParts = readDottedKey();
      skipInlineWs();
      if (!keyParts || src[pos] !== "=") {
        skipRestOfLine();
        continue;
      }
      pos += 1; // skip =
      skipInlineWs();
      const value = readValue();
      assignValue(currentSection, keyParts, value);
      skipRestOfLine();
    }

    return { root, tables };
  }

  return { parseDocument };
}

function asOptionalString(value) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asOptionalStringArray(value) {
  if (!Array.isArray(value)) return undefined;
  const filtered = value.filter((item) => typeof item === "string");
  return filtered;
}

/**
 * Parse a Subwake agent role `.toml` file into a SubwakeAgentRoleEntry shape.
 *
 * @param {string} rawContent
 * @param {{ scope?: "builtin" | "user" | "project"; path?: string; readOnly?: boolean; id?: string }} [meta]
 */
function parseAgentRoleToml(rawContent, meta = {}) {
  const content = typeof rawContent === "string" ? rawContent : "";
  const { root, tables } = createTomlScanner(content).parseDocument();
  const subwake = isPlainObject(tables.subwake) ? tables.subwake : {};

  const filePath = typeof meta.path === "string" ? meta.path : "";
  const fileStem = filePath ? path.basename(filePath, path.extname(filePath)) : "";
  const scope =
    meta.scope === "builtin" || meta.scope === "user" || meta.scope === "project"
      ? meta.scope
      : "user";
  const readOnly =
    typeof meta.readOnly === "boolean" ? meta.readOnly : scope === "builtin";

  const name =
    asOptionalString(root.name) ||
    fileStem ||
    "unnamed_role";
  const description = typeof root.description === "string" ? root.description : "";

  const id =
    typeof meta.id === "string" && meta.id.length > 0
      ? meta.id
      : `${scope}:${fileStem || name}`;

  const model = asOptionalString(root.model) || asOptionalString(subwake.model);
  const effort =
    asOptionalString(root.model_reasoning_effort) ||
    asOptionalString(root.effort) ||
    asOptionalString(subwake.model_reasoning_effort) ||
    asOptionalString(subwake.effort);
  const context = asOptionalString(subwake.context);
  const isolation = asOptionalString(subwake.isolation);
  const memory = asOptionalString(subwake.memory);
  const tools = asOptionalStringArray(subwake.tools);
  const disallowedTools = asOptionalStringArray(
    subwake.disallowed_tools !== undefined ? subwake.disallowed_tools : subwake.disallowedTools
  );
  const skills = asOptionalStringArray(subwake.skills);
  const checks = asOptionalStringArray(subwake.checks);

  const entry = {
    id,
    name,
    description,
    scope,
    path: filePath,
    readOnly,
    content,
  };

  if (model !== undefined) entry.model = model;
  if (effort !== undefined) entry.effort = effort;
  if (context !== undefined) entry.context = context;
  if (isolation !== undefined) entry.isolation = isolation;
  if (memory !== undefined) entry.memory = memory;
  if (tools !== undefined) entry.tools = tools;
  if (disallowedTools !== undefined) entry.disallowedTools = disallowedTools;
  if (skills !== undefined) entry.skills = skills;
  if (checks !== undefined) entry.checks = checks;

  return entry;
}

/* -------------------------------------------------------------------------- */
/* Native Launch Specification Resolution                                     */
/* -------------------------------------------------------------------------- */

function resolveBinaryFromCandidates(candidates, fileExists) {
  for (const candidate of candidates) {
    if (candidate && fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Resolve native app-server binary and arguments in strict priority order:
 * 1) desktop/SubwakeBackend.exe ["app-server"] (on win32)
 * 2) subwake-runtime wrapping codex app-server with multi_agent_v2 & step_model_switching
 * 3) direct codex app-server with multi_agent_v2 & step_model_switching
 */
function resolveNativeLaunchSpec(options = {}) {
  const platform = options.platform || process.platform;
  const resolvedDesktopRoot = options.desktopRoot || desktopRoot;
  const resolvedRepoRoot = options.repoRoot || repoRoot;
  const env = options.env || process.env;
  const fileExists = options.fileExists || isFileSync;
  const ext = platform === "win32" ? ".exe" : "";

  const runtimeDir = env.SUBWAKE_RUNTIME_DIR || path.join(resolvedDesktopRoot, "runtime");
  const agentDir = env.SUBWAKE_AGENT_DIR || path.join(resolvedDesktopRoot, "agents");

  const codexCandidates = [
    env.SUBWAKE_NATIVE_CLI ? path.resolve(env.SUBWAKE_NATIVE_CLI) : null,
    path.join(resolvedRepoRoot, "codex-rs", "target", "release", "codex" + ext),
    path.join(resolvedRepoRoot, "codex-rs", "target", "debug", "codex" + ext),
  ];
  const runtimeCandidates = [
    env.SUBWAKE_RUNTIME_BIN ? path.resolve(env.SUBWAKE_RUNTIME_BIN) : null,
    path.join(resolvedRepoRoot, "codex-rs", "target", "release", "subwake-runtime" + ext),
    path.join(resolvedRepoRoot, "codex-rs", "target", "debug", "subwake-runtime" + ext),
  ];

  const codexPath = resolveBinaryFromCandidates(codexCandidates, fileExists);
  const runtimePath = resolveBinaryFromCandidates(runtimeCandidates, fileExists);

  // 1) Preferred on Windows: SubwakeBackend.exe
  if (platform === "win32") {
    const backendExe = path.join(resolvedDesktopRoot, "SubwakeBackend.exe");
    if (fileExists(backendExe)) {
      return {
        kind: "subwake-backend",
        command: backendExe,
        args: ["app-server"],
        runtimeDir,
        agentDir,
        cwd: resolvedRepoRoot,
        extraPathDir: codexPath ? path.dirname(codexPath) : null,
      };
    }
  }

  // 2) Fallback: subwake-runtime wrapping codex
  if (runtimePath && codexPath) {
    return {
      kind: "subwake-runtime",
      command: runtimePath,
      args: [
        "--native",
        codexPath,
        "--runtime",
        runtimeDir,
        "--",
        "app-server",
        ...APP_SERVER_FEATURE_ARGS,
      ],
      runtimeDir,
      agentDir,
      cwd: resolvedRepoRoot,
      extraPathDir: path.dirname(codexPath),
    };
  }

  // 3) Fallback: direct codex app-server
  if (codexPath) {
    return {
      kind: "codex-direct",
      command: codexPath,
      args: ["app-server", ...APP_SERVER_FEATURE_ARGS],
      runtimeDir,
      agentDir,
      cwd: resolvedRepoRoot,
      extraPathDir: path.dirname(codexPath),
    };
  }

  throw new Error(
    "Cannot locate native Codex app-server binary (checked SubwakeBackend.exe, subwake-runtime, and codex in codex-rs/target/release and codex-rs/target/debug)."
  );
}

/**
 * Build API-only bootstrap launch overrides and environment variables matching `startup-login.js`.
 *
 * When neither OpenAI API key nor ChatGPT OAuth is connected:
 * - Picks the first preferred custom model (or first configured custom model), or falls back to
 *   `subwake-unconfigured` when zero custom models exist.
 * - Emits `-c model_provider=subwake_local`, `-c model_providers.subwake_local=...`, and `-c model="..."`
 *   along with `SUBWAKE_API_ONLY`, `SUBWAKE_ENTRY_MODEL`, and `SUBWAKE_UNCONFIGURED`.
 *
 * @param {{
 *   openai?: boolean;
 *   chatgpt?: boolean;
 *   models?: Array<{ id?: string }>;
 *   preferenceModels?: Array<{ id?: string; source?: string }>;
 *   modelPreferences?: Array<string | null>;
 * } | null | undefined} connections
 * @returns {{
 *   apiOnly: boolean;
 *   unconfigured: boolean;
 *   entryModel: string | null;
 *   args: string[];
 *   env: Record<string, string>;
 * }}
 */
function buildApiOnlyLaunchArgs(connections) {
  if (!isPlainObject(connections)) {
    return {
      apiOnly: false,
      unconfigured: false,
      entryModel: null,
      args: [],
      env: {},
    };
  }

  const hasNativeAuth = Boolean(connections.openai || connections.chatgpt);
  if (hasNativeAuth) {
    return {
      apiOnly: false,
      unconfigured: false,
      entryModel: "native",
      args: [],
      env: {
        SUBWAKE_API_ONLY: "0",
        SUBWAKE_UNCONFIGURED: "0",
        SUBWAKE_ENTRY_MODEL: "native",
      },
    };
  }

  const models = Array.isArray(connections.models)
    ? connections.models.filter(
        (m) => isPlainObject(m) && typeof m.id === "string" && m.id.trim().length > 0
      )
    : [];

  let entryModel = UNCONFIGURED_MODEL_ID;
  if (models.length > 0) {
    const modelIds = new Set(models.map((m) => m.id));
    let selected = null;

    if (Array.isArray(connections.modelPreferences)) {
      for (const prefId of connections.modelPreferences) {
        if (typeof prefId === "string" && modelIds.has(prefId)) {
          selected = prefId;
          break;
        }
      }
    }

    if (!selected && Array.isArray(connections.preferenceModels)) {
      const preferredApi = connections.preferenceModels.find(
        (pm) =>
          isPlainObject(pm) &&
          typeof pm.id === "string" &&
          modelIds.has(pm.id) &&
          (pm.source === "api" || pm.source === undefined)
      );
      if (preferredApi) {
        selected = preferredApi.id;
      } else {
        const anyPreferred = connections.preferenceModels.find(
          (pm) => isPlainObject(pm) && typeof pm.id === "string" && modelIds.has(pm.id)
        );
        if (anyPreferred) {
          selected = anyPreferred.id;
        }
      }
    }

    if (!selected) {
      const matchedCustom = models.find((m) => CUSTOM_MODEL_ID_RE.test(m.id));
      selected = matchedCustom ? matchedCustom.id : models[0].id;
    }

    entryModel = selected;
  }

  const unconfigured = entryModel === UNCONFIGURED_MODEL_ID;
  const overrides = [
    "model_provider=subwake_local",
    SUBWAKE_LOCAL_PROVIDER_OVERRIDE,
    `model=${JSON.stringify(entryModel)}`,
  ];

  return {
    apiOnly: true,
    unconfigured,
    entryModel,
    args: overrides.flatMap((entry) => ["-c", entry]),
    env: {
      SUBWAKE_API_ONLY: "1",
      SUBWAKE_UNCONFIGURED: unconfigured ? "1" : "0",
      SUBWAKE_ENTRY_MODEL: entryModel,
    },
  };
}

async function defaultFetchModelConnections() {
  try {
    return await requestBackend("/api/model-connections", undefined, {
      timeout: MODEL_CONNECTIONS_FETCH_TIMEOUT_MS,
      target: "coordinator",
    });
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Persistent Native Codex App-Server JSON-RPC 2.0 Client                     */
/* -------------------------------------------------------------------------- */

class NativeAppServerClient {
  constructor(options = {}) {
    this._spawnFn = options.spawnFn || spawn;
    this._resolveLaunchSpec = options.resolveLaunchSpec || resolveNativeLaunchSpec;
    this._fetchConnections =
      typeof options.fetchConnections === "function"
        ? options.fetchConnections
        : options.fetchConnections === false
          ? null
          : options.spawnFn || options.resolveLaunchSpec
            ? null
            : defaultFetchModelConnections;
    this._defaultTimeoutMs =
      typeof options.defaultTimeoutMs === "number" && options.defaultTimeoutMs > 0
        ? options.defaultTimeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS;
    this._initTimeoutMs =
      typeof options.initTimeoutMs === "number" && options.initTimeoutMs > 0
        ? options.initTimeoutMs
        : INIT_TIMEOUT_MS;

    /** @type {import("node:child_process").ChildProcessWithoutNullStreams | null} */
    this._child = null;
    this._generation = 0;
    this._nextId = 0;
    /** @type {Promise<void> | null} */
    this._startPromise = null;
    this._stderrTail = "";

    /** @type {Record<string, unknown> | null} */
    this._launchConnections = isPlainObject(options.connections)
      ? options.connections
      : null;
    this._hasExplicitLaunchConnections = isPlainObject(options.connections);
    /** @type {{ apiOnly: boolean; unconfigured: boolean; entryModel: string | null } | null} */
    this._activeLaunchConfig = null;

    /** @type {Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout; method: string }>} */
    this._pending = new Map();
    /** @type {Set<(event: Record<string, unknown>) => void>} */
    this._listeners = new Set();

    /** @type {{ state: "stopped" | "starting" | "ready" | "error"; pid: number | null; error: string | null; userAgent: string | null }} */
    this._status = {
      state: "stopped",
      pid: null,
      error: null,
      userAgent: null,
    };
  }

  setLaunchConnections(connections) {
    if (isPlainObject(connections)) {
      this._launchConnections = connections;
      this._hasExplicitLaunchConnections = true;
    } else {
      this._launchConnections = null;
      this._hasExplicitLaunchConnections = false;
    }
    return buildApiOnlyLaunchArgs(this._launchConnections);
  }

  clearLaunchConnections() {
    this._launchConnections = null;
    this._hasExplicitLaunchConnections = false;
  }

  getActiveLaunchConfig() {
    return this._activeLaunchConfig ? { ...this._activeLaunchConfig } : null;
  }

  getStatus() {
    return {
      state: this._status.state,
      pid: this._status.pid,
      error: this._status.error,
      userAgent: this._status.userAgent,
    };
  }

  onEvent(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  _emit(payload) {
    for (const listener of Array.from(this._listeners)) {
      try {
        listener(payload);
      } catch {
        // isolate listener errors
      }
    }
  }

  _setStatus(next) {
    this._status = {
      state: next.state,
      pid: typeof next.pid === "number" ? next.pid : null,
      error: typeof next.error === "string" ? next.error : null,
      userAgent: typeof next.userAgent === "string" ? next.userAgent : null,
    };
    this._emit({
      kind: "status",
      status: this.getStatus(),
    });
  }

  _rejectAllPending(error) {
    for (const [id, entry] of this._pending.entries()) {
      this._pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  _terminateChild(child) {
    if (!child) return;
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // ignore stdin close errors
    }
    try {
      if (!child.killed && child.exitCode === null) {
        child.kill();
      }
    } catch {
      // ignore kill errors
    }
  }

  _writeMessage(child, payload) {
    if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error("Native app-server stdin is not writable");
    }
    const line = JSON.stringify(payload) + "\n";
    child.stdin.write(line, "utf8");
  }

  _sendRequestOnChild(gen, child, method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (gen !== this._generation || !child || child !== this._child) {
        reject(new Error("Native app-server connection was reset"));
        return;
      }

      const id = ++this._nextId;
      const effectiveTimeout =
        typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? timeoutMs
          : this._defaultTimeoutMs;

      const timer = setTimeout(() => {
        const entry = this._pending.get(id);
        if (!entry) return;
        this._pending.delete(id);
        entry.reject(
          new Error(`Native RPC "${method}" timed out after ${effectiveTimeout}ms`)
        );
      }, effectiveTimeout);

      this._pending.set(id, { resolve, reject, timer, method });

      const message = {
        jsonrpc: "2.0",
        id,
        method,
      };
      if (params !== undefined) {
        message.params = params;
      }

      try {
        this._writeMessage(child, message);
      } catch (err) {
        const entry = this._pending.get(id);
        if (entry) {
          this._pending.delete(id);
          clearTimeout(entry.timer);
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  _handleStdoutLine(gen, rawLine) {
    if (gen !== this._generation) return;
    const parsed = parseJsonRpcLine(rawLine);
    if (!parsed) return;

    if (parsed.kind === "response") {
      let entry = this._pending.get(parsed.id);
      let lookupKey = parsed.id;
      if (!entry && typeof parsed.id === "string") {
        const numericId = Number(parsed.id);
        if (Number.isInteger(numericId) && this._pending.has(numericId)) {
          entry = this._pending.get(numericId);
          lookupKey = numericId;
        }
      }
      if (!entry) return;
      this._pending.delete(lookupKey);
      clearTimeout(entry.timer);

      if (parsed.error !== undefined && parsed.error !== null) {
        const errObj = parsed.error;
        const message =
          isPlainObject(errObj) && typeof errObj.message === "string"
            ? errObj.message
            : typeof errObj === "string"
              ? errObj
              : `Native RPC "${entry.method}" failed`;
        const err = new Error(message);
        if (isPlainObject(errObj)) {
          if (errObj.code !== undefined) err.code = errObj.code;
          if (errObj.data !== undefined) err.data = errObj.data;
        }
        entry.reject(err);
      } else {
        entry.resolve(parsed.result);
      }
      return;
    }

    if (parsed.kind === "serverRequest") {
      this._emit({
        kind: "serverRequest",
        requestId: parsed.requestId,
        method: parsed.method,
        params: parsed.params,
      });
      return;
    }

    if (parsed.kind === "notification") {
      const payload = {
        kind: "notification",
        method: parsed.method,
        params: parsed.params,
      };
      if (parsed.emittedAtMs !== undefined) {
        payload.emittedAtMs = parsed.emittedAtMs;
      }
      this._emit(payload);
    }
  }

  _handleFatalChildError(gen, child, err) {
    if (gen !== this._generation) return;
    this._generation += 1;
    this._child = null;
    this._startPromise = null;
    const message = err instanceof Error ? err.message : String(err);
    this._terminateChild(child);
    this._rejectAllPending(new Error(message));
    this._setStatus({
      state: "error",
      pid: null,
      error: message,
      userAgent: null,
    });
  }

  async _startInternal() {
    const gen = ++this._generation;
    this._stderrTail = "";

    let spec;
    try {
      spec = this._resolveLaunchSpec();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this._setStatus({
        state: "error",
        pid: null,
        error: message,
        userAgent: null,
      });
      throw err;
    }

    if (spec.runtimeDir) {
      try {
        fs.mkdirSync(spec.runtimeDir, { recursive: true });
      } catch {
        // let child surface filesystem errors if any
      }
    }

    this._setStatus({
      state: "starting",
      pid: null,
      error: null,
      userAgent: null,
    });

    let connections = this._launchConnections;
    if (
      !this._hasExplicitLaunchConnections &&
      typeof this._fetchConnections === "function"
    ) {
      try {
        const fetched = await this._fetchConnections();
        if (isPlainObject(fetched)) {
          connections = fetched;
          this._launchConnections = fetched;
        }
      } catch {
        // Best-effort fetch; proceed with existing/default launch args
      }
      if (gen !== this._generation) {
        throw new Error("Native app-server startup was superseded");
      }
    }

    const apiLaunch = buildApiOnlyLaunchArgs(connections);
    this._activeLaunchConfig = {
      apiOnly: apiLaunch.apiOnly,
      unconfigured: apiLaunch.unconfigured,
      entryModel: apiLaunch.entryModel,
    };

    const spawnArgs =
      apiLaunch.args.length > 0 ? [...spec.args, ...apiLaunch.args] : spec.args;

    const existingPath = process.env.PATH || process.env.Path || "";
    const env = {
      ...process.env,
      ...apiLaunch.env,
      SUBWAKE_RUNTIME_DIR: spec.runtimeDir,
      SUBWAKE_AGENT_DIR: spec.agentDir,
    };
    if (spec.extraPathDir) {
      const combinedPath = spec.extraPathDir + path.delimiter + existingPath;
      env.PATH = combinedPath;
      if (process.platform === "win32" && "Path" in env) {
        env.Path = combinedPath;
      }
    }

    let child;
    try {
      child = this._spawnFn(spec.command, spawnArgs, {
        cwd: spec.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      const message = `Failed to spawn native app-server: ${err instanceof Error ? err.message : String(err)}`;
      this._setStatus({
        state: "error",
        pid: null,
        error: message,
        userAgent: null,
      });
      throw new Error(message);
    }

    this._child = child;
    this._setStatus({
      state: "starting",
      pid: typeof child.pid === "number" ? child.pid : null,
      error: null,
      userAgent: null,
    });

    let lineBuffer = "";
    let lineBufferBytes = 0;

    if (child.stdout && typeof child.stdout.setEncoding === "function") {
      child.stdout.setEncoding("utf8");
    }
    if (child.stderr && typeof child.stderr.setEncoding === "function") {
      child.stderr.setEncoding("utf8");
    }

    if (child.stdin) {
      child.stdin.on("error", () => {
        // Handled through child exit/error lifecycle; prevents unhandled EPIPE crash
      });
    }

    if (child.stdout) {
      child.stdout.on("data", (chunk) => {
        if (gen !== this._generation) return;
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        const chunkBytes = Buffer.byteLength(text, "utf8");
        const firstNewline = text.indexOf("\n");

        if (firstNewline === -1) {
          if (lineBufferBytes + chunkBytes > MAX_LINE_BUFFER_BYTES) {
            this._handleFatalChildError(
              gen,
              child,
              new Error("Native app-server stdout line exceeded 64 MiB buffer limit")
            );
            return;
          }
          lineBuffer += text;
          lineBufferBytes += chunkBytes;
          return;
        }

        const firstLineBytes =
          lineBufferBytes + Buffer.byteLength(text.slice(0, firstNewline), "utf8");
        if (firstLineBytes > MAX_LINE_BUFFER_BYTES) {
          this._handleFatalChildError(
            gen,
            child,
            new Error("Native app-server stdout line exceeded 64 MiB buffer limit")
          );
          return;
        }

        const combined = lineBuffer + text;
        let start = 0;
        let newlineIdx = lineBuffer.length + firstNewline;

        while (newlineIdx !== -1) {
          const rawLine = combined.slice(start, newlineIdx);
          this._handleStdoutLine(gen, rawLine);
          if (gen !== this._generation) return;
          start = newlineIdx + 1;
          newlineIdx = combined.indexOf("\n", start);
        }

        lineBuffer = start < combined.length ? combined.slice(start) : "";
        lineBufferBytes =
          lineBuffer.length === 0 ? 0 : Buffer.byteLength(lineBuffer, "utf8");
        if (lineBufferBytes > MAX_LINE_BUFFER_BYTES) {
          this._handleFatalChildError(
            gen,
            child,
            new Error("Native app-server stdout line exceeded 64 MiB buffer limit")
          );
        }
      });

      child.stdout.on("error", (err) => {
        this._handleFatalChildError(gen, child, err);
      });
    }

    if (child.stderr) {
      child.stderr.on("data", (chunk) => {
        if (gen !== this._generation) return;
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        this._stderrTail = (this._stderrTail + text).slice(-MAX_STDERR_TAIL_CHARS);
      });
      child.stderr.on("error", () => {
        // ignore stderr stream errors
      });
    }

    child.on("error", (err) => {
      const detail = err instanceof Error ? err.message : String(err);
      this._handleFatalChildError(
        gen,
        child,
        new Error(`Native app-server process error: ${detail}`)
      );
    });

    child.on("exit", (code, signal) => {
      if (gen !== this._generation) return;
      this._generation += 1;
      this._child = null;
      this._startPromise = null;

      const reason =
        code !== null
          ? `exit code ${code}`
          : signal
            ? `signal ${signal}`
            : "unknown exit";
      const stderrSummary = this._stderrTail.trim();
      const message = stderrSummary
        ? `Native app-server exited (${reason}): ${stderrSummary.slice(-400)}`
        : `Native app-server exited unexpectedly (${reason})`;

      this._rejectAllPending(new Error(message));
      this._setStatus({
        state: "error",
        pid: null,
        error: message,
        userAgent: null,
      });
    });

    try {
      const initResult = await this._sendRequestOnChild(
        gen,
        child,
        "initialize",
        {
          clientInfo: {
            name: "subwake-desktop",
            title: "Subwake Desktop",
            version: "1.0.0",
          },
          capabilities: {
            experimentalApi: true,
          },
        },
        this._initTimeoutMs
      );

      if (gen !== this._generation || this._child !== child) {
        throw new Error("Native app-server was shut down during handshake");
      }

      this._writeMessage(child, {
        jsonrpc: "2.0",
        method: "initialized",
        params: {},
      });

      const userAgent =
        isPlainObject(initResult) && typeof initResult.userAgent === "string"
          ? initResult.userAgent
          : null;

      this._setStatus({
        state: "ready",
        pid: typeof child.pid === "number" ? child.pid : null,
        error: null,
        userAgent,
      });
    } catch (err) {
      if (gen === this._generation) {
        const message = err instanceof Error ? err.message : String(err);
        this._generation += 1;
        this._child = null;
        this._terminateChild(child);
        this._rejectAllPending(new Error(message));
        this._setStatus({
          state: "error",
          pid: null,
          error: message,
          userAgent: null,
        });
      }
      throw err;
    }
  }

  async _ensureStarted() {
    if (this._status.state === "ready" && this._child) {
      return;
    }
    if (!this._startPromise) {
      this._startPromise = this._startInternal().finally(() => {
        this._startPromise = null;
      });
    }
    await this._startPromise;
  }

  async request(method, params, options = {}) {
    if (typeof method !== "string" || method.length === 0) {
      throw new Error("Native RPC method must be a non-empty string");
    }
    await this._ensureStarted();
    const timeoutMs =
      options &&
      typeof options === "object" &&
      typeof options.timeout === "number" &&
      Number.isFinite(options.timeout) &&
      options.timeout > 0
        ? options.timeout
        : this._defaultTimeoutMs;
    return this._sendRequestOnChild(
      this._generation,
      this._child,
      method,
      params,
      timeoutMs
    );
  }

  respond(requestId, result, error) {
    if (typeof requestId !== "string" && typeof requestId !== "number") {
      throw new Error("Native RPC response requires a string or numeric requestId");
    }
    if (!this._child) {
      throw new Error("Native app-server is not running");
    }
    const payload = {
      jsonrpc: "2.0",
      id: requestId,
      ...(error
        ? {
            error: {
              code: typeof error.code === "number" ? error.code : -32000,
              message:
                typeof error.message === "string"
                  ? error.message
                  : String(error),
              ...(error.data !== undefined ? { data: error.data } : {}),
            },
          }
        : { result: result === undefined ? null : result }),
    };
    this._writeMessage(this._child, payload);
    return { ok: true };
  }

  async shutdown() {
    this._generation += 1;
    const child = this._child;
    this._child = null;
    this._startPromise = null;
    this._activeLaunchConfig = null;
    this._rejectAllPending(new Error("Native app-server shut down"));
    this._terminateChild(child);
    this._setStatus({
      state: "stopped",
      pid: null,
      error: null,
      userAgent: null,
    });
    return this.getStatus();
  }

  async restart(options = {}) {
    if (options && options.refreshConnections) {
      this.clearLaunchConnections();
    }
    await this.shutdown();
    try {
      await this._ensureStarted();
    } catch {
      // Status already reflects the error state and message
    }
    return this.getStatus();
  }
}

const nativeAppServerClient = new NativeAppServerClient();

module.exports = {
  desktopRoot,
  repoRoot,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_LINE_BUFFER_BYTES,
  UNCONFIGURED_MODEL_ID,
  CUSTOM_MODEL_ID_RE,
  SUBWAKE_LOCAL_PROVIDER_OVERRIDE,
  ALLOWED_NATIVE_RPC_METHODS,
  parseJsonRpcLine,
  parseAgentRoleToml,
  resolveNativeLaunchSpec,
  buildApiOnlyLaunchArgs,
  NativeAppServerClient,
  nativeAppServerClient,
};
