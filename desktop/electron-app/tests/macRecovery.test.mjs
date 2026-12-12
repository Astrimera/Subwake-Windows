import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { setImmediate as settle } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { AutomationsManager } from "../electron/automationsManager.cjs";
import client from "../electron/coordinatorClient.cjs";
import { extractMentionedLocalPaths, normalizePresentedPathKey, localLinkPath } from "../src/lib/chatFiles.ts";

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), "subwake-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("broken storage is preserved, recovery retries and backs up the prior valid file", async (t) => {
  const cwd = await directory(t);
  const storagePath = join(cwd, "tasks.json");
  const manager = new AutomationsManager({ storagePath });
  const task = { name: "first", prompt: "check", cwd };
  for (const raw of ["{", "{}", "[null]"]) {
    await writeFile(storagePath, raw);
    await assert.rejects(manager.save(task));
    assert.equal(await readFile(storagePath, "utf8"), raw);
  }
  const valid = JSON.stringify([task]);
  await writeFile(storagePath, valid);
  await manager.save({ ...task, name: "second" });
  assert.equal(await readFile(storagePath + ".bak", "utf8"), valid);
  assert.equal((await manager.list()).length, 2);
});

test("an initial write failure rolls back the due time and run record", async (t) => {
  const cwd = await directory(t);
  const manager = new AutomationsManager({ storagePath: join(cwd, "new", "tasks.json") });
  await manager.save({ name: "test", cwd, prompt: "test", enabled: true });
  const item = manager._items[0];
  item.nextRunAt = 1;
  manager._persist = async () => { throw new Error("ENOSPC"); };
  await assert.rejects(manager._executeItem(item, { scheduled: true }), /ENOSPC/);
  assert.equal(item.lastStatus, "idle");
  assert.equal(item.nextRunAt, 1);
  assert.deepEqual(item.runs, []);
  await assert.rejects(manager.runNow(item.id), /ENOSPC/);
});

for (const statusCode of [404, 503]) {
  test("timed out run reconciles once, stays successful on history " + statusCode, async () => {
    let offline = true;
    const requests = [];
    const manager = new AutomationsManager({
      storagePath: "unused", runTimeoutMs: 100, nowFn: () => 200,
      v1Request: async (method, path) => {
        requests.push([method, path]);
        if (offline) throw Object.assign(new Error("offline"), { statusCode: 503 });
        if (path === "/runs/t") return { id: "t", state: "succeeded" };
        throw Object.assign(new Error("history unavailable"), { statusCode });
      },
    });
    manager._persist = async () => {};
    manager._loaded = true;
    const run = { backend: "v1", status: "running", threadId: "chat", turnId: "t", startedAt: 0 };
    const item = { id: "x", lastStatus: "running", runs: [run] };
    manager._items = [item];
    manager._watchV1(item, run);
    await settle();
    assert.match(run.error, /timed out/);
    assert.equal(manager._activeCleanups.size, 0);
    assert.equal((await manager.runNow("x")).ok, false);
    offline = false;
    await manager.tick();
    await settle();
    assert.equal(item.lastStatus, "completed");
    assert.equal(run.error, null);
    assert.equal(manager._activeCleanups.size, 0);
    assert.deepEqual(requests, [["GET", "/runs/t"], ["GET", "/runs/t"], ["GET", "/chats/chat/messages?limit=50"]]);
  });
}

test("local cards support POSIX, preserve case and reject remote paths", () => {
  const file = "/Users/me/文档/Test File.pdf";
  for (const input of ["`" + file + "`", "[[subwake-file:" + file + "]]", "[doc](" + encodeURI(file) + ")",
    "[doc](file://" + encodeURI(file) + ")", "```text\n" + file + "\n```"]) {
    assert.deepEqual(extractMentionedLocalPaths(input), [file]);
  }
  assert.deepEqual(extractMentionedLocalPaths("See /tmp/A.pdf and /tmp/a.pdf."), ["/tmp/A.pdf", "/tmp/a.pdf"]);
  assert.notEqual(normalizePresentedPathKey(file), normalizePresentedPathKey(file.toLowerCase()));
  assert.equal(normalizePresentedPathKey("C:/A.txt"), normalizePresentedPathKey("c:/a.txt"));
  for (const path of ["file://server/a.pdf", "//server/a", "https://server/a", "/%00foo", "/%2Fserver/a"]) {
    assert.equal(localLinkPath(path), null);
  }
});

test("menu and notification wait for the new renderer and drain exactly once", async () => {
  const source = await readFile(new URL("../electron/main.cjs", import.meta.url), "utf8");
  const sent = [];
  const ctx = { mainWindow: null, createMainWindow() {
    ctx.mainWindow = { isDestroyed: () => false, isMinimized: () => false, show() {}, focus() {},
      webContents: { send: (...args) => sent.push(args) } };
  }};
  runInNewContext(source.slice(source.indexOf("const pendingNavigation"), source.indexOf("function formatTrayTooltip")), ctx);
  ctx.emitMenuCommand("open-settings");
  ctx.dispatchNavigation("subwake:notification-click", { sessionId: "chat" });
  assert.deepEqual(sent, []);
  runInNewContext('readyChannels.add("subwake:menu-command"); flushNavigation()', ctx);
  assert.equal(sent.length, 1);
  runInNewContext('readyChannels.add("subwake:notification-click"); flushNavigation(); flushNavigation()', ctx);
  assert.deepEqual(sent, [["subwake:menu-command", "open-settings"], ["subwake:notification-click", { sessionId: "chat" }]]);
});

test("cancelled DMG installation restores backend health and SSE cursor", { timeout: 5000 }, async (t) => {
  const root = await directory(t);
  const previous = process.env.SUBWAKE_DATA_DIR;
  process.env.SUBWAKE_DATA_DIR = root;
  const server = createServer((req, res) => {
    if (req.url.endsWith("/health")) res.end(JSON.stringify({ status: "ready", api_version: 1 }));
    else {
      server.emit("stream", req.headers["last-event-id"]);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": ready\n\n");
    }
  });
  t.after(() => {
    client.stopEventStream();
    server.closeAllConnections();
    server.close();
    if (previous === undefined) delete process.env.SUBWAKE_DATA_DIR;
    else process.env.SUBWAKE_DATA_DIR = previous;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  client.startEventStream({ afterSeq: 42 });
  await client.shutdownBackend({ forUpdate: true });
  assert.equal((await client.ensureBackend()).status, "shutting_down");
  await writeFile(join(root, "connection-v1.json"), JSON.stringify({
    api_version: 1, base_url: "http://127.0.0.1:" + server.address().port + "/api/v1",
    token: "local-test-token-01", pid: process.pid,
  }));
  const stream = once(server, "stream");
  assert.equal((await client.recoverAfterUpdate()).ok, true);
  assert.deepEqual(await stream, ["42"]);
});
