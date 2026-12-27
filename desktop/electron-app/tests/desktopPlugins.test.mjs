import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  AppServerBridge,
  DesktopPluginHost,
  readDesktopComponent,
} = require("../electron/desktopPlugins.cjs");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "subwake-desktop-plugins-"));
}

function writePlugin(root, desktop, extra = {}) {
  fs.mkdirSync(path.join(root, ".codex-plugin"), { recursive: true });
  fs.mkdirSync(path.join(root, "desktop"), { recursive: true });
  fs.writeFileSync(path.join(root, "desktop", "main.cjs"), "module.exports = { activate() { return {}; } };");
  fs.writeFileSync(
    path.join(root, ".codex-plugin", "plugin.json"),
    JSON.stringify({
      name: "overlay",
      version: "1.2.0",
      description: "A Codex plugin with a desktop component",
      interface: { displayName: "Overlay", capabilities: ["Interactive"] },
      ...(desktop === undefined ? {} : { extensions: { subwake: { desktop } } }),
      ...extra,
    })
  );
}

test("reads the desktop component from a Codex plugin manifest", () => {
  const root = tempDir();
  writePlugin(root, { main: "./desktop/main.cjs" });
  const component = readDesktopComponent(root);
  assert.equal(component.name, "overlay");
  assert.equal(component.displayName, "Overlay");
  assert.equal(component.version, "1.2.0");
  assert.equal(component.manifestPath, ".codex-plugin/plugin.json");
  assert.equal(component.main, fs.realpathSync(path.join(root, "desktop", "main.cjs")));
  assert.deepEqual(component.capabilities, ["Interactive"]);
});

test("ignores plugins without a desktop component", () => {
  const root = tempDir();
  writePlugin(root, undefined);
  assert.equal(readDesktopComponent(root), null);
});

test("rejects desktop entries outside the plugin or without ./ paths", () => {
  for (const main of ["../main.cjs", "./../main.cjs", "desktop/main.cjs", "./desktop/main.txt", 7]) {
    const root = tempDir();
    writePlugin(root, { main });
    assert.throws(() => readDesktopComponent(root), /desktop/);
  }
});

function fakeBackend({ runStates = ["running", "succeeded"] } = {}) {
  const calls = [];
  let polls = 0;
  const v1Request = async (method, route, body) => {
    calls.push({ method, route, body });
    if (method === "GET" && route === "/state") return { default_model_id: "model-a", models: [{ id: "model-a" }] };
    if (method === "GET" && route === "/models") {
      return { models: [{ id: "model-a", spec: { name: "Model A", efforts: ["low", "high"] } }] };
    }
    if (method === "POST" && route === "/chats") return { id: "chat-1", title: body.title, created_at: 1000, updated_at: 1000 };
    if (method === "GET" && route === "/chats/chat-1") return { id: "chat-1", title: "Overlay" };
    if (method === "POST" && route === "/chats/chat-1/runs") return { id: "run-1", chat_id: "chat-1", state: "queued" };
    if (method === "GET" && route === "/runs/run-1") {
      const state = runStates[Math.min(polls, runStates.length - 1)];
      polls += 1;
      return { id: "run-1", chat_id: "chat-1", state, error: state === "failed" ? "provider failed" : null };
    }
    if (method === "GET" && route.startsWith("/chats/chat-1/messages")) {
      return {
        messages: [
          { seq: 1, run_id: "run-1", item: { type: "user", text: "hi", files: [] } },
          { seq: 2, run_id: "run-1", item: { type: "assistant", text: "Hello", calls: [] } },
          { seq: 3, run_id: "run-0", item: { type: "assistant", text: "Old", calls: [] } },
        ],
      };
    }
    if (method === "POST" && route === "/runs/run-1/cancel") return { id: "run-1", state: "cancelled" };
    throw new Error(`unexpected ${method} ${route}`);
  };
  return { calls, v1Request };
}

function waitFor(notifications, method) {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      const found = notifications.find((n) => n.method === method);
      if (found) {
        clearInterval(timer);
        resolve(found);
      }
    }, 2);
  });
}

test("maps Codex thread and turn requests onto quick chats and runs", async () => {
  const backend = fakeBackend();
  const uploads = [];
  const bridge = new AppServerBridge({
    v1Request: backend.v1Request,
    uploadLocalFile: async (chatId, file) => {
      uploads.push([chatId, file]);
      return { id: "file-1" };
    },
    title: "Overlay",
    pollIntervalMs: 0,
  });
  const notifications = [];
  bridge.onNotification((n) => notifications.push(n));

  const started = await bridge.request("thread/start", {});
  assert.equal(started.thread.id, "chat-1");
  assert.equal(started.model, "model-a");
  assert.deepEqual(backend.calls.find((c) => c.route === "/chats").body, { title: "Overlay", mode: "quick" });

  const image = path.join(tempDir(), "shot.png");
  const { turn } = await bridge.request("turn/start", {
    threadId: "chat-1",
    input: [
      { type: "text", text: "hi", text_elements: [] },
      { type: "localImage", path: image },
    ],
  });
  assert.equal(turn.id, "run-1");
  assert.equal(turn.status, "inProgress");
  assert.deepEqual(uploads, [["chat-1", image]]);
  const run = backend.calls.find((c) => c.route === "/chats/chat-1/runs").body;
  assert.deepEqual(run.input, { text: "hi", files: ["file-1"] });
  assert.equal(run.model_id, "model-a");

  const completed = await waitFor(notifications, "turn/completed");
  assert.equal(completed.params.turn.status, "completed");
  assert.deepEqual(
    completed.params.turn.items.map((item) => [item.type, item.text]),
    [["agentMessage", "Hello"]]
  );
  assert.deepEqual(
    notifications.map((n) => n.method),
    ["turn/started", "item/completed", "turn/completed"]
  );
});

test("reports failed turns with a Codex turn error", async () => {
  const backend = fakeBackend({ runStates: ["failed"] });
  const bridge = new AppServerBridge({ v1Request: backend.v1Request, pollIntervalMs: 0 });
  const notifications = [];
  bridge.onNotification((n) => notifications.push(n));
  await bridge.request("thread/resume", { threadId: "chat-1" });
  await bridge.request("turn/start", { threadId: "chat-1", input: [{ type: "text", text: "hi" }] });
  const completed = await waitFor(notifications, "turn/completed");
  assert.equal(completed.params.turn.status, "failed");
  assert.equal(completed.params.turn.error.message, "provider failed");
});

test("lists models and interrupts turns", async () => {
  const backend = fakeBackend();
  const bridge = new AppServerBridge({ v1Request: backend.v1Request });
  const models = await bridge.request("model/list", {});
  assert.equal(models.data[0].displayName, "Model A");
  assert.equal(models.data[0].isDefault, true);
  assert.deepEqual(await bridge.request("turn/interrupt", { threadId: "chat-1", turnId: "run-1" }), {});
});

test("rejects methods outside the desktop plugin subset", async () => {
  const bridge = new AppServerBridge({ v1Request: async () => ({}) });
  await assert.rejects(bridge.request("config/value/write", {}), (err) => err.code === -32601);
  await assert.rejects(bridge.request("turn/start", { threadId: "x", input: [{ type: "skill", name: "a", path: "/a" }] }),
    (err) => err.code === -32602);
});

test("runs enabled desktop components from plugin snapshots", async () => {
  const dataDir = tempDir();
  const userData = tempDir();
  const snapshot = path.join(dataDir, "installed-plugins", "package-abc123");
  writePlugin(snapshot, { main: "./desktop/main.cjs" });
  fs.mkdirSync(path.join(dataDir, "installed-plugins", "package-other"), { recursive: true });

  const events = [];
  let context = null;
  const host = new DesktopPluginHost({
    v1Request: async (method, route) => {
      assert.equal(`${method} ${route}`, "GET /extensions");
      return {
        plugins: [
          { id: "builtin", name: "Built in", format: "builtin" },
          { id: "plain", name: "No desktop", snapshot: "package-other" },
          { id: "overlay-id", name: "overlay", snapshot: "package-abc123" },
          { id: "escape", name: "Escape", snapshot: "../outside" },
        ],
      };
    },
    getDataDir: () => dataDir,
    userDataDir: userData,
    requireModule: () => ({
      activate(ctx) {
        context = ctx;
        events.push("activate");
        return {
          getStatus: () => ({ text: "Shown", tone: "done" }),
          getActions: () => [{ id: "show", title: "Show" }, { bad: true }],
          runAction: (id) => events.push(`action:${id}`),
          deactivate: () => events.push("deactivate"),
        };
      },
    }),
  });

  const listed = await host.list();
  assert.deepEqual(listed.map((item) => item.id), ["overlay-id"]);
  assert.equal(listed[0].enabled, false);
  assert.equal(listed[0].active, false);

  const enabled = await host.setEnabled("overlay-id", true);
  assert.equal(enabled.active, true);
  assert.deepEqual(enabled.status, { text: "Shown", tone: "done" });
  assert.deepEqual(enabled.actions, [{ id: "show", title: "Show" }]);
  assert.equal(context.plugin.root, fs.realpathSync(snapshot));
  assert.ok(fs.existsSync(context.plugin.storageDir));
  assert.ok(context.appServer.methods.includes("turn/start"));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(userData, "desktop-plugins.json"), "utf8")), {
    enabled: ["overlay-id"],
  });

  await host.runAction("overlay-id", "show");
  const disabled = await host.setEnabled("overlay-id", false);
  assert.equal(disabled.active, false);
  assert.deepEqual(events, ["activate", "action:show", "deactivate"]);
});

test("records start failures without enabling a broken component twice", async () => {
  const dataDir = tempDir();
  const snapshot = path.join(dataDir, "installed-plugins", "package-broken");
  writePlugin(snapshot, { main: "./desktop/main.cjs" });
  const host = new DesktopPluginHost({
    v1Request: async () => ({ plugins: [{ id: "broken", name: "overlay", snapshot: "package-broken" }] }),
    getDataDir: () => dataDir,
    userDataDir: tempDir(),
    requireModule: () => ({}),
  });
  const result = await host.setEnabled("broken", true);
  assert.equal(result.enabled, true);
  assert.equal(result.active, false);
  assert.match(result.error, /activate/);
});
