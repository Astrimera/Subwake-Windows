import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [, , bundle] = process.argv;
if (process.platform !== "darwin" || !bundle) throw new Error("Usage: node smoke-macos.mjs <Subwake.app>");
const binary = resolve(bundle, "Contents", "MacOS", "subwake-backend");
const state = await mkdtemp(join(tmpdir(), "subwake-macos-smoke-"));
let child;
let exited;

async function request(connection, route, method = "GET", body) {
  const response = await fetch(connection.base_url + route, {
    method,
    headers: { Authorization: "Bearer " + connection.token, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  assert.ok(response.ok, method + " " + route + " returned " + response.status);
  return response.json();
}

async function start() {
  child = spawn(binary, ["--data-dir", state, "--bind", "127.0.0.1:0"], { stdio: "inherit" });
  exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code));
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    const candidate = await Promise.race([
      exited.then((code) => { throw new Error("Backend exited before startup with code " + code); }),
      delay(100).then(async () => {
        try {
          return JSON.parse(await readFile(join(state, "connection-v1.json"), "utf8"));
        } catch (error) {
          if (error.code === "ENOENT") return null;
          throw error;
        }
      }),
    ]);
    if (candidate?.pid === child.pid) return candidate;
  }
  throw new Error("Backend did not report a new connection");
}

async function stop(connection) {
  await request(connection, "/admin/shutdown-for-update", "POST");
  assert.equal(await Promise.race([exited, delay(10000, "timed out", { ref: false })]), 0);
}

try {
  const first = await start();
  const capabilities = await request(first, "/capabilities");
  for (const feature of ["quick_chat", "responsibilities", "chatgpt_auth", "mcp_oauth"]) {
    assert.ok(capabilities.features.includes(feature), "Missing capability " + feature);
  }
  assert.ok(!capabilities.features.includes("computer_use_ultra"));
  const title = "macOS packaged restart check";
  const chat = await request(first, "/chats", "POST", { mode: "quick", title });
  assert.ok(chat.id);
  await stop(first);
  const second = await start();
  assert.equal((await request(second, "/chats/" + chat.id)).title, title);
  await stop(second);
  console.log("Packaged macOS backend started, advertised its capabilities, and reopened the saved chat.");
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await exited.catch(() => {});
  }
  await rm(state, { recursive: true, force: true });
}
