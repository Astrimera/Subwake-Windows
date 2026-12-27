import assert from "node:assert/strict";
import { it } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/lib/desktopWorkers.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node",
});
const { desktopBinding, desktopSuggestions, desktopTextValid, desktopPeers, requiresReadOnly, supportsWorkerPlan, isDesktopWorker,
  harnessBinding, harnessTarget, isHarnessWorker, isHarnessApp, desktopLibrary } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const apps = ["chatgpt-desktop", "claude-desktop", "antigravity-desktop"].map((kind) => ({
  kind, default_protocol: "desktop",
  desktop_channels: [1, 2].map((n) => ({ title: "Same title", command: "peer:" + kind + "-" + n })),
}));

for (const app of apps) {
  it(app.kind + " binds an explicit live MCP Apps peer and never forwards CLI fields", () => {
    const form = {
      id: null, kind: app.kind, command: app.desktop_channels[1].command,
      enabled: true, name: " Test ", model: "test", argsText: "--foo", envText: "KEY=value",
    };
    const payload = desktopBinding(form, apps, []);
    assert.deepEqual(payload, {
      name: "Test", kind: app.kind, command: form.command, enabled: true, protocol: "desktop",
      args: [], env: {},
    });
    assert.equal(isDesktopWorker(payload), true);
    assert.equal(desktopBinding({ ...form, command: "" }, apps, []), null);
    assert.equal(desktopBinding(form, [{ ...app, desktop_channels: [app.desktop_channels[0]] }], []), null);
    assert.equal(desktopBinding({ ...form, kind: "claude" }, apps, []), null);
    assert.equal(desktopBinding({ ...form, command: "peer:invented" }, apps, []), null);
    assert.deepEqual(desktopPeers({ ...app, desktop_channels: [{ command: "obsolete:123" }] }), []);
  });
}

it("offers other live peers while reserving a bound channel exclusively for its owner", () => {
  const [app] = apps;
  const [first, second] = app.desktop_channels;
  const worker = {
    id: "original", name: "Desktop", protocol: "desktop", kind: app.kind,
    command: first.command, enabled: false,
  };
  assert.deepEqual(desktopPeers(app, [worker]), [second]);
  assert.deepEqual(desktopPeers(app, [worker], worker.id), [first, second]);
  assert.equal(desktopBinding({ ...worker, id: null }, apps, [worker]), null);
  assert.equal(desktopBinding(worker, apps, [worker]).command, first.command);
  assert.equal(desktopBinding({ ...worker, command: second.command }, apps, [worker]).command, second.command);
  assert.deepEqual(desktopPeers({ ...app, default_protocol: "cli" }), []);
  assert.equal(desktopSuggestions([app], [worker], new Set())[0].command, second.command);
  assert.deepEqual(desktopSuggestions([{ ...app, desktop_channels: [first] }], [worker], new Set()), []);
  assert.equal(isDesktopWorker({ protocol: "cli", kind: "antigravity" }), false);
});

it("distinguishes installed, open and online states without choosing between multiple peers", () => {
  const installed = { ...apps[0], installed: true, available: false, desktop_channels: [] };
  const [offer] = desktopSuggestions([installed], [], new Set());
  assert.equal(offer.state, "installed");
  const closed = new Set([offer.key]);
  assert.deepEqual(desktopSuggestions([installed], [], closed), []);
  assert.deepEqual(desktopSuggestions([{ ...installed, installed: false }], [], new Set()), []);
  const [opened] = desktopSuggestions([{ ...installed, available: true }], [], closed);
  assert.equal(opened.state, "open");
  closed.add(opened.key);
  const changed = desktopSuggestions(apps, [], closed);
  assert.equal(changed.length, 3);
  assert.equal(changed[0].state, "online");
  assert.equal(changed[0].command, undefined);
  assert.deepEqual(desktopSuggestions(apps, [], new Set(changed.map(app => app.key))), []);
});

it("binds only the chosen native entry and keeps card and engine addresses separate", () => {
  for (const app of apps) {
    const id = "00223456-a400-4190-be8f-491ed04d7332";
    const other = "01234567-aabc-4801-933a-234567890001";
    const command = "harness:" + app.kind + ":" + id + (app.kind === "claude-desktop" ? ":" + other : "");
    const picked = { command, title: "Work" };
    const form = { id: null, name: " Title ", kind: app.kind, command, enabled: true, model: "ignored", argsText: "ignored" };
    assert.ok(harnessTarget(app.kind, command));
    for (const invalid of ["harness:" + app.kind + ":../chat", "peer:" + other, command + ":more"]) {
      assert.equal(harnessTarget(app.kind, invalid), false);
    }
    assert.equal(harnessBinding(form, undefined, []), null);
    assert.equal(harnessBinding(form, { ...picked, command: command.replace(id, other) }, []), null);
    assert.equal(harnessBinding(form, { ...picked, missing_transcript: true }, []), null);
    assert.equal(harnessBinding(form, { ...picked, ambiguous_transcript: true }, []), null);
    assert.equal(desktopBinding(form, apps, []), null);
    const saved = harnessBinding(form, picked, []);
    assert.deepEqual(saved, { name: "Title", kind: app.kind, protocol: "desktop", command, enabled: true, args: [], env: {} });
    assert.equal(isHarnessWorker(saved), true);
    assert.equal(isHarnessWorker({ ...saved, protocol: "cli" }), false);
    assert.equal(harnessBinding(form, picked, [{ ...saved, id: "taken" }]), null);
    if (app.kind === "claude-desktop") {
      const alias = { ...saved, id: "old-index", command: command.replace(id, other) };
      assert.equal(harnessBinding(form, picked, [alias]), null);
      assert.deepEqual(harnessBinding({ ...form, id: "old-index" }, picked, [alias]), saved);
      assert.deepEqual(harnessBinding(form, picked, [{ ...alias, command: command.replace(other, id) }]), saved);
    }
    assert.deepEqual(harnessBinding({ ...form, id: "taken" }, picked, [{ ...saved, id: "taken" }]), saved);
  }
});

it("keeps app registration distinct from a single conversation and card discovery", () => {
  for (const app of apps) {
    const w = { kind: app.kind, protocol: "desktop", command: "harness:" + app.kind + ":app" };
    assert.ok(isHarnessApp(w) && isHarnessWorker(w));
    assert.equal(harnessTarget(w.kind, w.command), false);
    assert.equal(isHarnessApp({ ...w, protocol: "cli" }), false);
    assert.equal(isHarnessApp({ ...w, kind: "custom" }), false);
    assert.deepEqual(desktopSuggestions([app], [w], new Set()), []);
  }
});

it("groups desktop projects by id, then directory, without merging same-title conversations", () => {
  const { groups, rows } = desktopLibrary([
    { id: "p", name: "One", roots: ["C:\\Folder"] },
    { id: "q", name: "Two", roots: [] },
    { id: "r", name: "Empty", roots: [] },
  ], [
    { title: "Test", cwd: "c:/folder/" },
    { title: "Test", project_id: "q", cwd: "C:\\Folder" },
    { title: "Test", cwd: "\\\\?\\C:\\Folder" },
    { title: "Test", cwd: "D:\\Other" },
    { title: "Test" },
  ]);
  assert.equal(groups.get("project:p").count, 2);
  assert.equal(groups.get("project:q").count, 1);
  assert.equal(groups.get("project:r").count, 0);
  assert.equal(rows[3].group.name, "Other");
  assert.equal(rows[4].key, "other");
});

it("only permits POST for explicit desktop history and chat actions", () => {
  const { validateV1Route } = createRequire(import.meta.url)("../electron/coordinatorClient.cjs");
  for (const route of ["/acp-workers/worker/desktop-history", "/acp-workers/worker/desktop-chat"]) {
    assert.equal(validateV1Route("POST", route).pathname, route);
    for (const method of ["GET", "PUT", "DELETE"]) assert.throws(() => validateV1Route(method, route));
  }
});

it("permits only GET for desktop status, session discovery and message preview in the Electron bridge", () => {
  const { validateV1Route } = createRequire(import.meta.url)("../electron/coordinatorClient.cjs");
  for (const route of ["/acp-workers/desktop-status", "/acp-workers/worker/desktop-messages",
    ...apps.map(app => "/acp-workers/desktop-sessions/" + app.kind)]) {
    assert.equal(validateV1Route("GET", route).pathname, route);
    for (const method of ["POST", "PUT", "DELETE"]) assert.throws(() => validateV1Route(method, route));
  }
  assert.throws(() => validateV1Route("GET", "/acp-workers/desktop-sessions/other"));
});

it("prevents selection when the current chat requires read-only execution", () => {
  assert.equal(requiresReadOnly({ collaboration_mode: " Plan " }), true);
  assert.equal(requiresReadOnly({ sandbox_mode: "\tREAD_ONLY " }), true);
  assert.equal(requiresReadOnly({ collaboration_mode: "plan" }), true);
  assert.equal(requiresReadOnly({ sandbox_mode: "read_only" }), true);
  assert.equal(requiresReadOnly({ permission_ceiling: { write: "deny" } }), true);
  assert.equal(requiresReadOnly({ collaboration_mode: "default" }), false);
  assert.equal(requiresReadOnly(null), false);
});

it("only offers planning for an enabled CLI with a known read-only capability", () => {
  const cli = { kind: "gemini", enabled: true, protocol: "cli", read_only_supported: true };
  assert.equal(supportsWorkerPlan(cli), true);
  assert.equal(supportsWorkerPlan({ ...cli, protocol: "auto" }), true);
  assert.equal(supportsWorkerPlan({ ...cli, protocol: "auto", kind: "custom" }), false);
  for (const protocol of ["acp", "desktop", "unknown"]) {
    assert.equal(supportsWorkerPlan({ ...cli, protocol }), false);
  }
  assert.equal(supportsWorkerPlan({ ...cli, read_only_supported: false }), false);
  assert.equal(supportsWorkerPlan({ ...cli, read_only_supported: undefined }), false);
  assert.equal(supportsWorkerPlan({ ...cli, enabled: false }), false);
  assert.equal(supportsWorkerPlan(null), false);
});

it("checks UTF-8 bytes and null characters before creating a desktop prompt", () => {
  assert.equal(desktopTextValid(""), true);
  assert.equal(desktopTextValid("中".repeat(5461) + "A"), true);
  assert.equal(desktopTextValid("中".repeat(5462)), false);
  assert.equal(desktopTextValid("a\0b"), false);
});

function renderPanel(t, name) {
  const require = createRequire(import.meta.url);
  const fixture = (ext) => fileURLToPath(new URL("./fixtures/" + (ext === "cjs" ? "desktopWorkers" : name) + "." + ext, import.meta.url));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-peer-panel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  buildSync({
    entryPoints: [fixture("tsx")],
    outfile: path.join(root, "fixture.js"), bundle: true, platform: "browser",
  });
  fs.writeFileSync(path.join(root, "index.html"),
    '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="fixture.css">' +
    '<div id="root"></div><script src="fixture.js"></script>');
  const env = { ...process.env, SUBWAKE_DESKTOP_WORKER_TEST: root };
  delete env.ELECTRON_RUN_AS_NODE;
  const run = spawnSync(require("electron"), [fixture("cjs")], {
    env, windowsHide: true, encoding: "utf8", timeout: 29000,
  });
  const receipt = path.join(root, "result.json");
  assert.ok(fs.existsSync(receipt), run.error?.message || run.stderr);
  const result = JSON.parse(fs.readFileSync(receipt, "utf8"));
  assert.equal(run.status, 0, result.failure || run.stderr);
  assert.deepEqual(result.errors, []);
  return result;
}

it("keeps chat actions fixed, search in the inspector and browser tabs below window controls", { timeout: 35000 }, (t) => {
  assert.equal(renderPanel(t, "inspectorTools").passed, true);
});

it("keeps navigation, selections and project skills scoped to the current view", { timeout: 35000 }, (t) => {
  assert.equal(renderPanel(t, "navigation").passed, true);
});

it("configures, binds, launches and releases MCP App peers through the rendered React panel", { timeout: 35000 }, (t) => {
  const result = renderPanel(t, "desktopWorkers");
  const writes = result.calls.filter(c => c.method === "PUT" || c.path === "/acp-workers" && c.method === "POST");
  assert.deepEqual(writes.map(c => c.method), ["POST", "POST", "POST", "POST", "PUT", "PUT", "PUT"]);
  assert.deepEqual(writes.map(c => c.body), [
    { name: "Claude Desktop", kind: "claude-desktop", command: "harness:claude-desktop:app", protocol: "desktop", args: [], env: {}, enabled: true },
    writes[0].body, // reconnect with a failing library read
    { name: "ChatGPT Desktop · ChatGPT chat 2", kind: "chatgpt-desktop", command: "peer:0-2", protocol: "desktop", args: [], env: {}, enabled: true },
    writes[2].body,
    writes[2].body,
    { enabled: false },
    { enabled: true },
  ]);
  assert.ok(result.calls.some(c => c.method === "GET" && c.path === "/acp-workers/worker/usage"));
  assert.ok(result.calls.some(c => c.method === "DELETE" && c.path === "/acp-workers/worker?confirmation=preview"));
  assert.equal(result.launches.length, 2);
  for (const launch of result.launches) {
    assert.equal(launch.workerId, "worker");
    assert.equal(launch.projectRoot, null);
    assert.ok(!launch.readOnly);
  }
});

it("keeps reconnect and clean reset separate for a direct Codex conversation", { timeout: 35000 }, (t) => {
  const { validateV1Route } = createRequire(import.meta.url)("../electron/coordinatorClient.cjs");
  const url = "/acp-workers/sessions/chat%3Areconnect-test";
  assert.equal(validateV1Route("POST", url).pathname, url);
  assert.throws(() => validateV1Route("PUT", url));
  assert.deepEqual(renderPanel(t, "codexReconnect").methods, ["POST", "DELETE"]);
});
