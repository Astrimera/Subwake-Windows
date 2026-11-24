"use strict";

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const desktopRoot = path.resolve(__dirname, "..", "..");
const repoRoot = path.resolve(desktopRoot, "..");

const SVG_SAVE_LIMIT = 36 * 1024 * 1024 + 65536;
const MESSAGE_SEND_LIMIT = 64 * 1024 * 1024;
const DEFAULT_BODY_LIMIT = 65536;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30000;
const RUNTIME_HEALTH_CACHE_MS = 2500;
const ENSURE_TIMEOUT_MS = 35000;
const ENSURE_POLL_INTERVAL_MS = 250;

/** @type {Map<string, import("node:http").ClientRequest>} */
const activeRequests = new Map();
/** @type {Set<string>} */
const pendingAborts = new Set();

let runtimeHealthCache = { href: "", checkedAt: 0 };
/** @type {Promise<{ ok: boolean; status?: string; error?: string }> | null} */
let inFlightEnsure = null;

function getCoordinatorDir() {
  return (
    process.env.CODEY_COORDINATOR_DIR ||
    path.join(desktopRoot, "coordinator-runtime")
  );
}

function getRuntimeDir() {
  return process.env.CODEY_RUNTIME_DIR || path.join(desktopRoot, "runtime");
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
    throw new Error("Invalid CodeY route path");
  }
  const qIdx = routePath.indexOf("?");
  const rawPathname = qIdx === -1 ? routePath : routePath.slice(0, qIdx);
  if (
    !rawPathname.startsWith("/") ||
    rawPathname.startsWith("//") ||
    rawPathname.includes("\\")
  ) {
    throw new Error("Invalid CodeY route path");
  }
  const parsed = new URL(routePath, "http://127.0.0.1");
  if (parsed.origin !== "http://127.0.0.1") {
    throw new Error("Invalid CodeY route target");
  }
  return parsed;
}

async function readConnection(directory) {
  const connectionPath = path.join(directory, "connection.json");
  const raw = await fs.promises.readFile(connectionPath, "utf8");
  const connection = JSON.parse(raw);
  if (!connection || typeof connection !== "object") {
    throw new Error("Invalid CodeY connection file");
  }
  if (connection.runtimeKind !== "rust") {
    throw new Error("Unsupported CodeY runtime kind");
  }
  if (typeof connection.url !== "string" || connection.url.length === 0) {
    throw new Error("Missing CodeY connection URL");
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
    throw new Error("Invalid CodeY coordinator address");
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
            req.destroy(new Error("CodeY response is too large"));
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
              `CodeY request failed (${statusCode})`;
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
      req.destroy(new Error("CodeY coordinator timed out"));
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

async function checkDirectoryHealth(directory, timeout = 1200) {
  const endpoint = await readConnection(directory);
  return checkEndpointHealth(endpoint, timeout);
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
      // Fall back to coordinator-runtime when runtime/connection.json is absent or unhealthy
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
    throw new Error("CodeY request is too large");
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

function locateBinary(envVarName, binaryName) {
  const candidates = [];
  if (process.env[envVarName]) {
    candidates.push(path.resolve(process.env[envVarName]));
  }
  candidates.push(
    path.join(repoRoot, "codex-rs", "target", "release", binaryName),
    path.join(repoRoot, "codex-rs", "target", "debug", binaryName)
  );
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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureBackendInternal() {
  const coordinatorDir = getCoordinatorDir();

  // 1. Check if coordinator is already running or starting
  let existingStatus = null;
  try {
    const health = await checkDirectoryHealth(coordinatorDir, 1500);
    if (health.runtime === "running") {
      return { ok: true, status: "running" };
    }
    if (health.runtime === "starting" || health.runtime === "recovering") {
      existingStatus = health.runtime;
    }
  } catch {
    // Coordinator unreachable; proceed to launch standalone daemon
  }

  let childState = {
    spawnError: null,
    exited: false,
    exitCode: null,
    exitSignal: null,
  };

  // 2. Spawn standalone codey-runtime if not already starting/recovering
  if (!existingStatus) {
    const ext = process.platform === "win32" ? ".exe" : "";
    const runtimeBin = locateBinary("CODEY_RUNTIME_BIN", "codey-runtime" + ext);
    const nativeCli = locateBinary("CODEY_NATIVE_CLI", "codex" + ext);

    if (!runtimeBin) {
      return {
        ok: false,
        status: "missing_binary",
        error:
          "Cannot locate codey-runtime executable (checked CODEY_RUNTIME_BIN, codex-rs/target/release, codex-rs/target/debug).",
      };
    }
    if (!nativeCli) {
      return {
        ok: false,
        status: "missing_binary",
        error:
          "Cannot locate codex executable (checked CODEY_NATIVE_CLI, codex-rs/target/release, codex-rs/target/debug).",
      };
    }

    await fs.promises.mkdir(coordinatorDir, { recursive: true });

    const args = [
      "--standalone",
      "--native",
      nativeCli,
      "--runtime",
      coordinatorDir,
      "--",
      "app-server",
      "-c",
      "features.multi_agent_v2={enabled=true,non_code_mode_only=false}",
      "-c",
      "features.code_mode=true",
      "-c",
      "features.step_model_switching=true",
      "-c",
      "agents.max_depth=2",
    ];

    const cliDir = path.dirname(nativeCli);
    const existingPath = process.env.PATH || process.env.Path || "";
    const env = {
      ...process.env,
      CODEY_RUNTIME_DIR: coordinatorDir,
      CODEY_AGENT_DIR:
        process.env.CODEY_AGENT_DIR || path.join(desktopRoot, "agents"),
      PATH: cliDir + path.delimiter + existingPath,
    };

    const child = spawn(runtimeBin, args, {
      cwd: repoRoot,
      env,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });

    child.on("error", (err) => {
      childState.spawnError = err;
    });

    child.on("exit", (code, signal) => {
      childState.exited = true;
      childState.exitCode = code;
      childState.exitSignal = signal;
    });

    child.unref();
  }

  // 3. Poll /api/health until running or timeout (35s)
  const deadline = Date.now() + ENSURE_TIMEOUT_MS;
  let lastStatus = existingStatus || "starting";

  while (Date.now() < deadline) {
    if (childState.spawnError) {
      return {
        ok: false,
        status: "spawn_error",
        error: `Failed to spawn codey-runtime: ${childState.spawnError.message}`,
      };
    }
    if (
      childState.exited &&
      ((childState.exitCode !== null && childState.exitCode !== 0) ||
        childState.exitSignal)
    ) {
      const detail =
        childState.exitCode !== null
          ? `exit code ${childState.exitCode}`
          : `signal ${childState.exitSignal}`;
      return {
        ok: false,
        status: "exited",
        error: `CodeY runtime terminated early (${detail}). Check ${path.join(coordinatorDir, "service.log")}`,
      };
    }

    try {
      const health = await checkDirectoryHealth(coordinatorDir, 1000);
      lastStatus = health.runtime || lastStatus;
      if (health.runtime === "running") {
        return { ok: true, status: "running" };
      }
      if (health.runtime === "recovery_failed") {
        return {
          ok: false,
          status: "recovery_failed",
          error: `CodeY coordinator entered recovery_failed state. Check ${path.join(coordinatorDir, "service.log")}`,
        };
      }
    } catch {
      // Runtime HTTP listener not ready yet
    }

    await delay(ENSURE_POLL_INTERVAL_MS);
  }

  return {
    ok: false,
    status: lastStatus,
    error: `CodeY coordinator did not become healthy within 35s. Check ${path.join(coordinatorDir, "service.log")}`,
  };
}

function ensureBackend() {
  if (!inFlightEnsure) {
    inFlightEnsure = ensureBackendInternal().finally(() => {
      inFlightEnsure = null;
    });
  }
  return inFlightEnsure;
}

module.exports = {
  desktopRoot,
  repoRoot,
  SVG_SAVE_LIMIT,
  MESSAGE_SEND_LIMIT,
  DEFAULT_BODY_LIMIT,
  MAX_RESPONSE_BYTES,
  getCoordinatorDir,
  getRuntimeDir,
  getBodyLimit,
  readConnection,
  requestBackend,
  abortRequest,
  abortAllRequests,
  ensureBackend,
};
