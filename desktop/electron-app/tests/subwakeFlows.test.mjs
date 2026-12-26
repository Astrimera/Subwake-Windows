import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

async function load(...paths) {
  const bundle = buildSync({
    // Build related stores and their consumers together so they share the
    // same module-level draft registry, just as in the desktop app.
    stdin: {
      contents: paths.map(path => `export * from "./${path}.ts";`).join("\n"),
      resolveDir: fileURLToPath(new URL("../src/", import.meta.url)), loader: "ts",
    },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  return import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
}

const { createChatRefreshQueue, createReadReceiptQueue, createRefreshGuard, streamCursorAfterSnapshot } = await load("lib/chatRefresh");
const { appendTaskHistory, refreshTaskHistory } = await load("lib/v1TaskPages");

const { matchesMonitorScope, wakeupRevision } = await load("lib/monitor");
const { parseCliEnvironment } = await load("lib/cliEnvironment");
const { parseMcpMapping } = await load("lib/mcpMapping");
const { activityForChat, contextPercent, recordContextEvent, resetContextActivity } = await load("lib/contextActivity");

it("reports observed restore and compaction without raw content or cross-chat state", () => {
  const event = (kind, data, at, run = "one") =>
    recordContextEvent({ kind, data, created_at: at, run_id: run, chat_id: "A" });
  event("context.restoring", { checkpoint: "exact", text: "PRIVATE" }, 80);
  event("context.compacting", { attempt: 1 }, 100);
  event("context.compacting", { attempt: 2 }, 2100);
  event("run.state", { state: "failed" }, 2500, "another");
  assert.equal(activityForChat("A").pending.since, 100);
  assert.equal(activityForChat("B"), undefined);
  event("context.compacted", { mode: "codex_recovery", window: 2, model_id: "model",
    tokens_before: 15000, tokens_after: 3000, text: "PRIVATE" }, 4300);
  const saved = activityForChat("A");
  assert.equal(saved.pending, undefined);
  assert.equal(saved.restored.source, "exact");
  assert.equal(saved.saved.elapsed, 4200);
  assert(!JSON.stringify(saved).includes("PRIVATE"));
  event("chat.rewound", { mode: "files" }, 4400);
  assert.equal(activityForChat("A"), saved);
  event("chat.messages_deleted", {}, 4500);
  assert(!activityForChat("A"));
  event("context.compacting", { attempt: 1 }, 4800);
  resetContextActivity();
  assert(!activityForChat("A"));
  assert.equal(contextPercent(0, 1000), "0%");
  assert.equal(contextPercent(1, 1000), "<1%");
  assert.equal(contextPercent(9, 1000), "<1%");
  assert.equal(contextPercent(10, 1000), "1%");
  assert.equal(contextPercent(870, 1000), "87%");
});
const { parseTopLevelTomlStrings, upsertTopLevelTomlString } = await load("lib/codexSettings");

it("edits only top-level TOML strings without treating instructions as policy", () => {
  const contents = [
    '\uFEFF# project settings',
    'instructions = """',
    'sandbox_mode = "read-only"',
    '[example]',
    '"""',
    "list = [",
    "  'example',  # 'ignore quotes and ]'",
    "]",
    "  'model_reasoning_effort'  = 'medium'   # keep this",
    'data = "A#B" # inline',
    '[project.workspace]',
    'model_reasoning_effort = "high"',
    '',
  ].join("\r\n");
  assert.deepEqual(parseTopLevelTomlStrings(contents), { model_reasoning_effort: "medium", data: "A#B" });
  const update = (key, value) => upsertTopLevelTomlString(contents, key, value);
  assert.equal(update("model_reasoning_effort", "high"), contents.replace("'medium'", '"high"'));
  assert.equal(update("data", null), contents.replace('data = "A#B" ', ""));
  assert.equal(update("approval_policy", null), contents);
  assert.equal(update("approval_policy", "on-request"),
    contents.replace("[project.workspace]", 'approval_policy = "on-request"\r\n[project.workspace]'));
  for (const raw of ["list = [", 'list = """hello', 'list = "a"\nlist = "a"', 'list = { name = "b" }']) {
    assert.throws(() => upsertTopLevelTomlString(raw, "list", "new"));
  }
});
const { checkSelectedWorkers, currentCliChecks } = await load("lib/cliChecks");

it("tests only enabled workers from the selection with four simultaneous requests at most", async () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ id: String(i), enabled: i > 0, updated_at: 20 }));
  const seen = new Set();
  let busy = 0, peak = 0;
  const result = await checkSelectedWorkers([...rows, rows[1]], async worker => {
    assert(!seen.has(worker.id));
    seen.add(worker.id);
    peak = Math.max(peak, ++busy);
    await Promise.resolve();
    busy--;
    return worker.id !== "2";
  }, () => false);
  assert.equal(peak, 4);
  assert.deepEqual(result, { passed: 8, failed: 1, completed: 9 });
  assert(!seen.has("0"));
  const fresh = { ok: true, worker_updated_at: 20 };
  assert.deepEqual(currentCliChecks(rows, { "1": fresh, "2": { ok: true, worker_updated_at: 19 }, removed: fresh }), { "1": fresh });
});
const { checkpointGroups, previewFileRecovery } = await load("lib/execution");
const { desktopWorkerName } = await load("lib/desktopWorkers");
const { submitWorkRequest, awaitingWorkReceipt } = await load("lib/workRequests");
const { nextWorkCalendar, workPlanIssue, workScheduleLabel } = await load("lib/workSchedule");

it("keeps ambiguous work requests distinct for each plan, action and historical input", async () => {
  const keys = [];
  const lost = async key => { keys.push(key); throw Error("offline"); };
  const sent = async key => { keys.push(key); };
  for (const action of ["manual", "trial", 10, 11]) {
    await assert.rejects(submitWorkRequest("plan", action, lost), /offline/);
    assert.ok(awaitingWorkReceipt("plan", action));
    assert.ok(!awaitingWorkReceipt("elsewhere", action));
  }
  assert.equal(new Set(keys).size, 4);
  assert.ok(await submitWorkRequest("plan", 11, sent));
  assert.equal(keys[4], keys[3]);
  assert.ok(!awaitingWorkReceipt("plan", 11));
  assert.ok(!await submitWorkRequest("plan", 11, sent));
  assert.notEqual(keys[5], keys[4]);
  for (const action of [10, "trial", "manual"]) assert.ok(await submitWorkRequest("plan", action, sent));
  assert.deepEqual(keys.slice(-3), keys.slice(0, 3).reverse());
});

it("previews the next schedule across midnight in fixed offsets and respects UTF-8 limits", () => {
  const rule = { kind: "calendar", days: [1], hour: 0, minute: 5, offset_minutes: 345 };
  const at = Date.UTC(2026, 11, 20, 18, 20);
  assert.equal(nextWorkCalendar(rule, at - 1), at);
  assert.equal(nextWorkCalendar(rule, at), at + 7 * 86400000);
  assert.equal(nextWorkCalendar({ ...rule, days: [] }, at), null);
  assert.equal(workScheduleLabel(rule, false), "Mon 00:05 UTC+05:45");
  assert.equal(workScheduleLabel({ ...rule, days: [6, 0], offset_minutes: -210 }, true), "周末 00:05 UTC-03:30");
  const plan = { title: "名".repeat(60), objective: "目标", deliverable: "结果", trigger: rule };
  assert.equal(workPlanIssue(plan, "", true), "");
  assert.match(workPlanIssue({ ...plan, title: plan.title + "X" }, "", true), /181 \/ 180/);
  assert.match(workPlanIssue({ ...plan, trigger: { kind: "command_probe", command: "echo" } }, "", true), /项目/);
});

it("blocks incomplete schedule drafts and preserves zero UTC and midnight", () => {
  const check = trigger => workPlanIssue({ title: "Calendar", objective: "Check", deliverable: "Status", trigger }, "project", false);
  const calendar = { kind: "calendar", days: [0], hour: 0, minute: 0, offset_minutes: 0 };
  assert.equal(check(calendar), "");
  for (const t of [{ ...calendar, hour: NaN }, { ...calendar, days: [7] }, { ...calendar, offset_minutes: NaN }]) {
    assert.equal(nextWorkCalendar(t, 0), null);
    assert.ok(check(t));
  }
  for (const minutes of [0, NaN, 1.5, 1441]) {
    assert.ok(check({ kind: "interval", minutes }));
    assert.ok(check({ kind: "command_probe", minutes, command: "dir" }));
  }
  assert.equal(check({ kind: "interval", minutes: 1440 }), "");
});

it("validates GitHub paths and HTTP probe URLs in the draft before sending to Rust", () => {
  const check = trigger => workPlanIssue({ title: "Activity", objective: "Check", deliverable: "Status", trigger }, "", false);
  const git = { kind: "github", owner: "org", repo: "sub.wake", minutes: 5, branch: "docs/中文" };
  assert.equal(check(git), "");
  for (const rule of [{ owner: "." }, { repo: "a/b" }, { minutes: 4 }, { branch: "dev//file" },
    { branch: "dev/../main" }, { branch: "dev\\bad" }, { branch: "main*" }]) assert.ok(check({ ...git, ...rule }));
  for (const url of ["https://service.test/ok", "http://localhost:3000", "http://[::1]:8000", "http://127.0.0.1"]) {
    assert.equal(check({ kind: "http_probe", url, minutes: 1 }), "");
  }
  for (const url of ["http://localhost.example/", "https://", "ftp://localhost"]) {
    assert.ok(check({ kind: "http_probe", url, minutes: 1 }));
  }
});

it("labels desktop chats without splitting long names or confusing duplicate titles", () => {
  const name = desktopWorkerName("My App", "🪴".repeat(90), []);
  const next = desktopWorkerName("My App", "🪴".repeat(90), [{ name }]);
  assert.ok(next.endsWith(" (2)"));
  for (const value of [name, next]) {
    assert.ok(Buffer.byteLength(value) <= 120);
    assert.equal(Buffer.from(value).toString(), value);
  }
});

it("does not discard invalid CLI environment lines or change the values", () => {
  assert.deepEqual(parseCliEnvironment("NAME=x=y  \r\n# skip\nEMPTY="), { env: { NAME: "x=y  ", EMPTY: "" } });
  assert.equal(parseCliEnvironment("A=1\na=2").reason, "duplicate");
  assert.equal(parseCliEnvironment("A=1\n\ninvalid").invalidLine, 3);
  assert.equal(parseCliEnvironment("K=" + "中".repeat(1500)).reason, "limit");
  assert.equal(parseCliEnvironment("P=1\nK=  x").env.K, "  x");
});

it("reports malformed MCP mappings at the original line without echoing values or dropping rows", () => {
  for (const transport of ["stdio", "http"]) {
    assert.deepEqual(parseMcpMapping("\n# use names\r\n First = ONE \r\nSecond=TWO_2", transport),
      { values: { First: "ONE", Second: "TWO_2" } });
    for (const invalid of ["line without equals", "Bad=", "=NONE", "Bad=literal=value", "Bad=bad name", "A=" + "x".repeat(129)]) {
      assert.deepEqual(parseMcpMapping("First=ONE\n\n# skip\n" + invalid, transport),
        { issue: { line: 4, reason: "format" } });
    }
    assert.deepEqual(parseMcpMapping("First=ONE\nfirst=TWO", transport),
      { issue: { line: 2, reason: "duplicate" } });
  }
});

it("rejects transport-owned MCP headers and applies separate HTTP and stdio limits", () => {
  for (const key of ["aUtHorIzation", "Cookie", "Content-Length", "MCP-Session-Id", "Last-Event-ID"]) {
    assert.deepEqual(parseMcpMapping(key + "=AUTH", "http"), { issue: { line: 1, reason: "reserved" } });
  }
  assert.deepEqual(parseMcpMapping("X-Api-Key=AUTH", "http"), { values: { "X-Api-Key": "AUTH" } });
  assert.equal(parseMcpMapping("X-Api-Key=AUTH", "stdio").issue.reason, "format");
  for (const [transport, max] of [["http", 16], ["stdio", 32]]) {
    const rows = Array.from({ length: max }, (_, i) => "K" + i + "=ENV").join("\n");
    assert.equal(Object.keys(parseMcpMapping(rows, transport).values).length, max);
    assert.deepEqual(parseMcpMapping(rows + "\nExtra=ENV", transport),
      { issue: { line: max + 1, reason: "limit" } });
  }
});

it("previews the complete checkpoint suffix and distinguishes same-name files in different workspaces", () => {
  const row = { seq: 1, run_id: "a", after_message_seq: 2, workspace_root: "A", rel_path: "file", before_sha256: null, after_sha256: "x" };
  const rows = [
    { ...row, seq: 3, run_id: "b", after_message_seq: 9, workspace_root: "B", before_sha256: "y" },
    row,
    { ...row, seq: 2, before_sha256: "x", after_sha256: "y" },
  ];
  const groups = checkpointGroups(rows);
  const preview = previewFileRecovery(rows, groups[1]);
  assert.deepEqual(preview.expected, [1,2,3]);
  assert.deepEqual(preview.paths.map(p => p.action), ["remove", "restore"]);
  assert.deepEqual(previewFileRecovery(rows, groups[0]).expected, [3]);
  const split = checkpointGroups(Array.from({ length: 200 }, (_, i) => ({ ...row, seq: i + 1 })));
  assert.equal(previewFileRecovery(rows, split[0]), null);
});
const { extractMentionedLocalPaths, workspaceRelativeFile, markdownFilePath } = await load("lib/chatFiles");
const { loadExcerpt, extendExcerpt } = await load("lib/chatExcerpt");

it("bounds jumps by real chat cursors, keeps attachment names and filters automated manager inputs", async () => {
  const calls = [];
  const row = (seq, files = []) => ({ seq, chat_id: "one", created_at: 20,
    item: { type: "user", text: "note-" + seq, files } });
  const api = {
    getChatMessages: async (id, opts) => {
      assert.equal(id, "one");
      assert(opts.include_detail && opts.limit <= 160);
      calls.push(opts);
      if (opts.before === 7001) return {
        messages: [row(3), row(7000, ["a1"])], files: [{ id: "a1", name: "message.txt", media_type: "text/plain", bytes: 42 }],
      };
      if (opts.after === 7000) return { messages: [row(7700)] };
      if (opts.after === 7700) return { messages: [row(9000)] };
      assert.equal(opts.before, 3);
      return { messages: [row(1)] };
    },
    getChatInputs: async () => ({ inputs: [{ message_seq: 3, user_authored: false, item: row(3).item }] }),
  };
  const signal = new AbortController().signal;
  const slice = await loadExcerpt("one", 7000, true, signal, api);
  assert.equal(calls.length, 2);
  assert.deepEqual(slice.messages.map(m => m.id), ["msg:7000", "msg:7700"]);
  assert.equal(slice.messages[0].attachments[0].name, "message.txt");
  const next = await extendExcerpt("one", slice.window, "later", true, signal, api);
  const previous = await extendExcerpt("one", next.window, "earlier", true, signal, api);
  assert.equal(previous.window.first, 1);
  assert.equal(previous.window.last, 9000);
  assert.deepEqual(next.messages.map(m => m.id), ["msg:9000"]);
  await assert.rejects(extendExcerpt("one", slice.window, "later", true, signal, {
    getChatMessages: async () => ({ messages: [row(7700)] }),
  }), /cursor/);
});

const { workQueue, workGroup, workNeedsResume } = await load("lib/workQueue");

it("only paused local follow-ups require resuming before manual, trial or replay runs", () => {
  for (const local_delivery of [undefined, "off", "changes", "each", "stopped"]) {
    assert.equal(workNeedsResume({ paused: false, local_delivery }), false);
    assert.equal(workNeedsResume({ paused: true, local_delivery }), Boolean(local_delivery && local_delivery !== "off"));
  }
});

it("keeps recurring schedules in next-run order after delivery and distinguishes paused from active", () => {
  const make = (name, at, state = "succeeded", paused = false) => ({
    id: name, project_id: "one", next_at: at, updated_at: 20,
    plan: { title: name, objective: "review", trigger: { kind: "interval", minutes: 45 } },
    runs: [{ run_state: state }], paused,
  });
  const slow = make("later", 200), soon = make("soon", 100), pending = make("blocked", null, "waiting_approval", true);
  const items = [slow, soon, pending, make("off", null, "succeeded", true), make("live", null, "running", true)];
  const legacy = [{ name: "older", enabled: true, lastStatus: "failed" }];
  const projects = [{ id: "one", title: "Budget" }];
  const all = workQueue(items, legacy, projects, "", "all", false);
  assert.deepEqual(all.counts, { all: 6, waiting: 2, active: 1, planned: 2, paused: 1, delivered: 0, ready: 0 });
  assert.deepEqual(all.grouped.planned.map(row => row.id), ["soon", "later"]);
  assert.equal(workGroup(pending), "waiting");
  const matches = workQueue(items, legacy, projects, "budget SOON review", "planned", true);
  assert.equal(matches.visible, 1);
  assert.equal(matches.grouped.planned[0].id, "soon");
  assert.equal(workGroup({ ...soon, next_at: null, plan: { trigger: { kind: "manual" } } }), "delivered");
  assert.equal(workGroup({ ...soon, next_at: null, plan: { trigger: { kind: "webhook" } } }), "planned");
});

const { planChatDelivery, deliverChatInput } = await load("lib/chatDelivery");

const { visibleInput, prepareSend, prepareCreation, receiptFor, savedSend, withSendReceipt, forgetSend } =
  await load("lib/sendReceipts");

it("reconciles an accepted send only with the originating receipt, never by matching text", async t => {
  const values = new Map();
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  } });
  t.after(() => prior ? Object.defineProperty(globalThis, "localStorage", prior) : delete globalThis.localStorage);
  const identity = visibleInput("test-private", [{ id: "document-ref", name: "private-name" }]);
  const ticket = await prepareSend("new:quick", identity);
  const creation = await prepareCreation(ticket, "private-settings");
  assert.equal(await prepareCreation(await prepareSend("new:quick", identity), "private-settings"), creation);
  ticket.chatId = "origin";
  ticket.targetRun = "run-1";
  let attempts = 0;
  const submit = async () => { attempts++; throw new Error("transport"); };
  const entry = { request_id: ticket.requestId, run_id: ticket.targetRun, user_authored: true, seq: 1 };
  let inputs = [{ ...entry, user_authored: false }, { ...entry, run_id: "other" },
    { ...entry, request_id: "other" }];
  const api = { getChatInputs: async id => { assert.equal(id, "origin"); return { inputs }; } };
  await assert.rejects(withSendReceipt(ticket, submit, api), /transport/);
  assert(!JSON.stringify([...values.values()]).includes("private"));
  assert.equal(savedSend("new:quick").requestId, ticket.requestId);
  inputs = [entry];
  assert.equal(await receiptFor(ticket, api), entry);
  assert.equal(attempts, 1);
  assert.equal((await prepareSend("new:quick", identity)).requestId, ticket.requestId);
  assert.notEqual((await prepareSend("new:quick", visibleInput("changed", []))).requestId, ticket.requestId);
  forgetSend(ticket);
  assert.equal(savedSend("new:quick"), undefined);
  assert.notEqual((await prepareSend("new:quick", identity)).requestId, ticket.requestId);
});

it("checks earlier receipt pages and never posts a second operation after a dropped reply", async () => {
  const ticket = { ...await prepareSend("chat", "body"), chatId: "chat" };
  const recent = Array.from({ length: 32 }, (_, i) => ({ seq: i + 2, created_at: Date.now() }));
  let posts = 0;
  const answer = await withSendReceipt(ticket, async () => { posts++; throw new Error("lost"); }, {
    getChatInputs: async (id, opts) => ({ inputs: opts.before === 2
      ? [{ user_authored: true, request_id: ticket.requestId, run_id: "a" }] : recent }),
  });
  assert.equal(answer, undefined);
  assert.equal(posts, 1);
  forgetSend(ticket);
});

it("resolves file labels and cards consistently, including escaped spaces and line references", () => {
  const root = "F:/项目 A";
  const path = "F:\\项目 A\\文档\\结果 1.txt";
  for (const target of [
    "./文档/结果%201.txt#L8-L9", "文档/结果%201.txt:8:2",
    "file:///F:/项目%20A/文档/结果%201.txt", "F:/项目%20A/文档/结果%201.txt",
  ]) {
    assert.equal(markdownFilePath(target, root), path);
    assert.deepEqual(extractMentionedLocalPaths("[查看](" + target + ")", root), [path]);
  }
  for (const target of ["//host/a.txt", "file://host/a.txt", "https://example.test/a.txt", "../b.txt",
    "%2E%2E%2Fb.txt", "bad%zz.txt", "/no-drive.txt", "test.txt?query=1", "#abc.txt", "a.txt%00"]) {
    assert.equal(markdownFilePath(target, root), null, target);
  }
  assert.equal(markdownFilePath("文档/结果.txt"), null);
});

it("resolves explicit project links and keeps unrelated files out of the editor", () => {
  const root = "F:/Work";
  assert.equal(workspaceRelativeFile(root, "f:/work/设计 A/file.SVG"), "设计 A/file.SVG");
  assert.equal(workspaceRelativeFile(root, "F:/Workbook/file.svg"), null);
  assert.equal(workspaceRelativeFile(root, "F:/Work/../Other/file.svg"), null);
  assert.equal(workspaceRelativeFile(root, "F:/Work/./file.svg"), null);
  const md = "[a](<设计 A/说明.md>) [b](./src/hello%20world.ts#L3) [c](../outside.js) " +
    "[d](https://example.invalid/a.md) [e](%2e%2e/outside.md) [f](//host/path.md)";
  assert.deepEqual(extractMentionedLocalPaths(md, root), ["F:\\Work\\设计 A\\说明.md", "F:\\Work\\src\\hello world.ts"]);
  assert.deepEqual(extractMentionedLocalPaths(md), []);
});

it("keeps the original chat and run on ambiguous receipts, and starts a turn only for a finished run", async () => {
  const active = { chat_id: "origin", id: "run", state: "running" };
  let submissions = 0;
  const api = {
    getChatRuns: async () => ({ runs: [active] }), getRun: async () => active,
    steerRun: async () => { throw new Error("transport lost"); },
    submitRun: async (id, body) => {
      assert.equal(id, "origin");
      assert.equal(body.request_id, "original-id");
      submissions++;
      return active;
    },
  };
  const route = await planChatDelivery("origin", "original-id", api);
  const input = { text: "note", files: ["file"] };
  await assert.rejects(deliverChatInput(route, input, {}, api), /transport lost/);
  await assert.rejects(deliverChatInput({ ...route, chatId: "other" }, input, {}, api), /another chat/);
  assert.equal(submissions, 0);
  api.steerRun = async () => { throw new Error("submit a new turn for a finished run"); };
  await deliverChatInput(route, input, {}, api);
  assert.equal(submissions, 1);
});
const { chatModelDefault, effortLabel, inheritedModelEffort } = await load("lib/modelSelection");

it("effort labels translate only known values and preserve provider-specific levels", () => {
  const t = (key) => ({ "chat.effortHigh": "高", "chat.effortXHigh": "极高" })[key];
  assert.equal(effortLabel(t, "high"), "高");
  assert.equal(effortLabel(t, "xhigh"), "极高");
  assert.equal(effortLabel(t, "Deep Review"), "Deep Review");
  assert.equal(effortLabel(t, "constructor"), "constructor");
  assert.equal(effortLabel(t, null), "");
});

it("applies a portable role effort only where supported and keeps a lead effort tied to its model", () => {
  const roles = [{ id: "portable", effort: "high" }];
  const lead = { enabled: true, roles: { lead: { model_id: "L", effort: "low" } } };
  const choice = chatModelDefault({ role_id: "portable" }, true, roles, lead);
  assert.equal(inheritedModelEffort(choice, "L", ["high", "low"]), "high");
  assert.equal(inheritedModelEffort(choice, "L", ["low"]), "low");
  assert.equal(inheritedModelEffort(choice, "R", ["low"]), null);
  assert.equal(inheritedModelEffort(choice, "R", ["high"]), "high");
  assert.equal(inheritedModelEffort(chatModelDefault({ role_id: "portable" }, false, roles), "C", ["high"]), "high");
});

const { DEFAULT_CONTEXT_TOKENS, defaultAudio, isAstra63, referencePrices, effectivePrices, mediaAsFile } = await load("lib/modelDefaults");
it("applies defaults to exact model IDs, vendor prefixes and dated releases only", () => {
  assert.equal(DEFAULT_CONTEXT_TOKENS, 272000);
  assert.equal(defaultAudio("openai/GPT-6.3-Astra-latest"), true);
  assert.equal(defaultAudio("gpt-4o-mini-audio-preview-2024-12-17"), true);
  assert.equal(defaultAudio("gpt-6.3-astra-custom"), false);
  assert.equal(isAstra63("relay/gpt-6.3-astra-2026-12-25"), true);
  assert.deepEqual(referencePrices("gpt-6.3-astra"), [8, 40]);
  assert.deepEqual(referencePrices("anthropic/claude-opus-4.5-20251101"), [5, 25]);
  for (const id of ["custom-gpt-6.3-astra", "openai/missing", "constructor"]) {
    assert.equal(referencePrices(id), undefined);
  }
});
it("warns about media sent by reference, while preserving attachments supported by the chosen model", () => {
  const audio = { audioInput: true, videoInput: false };
  assert.equal(mediaAsFile("clip.WAV", audio), false);
  assert.equal(mediaAsFile("clip.webm", audio), false);
  assert.equal(mediaAsFile("clip.MP4", audio), true);
  assert.equal(mediaAsFile("clip.mkv", audio), true);
  assert.equal(mediaAsFile("clip.mp4.txt", audio), false);
  assert.equal(mediaAsFile("clip.mp4", { ...audio, videoInput: true }), false);
});
it("preserves manual prices, including zero, and distinguishes subscription reference prices", () => {
  const model = { auth: "api_key", model: "gpt-6.3-astra", input_price: 0, output_price: 2 };
  assert.deepEqual(effectivePrices(model), { input_price: 0, output_price: 2, automatic: false });
  assert.deepEqual(effectivePrices({ ...model, output_price: null }),
    { input_price: 0, output_price: 40, automatic: true });
  assert.deepEqual(effectivePrices({ ...model, auth: "chatgpt" }),
    { input_price: 8, output_price: 40, automatic: true });
  assert.deepEqual(effectivePrices({ model: "unlisted" }),
    { input_price: undefined, output_price: undefined, automatic: false });
});

it("uses the mapped role, then the top lead, independently of subtask ranking", () => {
  const roles = [{ id: "role", model_id: "R", effort: "low" }, { id: "alias", model_hint: "unmapped" }];
  const orchestration = { enabled: true, roles: { lead: { model_id: "L", effort: "high" } } };
  assert.deepEqual(chatModelDefault({ role_id: "role" }, true, roles, orchestration),
    { source: "role", id: "R", effort: "low" });
  assert.deepEqual(chatModelDefault({}, true, roles, orchestration),
    { source: "lead", id: "L", effort: "high" });
  assert.deepEqual(chatModelDefault({}, false, roles, orchestration, "chosen"), { source: "catalog", id: "chosen" });
  assert.equal(chatModelDefault({ role_id: "role" }, true, roles, orchestration, "chosen").id, "R");
  assert.equal(chatModelDefault({}, true, roles, orchestration, "chosen").id, "L");
  assert.equal(chatModelDefault({ role_id: "alias" }, false, roles, orchestration, "chosen").unresolved, true);
  assert.equal(chatModelDefault({}, false, roles, orchestration).source, "catalog");
  assert.equal(chatModelDefault({ role_id: "alias" }, false, roles, orchestration).unresolved, true);
  assert.equal(chatModelDefault({}, true, roles, { ...orchestration, enabled: false }).source, "catalog");
});
const { catalogChoices, setCatalogMode, toggleExtension, restoreExtensionChoices, missingExtensions } = await load("lib/chatExtensions");

it("keeps an empty manual MCP selection separate from automatic loading", () => {
  const catalog = { manual_selection: true, mcp_servers: [{ id: "ops" }], skills: [], plugins: [] };
  const empty = { plugins: [], skills: [], mcp_servers: [] };
  const auto = (settings, personal = false) => catalogChoices(settings, catalog, null, "mcp_servers", personal).automatic;
  assert.equal(auto(empty), true);
  assert.equal(auto(empty, true), false);
  const pinned = toggleExtension(empty, catalog, "mcp_servers", "ops");
  assert.equal(auto(pinned), false);
  assert.deepEqual(missingExtensions(pinned, { ...catalog, mcp_servers: [] }), [{ group: "mcp_servers", id: "ops" }]);
  const cleared = toggleExtension(pinned, catalog, "mcp_servers", "ops");
  const restored = restoreExtensionChoices({ ...cleared, prompt_injection: { content: "private" } });
  assert.equal(auto(restored), false);
  assert.equal(restored.prompt_injection, undefined);
  assert.equal(auto(setCatalogMode(restored, "mcp_servers", true)), true);
  assert.equal(catalogChoices(restored, catalog, null, "skills", false).automatic, true);
});

it("identifies the supplying role or plugin and avoids restoring a removed plugin indirectly", () => {
  const catalog = { manual_selection: true, plugins: [{ id: "plugin", name: "Suite", mcp_servers: ["ops"] }] };
  const settings = { plugins: ["plugin"], mcp_servers: [] };
  const choice = (cfg, role = null) => catalogChoices(cfg, catalog, role, "mcp_servers", false);
  assert.equal(choice(settings).included.get("ops"), "Suite");
  assert.equal(choice(settings).automatic, false);
  const next = toggleExtension(settings, catalog, "plugins", "plugin");
  assert.equal(choice(next).automatic, false);
  assert.equal(choice(next, { name: "Guide", mcp_servers: ["ops"] }).included.get("ops"), "Guide");
});
const { dispositionLine, setDisposition, taskActionOptions, taskInputLimit } = await load("lib/taskActions");

it("keeps per-finding evidence editable and incomplete until a justification is supplied", () => {
  const first = setDisposition("保留说明", "F-10", "resolved", true);
  assert.equal(first.text, "保留说明\n处理：F-10 已修复 ");
  assert.equal(first.caret, first.text.length);
  assert.equal(dispositionLine(first.text, "F-10").ready, false);
  assert.equal(dispositionLine(first.text, "F-1"), null);
  const second = setDisposition(first.text + "修改了单位\n尾行", "F-10", "deferred", false);
  assert.equal(second.text, "保留说明\nResolution: F-10 deferred 修改了单位\n尾行");
  assert.equal(second.text.slice(second.caret), "\n尾行");
  assert.equal(dispositionLine(second.text, "F-10").ready, true);
  assert.equal(dispositionLine("- 处理：[F-10] 已修复：修改说明", "F-10").ready, true);
  assert.equal(dispositionLine("处理：F-10 尚未修复", "F-10").ready, false);
  assert.equal(dispositionLine("处理：F-10 误报 --", "F-10").ready, false);
  assert.equal(dispositionLine("处理：F-10 已修复 " + "字".repeat(666), "F-10").tooLong, true);
});

it("distinguishes conversational follow-ups from final acceptance and requires a run", () => {
  assert.equal(taskActionOptions("completed", "id").followUp, false);
  assert.equal(taskActionOptions("completed", "id", true).followUp, true);
  assert.equal(taskActionOptions("review", "id").review, true);
  assert.equal(taskActionOptions("review", null).review, false);
  assert.equal(taskActionOptions("open", null).followUp, false);
  assert.equal(taskInputLimit("备".repeat(11000), true), true);
  assert.equal(taskInputLimit("备".repeat(11000), false), false);
});

it("invalidates wakeup data on run changes, including a replacement at the history limit", () => {
  const run = { id: "a", state: "running", steps: 1, updated_at: 17 };
  const before = wakeupRevision([run]);
  assert.equal(wakeupRevision([{ ...run }]), before);
  for (const change of [{ id: "b" }, { state: "failed" }, { steps: 2 }, { updated_at: 18 }]) {
    assert.notEqual(wakeupRevision([{ ...run, ...change }]), before);
  }
  assert.notEqual(wakeupRevision([]), before);
});

it("filters by actionable task status even after a child run has finished", () => {
  assert(matchesMonitorScope("attention", "review", "succeeded"));
  assert(matchesMonitorScope("attention", "open", "waiting_approval"));
  assert(matchesMonitorScope("attention", "needs_recovery"));
  assert(!matchesMonitorScope("attention", "waiting_workers"));
  assert(matchesMonitorScope("active", "waiting_workers"));
  assert(!matchesMonitorScope("done", "review", "succeeded"));
  assert(matchesMonitorScope("done", "completed"));
  assert(!matchesMonitorScope("active", "failed"));
  assert(matchesMonitorScope("failed", "failed"));
  assert(matchesMonitorScope("cancelled", "cancelled"));
});

it("keeps live events replayable across overlapping snapshots", () => {
  assert.equal(streamCursorAfterSnapshot(false, 0, 100), 100);
  assert.equal(streamCursorAfterSnapshot(true, 100, 107), 100);
  assert.equal(streamCursorAfterSnapshot(true, 112, 107), 112);
  assert.equal(streamCursorAfterSnapshot(true, 0, 3), 0);
});

it("prevents late snapshot and resource loads from restoring stale approvals", async () => {
  const guard = createRefreshGuard();
  const values = [];
  const snapshot = guard.begin("approvals");
  let release;
  const slow = guard.load("approvals", () => new Promise(resolve => { release = resolve; }), value => values.push(value));
  await guard.load("roles", async () => "worker", value => values.push(value));
  await guard.load("approvals", async () => "resolved", value => values.push(value));
  release("pending");
  await slow;
  assert.equal(snapshot(), false);
  assert.deepEqual(values, ["worker", "resolved"]);
});

it("reports a failed refresh and still runs the queued follow-up", { timeout: 2000 }, async () => {
  const failures = [];
  const queue = createChatRefreshQueue(1, error => failures.push(error.message));
  await new Promise(resolve => {
    queue.add("chat", async () => {
      queue.add("chat", async () => resolve());
      throw new Error("offline");
    });
  });
  assert.deepEqual(failures, ["offline"]);
  queue.clear();
});

it("keeps loaded task history and active pins across refreshes and discards stale pages", () => {
  const initial = { tasks: [{ id: "a" }, { id: "active", state: "open" }], next_cursor: "p1", expanded: false };
  const page = appendTaskHistory(initial, "p1", {
    tasks: [{ id: "older" }, { id: "active", state: "old" }], next_cursor: "p2",
  });
  assert.deepEqual(page.tasks.map(t => t.id), ["a", "active", "older"]);
  assert.equal(page.tasks[1].state, "open");
  assert.equal(appendTaskHistory(page, "p1", { tasks: [], next_cursor: null }), page);
  const updated = refreshTaskHistory(page, {
    tasks: [{ id: "new" }, { id: "active", state: "review" }], next_cursor: "new-cursor",
  });
  assert.deepEqual(updated.tasks.map(t => t.id), ["new", "active", "a", "older"]);
  assert.equal(updated.next_cursor, "p2");
  assert.equal(updated.tasks[1].state, "review");
  const finalPage = appendTaskHistory(updated, "p2", { tasks: [{ id: "oldest" }], next_cursor: null });
  assert.equal(finalPage.next_cursor, null);
  const reset = refreshTaskHistory(finalPage, { tasks: [{ id: "unseen" }], next_cursor: "unseen-page" });
  assert.equal(reset.expanded, false);
  assert.equal(reset.tasks.length, 1);
});
const {
  newDraftKey, adoptProjectDraft, ComposerDraft, getComposerDraft, titleFromDraft,
  observeDrafts, unsentDraftKeys, draftLocations, clearPendingPrefixes,
  measureChatTitle, applyDroppedFilesToDraft, checkAttachmentsBeforeSend,
} = await load("lib/composerDraft", "lib/droppedFiles");
const { formatCommandArgs, parseCommandArgs } = await load("lib/commandArgs");
const { delegationRole } = await load("lib/v1Delegation");
const {
  mergeV1InputsMonotonic, mergeV1MessagesMonotonic, mergeV1RunUpdates, mapV1ModelsToNativeList,
  mapV1ModelsToConnections, mapV1ChatToSessionSummary, resolveV1ModelReference,
} = await load("lib/v1Adapters");
const { approvalReply, approvalShell } = await load("lib/approvalReply");
const { describeRuleError, ruleText, ruleMatches } = await load("lib/globalRules");

it("keeps command parts unambiguous and matches notes and hook commands", () => {
  const command = { prefix: ["git", "status", "a b"], note: "Project A", decision: "ask" };
  assert.equal(ruleText(command), 'git status "a b"');
  assert(ruleMatches(command, "PROJECT A"));
  assert(!ruleMatches(command, "other"));
  assert(!describeRuleError(command, false));
  assert(describeRuleError({ ...command, note: "文".repeat(81) }, false));
  assert(describeRuleError({ ...command, prefix: ["git", " "] }, true));
  const hook = { event: "PreToolUse", matcher: "git", timeout_seconds: 10, command: "echo Example" };
  assert(ruleMatches(hook, "example"));
  assert(!describeRuleError(hook, false));
  assert(describeRuleError({ ...hook, timeout_seconds: 0.1 }, false));
  assert(describeRuleError({ ...hook, command: "" }, false));
});

it("shows the reviewed command, extra arguments and strictly opt-in global prefix", () => {
  const detail = { kind: "permission", tool: "exec_command", shell_argument: "cmd",
    arguments: { cmd: "git status -s", workdir: "module a", justification: "inspect" },
    remember_prefix: ["git", "status"] };
  assert.deepEqual(approvalShell(detail), {
    command: "git status -s", directory: "module a", reason: "inspect", escalated: false, extra: false, prefix: "git status",
  });
  assert.equal(approvalShell({ ...detail, tool: "other" }), null);
  assert.equal(approvalShell({ ...detail, supervision: {} }).prefix, "");
  const elevated = approvalShell({ ...detail, arguments: { ...detail.arguments, sandbox_permissions: "require_escalated" } });
  assert(elevated.extra && elevated.escalated && !elevated.prefix);
  const submit = (decision, remember_prefix) => approvalReply({ approval_id: "id", decision, remember_prefix }).payload;
  assert.deepEqual(submit("approve", true), { decision: "approve", remember_prefix: true });
  assert.deepEqual(submit("approve", "true"), { decision: "approve" });
  assert.deepEqual(submit("accept", true), { decision: "approve" });
  assert.deepEqual(submit("deny", true), { decision: "deny" });
});

it("requires an explicit matching approval and keeps legacy declines and question IDs", () => {
  const approval_id = "abc";
  const make = body => approvalReply({ approval_id, ...body });
  assert.deepEqual(make({ decision: "approve" }), { id: "abc", payload: { decision: "approve" } });
  assert.deepEqual(approvalReply({ request_id: "abc", decision: "decline" }).payload, { decision: "deny" });
  assert.deepEqual(make({ decision: "deny", answer: "other" }).payload, { decision: "deny" });
  assert.deepEqual(make({ decision: "answer", answer: "value" }).payload, { decision: "answer", answer: "value" });
  assert.deepEqual(JSON.parse(make({ answers: { a: "one", b: "two" } }).payload.answer), { a: "one", b: "two" });
  for (const body of [{}, { decision: "unknown" }, { decision: "answer" }, { answers: {} },
    { decision: "accept", answer: "x" }, { decision: "approve", id: "other" }]) {
    assert.equal(make(body), null);
  }
  assert.equal(approvalReply({ approval_id, decision: "approve" }, "other"), null);
});

it("does not revive an old step or closed run after a late submit, approval or cancel response", () => {
  const pending = { id: "one", steps: 2, state: "waiting_approval", updated_at: 300 };
  const other = { ...pending, id: "two", updated_at: 100 };
  const prev = [pending, other];
  assert.equal(mergeV1RunUpdates(prev, [{ ...pending, state: "running", updated_at: 200 }]), prev);
  assert.equal(mergeV1RunUpdates(prev, [{ ...pending, state: "queued", steps: 0 }]), prev);
  const terminal = [{ ...pending, state: "succeeded" }, other];
  assert.equal(mergeV1RunUpdates(terminal, [{ ...pending, updated_at: 301 }]), terminal);
  const complete = { ...terminal[0], steps: 3, updated_at: 400 };
  assert.deepEqual(mergeV1RunUpdates(terminal, [complete]), [complete, other]);
});
const { apiProviderName, composerModelCatalog, modelLabel, withModelProviders } = await load("lib/modelSelection");
const { qqGroupDraft, qqGroupMemberList, qqRebindWarning } = await load("lib/qqBridge");
const { formatRunError } = await load("lib/format");

it("localizes Subwake context and continuation errors without rewriting vendor errors", () => {
  const t = (key, vars) => [key, vars];
  assert.deepEqual(formatRunError(t, "Context needs about 9100 tokens but only 7700 input tokens fit. Shorten this message or choose a model with a larger context window."), [
    "chat.inputBudgetExceeded", { needed: "9100", available: "7700" },
  ]);
  assert.deepEqual(formatRunError(t, "Model did not produce a final answer after 6 continuations. Partial progress was saved. Retry to continue."), [
    "chat.exhaustedContinuations", { count: "6" },
  ]);
  assert.equal(formatRunError(t, "Demo model input error"), "Demo model input error");
});

function gate() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

it("coalesces by timeline, preserves a trailing refresh, and cancels pending work", {timeout: 3000}, async () => {
  const calls = [];
  const q = createChatRefreshQueue(1);
  const started = gate(), release = gate(), done = gate(), other = gate();
  for (let i = 0; i < 10; i++) {
    q.add("a", async () => {
      calls.push(i);
      started.resolve();
      await release.promise;
    });
  }
  await started.promise;
  q.add("a", async () => calls.push("obsolete"));
  q.add("a", async () => { calls.push("last"); done.resolve(); });
  q.add("b", async () => { calls.push("b"); other.resolve(); });
  await other.promise;
  assert.deepEqual(calls, [9, "b"]);
  release.resolve();
  await done.promise;
  q.add("a", async () => calls.push("after clear"));
  q.clear();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(calls, [9, "b", "last"]);
});

it("acks a visible second chat during a slow first PATCH and retries only the last seen position", {timeout: 3000}, async () => {
  const blocked = gate(), retried = gate(), cancelled = gate();
  const requests = [], received = [];
  let failed = false;
  const q = createReadReceiptQueue(async (chat, through) => {
    requests.push(chat + through);
    if (chat === "a" && through === 1) await blocked.promise;
    if (chat === "c") await cancelled.promise;
    if (chat === "a" && through === 2 && !failed) { failed = true; throw Error("offline"); }
    return through;
  }, (chat, through) => {
    received.push(chat + through);
    if (chat === "a" && through === 2) retried.resolve();
  }, 1);
  q.add("a", 1);
  q.add("a", 1);
  q.add("b", 7);
  q.add("a", 2);
  q.add("c", 2);
  q.cancel("c");
  blocked.resolve();
  cancelled.resolve();
  await retried.promise;
  assert.deepEqual(requests, ["a1", "b7", "a2", "c2", "a2"]);
  assert.deepEqual(received, ["b7", "a2"]);
  q.clear();
});

it("keeps loaded history and receipt transitions across incremental refreshes", () => {
  const history = [{seq: 1}, {seq: 2}];
  const tail = mergeV1MessagesMonotonic(history, [{seq: 3}]);
  assert.deepEqual(tail.map(m => m.seq), [1,2,3]);
  assert.deepEqual(mergeV1MessagesMonotonic(tail, [{seq: 2, extra: true}]), [
    history[0], {seq: 2, extra: true}, {seq: 3},
  ]);
  const pending = {seq: 3, state: "pending"};
  const applied = {seq: 3, state: "applied", message_seq: 10};
  assert.deepEqual(mergeV1InputsMonotonic([pending], [applied]), [applied]);
  assert.deepEqual(mergeV1InputsMonotonic([applied], [pending]), [applied]);
});

it("restores project draft settings by stable project ID without crossing modes or erasing an in-flight edit", (t) => {
  const data = new Map();
  const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {configurable: true, value: {
    getItem: k => data.get(k) ?? null, setItem: (k,v) => data.set(k,v), removeItem: k => data.delete(k),
  }});
  t.after(() => old ? Object.defineProperty(globalThis,"localStorage",old) : delete globalThis.localStorage);
  const path = {kind: "project", cwd: "C:/sample"};
  const project = {...path, projectId: "stable"};
  const oldKey = newDraftKey(false, path), key = newDraftKey(false, project);
  assert.notEqual(newDraftKey(true, project), key);
  assert.notEqual(newDraftKey(true, null), newDraftKey(true, project));
  assert.equal(newDraftKey(false, {...project, cwd: "C:/new"}), key);
  const first = new ComposerDraft(oldKey);
  first.setText("draft");
  first.setAttachments(() => [{id: "a", name: "notes.txt", path: "C:/notes.txt", kind: "file"}]);
  data.set("subwake-draft-settings:" + oldKey, "model-a");
  adoptProjectDraft(project);
  const draft = new ComposerDraft(key);
  const sent = draft.snapshot().content;
  assert.equal(data.get("subwake-draft-settings:" + key), "model-a");
  assert.equal(sent.text, "draft");
  assert.equal(sent.attachments[0].path, "C:/notes.txt");
  assert.equal(draft.beginSend(sent), true);
  assert.equal(draft.beginSend(sent), false);
  draft.setText("edited");
  draft.finishSend(sent, true);
  const retry = draft.snapshot().content;
  assert.equal(retry.text, "edited");
  assert.equal(draft.beginSend(retry), true);
  draft.finishSend(retry, false);
  assert.equal(draft.snapshot().content, retry);
  draft.finishSend(retry, true);
  assert.equal(new ComposerDraft(key).snapshot().content.text, "");
});

it("indexes unsent draft owners locally and preserves an unsaved edit across quota errors", (t) => {
  const values = new Map([
    ["subwake-draft:new:quick:project:p1", "original"],
    ["subwake-draft-attachments:c1", JSON.stringify([{ name: "only.txt", id: "x", kind: "file" }])],
    ["subwake-draft:removed", "not reachable"],
    ["subwake-draft:archived", "archived"],
    ["subwake-draft:new:loose", "   "],
    ["subwake-draft-settings:new:quick", "{}"],
  ]);
  let full = true;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    key(i) { return [...values.keys()][i]; },
    get length() { return values.size; },
    getItem: k => values.get(k) ?? null,
    setItem(k, v) { if (full) throw Error("full"); values.set(k, v); },
    removeItem: k => values.delete(k),
  }});
  t.after(() => previous ? Object.defineProperty(globalThis, "localStorage", previous) : delete globalThis.localStorage);
  const projects = [{ id: "p1", label: "sample", cwd: "C:/sample" }];
  const chats = [{ id: "c1", mode: "quick" }, { id: "archived", archived: true }, { id: "removed", project_id: "missing" }];
  const original = unsentDraftKeys();
  const view = draftLocations(original, projects, chats);
  assert.deepEqual(view.map(x => x.key), ["new:quick:project:p1", "c1"]);
  assert.ok(view.every(entry => entry.quick));
  assert.equal(view[0].target.projectId, "p1");
  assert.doesNotMatch(JSON.stringify(view), /only\.txt|original/);
  let updates = 0;
  t.after(observeDrafts(() => { updates++; }));
  const draft = getComposerDraft("quota");
  draft.setText("kept");
  draft.setText("kept locally");
  assert.equal(updates, 1);
  assert.equal(draft.snapshot().storageError, true);
  assert.equal(draft.snapshot().content.text, "kept locally");
  assert.ok(unsentDraftKeys().has("quota"));
  assert.ok(!original.has("quota"));
  full = false;
  draft.retrySave();
  assert.equal(draft.snapshot().storageError, false);
  assert.equal(new ComposerDraft("quota").snapshot().content.text, "kept locally");
  draft.finishSend(draft.snapshot().content, true);
  assert.equal(updates, 2);
  assert.ok(!unsentDraftKeys().has("quota"));
});

it("isolates pending prefixes in memory and consumes only the prefix accepted by the server", () => {
  const first = getComposerDraft("prefix-chat-a");
  const other = getComposerDraft("prefix-chat-b");
  first.setOneShotPrefix("first");
  assert(unsentDraftKeys().has("prefix-chat-a"));
  assert.equal(new ComposerDraft("prefix-chat-a").snapshot().oneShotPrefix, "");
  assert.equal(other.snapshot().oneShotPrefix, "");
  first.setText("sent text");
  const sent = first.snapshot().content;
  assert.equal(first.beginSend(sent), true);
  first.finishSend(sent, false, "first");
  assert.equal(first.snapshot().oneShotPrefix, "first");
  assert.equal(first.beginSend(sent), true);
  first.setOneShotPrefix("second");
  first.finishSend(sent, true, "first");
  assert.equal(first.snapshot().content.text, "");
  assert.equal(first.snapshot().oneShotPrefix, "second");
  first.setText("next message");
  const next = first.snapshot().content;
  assert.equal(first.beginSend(next), true);
  first.setText("future edit");
  first.finishSend(next, true, "second");
  assert.equal(first.snapshot().oneShotPrefix, "");
  assert.equal(first.snapshot().content.text, "future edit");
  other.setOneShotPrefix("other chat");
  clearPendingPrefixes();
  assert(!unsentDraftKeys().has("prefix-chat-b"));
  assert.equal(first.snapshot().content.text, "future edit");
  first.setText("");
});

it("applies UTF-8 limits to chat titles and Unicode scalar limits to coordinator names", () => {
  const title = "测".repeat(84) + "🌲";
  assert.equal(measureChatTitle(" " + title + " ").used, 256);
  assert.equal(measureChatTitle(title).valid, true);
  assert.equal(measureChatTitle(title + "x").tooLong, true);
  assert.equal(measureChatTitle("x".repeat(180)).valid, true);
  assert.equal(measureChatTitle("x\0x").valid, false);
  assert.equal(measureChatTitle("🌲".repeat(32), true).valid, true);
  assert.equal(measureChatTitle(" 🌲".repeat(17), true).tooLong, true);
  assert.equal(measureChatTitle("X\u0085Y", true).valid, false);
  assert.equal(measureChatTitle("  ", true).valid, false);
});

it("keeps grapheme boundaries around title positions 59, 60 and 61 within the server byte limit", () => {
  for (const token of ["😀", "👩‍💻", "e\u0301", "🇨🇳"]) {
    for (const index of [59,60,61]) {
      const prefix = "开".repeat(index - 1);
      const text = prefix + token + "abcd";
      assert.equal(titleFromDraft(text), prefix + (index > 60 ? "" : token) + "abcd".slice(0, Math.max(0,60-index)));
    }
  }
  const long = titleFromDraft("👩‍💻".repeat(90));
  assert.ok(Buffer.byteLength(long) <= 256);
  assert.equal(long.replaceAll("👩‍💻", ""), "");
  assert.equal(titleFromDraft("  "), undefined);
});

it("reports the count actually added and shares path and byte limits across input methods", () => {
  const t = (key, vars) => key + (vars?.count ?? "");
  const file = (id, size = 1) => ({ id, name: id, path: "C:/" + id, kind: "file", size });
  const result = applyDroppedFilesToDraft("count", {
    attachments: Array.from({ length: 13 }, (_, i) => file(String(i))),
  }, t);
  assert.equal(result.addedCount, 12);
  assert.equal(result.trimmedCount, 1);
  assert.equal(result.notice, "chat.attachmentsAdded12 · chat.attachmentLimit");
  assert.equal(applyDroppedFilesToDraft("size", {
    attachments: [file("first", 16 * 1024 * 1024 - 1)],
  }, t).addedCount, 1);
  const next = applyDroppedFilesToDraft("size", {
    attachments: [file("FIRST"), file("large", 2), file("small")],
  }, t);
  assert.equal(next.addedCount, 1);
  assert.equal(next.notice, "chat.attachmentsAdded1 · chat.attachmentSizeSkipped1 · chat.duplicateAttachment");
});

it("keeps a draft unsent through overlapping file reads including a rejected read", async () => {
  const draft = new ComposerDraft("reading");
  draft.setText("draft");
  const { content } = draft.snapshot();
  let release;
  const read = draft.readAttachments(() => new Promise(resolve => { release = resolve; }));
  const other = draft.readAttachments(() => Promise.reject(new Error("unavailable")));
  assert.equal(draft.snapshot().reading, 2);
  assert.equal(draft.beginSend(content), false);
  await assert.rejects(other, /unavailable/);
  assert.equal(draft.snapshot().reading, 1);
  assert.equal(draft.beginSend(content), false);
  release();
  await read;
  assert.equal(draft.beginSend(content), true);
});

it("restores missing clipboard slots in place and never drops a file when a replacement fails", () => {
  const draft = getComposerDraft("slots");
  const slot = { id: "missing", name: "image.png", kind: "image", size: 12 };
  const other = { id: "other", path: "C:/file.txt", name: "file.txt", kind: "file", size: 8 };
  draft.setAttachments(() => [slot, other]);
  const applied = { ...slot, id: "filled", dataUrl: "data:image/png;base64,QQ==" };
  const paste = (file, id) => applyDroppedFilesToDraft("slots", { attachments: [file] }, key => key, false, id);
  assert.equal(paste(applied).addedCount, 1);
  assert.deepEqual(draft.snapshot().content.attachments, [applied, other]);
  const before = draft.snapshot().content;
  assert.equal(paste(other, "filled").notice, "chat.duplicateAttachment");
  assert.equal(paste({ ...applied, size: 16 * 1024 * 1024 }, "filled").notice, "chat.attachmentSizeSkipped");
  assert.equal(paste(applied, "missing").addedCount, 0);
  assert.equal(before, draft.snapshot().content);
  const next = { ...other, path: "D:/new", id: "new" };
  assert.equal(paste(next, "filled").addedCount, 1);
  assert.deepEqual(draft.snapshot().content.attachments, [next, other]);
});

it("checks file sizes before creating a chat and reuses a completed upload even if its path has gone", async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const file = { exists: true, isDir: false, bytes: 1 };
  const inspectLocalPaths = async paths => {
    assert.deepEqual(paths, ["C:/second"]);
    return [file];
  };
  Object.defineProperty(globalThis, "window", {configurable: true, value: {subwake: {inspectLocalPaths}}});
  t.after(() => original ? Object.defineProperty(globalThis, "window", original) : delete globalThis.window);
  const attachments = ["first", "second"].map(id => ({ id, path: "C:/" + id, name: id, size: 2 }));
  const uploads = new Map([["first", { id: "stored", bytes: 16 * 1024 * 1024 - 1 }]]);
  const check = () => checkAttachmentsBeforeSend(attachments, uploads, key => key);
  await check();
  file.bytes++;
  await assert.rejects(check(), /attachmentTotalLimit/);
  file.exists = false;
  await assert.rejects(check(), /attachmentMissing/);
});

it("preserves equals assignments, empty arguments, Windows paths and adjacent quotes", () => {
  assert.deepEqual(parseCommandArgs('--folder="Work Notes" --tag "" --a=x --plain'), ["--folder=Work Notes","--tag","","--a=x","--plain"]);
  assert.deepEqual(parseCommandArgs("one' two'three '' \"C:\\My Folder\\file\""), ["one twothree", "", "C:\\My Folder\\file"]);
  assert.equal(parseCommandArgs('bad "quote'), null);
  const fields = ["C:\\Program Files\\bin\\", '--title=one "two"', "a'b", "", "  ", "\\\\server\\share", '\\"', "最后", "a\\", "a\\\"b"];
  assert.deepEqual(parseCommandArgs(formatCommandArgs(fields)), fields);
  assert.equal(formatCommandArgs(["--folder=Work Notes", "--tag", ""]), '"--folder=Work Notes" --tag ""');
});

it("keeps quick conversations distinct from the project manager in session search", () => {
  const row = { id: "quick-row", kind: "project", mode: "quick" };
  assert.equal(delegationRole(row, "other"), null);
  assert.equal(delegationRole(row, row.id), null);
  assert.equal(delegationRole({ ...row, kind: "standalone" }, null), null);
  assert.equal(delegationRole({ ...row, kind: "agent" }, row.id), "worker");
  assert.equal(delegationRole({ ...row, mode: "workspace" }, row.id), "manager");
});

it("recognizes only the registered project manager and keeps the coordinator separate", () => {
  const chat = {kind: "project", mode: "workspace", id: "worker"};
  assert.equal(delegationRole(chat, "manager"), null);
  assert.equal(delegationRole({...chat, mode: "quick"}), null);
  assert.equal(delegationRole({...chat, id:"manager"}, "manager"), "manager");
  assert.equal(delegationRole({kind:"top", id:"top"}), "coordinator");
});

it("selects the same registered model for display, capabilities and submission despite duplicate slugs", () => {
  const rows = [
    { id: "sub", spec: { name: "Subscription", auth: "chatgpt", model: "shared", efforts: ["high"] } },
    { id: "shared", service_id: "s1", spec: { name: "Sol", auth: "api", model: "shared", efforts: ["low"] } },
    { id: "api-b", service_id: "s2", spec: { name: "Sol", auth: "api", model: "shared", efforts: ["medium"] } },
  ];
  for (const row of rows) row.spec.default_reasoning_level = row.spec.efforts[0];
  const models = withModelProviders(rows, new Map([["s1", "Alpha"], ["s2", "Beta"]]));
  const catalog = composerModelCatalog(
    mapV1ModelsToNativeList(models), mapV1ModelsToConnections(models, null, {}, { connected: true })
  );
  assert.equal(catalog.resolve(null).id, "sub");
  assert.deepEqual(catalog.options.map(m => m.providerName), [undefined, "Alpha", "Beta"]);
  for (const row of models) {
    const option = catalog.resolve(row.id);
    assert.equal(option.id, resolveV1ModelReference(models, row.id).id);
    assert.equal(option.defaultEffort, row.spec.efforts[0]);
    assert.deepEqual(option.efforts, row.spec.efforts);
  }
  assert.equal(catalog.resolve("Sol"), undefined);
  assert.equal(modelLabel(models[1]), "Sol · Alpha");
  assert.equal(modelLabel(models[2]), "Sol · Beta");
  assert.equal(rows[1].providerName, undefined);
});

it("distinguishes supported reasoning levels from an upstream default", () => {
  const model = { id: "gateway", spec: { name: "QA", model: "gpt-6.3-astra", auth: "api",
    wire: "responses", efforts: ["minimal", "medium", "high", "persistent"] } };
  const displayed = (level) => {
    const models = [{ ...model, spec: { ...model.spec, default_reasoning_level: level } }];
    return composerModelCatalog(mapV1ModelsToNativeList(models), mapV1ModelsToConnections(models, null))
      .resolve("gateway").defaultEffort;
  };
  assert.equal(displayed(undefined), null);
  assert.equal(displayed("medium"), "medium");
  assert.equal(displayed("unsupported"), null);
});

it("never guesses a provider from a legacy slug, even if a subscription is filtered out", () => {
  const models = [
    { id: "sub", spec: { name: "Sub", model: "shared", auth: "chatgpt" } },
    { id: "api", spec: { name: "API", model: "shared", auth: "api" } },
    { id: "other", spec: { name: "Custom name", model: "unique", auth: "api" } },
  ];
  const catalog = composerModelCatalog(mapV1ModelsToNativeList(models), mapV1ModelsToConnections(models, null));
  assert.deepEqual(catalog.options.map(m => m.id), ["api", "other"]);
  assert.equal(catalog.resolve("shared"), undefined);
  assert.equal(resolveV1ModelReference(models, "shared"), undefined);
  assert.equal(catalog.resolve("unique").id, resolveV1ModelReference(models, "unique").id);
  assert.equal(catalog.resolve(null), undefined);
});

it("prefers the configured service name and only falls back to the HTTP host and port", () => {
  const url = "https://user:pass@gateway.example.test:8443/path?token=private#fragment";
  assert.equal(apiProviderName(url, "  Gateway  "), "Gateway");
  assert.equal(apiProviderName(url, "  "), "gateway.example.test:8443");
  assert.equal(apiProviderName("bad endpoint"), undefined);
  assert.equal(apiProviderName("file:///local/config"), undefined);
});

it("keeps a pending selection visible until the live run confirms it and preserves Default", () => {
  const chat = { id: "c", settings: { model_id: "api", effort: "medium" } };
  const run = { id: "r", state: "running", model_id: "sub", effort: "high" };
  const session = (switchingModel) => mapV1ChatToSessionSummary(
    chat, new Map(), new Map([["c", [run]]]), [], null, { switchingModel, defaultModelId: "sub" }
  );
  assert.equal(session(false).model, "sub");
  assert.equal(session(true).model, "api");
  assert.equal(session(true).effort, "medium");
  run.model_id = "api";
  assert.equal(session(false).model, "api");
  chat.settings.model_id = null;
  assert.equal(session(true).model, null);
  assert.equal(session(false).model, "api");
  run.model_id = "sub";
  assert.equal(session(false).model, null);
});

it("model view retains the context window and obeys explicit capability overrides", () => {
  const model = {id:"m", spec:{name:"Demo", model:"demo", image_input:true, efforts:[], context_tokens:400000}};
  const [entry] = mapV1ModelsToNativeList([model], {m:{overrides:{vision:false}}});
  assert.equal(entry.contextTokens, 400000);
  assert.equal(entry.imageInput, false);
  model.spec.image_input = false;
  assert.equal(mapV1ModelsToNativeList([model], {m:{checks:{vision:{status:"verified"}}}})[0].imageInput,true);
});

it("QQ group access round-trips independently of requiring a mention", () => {
  const bot = "100000001";
  const fresh = qqGroupDraft(bot);
  assert.equal(fresh.trigger_mode, "mention");
  assert.equal(fresh.members.all, true);
  assert.deepEqual(qqGroupMemberList(fresh), []);
  const saved = { ...fresh, id: "agent", revision: 3, trigger_mode: "all", members: ["200000002"] };
  const edit = qqGroupDraft(bot, saved);
  assert.equal(edit.members.all, false);
  edit.members.all = true;
  assert.deepEqual(qqGroupMemberList(edit), []);
  assert.equal(edit.trigger_mode, "all");
  edit.members.all = false;
  assert.deepEqual(qqGroupMemberList(edit), saved.members);
  assert.equal(qqGroupDraft(bot, { ...saved, members: [] }).members.all, true);
});

it("clearing or mistyping the QQ member list cannot grant access to everyone", () => {
  const draft = qqGroupDraft("100000001");
  const list = (text) => qqGroupMemberList({ ...draft, members: { all: false, text } });
  for (const bad of ["", " ，；", "00001", draft.account, "200000002,bad", "1234", "12345678901234567"]) {
    assert.equal(list(bad), null);
  }
  assert.deepEqual(list("200000002，200000003、200000002"), ["200000002", "200000003"]);
  const ids = Array.from({ length: 100 }, (_, i) => String(200000010 + i));
  assert.deepEqual(list(ids.join(" ")), ids);
  assert.equal(list([...ids, "200000004"].join(",")), null);
});

it("a QQ move identifies both chats even for equal titles and explains inherited settings", () => {
  const original = {chat_id: "aa111111", chat_title: "Memo", archived: true, sync_all_replies:true, forward_approvals:false};
  const next = {chat_id:"bb222222", chat_title:"Memo"};
  assert.equal(qqRebindWarning(original,original,true), "");
  assert.equal(qqRebindWarning(undefined,next,false), "");
  const warning = qqRebindWarning(original,next,false);
  for (const word of ["111111","222222","Archived","replies on","approvals off"]) assert.ok(warning.includes(word));
});

it("provides matching translations for all fixed CLI and workspace controls", async () => {
  const {zhCN} = await load("i18n/zh-CN"), {enUS} = await load("i18n/en-US");
  function check(zh, en, name) {
    if (typeof zh === "string") {
      const slots = s => (s.match(/\{\{\w+\}\}/g) ?? []).sort();
      assert.equal(typeof en, "string", name);
      assert.deepEqual(slots(zh), slots(en), name);
    } else {
      assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), name);
      for (const k of Object.keys(zh)) check(zh[k],en[k],name + "." + k);
    }
  }
  check(zhCN,enUS,"");
});
