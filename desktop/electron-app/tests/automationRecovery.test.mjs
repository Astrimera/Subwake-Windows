import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import vm from "node:vm";
import { AutomationsManager } from "../electron/automationsManager.cjs";

async function fixture(t, overrides = {}) {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "sw-schedule-")));
  const storagePath = path.join(root, "automations.json");
  const notifications = [], updates = [], launches = [];
  const clock = { now: 1_800_000_000_000 };
  const options = {
    storagePath, nowFn: () => clock.now,
    onNotify: value => notifications.push(value),
    onUpdate: value => updates.push(value),
    nativeClient: {
      async request(method, params) {
        if (method === "thread/start") return { id: "thread" };
        launches.push(params.input[0].text);
        return { id: "turn" };
      },
    },
    ...overrides,
  };
  const manager = new AutomationsManager(options);
  t.after(async () => {
    manager.stop();
    await manager._persistChain.catch(() => {});
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const save = name => manager.save({
    name, cwd: root, prompt: name, schedule: { type: "interval", minutes: 1 },
  });
  const disk = async () => JSON.parse(await fs.promises.readFile(storagePath, "utf8"));
  return { root, storagePath, options, manager, save, disk, clock, launches, updates, notifications };
}

async function waitUntil(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail("Timed out waiting for the mock automation");
    await delay(10);
  }
}

async function v1Fixture(t, state, onSubmit) {
  const { root, ...ctx } = await fixture(t, {
    async v1Request(method, route) {
      if (route === "/projects") return { projects: [{ id: "project", root }] };
      if (route === "/capabilities") return {};
      if (route === "/chats") return { id: "quick" };
      if (route === "/chats/quick/runs") {
        await onSubmit();
        return { id: "auto-run" };
      }
      if (route === "/runs/auto-run") return { state, id: "auto-run", error: state === "failed" ? "error" : null };
      if (route.startsWith("/chats/quick/messages")) return { messages: [] };
      throw new Error(`Unexpected ${method} ${route}`);
    },
  });
  return { root, ...ctx };
}

test("a partial ENOSPC write leaves no running flag or lost due time in a concurrent start", async t => {
  const { root, manager, clock, save, launches, notifications, updates, disk } = await fixture(t);
  await save("other");
  const first = await save("retry");
  clock.now = first.nextRunAt;
  const write = fs.promises.writeFile;
  let failures = 0;
  t.mock.method(fs.promises, "writeFile", async (file, text, encoding) => {
    if (path.dirname(file) === root && JSON.parse(text)[0].lastStatus === "running" && failures < 2) {
      failures++;
      await write(file, "[");
      throw Object.assign(new Error("full"), { code: "ENOSPC" });
    }
    return write(file, text, encoding);
  });
  await Promise.all([manager.tick(), manager.tick()]);
  await waitUntil(() => updates.some(items => items[1]?.runs[0]?.turnId === "turn"));
  assert.deepEqual(launches, ["other"]);
  assert.equal(failures, 1);
  assert.deepEqual((await manager.list())[0], first);
  assert.deepEqual((await disk())[0], first);
  assert.deepEqual(await fs.promises.readdir(root), ["automations.json"]);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].body, /disk space/i);
  clock.now += 30_000;
  await manager.tick();
  await manager._persistChain;
  assert.equal(failures, 2);
  assert.equal(notifications.length, 1);
  clock.now += 30_000;
  await manager.tick();
  await manager._persistChain;
  assert.deepEqual((await manager.list())[0], first);
  clock.now += 30_000;
  await manager.tick();
  await waitUntil(() => updates.some(items => items[0].runs[0]?.turnId === "turn"));
  assert.deepEqual(launches, ["other", "retry"]);
  const [retried] = await disk();
  assert.equal(retried.runs.length, 1);
  assert.equal(retried.nextRunAt, clock.now + 60_000);
});

test("a failed replacement preserves the previous file and manual retry can bypass backoff", async t => {
  const { manager, root, clock, save, launches, storagePath, disk } = await fixture(t);
  const item = await save("retry");
  clock.now = item.nextRunAt;
  const rename = fs.promises.rename;
  const blocked = t.mock.method(fs.promises, "rename", async (from, to) => {
    if (to === storagePath) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return rename(from, to);
  });
  await manager.tick();
  await manager._persistChain;
  await assert.rejects(manager.save({ ...item, name: "changed" }), /locked/);
  await assert.rejects(manager.setEnabled(item.id, false), /locked/);
  await assert.rejects(manager.remove(item.id), /locked/);
  assert.equal((await manager.runNow(item.id)).ok, false);
  assert.deepEqual(await manager.list(), [item]);
  assert.deepEqual(await disk(), [item]);
  assert.deepEqual(await fs.promises.readdir(root), ["automations.json"]);
  assert.deepEqual(launches, []);
  blocked.mock.restore();
  const results = await Promise.all([manager.runNow(item.id), manager.runNow(item.id)]);
  assert.deepEqual(results.map(r => r.ok), [true, false]);
  assert.deepEqual(launches, ["retry"]);
});

test("a failed input checkpoint never turns into a submission with no durable request ID", async t => {
  let submissions = 0;
  const { root, manager, save, disk } = await v1Fixture(t, "succeeded", () => submissions++);
  const item = await save("scheduled");
  const write = fs.promises.writeFile;
  t.mock.method(fs.promises, "writeFile", async (file, text, encoding) => {
    if (path.dirname(file) === root && JSON.parse(text)[0].runs[0]?.pendingInput) {
      throw Object.assign(new Error("full"), { code: "ENOSPC" });
    }
    return write(file, text, encoding);
  });
  const result = await manager.runNow(item.id);
  assert.equal(result.ok, false);
  assert.match(result.error, /No run was submitted/);
  assert.equal(submissions, 0);
  assert.equal((await disk())[0].lastStatus, "failed");
});

test("a transient file lock during acknowledgment retries only the atomic replacement", async t => {
  let submissions = 0;
  const { manager, save, storagePath, disk, notifications } =
    await v1Fixture(t, "running", () => submissions++);
  const item = await save("scheduled");
  const rename = fs.promises.rename;
  let attempts = 0;
  t.mock.method(fs.promises, "rename", async (from, to) => {
    if (to === storagePath && submissions && ++attempts <= 2) {
      throw Object.assign(new Error("busy"), { code: "EPERM" });
    }
    return rename(from, to);
  });
  assert.ok((await manager.runNow(item.id)).ok);
  const [saved] = await disk();
  assert.equal(attempts, 3);
  assert.equal(saved.runs[0].turnId, "auto-run");
  assert.equal(saved.runs[0].pendingInput, undefined);
  assert.equal(submissions, 1);
  assert.deepEqual(notifications, []);
});

test("failed acknowledgment and terminal writes retry persistence without repeating a submitted run", async t => {
  let submissions = 0;
  const { root, manager, clock, save, notifications, updates, disk } =
    await v1Fixture(t, "succeeded", () => submissions++);
  const item = await save("scheduled");
  await manager.setEnabled(item.id, false);
  const write = fs.promises.writeFile;
  const blocked = t.mock.method(fs.promises, "writeFile", async (file, text, encoding) => {
    if (path.dirname(file) === root && JSON.parse(text)[0].runs[0]?.turnId) {
      throw Object.assign(new Error("full"), { code: "ENOSPC" });
    }
    return write(file, text, encoding);
  });
  assert.ok((await manager.runNow(item.id)).ok);
  await waitUntil(() => updates.some(items => items[0].lastStatus === "completed"));
  assert.equal((await disk())[0].runs[0].pendingInput, item.prompt);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].body, /progress/i);
  blocked.mock.restore();
  clock.now += 60_000;
  await manager.tick();
  await manager._persistChain;
  const [saved] = await disk();
  assert.equal(saved.runs.length, 1);
  assert.equal(saved.runs[0].status, "completed");
  assert.equal(notifications.filter(n => n.title === item.name).length, 1);
  assert.equal(submissions, 1);
});

// Drive the real sandbox preload and main handler without displaying a notification.
function renderer(manager, notifications) {
  const main = fs.readFileSync(new URL("../electron/main.cjs", import.meta.url), "utf8");
  const preload = fs.readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8");
  const handlers = new Map();
  let bridge;
  const ipc = main.slice(main.indexOf('ipcMain.handle("subwake:notify"'), main.indexOf('ipcMain.handle("subwake:git-status"'));
  vm.runInNewContext(ipc, {
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    assertTrustedSender() {}, getAutomationsManager: () => manager,
    showDesktopNotification: payload => { notifications.push(payload); return { ok: true }; },
  });
  vm.runInNewContext(preload, { require: () => ({
    contextBridge: { exposeInMainWorld: (_key, value) => { bridge = value; } },
    ipcRenderer: { invoke: (channel, payload) => handlers.get(channel)({}, payload) },
  }) });
  return bridge;
}

for (const state of ["succeeded", "failed"]) {
  test("the main process owns " + state + " notifications before POST acknowledgment and after replay", async t => {
    const terminal = { terminalRunId: "auto-run", sessionId: "quick", page: "subwake", title: "generic" };
    const { manager, save, notifications, options } =
      await v1Fixture(t, state, () => bridge.sendNotification(terminal));
    const bridge = renderer(manager, notifications);
    const item = await save("automation");
    assert.ok((await manager.runNow(item.id)).ok);
    await bridge.sendNotification(terminal);
    await waitUntil(() => notifications.some(n => n.title === item.name));
    const reconnected = renderer(new AutomationsManager(options), notifications);
    await reconnected.sendNotification(terminal);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].urgent, state === "failed");
    await reconnected.sendNotification({ ...terminal, terminalRunId: "manual" });
    await reconnected.sendNotification({ sessionId: "quick", title: "approval" });
    assert.deepEqual(notifications.map(n => n.title), ["automation", "generic", "approval"]);
  });
}
