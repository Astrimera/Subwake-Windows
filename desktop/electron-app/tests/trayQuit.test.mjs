import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import quit from "../electron/backendQuit.cjs";

const endpoint = { basePath: "/api/v1", pid: process.pid };

test("tray quit uses the explicit cancellation route on an attached backend", async () => {
  const calls = [];
  await quit.requestAgentQuit(undefined, endpoint, async (_endpoint, method, route) => {
    calls.push([method, route]);
    return { ok: true };
  });
  assert.deepEqual(calls, [["POST", "/api/v1/admin/quit"]]);
});

test("an older backend receives shutdown after the desktop persists the quit intent", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "subwake-quit-test-"));
  const database = path.join(dir, "subwake.sqlite3");
  const marker = path.join(dir, "cancel-agents-on-quit");
  try {
    await fs.writeFile(database, "");
    const calls = [];
    await quit.requestAgentQuit(dir, endpoint, async (_endpoint, _method, route) => {
      calls.push(route);
      if (route.endsWith("/quit")) {
        throw Object.assign(new Error("Unsupported route"), { statusCode: 404 });
      }
      assert.ok((await fs.stat(marker)).isFile());
      return { ok: true };
    });
    assert.deepEqual(calls, ["/api/v1/admin/quit", "/api/v1/admin/shutdown"]);
  } finally {
    await fs.rm(marker, { force: true });
    await fs.rm(database, { force: true });
    await fs.rmdir(dir);
  }
});

test("a rejected quit is surfaced instead of detaching the backend", async () => {
  const error = Object.assign(new Error("Unauthorized"), { statusCode: 401 });
  await assert.rejects(quit.requestAgentQuit(undefined, endpoint, async () => { throw error; }), error);
});
