"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

function integration(environment = {}) {
  const context = { console: { info() {} }, URLSearchParams, ...environment };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "codey-dot.js"), "utf8"), context);
  return context.CodeYDot;
}

test("historical search merges background matches without duplicates and keeps recent results first", () => {
  const ui = integration();
  const first = { thread: { id: "a", updatedAt: 1 }, snippet: "title" };
  const updated = { thread: { id: "a", updatedAt: 3 }, snippet: "body" };
  const second = { thread: { id: "b", updatedAt: 2 }, snippet: "body" };
  const result = ui.mergeHistoryResults([first], [updated, second]);
  assert.equal(result.length, 2);
  assert.equal(result[0].thread.id, "a");
  assert.equal(result[0].snippet, "body");
  assert.equal(result[1].thread.id, "b");
});

test("local deliverable links render as cards without raw path markup", () => {
  const ui = integration();
  assert.equal(ui.messageDisplayText("See [report](<F:/work/report (1).pdf>)"), "See report");
  assert.equal(ui.messageDisplayText("![figure](F:/work/figure.png)"), "");
  assert.equal(ui.messageDisplayText("[source](https://example.test/a)"), "[source](https://example.test/a)");
  assert.equal(ui.messageDisplayText("[[qq-image:F:/work/image.png]]"), "");
});

test("coordinator patches preserve existing replies and reset on a session or backend change", () => {
  const ui = integration();
  const previous = { selected: "a", models: ["model"], messages: [{ id: "u", text: "question", created: 1 }, { id: "r", text: "part", created: 2 }] };
  const merged = ui.mergeCoordinatorState(previous, { selected: "a", full: false,
    messages: [{ id: "r", text: "complete", created: 2 }] });
  assert.equal(merged.messages.length, 2);
  assert.equal(merged.messages[0].text, "question");
  assert.equal(merged.messages[1].text, "complete");
  assert.equal(merged.models, previous.models);
  assert.equal(ui.mergeCoordinatorState(merged, { selected: "a", full: false, messages: [] }).messages.length, 2);
  assert.equal(ui.mergeCoordinatorState(merged, { selected: "b", full: false, messages: [] }).messages.length, 0);
  assert.equal(ui.mergeCoordinatorState(merged, { selected: "a", full: true, messages: [] }).messages.length, 0);
});

test("reply activity exposes model reconnects and silent turns", () => {
  const ui = integration();
  const view = { selected: "s", runtime: "running", sessions: [{ id: "s", status: "model" }],
    inbox: [], requests: [], activity: { retrying: true, retries: 2 } };
  assert.match(ui.replyActivity(view), /正在重试.*2/);
  view.activity = { stalled: true, silent_seconds: 90 };
  assert.match(ui.replyActivity(view), /90 秒/);
  view.inbox = [{ status: "uncertain" }];
  assert.match(ui.replyActivity(view), /核对消息送达/);
  view.sessions[0].status = "interrupted";
  view.inbox = [];
  view.activity = {};
  assert.equal(ui.replyActivity(view), null);
});

test("selected historical conversation sends exact native input and model settings through its own endpoint", async () => {
  const calls = [];
  const ui = integration({ localStorage: { getItem: () => "", setItem() {} },
    crypto: { randomUUID: () => "11111111-1111-4111-8111-111111111111" },
    window: { codeyBridge: { request: async (request) => { calls.push(request); return { status: "delivered" }; } } } });
  const target = { id: "target-thread", cwd: "F:\\target", name: "Original conversation" };
  let values = [null, "session", "", "threads", "F:\\codey", null, false];
  let index = 0;
  const React = { createElement: (type, props, ...children) => ({ type, props, children }),
    lazy: () => "native-lazy", useMemo: (create) => create(), useEffect() {}, useRef: (value) => ({ current: value }),
    useState: (initial) => {
      const slot = index++;
      return [slot in values ? values[slot] : initial, (value) => { values[slot] = value; }];
    }, Suspense: "suspense", Fragment: "fragment" };
  const modules = { zd8w: React, ygO2: { $: "native-button" }, JNtf: { lG: "native-dialog" },
    LGSs: { C: "native-room" }, zTeN: { gh: () => ({ value: {} }), Ui: "provider" },
    Oj9r: { GD: "route-scope" }, Sd8U: { PR: "composer-scope" }, B8Ce: { J: "native-markdown" } };
  const nativeRequire = (name) => modules[name];
  nativeRequire.e = async () => {};
  function find(node, predicate) {
    if (!node || typeof node !== "object") return null;
    if (predicate(node)) return node;
    for (const child of (node.children || []).flat(Infinity)) {
      const result = find(child, predicate);
      if (result) return result;
    }
    return null;
  }
  const page = ui.Page({ nativeRequire }).type();
  const panel = find(page, (node) => node.type?.name === "HistoryPanel");
  assert.ok(panel);
  values = ["", "", false, null, target, { turns: [], requests: [] }, [], undefined, "", false, null];
  index = 0;
  const rendered = panel.type(panel.props);
  const composer = find(rendered, (node) => node.props?.onSubmit && node.props?.session?.thread_id === target.id);
  assert.equal(composer.props.placeholderText, "发消息到原对话…");
  const input = [{ type: "text", text: "Exact user text\n@file", text_elements: [{ placeholder: "@file" }] }];
  const result = await composer.props.onSubmit({ prompt: input[0].text }, { input }, { model: "chosen", effort: "high", cwd: target.cwd });
  assert.equal(result.messageResult.status, "accepted");
  assert.equal(calls[0].path, "/api/history/send");
  assert.equal(calls[0].body.thread_id, target.id);
  assert.equal(calls[0].body.text, input[0].text);
  assert.equal(calls[0].body.model, "chosen");
  assert.equal(calls[0].body.effort, "high");
  assert.equal(JSON.stringify(calls[0].body.context.input), JSON.stringify(input));
  target.canAcceptDirectInput = false;
  index = 0;
  const readOnly = panel.type(panel.props);
  assert.equal(find(readOnly, (node) => node.props?.onSubmit && node.props?.session?.thread_id === target.id), null);
});

test("reply activity follows execution, queue, pause, approval and failure states", () => {
  const ui = integration();
  const session = { id: "session", status: "model" };
  const view = { selected: session.id, sessions: [session], runtime: "running", inbox: [], requests: [] };
  assert.equal(ui.replyActivity(view), "正在思考");
  session.status = "tool";
  assert.equal(ui.replyActivity(view), "正在执行");
  session.status = "waiting_agents";
  assert.equal(ui.replyActivity(view), "等待执行代理");
  for (const status of ["completed", "interrupted", "failed", "idle", "waiting_user"]) {
    session.status = status;
    assert.equal(ui.replyActivity(view), null);
  }
  view.inbox.push({ status: "queued" });
  session.status = "completed";
  assert.equal(ui.replyActivity(view), "等待回复");
  for (const change of [{ paused: true }, { error: "request failed" }, { status: "waiting_user" }]) {
    const previous = { ...session };
    Object.assign(session, change);
    assert.equal(ui.replyActivity(view), null);
    Object.keys(session).forEach((key) => delete session[key]);
    Object.assign(session, previous);
  }
  view.requests.push({ id: "approval" });
  assert.equal(ui.replyActivity(view), null);
  view.requests = [];
  view.runtime = "recovering";
  assert.equal(ui.replyActivity(view), null);
  assert.equal(ui.replyActivity(null), null);
});

test("native reply bubble switches from waiting to streaming and clears on completion", () => {
  const ui = integration({ localStorage: { getItem: () => "session" } });
  const session = { id: "session", thread_id: "root", status: "model", created: 1 };
  const view = { selected: session.id, sessions: [session], runtime: "running", messages: [], agents: [], tasks: [], requests: [], inbox: [] };
  let hookIndex;
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    lazy: () => "lazy", useRef: (value) => ({ current: value }), useEffect() {},
    useMemo: (fn) => fn(), useState: (initial) => [hookIndex++ === 0 ? view :
      typeof initial === "function" ? initial() : initial, () => {}],
    Fragment: "fragment", Suspense: "suspense",
  };
  const modules = { zd8w: React, ygO2: { $: "button" }, JNtf: { lG: "dialog" },
    LGSs: { C: "native-messaging" }, zTeN: { gh: () => ({ value: {} }), Ui: "scope" },
    Oj9r: { GD: "route" }, Sd8U: { PR: "composer" }, B8Ce: { J: "native-rich-text" } };
  const nativeRequire = (name) => modules[name];
  function find(node, type) {
    if (!node || typeof node !== "object") return null;
    if (node.type === type) return node;
    return (node.children || []).flat(Infinity).map((child) => find(child, type)).find(Boolean);
  }
  function render() {
    hookIndex = 0;
    return find(ui.Page({ nativeRequire }).type(), "native-messaging").props;
  }
  let room = render();
  assert.equal(room.initialMessages.length, 1);
  const waiting = room.renderMessageText(room.initialMessages[0], room.initialMessages[0].text);
  assert.equal(waiting.type(waiting.props).props.role, "status");
  view.messages = [{ id: "partial", role: "assistant", text: "Working", status: "streaming", created: 2,
    attachments: [{ index: 0, name: "result.png", kind: "image" }] }];
  room = render();
  assert.equal(room.initialMessages.length, 1);
  const streaming = room.renderMessageText(room.initialMessages[0], "Working");
  assert.equal(find(streaming, "native-rich-text").props.text, "Working");
  const attachments = streaming.children[0].children[1];
  const attachmentTree = attachments.type(attachments.props);
  assert.equal(attachmentTree.children[0][0].props.attachment.name, "result.png");
  assert.equal(streaming.children[1].type(streaming.children[1].props).props["aria-label"], "正在回复");
  session.status = "completed";
  room = render();
  assert.equal(room.initialMessages.length, 1);
  assert.equal(room.renderMessageText(room.initialMessages[0], "Working").children[1], null);
  view.messages.push({ id: "next-user", role: "user", text: "Continue", status: "queued", created: 3 });
  view.inbox.push({ status: "queued" });
  room = render();
  assert.equal(room.initialMessages.length, 3);
  assert.equal(room.initialMessages.at(-1).text, "等待回复");
});

test("CodeY navigation is directly after Dot and uses the current window", () => {
  const ui = integration();
  const navigated = [];
  const items = [{ id: "home" }, { id: "dot", icon: "native-icon", isCurrentDestination: true }, { id: "other" }];
  const result = ui.destinations(items, (url) => navigated.push(url), { pathname: "/dots/home", search: "?codey=1" }, "dot");
  assert.equal(result[2].label, "Your Codey");
  assert.equal(result[2].icon, "native-icon");
  assert.equal(result[1].isCurrentDestination, false);
  assert.equal(result[2].isCurrentDestination, true);
  result[2].onSelect();
  assert.deepEqual(navigated, ["/dots/home?codey=1"]);
  assert.equal(items[1].isCurrentDestination, true);
});

test("CodeY has its own rail destination and stays out of Explore", () => {
  const ui = integration();
  const codey = { id: "codey:coordinator" };
  const dot = { id: "dot" };
  const result = ui.classify({ standalonePrimaryDestinations: [dot, codey], exploreDestinations: [codey, dot] }, [dot, codey]);
  assert.equal(result.standalonePrimaryDestinations.length, 2);
  assert.equal(result.standalonePrimaryDestinations[1].id, "codey:coordinator");
  assert.equal(result.exploreDestinations.length, 1);
});

test("CodeY sidebar groups pinned and recent chats by normalized project path", () => {
  const ui = integration();
  const groups = ui.groupSessions([
    { id: "old", cwd: "F:\\Project", pinned: false, created: 1, updated: 1 },
    { id: "pinned", cwd: "f:/project/", pinned: true, created: 2, updated: 4 },
    { id: "new", cwd: "F:\\Other", pinned: false, created: 3, updated: 3 },
    { id: "nested", cwd: "F:\\Project\\src", pinned: false, created: 2, updated: 2 },
    { id: "loose", cwd: "\\\\?\\F:\\runtime\\loose-workspace\\", pinned: false, created: 5, updated: 5 },
    { id: "global", cwd: "F:\\internal", scope: "global", created: 4, updated: 4 },
  ], { projects: [{ projectId: "p1", label: "Project", roots: ["F:\\Project"] }, { projectId: "empty", label: "Empty", roots: ["F:\\Empty"] }],
    looseRoots: ["F:/runtime/loose-workspace"] });
  assert.equal(groups.pinned.map((item) => item.id).join(","), "pinned");
  assert.equal(groups.loose.map((item) => item.id).join(","), "loose");
  assert.equal(groups.projects.map((item) => item.id).join(","), "project:p1,project:empty,dir:f:/other");
  assert.equal(groups.projects[0].sessions.map((item) => item.id).join(","), "nested,old", "subfolders belong to their project; pinned chats are listed once");
  assert.equal(groups.projects[1].sessions.length, 0, "a project without chats still shows");
  assert.equal(groups.projects[2].label, "Other");
  const plain = ui.groupSessions([{ id: "a", cwd: "F:\\A", created: 1 }]);
  assert.equal(plain.projects.length, 1);
  assert.equal(plain.loose.length, 0);
});

test("new chats start from the sidebar target, and loose chats stay outside projects", () => {
  const store = {};
  const ui = integration({ localStorage: { getItem: (key) => store[key] ?? null, setItem: (key, value) => { store[key] = value; } } });
  assert.equal(ui.readDraftTarget().kind, "loose");
  ui.startChat({ kind: "project", projectId: "p1", cwd: "F:\\Work\\App" });
  assert.equal(store["codey-dot-session"], "new");
  const target = ui.readDraftTarget();
  assert.equal(target.kind, "project");
  assert.equal(target.projectId, "p1");
  assert.equal(target.label, "App");
  ui.startChat({ kind: "loose" });
  assert.equal(ui.readDraftTarget().kind, "loose");
  store["codey-dot-target"] = "not json";
  assert.equal(ui.readDraftTarget().kind, "loose");
});

test("CodeY sidebar reuses native section, row, menu and content provider", async () => {
  const calls = [], writes = [];
  const session = { id: "chat", title: "Task", cwd: "F:\\project", created: 1, updated: 2, pinned: false,
    status: "tool", running: true, unread_count: 3 };
  const values = ["chat", { sessions: [session] }, "", "", {}, null, ""];
  let slot = 0;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children }, children }),
    Component: class {},
    cloneElement: (element, props, ...children) => ({ ...element, props: { ...element.props, ...props, children }, children }),
    Children: { toArray: (children) => children },
    lazy: () => "lazy", useEffect() {}, Fragment: "fragment", useRef: (value) => ({ current: value }),
    useState: (initial) => { const index = slot++; return [index in values ? values[index] : typeof initial === "function" ? initial() : initial,
      (value) => { values[index] = typeof value === "function" ? value(values[index]) : value; }]; },
  };
  const modules = { zd8w: React, ygO2: { $: "button" }, JNtf: { lG: "dialog" }, D8ee: { s: "native-section" },
    b5fQ: { jl: "native-row" }, rmk3: { t: "native-context-menu" }, V5ob: { c6: "native-menu" }, Qgfj: { zR: (value) => value } };
  const nativeRequire = (name) => modules[name];
  const ui = integration({ localStorage: { getItem: () => "chat", setItem: (...args) => writes.push(args) },
    window: { codeyBridge: { request: async (request) => { calls.push(request); return { ok: true }; } } } });
  const panel = React.createElement("native-panel", {}, React.createElement("resize"), React.createElement("native-provider", {}, "old-content"));
  ui.destinations([{ id: "dot" }], () => {}, { pathname: "/dots/home", search: "?codey=1" }, "dot", nativeRequire);
  const adapted = ui.sidebar(null, { items: [{ id: "codey:coordinator", isCurrentDestination: true }], panel });
  assert.equal(adapted.type, "native-panel");
  assert.equal(adapted.children[0].type, "resize");
  assert.equal(adapted.children[1].type, "native-provider");
  const tree = adapted.children[1].children[0].children[0].type();
  function nodes(value, type) {
    if (!value || typeof value !== "object") return [];
    return [...(value.type === type ? [value] : []), ...(value.children || []).flat(Infinity).flatMap((child) => nodes(child, type))];
  }
  assert.equal(nodes(tree, "native-section").map((node) => node.props.label).join(","), "项目");
  assert.equal(JSON.stringify(nodes(tree, "native-row").filter((node) => node.props["data-codey-action"]).map((node) => node.props.label)),
    JSON.stringify(["新对话", "新建项目", "搜索", "历史对话", "模型与连接"]));
  const project = nodes(tree, "native-row").find((node) => node.props["data-codey-project"]);
  assert.equal(project.props.label, "project");
  const newInProject = project.props.interactiveTrailing;
  assert.match(newInProject.props["aria-label"], /在 project 中新建对话/);
  newInProject.props.onClick({ stopPropagation() {} });
  const savedTarget = JSON.parse(writes.find((entry) => entry[0] === "codey-dot-target")[1]);
  assert.equal(savedTarget.kind, "project");
  assert.equal(savedTarget.cwd, "F:\\project");
  assert.equal(writes.at(-1)[0], "codey-dot-session");
  assert.equal(writes.at(-1)[1], "new");
  const row = nodes(tree, "native-row").find((node) => node.props["data-codey-session"] === "chat");
  assert.equal(row.props.isActive, true);
  assert.match(row.props.title, /运行中.*3 条新消息/);
  assert.equal(nodes(row.props.trailing, "span").find((node) => node.props["aria-label"] === "3 条新消息").children[0], 3);
  row.props.onClick();
  assert.equal(writes.at(-1)[1], "chat");
  const menu = nodes(row.props.trailing, "native-menu")[0];
  await menu.props.getContextMenuItems()[0].onSelect();
  assert.equal(calls[0].path, "/api/coordinator/settings");
  assert.equal(calls[0].body.pinned, true);
  const pause = menu.props.getContextMenuItems().find((item) => item.id === "pause");
  assert.equal(pause.message.defaultMessage, "暂停协调");
  await pause.onSelect();
  assert.equal(calls[1].body.paused, true);
  assert.equal(ui.sidebar(nativeRequire, { items: [], panel }), panel);
});

test("native Dot room dependencies load before the CodeY page", async () => {
  const ui = integration();
  let loader;
  const chunks = [];
  const React = { createElement: (type, props, ...children) => ({ type, props, children }),
    lazy: (load) => { loader = load; return "lazy-native-room"; }, Suspense: "suspense" };
  const nativeRoom = function NativeRoom() {};
  const modules = { zd8w: React, ygO2: { $: "native-button" }, JNtf: { lG: "native-dialog" }, curZ: { MessagingRoomView: nativeRoom } };
  const nativeRequire = (name) => modules[name];
  nativeRequire.e = async (chunk) => { chunks.push(chunk); };
  const route = ui.Route({ nativeRequire });
  assert.equal(route.type, "suspense");
  assert.equal(route.children[0].props.codey, true);
  assert.equal((await loader()).default, nativeRoom);
  assert.deepEqual(chunks, [703658]);
});

test("the chat's project comes from where it started and the composer has no folder picker", async () => {
  const ui = integration();
  const loaders = [];
  let createdDirectory;
  let submitted;
  const React = {
    createElement: (type, props) => ({ type, props }),
    lazy: (loader) => { loaders.push(loader); return "lazy"; },
    useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
    useRef: (value) => ({ current: value }),
    useEffect() {},
    Suspense: "suspense",
  };
  const modules = {
    zd8w: React, ygO2: { $: "button" }, JNtf: { lG: "dialog" },
    itX7: { CodexComposerAdapter: "native-composer" }, Sd8U: { PR: "composer-scope" },
    zTeN: { gh: () => ({ get: (_atom, choice) => [choice.projectId === "codey-native" ? "F:\\codey" : "F:\\chosen-project"] }),
      Ul: () => [{ projectKind: "local", projectId: "codey-native" }],
      _U: (_atom, choice) => choice ? [choice.projectId === "codey-native" ? "F:\\codey" : "F:\\chosen-project"] : [] },
    DBCl: { Np8: (directory) => directory }, ndjw: { g: "native-project-roots" },
    woUV: { x: "native-projects" },
    V7vi: { c: () => ({ activeMode: { settings: { model: "test", reasoning_effort: "high" } } }) },
    o8WW: { a: () => ({ setModelAndReasoningEffort: async () => true }) },
    uizX: { k: () => ({ serviceTierSettings: { serviceTierForRequest: null } }) },
    iS3i: { Ap: () => ({ agentMode: "auto" }), Fc: () => ({}) },
    xKli: { kv: (context) => context.prompt },
    e1yv: { l: async (request) => ({ ...request, input: [{ type: "text", text: request.prompt }] }) },
    QX7Q: { k: (request) => request },
  };
  const nativeRequire = (name) => modules[name];
  nativeRequire.e = async () => {};
  ui.Route({ nativeRequire });
  const Binding = (await loaders[0]()).default;
  const props = { cwd: "F:\\loose", onSettings() {}, onProjectError() {},
    onCreateSession: async (directory) => { createdDirectory = directory; return { id: "session", cwd: directory }; },
    onSubmit: async (_context, _prepared, settings, id) => { submitted = { settings, id }; },
  };
  const loose = Binding(props);
  assert.equal(loose.type, "native-composer");
  assert.equal(loose.props.showUtilityBar, false, "the composer must not offer its own folder picker");
  assert.equal(loose.props.showWorkspaceDropdownInUtilityBar, false);
  assert.equal(loose.props.selectedProject, null);
  assert.equal(loose.props.defaultCwd, "F:\\loose");
  await loose.props.codeySubmit({ prompt: "loose chat" });
  assert.equal(createdDirectory, "F:\\loose");
  const inProject = Binding({ ...props, projectId: "chosen-native" });
  assert.equal(inProject.props.selectedProject.projectId, "chosen-native");
  assert.equal(inProject.props.defaultCwd, "F:\\chosen-project");
  await inProject.props.codeySubmit({ prompt: "verify project" });
  assert.equal(createdDirectory, "F:\\chosen-project");
  assert.equal(submitted.settings.cwd, "F:\\chosen-project");
  assert.equal(submitted.id, "session");
  assert.equal(Binding({ ...props, cwd: "F:\\codey" }).props.selectedProject.projectId, "codey-native",
    "a directory that belongs to a desktop project keeps that project's context");
  await assert.rejects(inProject.props.codeySubmit({ prompt: "verify host" }, undefined, undefined, { hostId: "remote" }), /This computer/);
  const existing = Binding({ ...props, session: { id: "existing", thread_id: "root", cwd: "F:\\existing-project" } });
  assert.equal(existing.props.showUtilityBar, false);
  assert.equal(existing.props.defaultCwd, "F:\\existing-project");
  const effects = [];
  const restored = [];
  const updates = [];
  React.useEffect = (effect) => effects.push(effect);
  modules.o8WW.a = () => ({ setModelAndReasoningEffort: async (...args) => { restored.push(args); } });
  Binding({ ...props, session: { id: "saved", thread_id: "saved-root", cwd: "F:\\existing-project", model: "saved-model", effort: "medium" },
    onSettings: async (...args) => updates.push(args) });
  for (const effect of effects) effect();
  await Promise.resolve();
  assert.equal(restored.length, 1);
  assert.equal(restored[0][0], "saved-model");
  assert.equal(restored[0][1], "medium");
  assert.equal(restored[0][2].persistAsDefault, false);
  assert.equal(updates.length, 0, "opening a saved conversation overwrote its model settings");

  effects.length = 0;
  let attempts = 0;
  const retry = Binding({ ...props, session: { id: "retry", thread_id: "retry-root", cwd: "F:\\existing-project" },
    onSettings: async () => { attempts++; throw new Error("stale model catalog"); } });
  for (const effect of effects) effect();
  await retry.props.codeySubmit({ prompt: "retry the same selection" });
  assert.equal(attempts, 1);
  assert.equal(submitted.id, "retry");
  assert.equal(submitted.settings.model, "test");
});

test("IPC bridge forwards only local authenticated coordinator operations", async () => {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push({ path: request.url, method: request.method, auth: request.headers.authorization, origin: request.headers.origin, body });
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const origin = "http://127.0.0.1:" + server.address().port;
    const context = { module: { exports: {} }, exports: {}, __dirname, Buffer, URL, Promise, process: { env: {} },
      require: (name) => name === "node:fs" ? { readFileSync: () => JSON.stringify({ url: origin + "/#local-test" }) } : require(name) };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "coordinator-bridge.js"), "utf8"), context);
    let handler;
    context.exports.install({ ipcMain: { handle: (_channel, callback) => { handler = callback; } } });
    const frame = { url: "app://-/index.html" };
    const event = { senderFrame: frame, sender: { mainFrame: frame } };
    assert.equal((await handler(event, { path: "/api/coordinator/state?session=one" })).ok, true);
    await handler(event, { path: "/api/coordinator/message", body: { text: "test" } });
    await handler(event, { path: "/api/coordinator/read", body: { session_id: "one", through_sequence: 2 } });
    assert.equal(requests[0].auth, "Bearer local-test");
    assert.equal(requests[0].path, "/api/coordinator/state?session=one");
    assert.equal(requests[1].origin, origin);
    assert.equal(requests[1].method, "POST");
    assert.equal(requests[2].path, "/api/coordinator/read");
    assert.equal(JSON.parse(requests[2].body).through_sequence, 2);
    await assert.rejects(handler(event, { path: "/api/rpc", body: { method: "turn/start" } }), /Unsupported/);
    const foreign = { url: "https://example.test/" };
    await assert.rejects(handler({ senderFrame: foreign, sender: { mainFrame: foreign } }, { path: "/api/coordinator/state" }), /application view/);
    await assert.rejects(handler({ senderFrame: frame, sender: { mainFrame: {} } }, { path: "/api/coordinator/state" }), /application view/);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test("agent groups collapse completed agents and show only running names until expanded", () => {
  const ui = integration({ localStorage: { getItem: () => "session" } });
  const view = { selected: "session", sessions: [{ id: "session", thread_id: "root", status: "completed" }],
    agents: [{ thread_id: "root", status: "model", name: "Coordinator" },
      { thread_id: "working", status: "tool", name: "Analyzer", activity: "private command", turn_id: "turn",
        model: "custom-test", reasoningEffort: "high", task_summary: "Compare the datasets", reasoning_summary: "Checked the figures",
        latest_reply: "The datasets agree" },
      { thread_id: "waiting", status: "waiting_user", name: "Reviewer" },
      { thread_id: "done", status: "completed", name: "Finished" },
      { thread_id: "failed", status: "failed", name: "Failed", error: "test failure" }],
    models: [{ id: "custom-test", displayName: "Example Model", defaultReasoningEffort: "medium" }],
    messages: [], tasks: [], requests: [], inbox: [], runtime: "running" };
  let slot = 0;
  const React = { createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    lazy: () => "lazy", useMemo: (create) => create(), useEffect() {}, useRef: (value) => ({ current: value }),
    useState: (initial) => [slot++ === 0 ? view : typeof initial === "function" ? initial() : initial, () => {}],
    Fragment: "fragment", Suspense: "suspense" };
  const modules = { zd8w: React, ygO2: { $: "button" }, JNtf: { lG: "dialog" }, LGSs: { C: "room" },
    zTeN: { gh: () => ({ value: {} }), Ui: "provider" }, Oj9r: { GD: "scope" }, Sd8U: { PR: "composer" } };
  function nodes(node, predicate) {
    if (!node || typeof node !== "object") return [];
    return [...(predicate(node) ? [node] : []), ...(node.children || []).flat(Infinity).flatMap((child) => nodes(child, predicate))];
  }
  const page = ui.Page({ nativeRequire: (name) => modules[name] }).type();
  const group = nodes(page, (node) => node.type?.name === "AgentGroups")[0];
  const tree = group.type(group.props);
  const ended = nodes(tree, (node) => node.props["data-codey-agent-group"] === "ended")[0];
  assert.equal(ended.type, "details");
  assert.equal(ended.props.open, undefined);
  const rows = nodes(tree, (node) => node.props["data-codey-agent"]);
  assert.equal(rows.length, 4);
  const working = rows.find((node) => node.props["data-codey-agent"] === "working");
  assert.equal(working.type, "details");
  assert.equal(working.props.open, undefined);
  assert.deepEqual(working.children[0].children, ["Analyzer"]);
  function text(node) {
    if (typeof node === "string") return node;
    return (node?.children || []).flat(Infinity).map(text).join(" ");
  }
  assert.match(text(working), /模型 · Example Model/);
  assert.doesNotMatch(text(working), /模型 · Example Model · high/);
  function findNode(node, test) {
    if (!node || typeof node !== "object") return null;
    if (test(node)) return node;
    for (const child of (node.children || []).flat(Infinity)) {
      const found = findNode(child, test);
      if (found) return found;
    }
    return null;
  }
  // The reasoning effort gets its own pill, so a long model name cannot clip it.
  const effortPill = findNode(working, (node) => node.props?.["data-codey-agent-effort"]);
  assert.ok(effortPill, "agent card shows the reasoning effort");
  assert.match(text(effortPill), /思考强度 · high/);
  assert.equal(effortPill.props["data-effort-source"], "recorded");
  const modelLine = findNode(working, (node) => node.props?.["data-codey-agent-model"]);
  assert.ok(modelLine, "agent card renders the model line");
  assert.doesNotMatch(modelLine.props.className, /\btruncate\b/);
  const modelRow = findNode(working, (node) => (node.children || []).flat(Infinity).includes(modelLine));
  assert.match(modelRow.props.className, /\bflex-wrap\b/);
  assert.match(text(working), /任务概要 Compare the datasets/);
  assert.match(text(working), /最近推理摘要 Checked the figures/);
  assert.match(text(working), /最近回复 The datasets agree/);
  const endedWorker = rows.find((node) => node.props["data-codey-agent"] === "done");
  assert.match(text(endedWorker), /任务名称 Finished/);
  assert.doesNotMatch(text(endedWorker), /最近推理摘要/);
  assert.equal(nodes(tree, (node) => node.props["data-codey-agent"] === "root").length, 0);
  assert.equal(ui.groupAgents(view.agents.slice(1)).running.length, 2);
  assert.equal(ui.sessionActivity({ paused: true, running: false }), "已暂停");
  assert.equal(ui.sessionActivity({ status: "waiting_user", running: true }), "等待输入");
  // An agent that records no effort falls back to its model's default, marked as such.
  const fallback = view.agents.find((agent) => agent.thread_id === "working");
  delete fallback.reasoningEffort;
  const fallbackTree = group.type(group.props);
  const fallbackRow = nodes(fallbackTree, (node) => node.props["data-codey-agent"] === "working")[0];
  const fallbackPill = findNode(fallbackRow, (node) => node.props?.["data-codey-agent-effort"]);
  assert.ok(fallbackPill, "agent card falls back to the model's default effort");
  assert.match(text(fallbackPill), /思考强度 · medium（默认）/);
  assert.equal(fallbackPill.props["data-effort-source"], "default");
});

test("task architecture orders dependency steps and names each task's subagent model", () => {
  const ui = integration();
  const tasks = [
    { id: "b", request_id: "r1", title: "Build", depends_on: ["a"], state: "running", owner: "worker", created_at: 2, instructions: "Compile  the\nproject" },
    { id: "a", request_id: "r1", title: "Plan", depends_on: [], state: "completed", owner: "root", created_at: 1 },
    { id: "c", request_id: "r1", title: "Docs", depends_on: ["a"], state: "ready", created_at: 3 },
    { id: "d", request_id: "r1", title: "Ship", depends_on: ["b", "c"], state: "pending", created_at: 4 },
    { id: "x", request_id: "r2", title: "Later", depends_on: ["missing"], state: "ready", created_at: 5 },
  ];
  const agents = [{ thread_id: "worker", name: "Builder", model: "m1", reasoningEffort: "high", status: "tool" }];
  const plans = ui.taskArchitecture(tasks, agents, [{ id: "m1", displayName: "Model One" }], "root");
  // Values come from the vm realm, so compare them as JSON.
  const ids = (plan) => JSON.stringify(plan.steps.map((step) => step.map((node) => node.id)));
  assert.equal(plans.length, 2);
  const [first, second] = plans;
  assert.equal(ids(first), JSON.stringify([["a"], ["b", "c"], ["d"]]));
  assert.equal(first.total, 4);
  assert.equal(first.done, 1);
  const build = first.steps[1][0];
  assert.equal(build.subagent.model, "Model One · high");
  assert.equal(build.summary, "Compile the project");
  assert.equal(JSON.stringify(build.depends), JSON.stringify(["Plan"]));
  assert.equal(first.steps[0][0].subagent, null, "the coordinator itself is not a subagent");
  assert.equal(first.steps[1][1].subagent, null);
  assert.equal(ids(second), JSON.stringify([["x"]]));
  assert.equal(JSON.stringify(second.steps[0][0].depends), JSON.stringify(["missing"]));
});

test("read receipts acknowledge only the displayed cursor in a visible focused chat", async () => {
  const calls = [];
  const listeners = new Map();
  let focused = false;
  const document = { visibilityState: "hidden", hasFocus: () => focused,
    addEventListener: (name, listener) => listeners.set(name, listener), removeEventListener: (name) => listeners.delete(name) };
  const ui = integration({ document, clearTimeout, setTimeout,
    window: { addEventListener: (name, listener) => listeners.set(name, listener), removeEventListener: (name) => listeners.delete(name),
      codeyBridge: { request: async (request) => { calls.push(request); return { ok: true }; } } } });
  const cleanup = ui.watchReadReceipt({ id: "chat", message_sequence: 7, last_read_sequence: 4 });
  assert.equal(calls.length, 0);
  document.visibilityState = "visible";
  listeners.get("visibilitychange")();
  assert.equal(calls.length, 0);
  focused = true;
  listeners.get("focus")();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/api/coordinator/read");
  assert.equal(calls[0].body.through_sequence, 7);
  await new Promise((resolve) => setImmediate(resolve));
  listeners.get("focus")();
  assert.equal(calls.length, 1);
  cleanup();
  assert.equal(listeners.size, 0);
  assert.equal(ui.watchReadReceipt({ id: "chat", message_sequence: 7, last_read_sequence: 7 }), undefined);
});
