"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { isProcessRunning, requestAgentQuit, waitForBackendExit } = require("./backendQuit.cjs");

const desktopRoot = path.resolve(__dirname, "..", "..");
const repoRoot = path.resolve(desktopRoot, "..");

// Legacy coordinator body limits (preserved for tests/electron.test.mjs & legacy compat)
const SVG_SAVE_LIMIT = 36 * 1024 * 1024 + 65536;
const MESSAGE_SEND_LIMIT = 64 * 1024 * 1024;
const DEFAULT_BODY_LIMIT = 65536;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30000;
const RUNTIME_HEALTH_CACHE_MS = 2500;

// Subwake Rust v1 backend limits & timing
const V1_LARGE_BODY_LIMIT = 24 * 1024 * 1024;
const V1_DEFAULT_BODY_LIMIT = 2 * 1024 * 1024;
const V1_BINARY_LIMIT = 20 * 1024 * 1024;
const V1_ENSURE_TIMEOUT_MS = 25000;
const V1_ENSURE_POLL_INTERVAL_MS = 200;
const V1_RESTART_BACKOFF_INITIAL_MS = 1000;
const V1_RESTART_BACKOFF_MAX_MS = 15000;
const V1_SSE_BACKOFF_INITIAL_MS = 500;
const V1_SSE_BACKOFF_MAX_MS = 8000;
const V1_SSE_HEADERS_TIMEOUT_MS = 10000;
const V1_SSE_IDLE_TIMEOUT_MS = 45000; // The backend sends a keepalive every 15 seconds.

const ALLOWED_V1_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

/**
 * Exact allowlist of documented /api/v1 routes and their HTTP methods.
 * @type {Array<{ pattern: RegExp; methods: Set<string> }>}
 */
const V1_ROUTE_RULES = [
  { pattern: /^\/health$/, methods: new Set(["GET"]) },
  { pattern: /^\/capabilities$/, methods: new Set(["GET"]) },
  { pattern: /^\/state$/, methods: new Set(["GET"]) },
  { pattern: /^\/permissions$/, methods: new Set(["GET", "PATCH"]) },
  { pattern: /^\/permissions\/reviews$/, methods: new Set(["GET"]) },
  { pattern: /^\/coordinator-profile$/, methods: new Set(["GET", "PUT"]) },
  { pattern: /^\/intensity-settings$/, methods: new Set(["GET", "PUT"]) },
  { pattern: /^\/orchestration-settings$/, methods: new Set(["GET", "PUT"]) },
  { pattern: /^\/agent-architecture$/, methods: new Set(["GET", "PUT"]) },
  { pattern: /^\/cache-guard-settings$/, methods: new Set(["GET", "PUT"]) },
  { pattern: /^\/prompt-injection$/, methods: new Set(["GET", "PUT"]) },
  { pattern: /^\/prompt-injection\/import-codex-agents$/, methods: new Set(["POST"]) },
  { pattern: /^\/developer-mode$/, methods: new Set(["GET", "PUT"]) },
  { pattern: /^\/codex\/inspect$/, methods: new Set(["GET"]) },
  { pattern: /^\/execpolicy$/, methods: new Set(["GET", "PUT"]) },
  { pattern: /^\/projects\/[^/]+\/hooks$/, methods: new Set(["GET", "PUT", "DELETE"]) },
  { pattern: /^\/hooks$/, methods: new Set(["GET", "PUT"]) },
  { pattern: /^\/terminals$/, methods: new Set(["GET"]) },
  { pattern: /^\/terminals\/[^/]+\/kill$/, methods: new Set(["POST"]) },
  { pattern: /^\/events$/, methods: new Set(["GET"]) },
  { pattern: /^\/admin\/shutdown$/, methods: new Set(["POST"]) },

  { pattern: /^\/projects\/[^/]+\/root$/, methods: new Set(["PUT"]) },
  { pattern: /^\/projects$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/project-goals$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/project-goals\/[a-zA-Z0-9_-]+$/, methods: new Set(["GET"]) },
  { pattern: /^\/projects\/[^/]+$/, methods: new Set(["DELETE"]) },
  { pattern: /^\/projects\/[^/]+\/context$/, methods: new Set(["GET"]) },
  { pattern: /^\/projects\/[^/]+\/file-matches$/, methods: new Set(["GET"]) },

  { pattern: /^\/chats$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/chats\/[^/]+$/, methods: new Set(["GET", "PATCH"]) },
  { pattern: /^\/chats\/[^/]+\/messages$/, methods: new Set(["GET"]) },
  { pattern: /^\/chats\/[^/]+\/messages\/delete$/, methods: new Set(["POST"]) },
  { pattern: /^\/chats\/[^/]+\/messages\/undo$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/chats\/[^/]+\/inputs$/, methods: new Set(["GET"]) },
  { pattern: /^\/chats\/[^/]+\/runs$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/chats\/[^/]+\/summary$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/chats\/[^/]+\/checkpoints$/, methods: new Set(["GET"]) },
  { pattern: /^\/chats\/[^/]+\/rewind$/, methods: new Set(["POST"]) },
  { pattern: /^\/chats\/[^/]+\/fork$/, methods: new Set(["POST"]) },
  { pattern: /^\/chats\/[^/]+\/plan$/, methods: new Set(["GET"]) },
  { pattern: /^\/chats\/[^/]+\/tasks$/, methods: new Set(["POST"]) },
  { pattern: /^\/chats\/[^/]+\/files$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/chats\/[^/]+\/workspace-file$/, methods: new Set(["POST"]) },

  { pattern: /^\/runs\/[^/]+$/, methods: new Set(["GET"]) },
  { pattern: /^\/runs\/[^/]+\/steer$/, methods: new Set(["POST"]) },
  { pattern: /^\/runs\/[^/]+\/model$/, methods: new Set(["PATCH"]) },
  { pattern: /^\/runs\/[^/]+\/cancel$/, methods: new Set(["POST"]) },
  { pattern: /^\/runs\/[^/]+\/wake$/, methods: new Set(["POST"]) },
  { pattern: /^\/runs\/[^/]+\/recovery$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/runs\/[^/]+\/retry$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/runs\/[^/]+\/diff$/, methods: new Set(["GET"]) },

  { pattern: /^\/tasks$/, methods: new Set(["GET"]) },
  { pattern: /^\/tasks\/[^/]+$/, methods: new Set(["GET"]) },
  { pattern: /^\/tasks\/[^/]+\/continue$/, methods: new Set(["POST"]) },
  { pattern: /^\/tasks\/[^/]+\/follow-up$/, methods: new Set(["POST"]) },
  { pattern: /^\/tasks\/[^/]+\/review$/, methods: new Set(["POST"]) },
  { pattern: /^\/tasks\/[^/]+\/findings$/, methods: new Set(["GET"]) },
  { pattern: /^\/tasks\/[^/]+\/reports$/, methods: new Set(["GET"]) },
  { pattern: /^\/tasks\/[^/]+\/worktree$/, methods: new Set(["GET"]) },
  { pattern: /^\/tasks\/[^/]+\/worktree\/cleanup$/, methods: new Set(["POST"]) },

  { pattern: /^\/approvals$/, methods: new Set(["GET"]) },
  { pattern: /^\/approvals\/[^/]+\/resolve$/, methods: new Set(["POST"]) },

  { pattern: /^\/models$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/models\/[^/]+$/, methods: new Set(["PUT", "DELETE"]) },
  { pattern: /^\/models\/[^/]+\/paused$/, methods: new Set(["PUT"]) },
  { pattern: /^\/models\/[^/]+\/probe$/, methods: new Set(["POST"]) },
  {
    pattern: /^\/models\/[^/]+\/capabilities$/,
    methods: new Set(["GET", "PUT"]),
  },
  {
    pattern: /^\/models\/[^/]+\/capabilities\/probe$/,
    methods: new Set(["POST"]),
  },

  { pattern: /^\/model-services$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/model-services\/[^/]+$/, methods: new Set(["PUT", "DELETE"]) },
  {
    pattern: /^\/model-services\/[^/]+\/discover$/,
    methods: new Set(["GET"]),
  },
  {
    pattern: /^\/model-services\/[^/]+\/models$/,
    methods: new Set(["POST"]),
  },

  { pattern: /^\/model-preferences$/, methods: new Set(["GET", "PUT"]) },
  { pattern: /^\/model-preferences\/default$/, methods: new Set(["PUT"]) },
  { pattern: /^\/commitments$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/commitments\/[^/]+$/, methods: new Set(["GET"]) },
  { pattern: /^\/commitments\/[^/]+\/actions$/, methods: new Set(["POST"]) },
  { pattern: /^\/commitment-deliveries$/, methods: new Set(["GET"]) },
  { pattern: /^\/commitment-deliveries\/[^/]+\/[1-9]\d*\/(?:ack|claim-popup)$/, methods: new Set(["POST"]) },
  { pattern: /^\/responsibilities$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/responsibilities\/keep-alive$/, methods: new Set(["GET"]) },
  { pattern: /^\/responsibilities\/[^/]+$/, methods: new Set(["PUT", "DELETE"]) },
  { pattern: /^\/responsibilities\/[^/]+\/(?:runs|trial|webhook-secret|notes|skill|probe-decision)$/, methods: new Set(["POST"]) },
  { pattern: /^\/responsibilities\/[^/]+\/runs\/[^/]+\/replay$/, methods: new Set(["POST"]) },
  { pattern: /^\/wakeups$/, methods: new Set(["GET"]) },
  { pattern: /^\/notices$/, methods: new Set(["GET"]) },
  { pattern: /^\/notices\/[^/]+\/ack$/, methods: new Set(["POST"]) },
  { pattern: /^\/im-channels$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/im-channels\/[^/]+$/, methods: new Set(["PUT", "DELETE"]) },
  { pattern: /^\/im-channels\/[^/]+\/test$/, methods: new Set(["POST"]) },
  { pattern: /^\/acp-workers$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/acp-workers\/desktop-status$/, methods: new Set(["GET"]) },
  { pattern: /^\/acp-workers\/desktop-sessions\/(chatgpt|claude|antigravity)-desktop$/, methods: new Set(["GET"]) },
  { pattern: /^\/acp-workers\/[^/]+\/models$/, methods: new Set(["GET"]) },
  { pattern: /^\/acp-workers\/[^/]+\/config$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/acp-workers\/[^/]+\/cli-sessions$/, methods: new Set(["GET"]) },
  { pattern: /^\/acp-workers\/[^/]+\/desktop-messages$/, methods: new Set(["GET"]) },
  { pattern: /^\/acp-workers\/[^/]+\/desktop-(?:history|chat)$/, methods: new Set(["POST"]) },
  { pattern: /^\/acp-workers\/[^/]+\/usage$/, methods: new Set(["GET"]) },
  { pattern: /^\/acp-workers\/sync-detected$/, methods: new Set(["POST"]) },
  { pattern: /^\/acp-workers\/probe-all$/, methods: new Set(["POST"]) },
  { pattern: /^\/acp-workers\/sessions\/[^/]+$/, methods: new Set(["DELETE", "POST"]) },
  { pattern: /^\/acp-workers\/[^/]+$/, methods: new Set(["PUT", "DELETE"]) },
  { pattern: /^\/acp-workers\/[^/]+\/(?:run|probe)$/, methods: new Set(["POST"]) },
  { pattern: /^\/work-memories$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/work-memories\/[^/]+$/, methods: new Set(["PUT", "DELETE"]) },
  { pattern: /^\/memory\/episodes$/, methods: new Set(["GET"]) },
  { pattern: /^\/memory\/episodes\/[^/]+$/, methods: new Set(["PATCH", "DELETE"]) },
  { pattern: /^\/memory\/dream-settings$/, methods: new Set(["GET", "PUT"]) },
  { pattern: /^\/memory\/consolidate$/, methods: new Set(["POST"]) },
  { pattern: /^\/memory\/reconcile$/, methods: new Set(["POST"]) },
  { pattern: /^\/credentials$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/credentials\/[^/]+$/, methods: new Set(["PUT", "DELETE"]) },
  { pattern: /^\/summary-settings$/, methods: new Set(["GET", "PUT"]) },

  { pattern: /^\/extensions$/, methods: new Set(["GET"]) },
  { pattern: /^\/extensions\/(?:skills|mcp_servers|plugins|roles)\/[^/]+\/usage$/, methods: new Set(["GET"]) },
  { pattern: /^\/extensions\/computer-use-ultra\/session$/, methods: new Set(["GET", "POST"]) },
  { pattern: /^\/extensions\/computer-use-ultra\/windows$/, methods: new Set(["GET"]) },
  { pattern: /^\/extensions\/computer-use-ultra\/preview$/, methods: new Set(["POST"]) },
  { pattern: /^\/extensions\/qq-bridge\/status$/, methods: new Set(["GET"]) },
  { pattern: /^\/extensions\/qq-bridge\/groups$/, methods: new Set(["GET", "PUT"]) },
  { pattern: /^\/extensions\/qq-bridge\/groups\/[a-f0-9]{32}$/, methods: new Set(["GET", "DELETE"]) },
  { pattern: /^\/extensions\/qq-bridge\/config$/, methods: new Set(["PUT"]) },
  { pattern: /^\/extensions\/qq-bridge\/control$/, methods: new Set(["POST"]) },
  { pattern: /^\/extensions\/qq-bridge\/import$/, methods: new Set(["POST"]) },
  { pattern: /^\/extensions\/qq-bridge\/bindings$/, methods: new Set(["GET", "PUT"]) },
  { pattern: /^\/extensions\/qq-bridge\/bindings\/[^/]+$/, methods: new Set(["DELETE"]) },
  { pattern: /^\/extensions\/skills$/, methods: new Set(["POST"]) },
  { pattern: /^\/extensions\/skills\/import$/, methods: new Set(["POST"]) },
  { pattern: /^\/extensions\/skills\/[^/]+\/document$/, methods: new Set(["GET"]) },
  { pattern: /^\/extensions\/plugins$/, methods: new Set(["POST"]) },
  { pattern: /^\/extensions\/mcp_servers$/, methods: new Set(["POST"]) },
  { pattern: /^\/extensions\/mcp_servers\/import$/, methods: new Set(["POST"]) },
  {
    pattern: /^\/extensions\/mcp_servers\/[^/]+\/probe$/,
    methods: new Set(["POST"]),
  },
  {
    pattern: /^\/extensions\/mcp_servers\/[^/]+\/oauth$/,
    methods: new Set(["GET", "DELETE"]),
  },
  {
    pattern: /^\/extensions\/mcp_servers\/[^/]+\/oauth\/start$/,
    methods: new Set(["POST"]),
  },
  {
    pattern: /^\/extensions\/(?:skills|mcp_servers|plugins)\/[^/]+$/,
    methods: new Set(["DELETE"]),
  },

  { pattern: /^\/roles$/, methods: new Set(["GET"]) },
  { pattern: /^\/roles\/(?:import|validate)$/, methods: new Set(["POST"]) },
  { pattern: /^\/roles\/[^/]+$/, methods: new Set(["DELETE"]) },

  { pattern: /^\/imports\/legacy$/, methods: new Set(["POST"]) },
  { pattern: /^\/imports\/chats$/, methods: new Set(["POST"]) },

  { pattern: /^\/auth\/chatgpt$/, methods: new Set(["GET", "DELETE"]) },
  { pattern: /^\/auth\/chatgpt\/login\/start$/, methods: new Set(["POST"]) },
  { pattern: /^\/auth\/chatgpt\/login\/cancel$/, methods: new Set(["POST"]) },
  { pattern: /^\/auth\/chatgpt\/models\/sync$/, methods: new Set(["POST"]) },
  { pattern: /^\/auth\/chatgpt\/accounts\/[^/]+\/activate$/, methods: new Set(["POST"]) },
  { pattern: /^\/auth\/chatgpt\/accounts\/[^/]+\/resume$/, methods: new Set(["POST"]) },
  { pattern: /^\/auth\/chatgpt\/accounts\/[^/]+$/, methods: new Set(["DELETE"]) },

  { pattern: /^\/files\/[^/]+$/, methods: new Set(["GET"]) },
  { pattern: /^\/files\/[^/]+\/content$/, methods: new Set(["GET"]) },
  { pattern: /^\/files\/[^/]+\/svg$/, methods: new Set(["GET", "PUT"]) },
];

/** @type {Map<string, import("node:http").ClientRequest>} */
const activeRequests = new Map();
/** @type {Set<string>} */
const pendingAborts = new Set();

let runtimeHealthCache = { href: "", checkedAt: 0 };
/** @type {Promise<{ ok: boolean; status?: string; dataDir?: string; pid?: number; error?: string }> | null} */
let inFlightEnsure = null;

// Rust v1 backend supervisor & connection state
/** @type {{ apiVersion: number; baseUrl: string; origin: string; port: number; basePath: string; token: string; pid: number } | null} */
let cachedV1Endpoint = null;
/** @type {{ api_version: number; backend_version?: string; schema_version?: number; features: string[]; mcp_versions: string[] } | null} */
let cachedV1Capabilities = null;
/** @type {import("node:child_process").ChildProcess | null} */
let v1Child = null;
/** @type {Promise<void> | null} */
let v1ChildExitPromise = null;
let v1ShuttingDown = false;
let restartReserved = false;
let v1StartedReady = false;
let v1RestartAttempts = 0;
/** @type {NodeJS.Timeout | null} */
let v1RestartTimer = null;

/**
 * Active SSE stream session state.
 * @type {{
 *   active: boolean;
 *   cursor: number;
 *   req: import("node:http").ClientRequest | null;
 *   reconnectTimer: NodeJS.Timeout | null;
 *   backoffMs: number;
 *   lastPid: number | null;
 *   lastPort: number | null;
 *   onEvent?: (event: unknown) => void;
 *   onStatus?: (status: { state: string; cursor?: number; error?: string }) => void;
 *   dataDir?: string;
 * } | null}
 */
let activeSseSession = null;

/* ============================================================================
 * Legacy Coordinator Helpers (preserved for tests/electron.test.mjs & compat)
 * ========================================================================== */

function getCoordinatorDir() {
  return (
    process.env.SUBWAKE_COORDINATOR_DIR ||
    path.join(desktopRoot, "coordinator-runtime")
  );
}

function getRuntimeDir() {
  return process.env.SUBWAKE_RUNTIME_DIR || path.join(desktopRoot, "runtime");
}

function getBodyLimit(pathname) {
  if (pathname === "/api/coordinator/svg/save") {
    return SVG_SAVE_LIMIT;
  }
  if (
    pathname === "/api/coordinator/message" ||
    pathname === "/api/history/send"
  ) {
    return MESSAGE_SEND_LIMIT;
  }
  return DEFAULT_BODY_LIMIT;
}

function createAbortError() {
  const err = new Error("Request aborted");
  err.name = "AbortError";
  return err;
}

function validateRoutePath(routePath) {
  if (typeof routePath !== "string" || routePath.length === 0) {
    throw new Error("Invalid Subwake route path");
  }
  const qIdx = routePath.indexOf("?");
  const rawPathname = qIdx === -1 ? routePath : routePath.slice(0, qIdx);
  if (
    !rawPathname.startsWith("/") ||
    rawPathname.startsWith("//") ||
    rawPathname.includes("\\")
  ) {
    throw new Error("Invalid Subwake route path");
  }
  const parsed = new URL(routePath, "http://127.0.0.1");
  if (parsed.origin !== "http://127.0.0.1") {
    throw new Error("Invalid Subwake route target");
  }
  return parsed;
}

async function readConnection(directory) {
  const connectionPath = path.join(directory, "connection.json");
  const raw = await fs.promises.readFile(connectionPath, "utf8");
  const connection = JSON.parse(raw);
  if (!connection || typeof connection !== "object") {
    throw new Error("Invalid Subwake connection file");
  }
  if (connection.runtimeKind !== "rust") {
    throw new Error("Unsupported Subwake runtime kind");
  }
  if (typeof connection.url !== "string" || connection.url.length === 0) {
    throw new Error("Missing Subwake connection URL");
  }

  const address = new URL(connection.url);
  const port = Number(address.port);
  if (
    address.protocol !== "http:" ||
    address.hostname !== "127.0.0.1" ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65535 ||
    address.hash.length < 2 ||
    address.username !== "" ||
    address.password !== ""
  ) {
    throw new Error("Invalid Subwake coordinator address");
  }

  return {
    address,
    port,
    origin: address.origin,
    token: address.hash.slice(1),
    connection,
  };
}

function sendHttpJson(endpoint, parsedRoute, body, options = {}) {
  const { requestId, timeout = DEFAULT_TIMEOUT_MS } = options;
  const effectiveTimeout =
    typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
      ? timeout
      : DEFAULT_TIMEOUT_MS;

  if (requestId && pendingAborts.has(requestId)) {
    pendingAborts.delete(requestId);
    return Promise.reject(createAbortError());
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (requestId && activeRequests.get(requestId) === req) {
        activeRequests.delete(requestId);
      }
      fn(value);
    };

    const headers = {
      Authorization: "Bearer " + endpoint.token,
      Origin: endpoint.origin,
      "Content-Type": "application/json",
    };
    if (body !== undefined) {
      headers["Content-Length"] = Buffer.byteLength(body, "utf8");
    }

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: endpoint.port,
        path: parsedRoute.pathname + parsedRoute.search,
        method: body === undefined ? "GET" : "POST",
        headers,
        timeout: effectiveTimeout,
      },
      (response) => {
        const chunks = [];
        let totalSize = 0;

        response.on("data", (chunk) => {
          totalSize += chunk.length;
          if (totalSize > MAX_RESPONSE_BYTES) {
            req.destroy(new Error("Subwake response is too large"));
            return;
          }
          chunks.push(chunk);
        });

        response.on("error", (err) => {
          finish(reject, err);
        });

        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed;
          try {
            parsed = text.length > 0 ? JSON.parse(text) : {};
          } catch (err) {
            finish(reject, err);
            return;
          }

          const statusCode = response.statusCode || 500;
          if (statusCode >= 400) {
            const message =
              (parsed &&
                typeof parsed === "object" &&
                (typeof parsed.error === "string"
                  ? parsed.error
                  : typeof parsed.error?.message === "string"
                    ? parsed.error.message
                    : null)) ||
              `Subwake request failed (${statusCode})`;
            const err = new Error(message);
            err.statusCode = statusCode;
            if (parsed && typeof parsed === "object") {
              if (parsed.definite !== undefined) err.definite = parsed.definite;
              if (parsed.code !== undefined) err.code = parsed.code;
            }
            finish(reject, err);
            return;
          }

          finish(resolve, parsed);
        });
      }
    );

    if (requestId) {
      const existing = activeRequests.get(requestId);
      if (existing) {
        existing.destroy(createAbortError());
      }
      activeRequests.set(requestId, req);
    }

    req.on("timeout", () => {
      req.destroy(new Error("Subwake coordinator timed out"));
    });

    req.on("error", (err) => {
      finish(reject, err);
    });

    if (requestId && pendingAborts.has(requestId)) {
      pendingAborts.delete(requestId);
      req.destroy(createAbortError());
      return;
    }

    req.end(body);
  });
}

async function checkEndpointHealth(endpoint, timeout = 900) {
  const healthRoute = new URL("/api/health", "http://127.0.0.1");
  const health = await sendHttpJson(endpoint, healthRoute, undefined, {
    timeout,
  });
  if (!health || typeof health !== "object" || typeof health.runtime !== "string") {
    throw new Error("Invalid health payload");
  }
  return health;
}

async function resolveEndpoint(target) {
  if (target === "runtime") {
    const runtimeDir = getRuntimeDir();
    try {
      const runtimeEndpoint = await readConnection(runtimeDir);
      const now = Date.now();
      const cacheFresh =
        runtimeHealthCache.href === runtimeEndpoint.address.href &&
        now - runtimeHealthCache.checkedAt < RUNTIME_HEALTH_CACHE_MS;

      if (cacheFresh) {
        return { endpoint: runtimeEndpoint, usedRuntime: true };
      }

      await checkEndpointHealth(runtimeEndpoint, 900);
      runtimeHealthCache = {
        href: runtimeEndpoint.address.href,
        checkedAt: Date.now(),
      };
      return { endpoint: runtimeEndpoint, usedRuntime: true };
    } catch {
      runtimeHealthCache = { href: "", checkedAt: 0 };
    }
  }

  const coordinatorEndpoint = await readConnection(getCoordinatorDir());
  return { endpoint: coordinatorEndpoint, usedRuntime: false };
}

async function requestBackend(routePath, payload, options = {}) {
  const { requestId, timeout = DEFAULT_TIMEOUT_MS, target = "coordinator" } =
    options || {};
  const parsedRoute = validateRoutePath(routePath);

  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const limit = getBodyLimit(parsedRoute.pathname);
  if (body !== undefined && Buffer.byteLength(body, "utf8") > limit) {
    throw new Error("Subwake request is too large");
  }

  if (requestId && pendingAborts.has(requestId)) {
    pendingAborts.delete(requestId);
    throw createAbortError();
  }

  const { endpoint, usedRuntime } = await resolveEndpoint(target);
  try {
    return await sendHttpJson(endpoint, parsedRoute, body, {
      requestId,
      timeout,
    });
  } catch (err) {
    if (
      usedRuntime &&
      err &&
      err.name !== "AbortError" &&
      (err.code === "ECONNREFUSED" ||
        err.code === "ECONNRESET" ||
        err.code === "EPIPE")
    ) {
      runtimeHealthCache = { href: "", checkedAt: 0 };
      const fallbackEndpoint = await readConnection(getCoordinatorDir());
      return sendHttpJson(fallbackEndpoint, parsedRoute, body, {
        requestId,
        timeout,
      });
    }
    throw err;
  }
}

function abortRequest(requestId) {
  if (typeof requestId !== "string" || requestId.length === 0) {
    return false;
  }
  const req = activeRequests.get(requestId);
  if (req) {
    activeRequests.delete(requestId);
    req.destroy(createAbortError());
    return true;
  }
  pendingAborts.add(requestId);
  const timer = setTimeout(() => {
    pendingAborts.delete(requestId);
  }, 5000);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  return false;
}

function abortAllRequests() {
  for (const [id, req] of activeRequests.entries()) {
    activeRequests.delete(id);
    try {
      req.destroy(createAbortError());
    } catch {
      // ignore destroy errors during shutdown
    }
  }
  pendingAborts.clear();
}

/* ============================================================================
 * Subwake Rust v1 Backend Transport, Process Lifecycle & SSE Client
 * ========================================================================== */

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readInstallConfig() {
  const execDir = process.execPath ? path.dirname(process.execPath) : "";
  const candidates = [];
  if (execDir) {
    candidates.push(
      path.resolve(execDir, "..", "install-config.json"),
      path.resolve(execDir, "install-config.json")
    );
  }
  candidates.push(
    path.resolve(__dirname, "..", "..", "..", "install-config.json"),
    path.resolve(__dirname, "..", "..", "install-config.json")
  );
  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // ignore missing or unreadable install-config.json
    }
  }
  return null;
}

function getV1DataDir() {
  const explicit = process.env.SUBWAKE_DATA_DIR?.trim() || process.env.CODEY_DATA_DIR;
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return path.resolve(explicit.trim());
  }
  const installCfg = readInstallConfig();
  if (
    installCfg &&
    typeof installCfg.data_dir === "string" &&
    installCfg.data_dir.trim().length > 0
  ) {
    return path.resolve(installCfg.data_dir.trim());
  }
  const baseDir =
    process.platform === "win32"
      ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
      : typeof process.env.XDG_DATA_HOME === "string" &&
          process.env.XDG_DATA_HOME.trim().length > 0
        ? process.env.XDG_DATA_HOME.trim()
        : path.join(os.homedir(), ".local", "share");
  const current = path.join(baseDir, "Subwake", "backend-v1");
  const legacy = path.join(baseDir, "CodeY", "backend-v1");
  return [current, legacy].find(dir =>
    ["subwake.sqlite3", "codey.sqlite3"].some(name => fs.existsSync(path.join(dir, name)))
  ) || current;
}

function resolveBackendBinary() {
  const isWin = process.platform === "win32";
  const binNames = isWin
    ? ["subwake-backend.exe"]
    : ["subwake-backend", "subwake-backend.exe"];
  const candidates = [];

  if (
    typeof process.env.SUBWAKE_BACKEND_EXE === "string" &&
    process.env.SUBWAKE_BACKEND_EXE.trim().length > 0
  ) {
    candidates.push(path.resolve(process.env.SUBWAKE_BACKEND_EXE.trim()));
  }

  const execDir = process.execPath ? path.dirname(process.execPath) : "";
  for (const binName of binNames) {
    if (execDir) {
      candidates.push(
        path.resolve(execDir, "..", "backend", binName),
        path.resolve(execDir, "backend", binName),
        path.resolve(execDir, binName)
      );
    }
    candidates.push(
      path.join(repoRoot, "backend", "target", "release", binName),
      path.join(desktopRoot, binName),
      path.join(repoRoot, "backend", "target", "debug", binName)
    );
  }

  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

async function readV1Connection(dataDir) {
  const dir = dataDir || getV1DataDir();
  const connectionPath = path.join(dir, "connection-v1.json");
  const raw = await fs.promises.readFile(connectionPath, "utf8");
  const connection = JSON.parse(raw);

  if (!connection || typeof connection !== "object" || Array.isArray(connection)) {
    throw new Error("Invalid Subwake v1 connection file");
  }
  if (connection.api_version !== 1) {
    throw new Error("Unsupported Subwake backend API version");
  }
  if (typeof connection.base_url !== "string" || connection.base_url.length === 0) {
    throw new Error("Missing Subwake v1 base_url");
  }

  let parsed;
  try {
    parsed = new URL(connection.base_url);
  } catch {
    throw new Error("Invalid Subwake v1 base_url");
  }

  const port = Number(parsed.port);
  const basePath = parsed.pathname.replace(/\/+$/, "");
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    basePath !== "/api/v1"
  ) {
    throw new Error("Invalid Subwake v1 backend address");
  }

  if (typeof connection.token !== "string" || connection.token.trim().length === 0) {
    throw new Error("Missing Subwake v1 bearer token");
  }
  if (!Number.isInteger(connection.pid) || connection.pid <= 0) {
    throw new Error("Invalid Subwake v1 backend pid");
  }

  return {
    apiVersion: 1,
    baseUrl: parsed.origin + basePath,
    origin: parsed.origin,
    port,
    basePath: "/api/v1",
    token: connection.token,
    pid: connection.pid,
  };
}

function validateV1Route(method, routePath) {
  const normalizedMethod =
    typeof method === "string" ? method.trim().toUpperCase() : "";
  if (!ALLOWED_V1_METHODS.has(normalizedMethod)) {
    throw new Error(`Unsupported Subwake v1 HTTP method: ${method}`);
  }
  if (
    typeof routePath !== "string" ||
    routePath.length === 0 ||
    routePath.includes("\0") ||
    /[\r\n]/.test(routePath)
  ) {
    throw new Error("Invalid Subwake v1 route path");
  }

  const qIdx = routePath.indexOf("?");
  const rawPathname = qIdx === -1 ? routePath : routePath.slice(0, qIdx);
  if (
    !rawPathname.startsWith("/") ||
    rawPathname.startsWith("//") ||
    rawPathname.includes("\\") ||
    rawPathname.includes("#")
  ) {
    throw new Error("Invalid Subwake v1 route path");
  }

  const rawSegments = rawPathname.split("/").slice(1);
  for (const segment of rawSegments) {
    if (segment === "." || segment === "..") {
      throw new Error("Path traversal is not allowed in Subwake v1 routes");
    }
    let decoded;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new Error("Malformed percent-encoding in Subwake v1 route");
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      throw new Error("Path traversal is not allowed in Subwake v1 routes");
    }
  }

  let parsed;
  try {
    parsed = new URL(routePath, "http://127.0.0.1");
  } catch {
    throw new Error("Invalid Subwake v1 route URL");
  }
  if (parsed.origin !== "http://127.0.0.1" || parsed.hash !== "") {
    throw new Error("Invalid Subwake v1 route target");
  }

  const pathname = parsed.pathname;
  const matchedRule = V1_ROUTE_RULES.find((rule) => rule.pattern.test(pathname));
  if (!matchedRule) {
    throw new Error(`Unsupported Subwake v1 route: ${pathname}`);
  }
  if (!matchedRule.methods.has(normalizedMethod)) {
    throw new Error(
      `Method ${normalizedMethod} is not allowed on Subwake v1 route ${pathname}`
    );
  }

  return {
    method: normalizedMethod,
    parsed,
    pathname,
    search: parsed.search,
  };
}

function getV1BodyLimit(pathname) {
  if (
    /^\/chats\/[^/]+\/files$/.test(pathname) ||
    /^\/files\/[^/]+\/svg$/.test(pathname)
  ) {
    return V1_LARGE_BODY_LIMIT;
  }
  return V1_DEFAULT_BODY_LIMIT;
}

// Only subtract prompt strings from the JSON budget. A prefix must not
// exempt the message itself, attachment IDs, or unrelated settings.
function promptBytes(pathname, payload) {
  const size = text => typeof text === "string" ? Buffer.byteLength(JSON.stringify(text)) - 2 : 0;
  const sum = values => Object.values(values || {}).reduce((n, text) => n + size(text), 0);
  if (pathname === "/prompt-injection") {
    return size(payload?.content) + (Array.isArray(payload?.presets)
      ? payload.presets.reduce((n, preset) => n + size(preset?.content), 0) : 0);
  }
  if (pathname === "/intensity-settings") {
    return sum(payload?.model_prompt_overrides) + sum(payload?.precision_prompt_overrides);
  }
  if (pathname === "/orchestration-settings") {
    return size(payload?.global_rules) + sum(payload?.role_rules);
  }
  if (/^\/chats(?:\/[^/]+)?$/.test(pathname)) return size(payload?.settings?.prompt_injection?.content);
  if (/^\/(?:chats\/[^/]+\/runs|runs\/[^/]+\/steer)$/.test(pathname)) {
    return size(payload?.input?.injected_prefix);
  }
  return 0;
}

// These JSON responses can contain the full saved prompts, including
// multiple presets or prior prefixes. Keep the cap for unrelated routes.
function returnsPrompts(pathname) {
  return /^\/(?:state|developer-mode|prompt-injection(?:\/import-codex-agents)?|intensity-settings|orchestration-settings|chats(?:\/[^/]+(?:\/(?:messages|inputs))?)?)$/.test(pathname);
}

function extractV1Error(statusCode, rawText) {
  let parsed = null;
  if (typeof rawText === "string" && rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }
  const errorObj =
    parsed && typeof parsed === "object" && parsed.error && typeof parsed.error === "object"
      ? parsed.error
      : null;
  const message =
    (errorObj && typeof errorObj.message === "string" && errorObj.message) ||
    (parsed && typeof parsed === "object" && typeof parsed.error === "string" && parsed.error) ||
    http.STATUS_CODES[statusCode] ||
    `Subwake v1 request failed (${statusCode})`;
  const code =
    (errorObj && typeof errorObj.code === "string" && errorObj.code) ||
    (parsed && typeof parsed === "object" && typeof parsed.code === "string" && parsed.code) ||
    `http_${statusCode}`;

  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

async function resolveV1Endpoint(options = {}) {
  if (options && options.endpoint) {
    return options.endpoint;
  }
  if (options && options.dataDir) {
    return readV1Connection(options.dataDir);
  }
  if (cachedV1Endpoint) {
    return cachedV1Endpoint;
  }
  const endpoint = await readV1Connection(getV1DataDir());
  cachedV1Endpoint = endpoint;
  return endpoint;
}

function sendV1HttpJson(endpoint, method, fullPath, body, options = {}) {
  const allowLargePrompts = returnsPrompts(fullPath.slice(endpoint.basePath.length).split("?")[0]);
  const { requestId, timeout = DEFAULT_TIMEOUT_MS } = options;
  const effectiveTimeout =
    typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
      ? timeout
      : DEFAULT_TIMEOUT_MS;

  if (requestId && pendingAborts.has(requestId)) {
    pendingAborts.delete(requestId);
    return Promise.reject(createAbortError());
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (requestId && activeRequests.get(requestId) === req) {
        activeRequests.delete(requestId);
      }
      fn(value);
    };

    // CRITICAL: NEVER include an Origin header! subwake-backend rejects requests with Origin.
    const headers = {
      Authorization: "Bearer " + endpoint.token,
      Accept: "application/json",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(body, "utf8");
    }

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: endpoint.port,
        path: fullPath,
        method,
        headers,
        timeout: effectiveTimeout,
      },
      (response) => {
        const chunks = [];
        let totalSize = 0;

        response.on("data", (chunk) => {
          totalSize += chunk.length;
          if (totalSize > MAX_RESPONSE_BYTES && !allowLargePrompts) {
            req.destroy(new Error("Subwake v1 response is too large"));
            return;
          }
          chunks.push(chunk);
        });

        response.on("error", (err) => {
          finish(reject, err);
        });

        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const statusCode = response.statusCode || 500;
          if (statusCode >= 400) {
            const error = extractV1Error(statusCode, text);
            // Electron's invoke bridge only preserves the message on rejected calls.
            // Let the reminder editor detect a stale version and reload its card.
            if (statusCode === 409 && /^\/api\/v1\/commitments(?:[/?]|$)/.test(fullPath)) {
              error.message = "HTTP 409: " + error.message;
            }
            finish(reject, error);
            return;
          }
          if (text.length === 0) {
            finish(resolve, {});
            return;
          }
          try {
            finish(resolve, JSON.parse(text));
          } catch (err) {
            finish(reject, err);
          }
        });
      }
    );

    if (requestId) {
      const existing = activeRequests.get(requestId);
      if (existing) {
        existing.destroy(createAbortError());
      }
      activeRequests.set(requestId, req);
    }

    req.on("timeout", () => {
      req.destroy(new Error("Subwake v1 backend request timed out"));
    });

    req.on("error", (err) => {
      finish(reject, err);
    });

    if (requestId && pendingAborts.has(requestId)) {
      pendingAborts.delete(requestId);
      req.destroy(createAbortError());
      return;
    }

    req.end(body);
  });
}

async function v1Request(method, routePath, payload, options = {}) {
  const { method: normalizedMethod, parsed, pathname } = validateV1Route(
    method,
    routePath
  );
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const limit = getV1BodyLimit(pathname);
  const length = body === undefined ? 0 : Buffer.byteLength(body, "utf8");
  if (length > limit && length - promptBytes(pathname, payload) > limit) {
    throw new Error("Subwake v1 request body exceeds maximum allowed size");
  }

  const endpoint = await resolveV1Endpoint(options);
  const fullPath = endpoint.basePath + parsed.pathname + parsed.search;
  const routeDefaultTimeout =
    pathname === "/memory/reconcile"
      ? 150000
      : pathname === "/memory/consolidate"
        ? 120000
        : undefined;
  const effectiveOptions =
    routeDefaultTimeout &&
    !(typeof options?.timeout === "number" && Number.isFinite(options.timeout) && options.timeout > 0)
      ? { ...options, timeout: routeDefaultTimeout }
      : options;

  try {
    return await sendV1HttpJson(endpoint, normalizedMethod, fullPath, body, effectiveOptions);
  } catch (err) {
    const canRefresh =
      !options?.endpoint &&
      err &&
      err.name !== "AbortError" &&
      (err.code === "ECONNREFUSED" ||
        (err.code === "ECONNRESET" &&
          (normalizedMethod === "GET" ||
            normalizedMethod === "PUT" ||
            normalizedMethod === "DELETE")));

    if (canRefresh) {
      const dir = options?.dataDir || getV1DataDir();
      if (!options?.dataDir) {
        cachedV1Endpoint = null;
        cachedV1Capabilities = null;
      }
      let refreshed;
      try {
        refreshed = await readV1Connection(dir);
      } catch {
        throw err;
      }
      if (!options?.dataDir) {
        cachedV1Endpoint = refreshed;
      }
      const isIdempotent =
        normalizedMethod === "GET" ||
        normalizedMethod === "PUT" ||
        normalizedMethod === "DELETE";
      const rotated =
        refreshed.port !== endpoint.port || refreshed.token !== endpoint.token;
      if (isIdempotent || (err.code === "ECONNREFUSED" && rotated)) {
        const retryPath = refreshed.basePath + parsed.pathname + parsed.search;
        return sendV1HttpJson(
          refreshed,
          normalizedMethod,
          retryPath,
          body,
          effectiveOptions
        );
      }
    }
    throw err;
  }
}

function sendV1HttpBinary(endpoint, fullPath, options = {}) {
  const { requestId, timeout = DEFAULT_TIMEOUT_MS } = options;
  const effectiveTimeout =
    typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
      ? timeout
      : DEFAULT_TIMEOUT_MS;

  if (requestId && pendingAborts.has(requestId)) {
    pendingAborts.delete(requestId);
    return Promise.reject(createAbortError());
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (requestId && activeRequests.get(requestId) === req) {
        activeRequests.delete(requestId);
      }
      fn(value);
    };

    // CRITICAL: NEVER include an Origin header!
    const headers = {
      Authorization: "Bearer " + endpoint.token,
    };

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: endpoint.port,
        path: fullPath,
        method: "GET",
        headers,
        timeout: effectiveTimeout,
      },
      (response) => {
        const chunks = [];
        let totalSize = 0;

        response.on("data", (chunk) => {
          totalSize += chunk.length;
          if (totalSize > V1_BINARY_LIMIT) {
            req.destroy(new Error("Subwake v1 binary file exceeds 20 MiB limit"));
            return;
          }
          chunks.push(chunk);
        });

        response.on("error", (err) => {
          finish(reject, err);
        });

        response.on("end", () => {
          const buffer = Buffer.concat(chunks);
          const statusCode = response.statusCode || 500;
          if (statusCode >= 400) {
            finish(reject, extractV1Error(statusCode, buffer.toString("utf8")));
            return;
          }
          const contentType =
            typeof response.headers["content-type"] === "string"
              ? response.headers["content-type"]
              : "application/octet-stream";
          finish(resolve, { buffer, contentType, statusCode });
        });
      }
    );

    if (requestId) {
      const existing = activeRequests.get(requestId);
      if (existing) {
        existing.destroy(createAbortError());
      }
      activeRequests.set(requestId, req);
    }

    req.on("timeout", () => {
      req.destroy(new Error("Subwake v1 binary request timed out"));
    });

    req.on("error", (err) => {
      finish(reject, err);
    });

    if (requestId && pendingAborts.has(requestId)) {
      pendingAborts.delete(requestId);
      req.destroy(createAbortError());
      return;
    }

    req.end();
  });
}

async function v1RequestBinary(routePath, options = {}) {
  const { parsed } = validateV1Route("GET", routePath);
  const endpoint = await resolveV1Endpoint(options);
  const fullPath = endpoint.basePath + parsed.pathname + parsed.search;

  try {
    return await sendV1HttpBinary(endpoint, fullPath, options);
  } catch (err) {
    if (
      !options?.endpoint &&
      err &&
      err.name !== "AbortError" &&
      (err.code === "ECONNREFUSED" || err.code === "ECONNRESET")
    ) {
      const dir = options?.dataDir || getV1DataDir();
      if (!options?.dataDir) {
        cachedV1Endpoint = null;
      }
      let refreshed;
      try {
        refreshed = await readV1Connection(dir);
      } catch {
        throw err;
      }
      if (!options?.dataDir) {
        cachedV1Endpoint = refreshed;
      }
      const retryPath = refreshed.basePath + parsed.pathname + parsed.search;
      return sendV1HttpBinary(refreshed, retryPath, options);
    }
    throw err;
  }
}

async function checkV1Health(endpoint, timeout = 1500) {
  const health = await sendV1HttpJson(
    endpoint,
    "GET",
    endpoint.basePath + "/health",
    undefined,
    { timeout }
  );
  if (
    !health ||
    typeof health !== "object" ||
    health.status !== "ready" ||
    health.api_version !== 1
  ) {
    throw new Error("Subwake v1 backend is not ready");
  }
  return health;
}

async function getBackendCapabilities(forceRefresh = false, options = {}) {
  if (!forceRefresh && !options?.endpoint && !options?.dataDir && cachedV1Capabilities) {
    return cachedV1Capabilities;
  }
  try {
    const res = await v1Request("GET", "/capabilities", undefined, {
      timeout: 5000,
      ...options,
    });
    const rawImportFormats =
      res && typeof res === "object" && res.import_formats && typeof res.import_formats === "object"
        ? res.import_formats
        : null;
    const normalized = {
      api_version:
        typeof res?.api_version === "number" ? res.api_version : 1,
      backend_version:
        typeof res?.backend_version === "string"
          ? res.backend_version
          : undefined,
      schema_version:
        typeof res?.schema_version === "number"
          ? res.schema_version
          : undefined,
      features: Array.isArray(res?.features)
        ? res.features.filter((f) => typeof f === "string")
        : [],
      mcp_versions: Array.isArray(res?.mcp_versions)
        ? res.mcp_versions.filter((v) => typeof v === "string")
        : [],
      ...(rawImportFormats
        ? {
            import_formats: {
              chats: Array.isArray(rawImportFormats.chats)
                ? rawImportFormats.chats.filter((f) => typeof f === "string")
                : [],
              mcp: Array.isArray(rawImportFormats.mcp)
                ? rawImportFormats.mcp.filter((f) => typeof f === "string")
                : [],
            },
          }
        : {}),
    };
    if (!options?.endpoint && !options?.dataDir) {
      cachedV1Capabilities = normalized;
    }
    return normalized;
  } catch (err) {
    // Per HANDOFF.md Compat #1: treat 404 from older v1 backend as no extended features
    if (err && err.statusCode === 404) {
      const fallback = {
        api_version: 1,
        features: [],
        mcp_versions: [],
      };
      if (!options?.endpoint && !options?.dataDir) {
        cachedV1Capabilities = fallback;
      }
      return fallback;
    }
    throw err;
  }
}

/* ============================================================================
 * SSE Client (Pure Parser + Auto-Reconnecting Stream)
 * ========================================================================== */

function createSseParserState() {
  return {
    buffer: "",
    event: "",
    id: "",
    dataLines: [],
  };
}

/**
 * Pure incremental SSE chunk parser handling \r\n, \r, \n, comment lines (:keepalive),
 * id:, event:, and multi-line data:.
 * @param {{ buffer?: string; event?: string; id?: string; dataLines?: string[] }} state
 * @param {string | Buffer} chunkText
 * @returns {Array<{ id: string; event: string; data: string }>}
 */
function parseSseChunk(state, chunkText) {
  if (!state || typeof state !== "object") {
    throw new Error("SSE parser state object is required");
  }
  if (typeof state.buffer !== "string") state.buffer = "";
  if (typeof state.event !== "string") state.event = "";
  if (typeof state.id !== "string") state.id = "";
  if (!Array.isArray(state.dataLines)) state.dataLines = [];

  const text = Buffer.isBuffer(chunkText)
    ? chunkText.toString("utf8")
    : String(chunkText || "");

  if (text.length === 0) {
    return [];
  }

  let buf = state.buffer + text;
  // Strip UTF-8 BOM only if it appears at the very start of the stream
  if (buf.startsWith("\uFEFF")) {
    buf = buf.slice(1);
  }

  const emitted = [];
  let lineStart = 0;
  let i = 0;

  while (i < buf.length) {
    const ch = buf.charCodeAt(i);
    if (ch === 10 /* \n */ || ch === 13 /* \r */) {
      // If buffer ends on \r, wait for the next chunk to see if \n follows
      if (ch === 13 && i + 1 === buf.length) {
        break;
      }
      const line = buf.slice(lineStart, i);
      if (ch === 13 && buf.charCodeAt(i + 1) === 10) {
        i += 2;
      } else {
        i += 1;
      }
      lineStart = i;

      if (line.length === 0) {
        if (state.dataLines.length > 0) {
          emitted.push({
            id: state.id,
            event: state.event || "message",
            data: state.dataLines.join("\n"),
          });
        }
        state.event = "";
        state.id = "";
        state.dataLines = [];
      } else if (line.charCodeAt(0) === 58 /* ':' */) {
        // Comment / keepalive line (e.g. ":keepalive") — ignore
      } else {
        const colonIdx = line.indexOf(":");
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
        if (value.startsWith(" ")) {
          value = value.slice(1);
        }
        if (field === "event") {
          state.event = value;
        } else if (field === "id") {
          if (!value.includes("\0")) {
            state.id = value;
          }
        } else if (field === "data") {
          state.dataLines.push(value);
        }
      }
    } else {
      i += 1;
    }
  }

  state.buffer = buf.slice(lineStart);
  return emitted;
}

function emitSseStatus(session, payload) {
  if (!session || !session.active || typeof session.onStatus !== "function") {
    return;
  }
  try {
    session.onStatus(payload);
  } catch {
    // isolate listener errors
  }
}

function scheduleSseReconnect(session, errorMessage) {
  if (!session || !session.active || v1ShuttingDown) {
    return;
  }
  if (session.reconnectTimer) {
    return;
  }
  emitSseStatus(session, {
    state: "reconnecting",
    cursor: session.cursor,
    ...(errorMessage ? { error: errorMessage } : {}),
  });

  // The installed launcher may have started the backend before Electron.
  // It isn't our child, so we won't receive its exit event. Only restart
  // after losing a previously connected PID, never on a transport error alone.
  if (!session.dataDir && session.connectedPid && v1StartedReady && !v1Child &&
      !inFlightEnsure && !restartReserved && !v1RestartTimer) {
    try {
      if (!isProcessRunning(session.connectedPid)) scheduleV1AutoRestart();
    } catch {
      // An inaccessible PID isn't proof that the backend has exited.
    }
  }

  const waitMs = session.backoffMs;
  session.backoffMs = Math.min(V1_SSE_BACKOFF_MAX_MS, session.backoffMs * 2);

  session.reconnectTimer = setTimeout(() => {
    session.reconnectTimer = null;
    if (session.active && activeSseSession === session && !v1ShuttingDown) {
      void connectSseSession(session);
    }
  }, waitMs);
  if (typeof session.reconnectTimer.unref === "function") {
    session.reconnectTimer.unref();
  }
}

async function connectSseSession(session) {
  if (!session || !session.active || activeSseSession !== session || v1ShuttingDown) {
    return;
  }

  let endpoint;
  try {
    endpoint = await readV1Connection(session.dataDir || getV1DataDir());
  } catch (err) {
    scheduleSseReconnect(
      session,
      err instanceof Error ? err.message : "Unable to read connection-v1.json"
    );
    return;
  }

  if (!session.active || activeSseSession !== session || v1ShuttingDown || session.req) {
    return;
  }

  if (!session.dataDir) {
    cachedV1Endpoint = endpoint;
  }

  const backendChanged =
    (session.lastPid !== null && endpoint.pid !== session.lastPid) ||
    (session.lastPort !== null && endpoint.port !== session.lastPort);
  session.lastPid = endpoint.pid;
  session.lastPort = endpoint.port;

  if (backendChanged) {
    if (!session.dataDir) {
      cachedV1Capabilities = null;
    }
    emitSseStatus(session, { state: "resync", cursor: session.cursor });
  }

  // CRITICAL: NEVER include an Origin header!
  const headers = {
    Authorization: "Bearer " + endpoint.token,
    Accept: "text/event-stream",
    "Cache-Control": "no-cache",
  };
  if (session.cursor > 0) {
    headers["Last-Event-ID"] = String(session.cursor);
  }

  let deadline = null;
  const clearDeadline = () => {
    if (deadline) {
      clearTimeout(deadline);
      deadline = null;
    }
  };
  const finishRequest = (errorMessage) => {
    clearDeadline();
    if (session.req === req) {
      session.req = null;
      scheduleSseReconnect(session, errorMessage);
    }
  };
  const closeAndReconnect = (errorMessage) => {
    finishRequest(errorMessage);
    req.destroy();
  };
  const watch = (timeoutMs, errorMessage) => {
    clearDeadline();
    deadline = setTimeout(() => {
      deadline = null;
      closeAndReconnect(errorMessage);
    }, timeoutMs);
    deadline.unref();
  };
  const watchIdle = () => watch(V1_SSE_IDLE_TIMEOUT_MS, "Subwake event stream idle timeout");

  const req = http.request(
    {
      hostname: "127.0.0.1",
      port: endpoint.port,
      path: `${endpoint.basePath}/events?after=${session.cursor}`,
      method: "GET",
      headers,
    },
    (response) => {
      clearDeadline();
      response.on("error", (err) => finishRequest(err.message));
      if (!session.active || activeSseSession !== session || session.req !== req) {
        req.destroy();
        return;
      }

      const statusCode = response.statusCode || 500;
      if (statusCode !== 200) {
        closeAndReconnect(`SSE connection failed (${statusCode})`);
        return;
      }

      watchIdle();
      session.connectedPid = endpoint.pid;
      session.backoffMs = V1_SSE_BACKOFF_INITIAL_MS;
      emitSseStatus(session, { state: "connected", cursor: session.cursor });

      const parserState = createSseParserState();
      response.setEncoding("utf8");

      response.on("data", (chunk) => {
        if (!session.active || activeSseSession !== session || session.req !== req) {
          return;
        }
        watchIdle();
        const items = parseSseChunk(parserState, chunk);
        for (const item of items) {
          if (item.event === "subwake") {
            let parsed;
            try {
              parsed = JSON.parse(item.data);
            } catch {
              continue;
            }
            if (parsed && typeof parsed === "object") {
              if (
                typeof parsed.seq === "number" &&
                Number.isFinite(parsed.seq) &&
                parsed.seq > session.cursor
              ) {
                session.cursor = parsed.seq;
              } else if (item.id) {
                const parsedId = Number(item.id);
                if (Number.isInteger(parsedId) && parsedId > session.cursor) {
                  session.cursor = parsedId;
                }
              }
              if (typeof session.onEvent === "function") {
                try {
                  session.onEvent(parsed);
                } catch {
                  // isolate listener errors
                }
              }
            }
          } else if (item.event === "subwake_error") {
            let errMsg = "Subwake event stream error";
            try {
              const errObj = JSON.parse(item.data);
              if (errObj && typeof errObj.error === "string") {
                errMsg = errObj.error;
              }
            } catch {
              if (item.data) errMsg = item.data;
            }
            closeAndReconnect(errMsg);
            return;
          }
        }
      });

      response.on("end", () => finishRequest());
      response.on("close", () => finishRequest());
    }
  );

  session.req = req;
  req.on("error", (err) => finishRequest(err.message));
  req.on("close", () => finishRequest());
  watch(V1_SSE_HEADERS_TIMEOUT_MS, "Subwake event stream timed out waiting for response headers");
  req.end();
}

function startEventStream(options = {}) {
  stopEventStream();
  const initialCursor =
    typeof options.afterSeq === "number" &&
    Number.isFinite(options.afterSeq) &&
    options.afterSeq > 0
      ? Math.floor(options.afterSeq)
      : 0;

  const session = {
    active: true,
    cursor: initialCursor,
    req: null,
    reconnectTimer: null,
    backoffMs: V1_SSE_BACKOFF_INITIAL_MS,
    connectedPid: null,
    lastPid: cachedV1Endpoint ? cachedV1Endpoint.pid : null,
    lastPort: cachedV1Endpoint ? cachedV1Endpoint.port : null,
    onEvent: options.onEvent,
    onStatus: options.onStatus,
    dataDir: options.dataDir,
  };
  activeSseSession = session;
  void connectSseSession(session);
  return { ok: true, cursor: session.cursor };
}

function stopEventStream() {
  const session = activeSseSession;
  if (!session) {
    return;
  }
  activeSseSession = null;
  session.active = false;
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  if (session.req) {
    try {
      session.req.destroy();
    } catch {
      // ignore destroy errors
    }
    session.req = null;
  }
  if (typeof session.onStatus === "function" && !v1ShuttingDown) {
    try {
      session.onStatus({ state: "disconnected", cursor: session.cursor });
    } catch {
      // ignore listener errors
    }
  }
}

/* ============================================================================
 * Rust v1 Backend Process Supervisor (ensureBackend & shutdownBackend)
 * ========================================================================== */

function clearV1RestartTimer() {
  if (v1RestartTimer) {
    clearTimeout(v1RestartTimer);
    v1RestartTimer = null;
  }
}

function scheduleV1AutoRestart() {
  if (v1ShuttingDown || restartReserved || v1RestartTimer) {
    return;
  }
  const waitMs = Math.min(
    V1_RESTART_BACKOFF_MAX_MS,
    V1_RESTART_BACKOFF_INITIAL_MS * Math.pow(2, v1RestartAttempts)
  );
  v1RestartAttempts += 1;

  v1RestartTimer = setTimeout(async () => {
    v1RestartTimer = null;
    if (v1ShuttingDown || restartReserved) return;
    const res = await ensureBackend().catch(() => ({ ok: false }));
    if (res && res.ok) {
      v1RestartAttempts = 0;
      if (activeSseSession && activeSseSession.active) {
        emitSseStatus(activeSseSession, {
          state: "resync",
          cursor: activeSseSession.cursor,
        });
        if (activeSseSession.reconnectTimer) {
          clearTimeout(activeSseSession.reconnectTimer);
          activeSseSession.reconnectTimer = null;
        }
        if (activeSseSession.req) {
          try {
            activeSseSession.req.destroy();
          } catch {
            // ignore
          }
          activeSseSession.req = null;
        }
        activeSseSession.backoffMs = V1_SSE_BACKOFF_INITIAL_MS;
        void connectSseSession(activeSseSession);
      }
    } else if (!v1ShuttingDown) {
      scheduleV1AutoRestart();
    }
  }, waitMs);

  if (typeof v1RestartTimer.unref === "function") {
    v1RestartTimer.unref();
  }
}

async function ensureBackendInternal() {
  clearV1RestartTimer();
  const dataDir = getV1DataDir();

  // 1. Check if a healthy Rust v1 backend is already running for this data directory
  try {
    const existing = await readV1Connection(dataDir);
    await checkV1Health(existing, 1500);
    cachedV1Endpoint = existing;
    v1StartedReady = true;
    v1RestartAttempts = 0;
    return {
      ok: true,
      status: "ready",
      dataDir,
      pid: existing.pid,
    };
  } catch {
    cachedV1Endpoint = null;
    cachedV1Capabilities = null;
  }

  // 2. Locate subwake-backend binary
  if (v1ShuttingDown) return { ok: false, status: "shutting_down" };
  const backendBin = resolveBackendBinary();
  if (!backendBin) {
    return {
      ok: false,
      status: "missing_binary",
      error:
        "Cannot locate subwake-backend executable (checked SUBWAKE_BACKEND_EXE, backend/target/release, desktop/, backend/target/debug).",
    };
  }

  await fs.promises.mkdir(dataDir, { recursive: true });
  const logPath = path.join(dataDir, "backend.log");

  const childState = {
    spawnError: null,
    exited: false,
    exitCode: null,
    exitSignal: null,
  };

  let logFd = null;
  let child = null;
  const installCfg = readInstallConfig();
  const spawnEnv = {
    ...process.env,
    SUBWAKE_DATA_DIR: dataDir,
    // Default for desktop workspaces with no saved architecture. Explicit
    // choices and per-conversation overrides always take precedence.
    SUBWAKE_DEFAULT_AGENT_ARCHITECTURE: "codex",
  };
  if (
    !spawnEnv.SUBWAKE_COORDINATOR_NAME &&
    installCfg &&
    typeof installCfg.coordinator_name === "string" &&
    installCfg.coordinator_name.trim().length > 0
  ) {
    spawnEnv.SUBWAKE_COORDINATOR_NAME = installCfg.coordinator_name.trim();
  }
  if (
    !spawnEnv.SUBWAKE_COORDINATOR_CONFIGURED_AT &&
    installCfg &&
    typeof installCfg.configured_at === "number" &&
    Number.isFinite(installCfg.configured_at)
  ) {
    spawnEnv.SUBWAKE_COORDINATOR_CONFIGURED_AT = String(
      Math.trunc(installCfg.configured_at)
    );
  }
  if (
    process.platform === "win32" &&
    !spawnEnv.HTTPS_PROXY &&
    !spawnEnv.HTTP_PROXY &&
    !spawnEnv.https_proxy &&
    !spawnEnv.http_proxy
  ) {
    try {
      const { execFileSync } = require("node:child_process");
      const out = execFileSync(
        "reg.exe",
        [
          "query",
          "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
        ],
        { encoding: "utf8", timeout: 1500, windowsHide: true }
      );
      const enableMatch = out.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i);
      const serverMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
      if (enableMatch && parseInt(enableMatch[1], 16) !== 0 && serverMatch) {
        let chosen = serverMatch[1].trim();
        if (chosen.includes("=")) {
          const parts = Object.fromEntries(
            chosen
              .split(";")
              .map((s) => s.trim().split("="))
              .filter((p) => p.length === 2)
              .map(([k, v]) => [k.trim().toLowerCase(), v.trim()])
          );
          chosen = parts.https || parts.http || "";
        }
        if (chosen) {
          const proxyUrl = chosen.includes("://") ? chosen : `http://${chosen}`;
          spawnEnv.HTTP_PROXY = proxyUrl;
          spawnEnv.HTTPS_PROXY = proxyUrl;
          spawnEnv.NO_PROXY = spawnEnv.NO_PROXY || "127.0.0.1,localhost,::1";
          spawnEnv.SUBWAKE_LAUNCHER_SYSTEM_PROXY = "1";
        }
      }
    } catch {
      // Ignore proxy lookup failure
    }
  } else if (!spawnEnv.NO_PROXY && !spawnEnv.no_proxy) {
    spawnEnv.NO_PROXY = "127.0.0.1,localhost,::1";
  }
  try {
    logFd = fs.openSync(logPath, "a");
    const spawnCwd = fs.existsSync(repoRoot)
      ? repoRoot
      : path.dirname(backendBin);
    if (restartReserved) return { ok: false, status: "shutting_down" };
    child = spawn(backendBin, ["--data-dir", dataDir], {
      cwd: spawnCwd,
      env: spawnEnv,
      stdio: ["ignore", logFd, logFd],
      detached: true,
      windowsHide: true,
    });
  } catch (err) {
    return {
      ok: false,
      status: "spawn_error",
      error: `Failed to spawn subwake-backend: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (logFd !== null) {
      try {
        fs.closeSync(logFd);
      } catch {
        // ignore close errors
      }
    }
  }

  v1Child = child;
  v1ChildExitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      childState.exited = true;
      childState.exitCode = code;
      childState.exitSignal = signal;
      if (v1Child === child) {
        v1Child = null;
      }
      cachedV1Endpoint = null;
      cachedV1Capabilities = null;
      resolve();

      if (!v1ShuttingDown && v1StartedReady) {
        if (activeSseSession && activeSseSession.active) {
          emitSseStatus(activeSseSession, {
            state: "reconnecting",
            cursor: activeSseSession.cursor,
            error: "Subwake backend exited unexpectedly; restarting",
          });
        }
        scheduleV1AutoRestart();
      }
    });
  });

  child.on("error", (err) => {
    childState.spawnError = err;
  });

  // 3. Poll connection-v1.json + /health up to 25 seconds
  const deadline = Date.now() + V1_ENSURE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (childState.spawnError) {
      return {
        ok: false,
        status: "spawn_error",
        error: `Failed to spawn subwake-backend: ${childState.spawnError.message}`,
      };
    }

    try {
      const endpoint = await readV1Connection(dataDir);
      await checkV1Health(endpoint, 1000);
      cachedV1Endpoint = endpoint;
      v1StartedReady = true;
      v1RestartAttempts = 0;
      return {
        ok: true,
        status: "ready",
        dataDir,
        pid: endpoint.pid,
      };
    } catch {
      // Backend HTTP listener not ready yet
    }

    if (
      childState.exited &&
      ((childState.exitCode !== null && childState.exitCode !== 0) ||
        childState.exitSignal)
    ) {
      // Re-check once in case another backend instance already owns the lock
      try {
        const endpoint = await readV1Connection(dataDir);
        await checkV1Health(endpoint, 1000);
        cachedV1Endpoint = endpoint;
        v1StartedReady = true;
        v1RestartAttempts = 0;
        return {
          ok: true,
          status: "ready",
          dataDir,
          pid: endpoint.pid,
        };
      } catch {
        if (["subwake.sqlite3", "codey.sqlite3"].every(name => fs.existsSync(path.join(dataDir, name)))
            && !fs.existsSync(path.join(dataDir, "database-choice.txt"))) {
          return {
            ok: false,
            status: "exited",
            error: `Both databases exist. To select one, write codey.sqlite3 or subwake.sqlite3 in UTF-8 to ${path.join(dataDir, "database-choice.txt")} and restart.`,
          };
        }
        const detail =
          childState.exitCode !== null
            ? `exit code ${childState.exitCode}`
            : `signal ${childState.exitSignal}`;
        return {
          ok: false,
          status: "exited",
          error: `Subwake v1 backend terminated early (${detail}). Check ${logPath}`,
        };
      }
    }

    await delay(V1_ENSURE_POLL_INTERVAL_MS);
  }

  return {
    ok: false,
    status: "timeout",
    error: `Subwake v1 backend did not become healthy within 25s. Check ${logPath}`,
  };
}

function ensureBackend() {
  if (v1ShuttingDown || restartReserved) return Promise.resolve({ ok: false, status: "shutting_down" });
  if (!inFlightEnsure) {
    inFlightEnsure = ensureBackendInternal().finally(() => {
      inFlightEnsure = null;
    });
  }
  return inFlightEnsure;
}

function reserveBackendRestart() {
  if (v1ShuttingDown || restartReserved) return false;
  restartReserved = true;
  return true;
}

function releaseBackendRestart() { restartReserved = false; }

async function shutdownBackend({ preserveResponsibilities = false, cancelAgents = false, forUpdate = false } = {}) {
  v1ShuttingDown = true;
  clearV1RestartTimer();
  if (inFlightEnsure) await inFlightEnsure.catch(() => {});

  let quitPid;
  try {
    const dataDir = getV1DataDir();
    const endpoint = await readV1Connection(dataDir).catch((error) => {
      if ((cancelAgents || forUpdate) && error.code !== "ENOENT") throw error;
      return cachedV1Endpoint;
    });
    if (forUpdate) {
      if (endpoint) {
        try {
          await sendV1HttpJson(endpoint, "POST", endpoint.basePath + "/admin/shutdown-for-update", undefined, { timeout: 10000 });
        } catch (error) {
          // A disconnected service cannot be assumed exited until its PID has gone.
          if (!["ECONNREFUSED", "ECONNRESET"].includes(error.code)) throw error;
        }
        await waitForBackendExit(endpoint.pid);
      } else if (v1Child?.pid) {
        throw new Error("Subwake backend connection is not ready for updating");
      }
      v1StartedReady = false;
      cachedV1Endpoint = null;
      cachedV1Capabilities = null;
      stopEventStream();
      return;
    }
    if (cancelAgents) {
      await requestAgentQuit(dataDir, endpoint, sendV1HttpJson);
      quitPid = endpoint?.pid ?? v1Child?.pid;
      v1StartedReady = false;
    } else if (endpoint) {
      stopEventStream();
      if (preserveResponsibilities) {
        const status = await sendV1HttpJson(
          endpoint,
          "GET",
          endpoint.basePath + "/responsibilities/keep-alive",
          undefined,
          { timeout: 1500 }
        ).catch(() => null);
        if (status?.needed === true ||
            (status === null && cachedV1Capabilities?.features.includes("responsibilities"))) {
          v1Child?.unref();
          return;
        }
      }
      await sendV1HttpJson(
        endpoint,
        "POST",
        endpoint.basePath + "/admin/shutdown",
        undefined,
        { timeout: 2000 }
      ).catch(() => {});
    }
  } catch (error) {
    if (cancelAgents || forUpdate) {
      v1ShuttingDown = false;
      throw error;
    }
  }
  stopEventStream();

  // Only force-stop a child this desktop spawned. An explicit quit is durable
  // even if a blocked transport prevents the normal shutdown from draining.
  if (v1Child && v1ChildExitPromise) {
    const childRef = v1Child;
    let timeoutHandle = null;
    await Promise.race([
      v1ChildExitPromise,
      new Promise((resolve) => {
        timeoutHandle = setTimeout(resolve, cancelAgents ? 10000 : 4000);
        if (typeof timeoutHandle.unref === "function") {
          timeoutHandle.unref();
        }
      }),
    ]);
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
    if (v1Child === childRef) {
      try {
        childRef.kill();
      } catch {
        // ignore kill errors
      }
      v1Child = null;
    }
  }

  if (quitPid) {
    try {
      await waitForBackendExit(quitPid);
    } catch (error) {
      v1ShuttingDown = false;
      throw error;
    }
  }
  cachedV1Endpoint = null;
  cachedV1Capabilities = null;
}

module.exports = {
  desktopRoot,
  repoRoot,
  SVG_SAVE_LIMIT,
  MESSAGE_SEND_LIMIT,
  DEFAULT_BODY_LIMIT,
  MAX_RESPONSE_BYTES,
  V1_LARGE_BODY_LIMIT,
  V1_DEFAULT_BODY_LIMIT,
  V1_BINARY_LIMIT,
  getCoordinatorDir,
  getRuntimeDir,
  getBodyLimit,
  readConnection,
  requestBackend,
  abortRequest,
  abortAllRequests,
  ensureBackend,
  reserveBackendRestart,
  releaseBackendRestart,
  shutdownBackend,
  getV1DataDir,
  resolveBackendBinary,
  readV1Connection,
  validateV1Route,
  getV1BodyLimit,
  v1Request,
  v1RequestBinary,
  checkV1Health,
  getBackendCapabilities,
  createSseParserState,
  parseSseChunk,
  startEventStream,
  stopEventStream,
};
