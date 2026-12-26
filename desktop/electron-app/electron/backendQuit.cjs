"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

// A crashed or older backend may still have recoverable runs on disk. The
// bundled backend consumes this marker before it can schedule any of them.
async function rememberQuit(dataDir) {
  try {
    await fs.access(path.join(dataDir, "subwake.sqlite3"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    try {
      await fs.access(path.join(dataDir, "codey.sqlite3"));
    } catch (legacyError) {
      if (legacyError.code === "ENOENT") return;
      throw legacyError;
    }
  }
  const marker = await fs.open(path.join(dataDir, "cancel-agents-on-quit"), "a", 0o600);
  try {
    await marker.sync();
  } finally {
    await marker.close();
  }
}

async function requestAgentQuit(dataDir, endpoint, send) {
  if (!endpoint) return rememberQuit(dataDir);
  const post = (route) =>
    send(endpoint, "POST", endpoint.basePath + route, undefined, { timeout: 10000 });
  try {
    await post("/admin/quit");
  } catch (error) {
    if (error.statusCode === 404) {
      await rememberQuit(dataDir);
      await post("/admin/shutdown");
    } else if (
      ["ECONNREFUSED", "ECONNRESET"].includes(error.code) && !isProcessRunning(endpoint.pid)
    ) {
      await rememberQuit(dataDir);
    } else {
      throw error;
    }
  }
}

async function waitForBackendExit(pid) {
  const until = Date.now() + 10000;
  while (isProcessRunning(pid)) {
    if (Date.now() >= until) throw new Error("Timed out waiting for the Subwake backend to exit.");
    await delay(100);
  }
}

module.exports = { isProcessRunning, requestAgentQuit, waitForBackendExit };
