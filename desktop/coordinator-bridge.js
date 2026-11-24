"use strict";

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
let installed = false;

exports.install = function installCoordinatorBridge(electron) {
  if (installed) return;
  installed = true;
  electron.ipcMain.handle("codey:coordinator", async (event, request) => {
    const frame = event.senderFrame;
    if (!frame) throw new Error("CodeY coordinator requires the application view");
    const source = new URL(frame.url);
    if (frame !== event.sender.mainFrame || source.protocol !== "app:" || source.hostname !== "-")
      throw new Error("CodeY coordinator requires the application view");
    const target = new URL(request.path, "http://127.0.0.1");
    if (target.pathname === "/api/model-connections" || target.pathname === "/api/model-connections/chatgpt")
      return require("./startup-login.js").handle(electron, target.pathname, request.body);
    const routes = new Set(["/api/coordinator/state", "/api/coordinator/artifact", "/api/health",
      "/api/coordinator/sessions",
      "/api/coordinator/session", "/api/coordinator/message", "/api/coordinator/settings", "/api/coordinator/reply",
      "/api/coordinator/retry",
      "/api/coordinator/read", "/api/coordinator/summary", "/api/prompt-summary-settings",
      "/api/coordinator/global", "/api/coordinator/media", "/api/coordinator/open",
      "/api/coordinator/svg/read", "/api/coordinator/svg/save",
      "/api/custom-models", "/api/custom-models/connect", "/api/custom-models/remove",
      "/api/custom-models/details", "/api/custom-models/update", "/api/model-preferences",
      "/api/history/search", "/api/history/read", "/api/history/send", "/api/history/reply"]);
    if (!routes.has(target.pathname) && !(target.pathname === "/api/rpc" && request.body?.method === "turn/interrupt"))
      throw new Error("Unsupported CodeY operation");
    const result = await requestCoordinator(target, request.body);
    if (target.pathname === "/api/coordinator/open" ||
        (target.pathname === "/api/coordinator/artifact" && result.mime && result.text === undefined && !result.image_url)) {
      if (!result.path || !path.isAbsolute(result.path)) throw new Error("Invalid attachment path");
      const error = await electron.shell.openPath(result.path);
      if (error) throw new Error(error);
      return { ok: true, opened: true };
    }
    return result;
  });
};

async function requestCoordinator(route, payload, timeout = 30000) {
  const target = new URL(route, "http://127.0.0.1");
  const runtime = process.env.CODEY_RUNTIME_DIR || path.join(__dirname, "runtime");
  const directory = process.env.CODEY_COORDINATOR_DIR || path.join(path.dirname(runtime), "coordinator-runtime");
  const connectionPath = path.join(directory, "connection.json");
  const connection = JSON.parse(fs.readFileSync(connectionPath, "utf8"));
  const address = new URL(connection.url);
  if (address.protocol !== "http:" || address.hostname !== "127.0.0.1" || !address.hash)
    throw new Error("Invalid CodeY coordinator address");
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const limit = target.pathname === "/api/coordinator/svg/save" ? 36 * 1024 * 1024 + 65536 :
    ["/api/coordinator/message", "/api/history/send"].includes(target.pathname) ? 64 * 1024 * 1024 : 65536;
  if (body && Buffer.byteLength(body) > limit) throw new Error("CodeY request is too large");
  const result = await new Promise((resolve, reject) => {
    const rpc = http.request(new URL(target.pathname + target.search, address), {
      method: body === undefined ? "GET" : "POST",
      headers: { "Authorization": "Bearer " + address.hash.slice(1), "Origin": address.origin,
        "Content-Type": "application/json", ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}) },
      timeout,
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > 64 * 1024 * 1024) rpc.destroy(new Error("CodeY response is too large"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (response.statusCode >= 400) reject(new Error(result.error || "CodeY request failed"));
          else resolve(result);
        } catch (error) { reject(error); }
      });
    });
    rpc.on("timeout", () => rpc.destroy(new Error("CodeY coordinator timed out")));
    rpc.on("error", reject);
    rpc.end(body);
  });
  return result;
}

exports.requestCoordinator = requestCoordinator;
